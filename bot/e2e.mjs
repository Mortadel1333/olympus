// End-to-end run on a local chain: deploy, deposit, send capital to (simulated) HyperCore,
// then let the agent trade for a while through the vault's guardrails and the keeper.
//   node e2e.mjs [seconds]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { elysiumTestnet, makeCtx, startKeeper, startAgent } from './bot.mjs';
import { mockCore } from './core.mjs';
import { auditExecution, printAudit } from './verify.mjs';

const SECONDS = Number(process.argv[2] || 40);
const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '..', 'contracts', 'out');
const ANVIL = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
const art = (f, n) => JSON.parse(fs.readFileSync(`${OUT}/${f}/${n}.json`));
const K = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'];
const [owner, keeper, agent, coreAcct, coreDep] = K.map((k) => privateKeyToAccount(k));

const anvil = spawn(ANVIL, ['--chain-id', '99801', '--port', '8549', '--silent'], { stdio: 'ignore' });
process.env.ELYSIUM_RPC = 'http://127.0.0.1:8549';
await new Promise((r) => setTimeout(r, 1500));
const chain = { ...elysiumTestnet, rpcUrls: { default: { http: ['http://127.0.0.1:8549'] } } };
const pub = createPublicClient({ chain, transport: http() });
const ow = createWalletClient({ account: owner, chain, transport: http() });
const kw = createWalletClient({ account: keeper, chain, transport: http() });
const deploy = async (a, args) => (await pub.waitForTransactionReceipt({ hash: await ow.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args }) })).contractAddress;
const call = async (w, address, abi, functionName, args) => pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args }) });

let exitCode = 1;
try {
  // a 6-decimals USDC stand-in, compiled from the test file
  const usdcArt = art('OlympusVault.t.sol', 'USDC');
  const usdc = await deploy(usdcArt, []);
  const feedArt = art('KeeperFeedReader.sol', 'KeeperFeedReader'), vaultArt = art('OlympusVault.sol', 'OlympusVault');
  const feed = await deploy(feedArt, [keeper.address]);
  const rails = { maxOrderBps: 1000, maxGrossBps: 15000, maxSlippageBps: 30, maxDrawdownBps: 1000, maxQuoteAge: 10, maxAccountAge: 120, maxOrdersPerWindow: 10, window: 60 };
  const vault = await deploy(vaultArt, [usdc, 'Olympus BTC-ETH Vault', 'olyUSDC', feed, agent.address, keeper.address, coreAcct.address, coreDep.address, rails]);
  await call(ow, vault, vaultArt.abi, 'setAllowedAsset', [0, true]);
  await call(ow, vault, vaultArt.abi, 'setAllowedAsset', [1, true]);
  await call(ow, usdc, usdcArt.abi, 'mint', [owner.address, parseUnits('10000', 6)]);
  await call(ow, usdc, usdcArt.abi, 'approve', [vault, parseUnits('10000', 6)]);
  await call(ow, vault, vaultArt.abi, 'deposit', [parseUnits('10000', 6), owner.address]);
  console.log('vault', vault, 'feed', feed);

  // send 9,000 USDC to HyperCore (simulated): it shows up in the core account's equity
  const core = mockCore({ equity: 0 });
  await call(kw, vault, vaultArt.abi, 'sendToCore', [parseUnits('9000', 6)]);
  core.deposit(9000);
  process.env.VAULT = vault; process.env.FEED = feed; process.env.CORE_ACCOUNT = coreAcct.address;
  const ctx = { ...makeCtx({ core }), pub };
  await startKeeper(ctx, { key: K[1], once: true });
  await call(kw, vault, vaultArt.abi, 'settleTransit', [parseUnits('9000', 6)]);
  console.log('NAV after sending to core:', Number(await pub.readContract({ address: vault, abi: vaultArt.abi, functionName: 'totalAssets' })) / 1e6);

  await startKeeper(ctx, { key: K[1], every: 700 });
  await startAgent(ctx, { key: K[2], every: 1500 });
  await new Promise((r) => setTimeout(r, SECONDS * 1000));

  const nonce = await pub.readContract({ address: vault, abi: vaultArt.abi, functionName: 'nonce' });
  const nav = Number(await pub.readContract({ address: vault, abi: vaultArt.abi, functionName: 'totalAssets' })) / 1e6;
  const sp = Number(await pub.readContract({ address: vault, abi: vaultArt.abi, functionName: 'sharePrice' })) / 1e12;
  console.log(`\norders proposed and accepted: ${nonce}   NAV: ${nav.toFixed(2)} USDC   share price: ${sp.toFixed(6)}`);

  // Execution audit: every order on the (simulated) HyperCore account must map to a vault approval.
  console.log('\nexecution audit');
  const clean = await auditExecution({ pub, vault, core, coreAccount: coreAcct.address });
  if (!printAudit(clean)) throw new Error('audit failed on an honest keeper');
  // A rogue order placed straight on the account, without going through the vault, must be caught.
  await core.place({ coin: 'BTC', isBuy: true, px: 1e9, sz: 0.5, reduceOnly: false, cloid: '0x' + 'ab'.repeat(16) });
  const rogue = await auditExecution({ pub, vault, core, coreAccount: coreAcct.address });
  if (rogue.unapproved.length !== 1) throw new Error('audit missed an unapproved order');
  console.log('rogue order injected: caught by the audit ✓');
  exitCode = 0;
} catch (e) {
  console.error(e); exitCode = 1;
} finally {
  anvil.kill(); setTimeout(() => process.exit(exitCode), 300);
}
