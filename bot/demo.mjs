// Guided demo on a local chain: one order the vault accepts, then one order for each law it breaks,
// each refused on-chain with its reason. Then the keeper executes the accepted order and the
// execution audit traces it, and catches a rogue order placed behind the vault's back.
//   npm run demo           (needs Foundry's anvil and the compiled contracts: cd contracts && forge build)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { elysiumTestnet } from './bot.mjs';
import { mockCore, toE8, fromE8 } from './core.mjs';
import { auditExecution, cloidOf, printAudit } from './verify.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '..', 'contracts', 'out');
const ANVIL = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
const art = (f, n) => JSON.parse(fs.readFileSync(`${OUT}/${f}/${n}.json`));
// anvil's well-known dev keys: local chain only, never use them anywhere else
const K = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'];
const [owner, keeper, agent, coreAcct, coreDep] = K.map((k) => privateKeyToAccount(k));

const c = { g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, b: (s) => `\x1b[34m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m`, w: (s) => `\x1b[1m${s}\x1b[0m` };
const PORT = 8551;

if (!fs.existsSync(`${OUT}/OlympusVault.sol/OlympusVault.json`)) {
  console.error('Compiled contracts not found. Run: cd contracts && forge build');
  process.exit(1);
}
const anvil = spawn(ANVIL, ['--chain-id', '99801', '--port', String(PORT), '--silent'], { stdio: 'ignore' });
anvil.on('error', () => { console.error('anvil not found. Install Foundry: https://getfoundry.sh'); process.exit(1); });
await new Promise((r) => setTimeout(r, 1500));

const chain = { ...elysiumTestnet, rpcUrls: { default: { http: [`http://127.0.0.1:${PORT}`] } } };
const pub = createPublicClient({ chain, transport: http() });
const wal = (a) => createWalletClient({ account: a, chain, transport: http() });
const [ow, kw, aw] = [wal(owner), wal(keeper), wal(agent)];
const mine = async (w, address, abi, functionName, args) => pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args }) });
const deploy = async (a, args) => (await pub.waitForTransactionReceipt({ hash: await ow.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args }) })).contractAddress;
const rpc = (method, params = []) => pub.request({ method, params });

let exitCode = 1;
try {
  console.log(c.w('\nOlympus demo') + c.d('  · local chain · simulated HyperCore · nothing here touches real funds\n'));

  // --- setup: your vault with the default laws
  const usdcArt = art('OlympusVault.t.sol', 'USDC'), feedArt = art('KeeperFeedReader.sol', 'KeeperFeedReader'), vaultArt = art('OlympusVault.sol', 'OlympusVault');
  const V = vaultArt.abi, F = feedArt.abi;
  const usdc = await deploy(usdcArt, []);
  const feed = await deploy(feedArt, [keeper.address]);
  const rails = { maxOrderBps: 1000, maxGrossBps: 15000, maxSlippageBps: 30, maxDrawdownBps: 1000, maxQuoteAge: 10, maxAccountAge: 120, maxOrdersPerWindow: 10, window: 60 };
  const vault = await deploy(vaultArt, [usdc, 'Olympus demo vault', 'olyUSDC', feed, agent.address, keeper.address, coreAcct.address, coreDep.address, rails]);
  await mine(ow, vault, V, 'setAllowedAsset', [0, true]);
  await mine(ow, usdc, usdcArt.abi, 'mint', [owner.address, parseUnits('10000', 6)]);
  await mine(ow, usdc, usdcArt.abi, 'approve', [vault, parseUnits('10000', 6)]);
  await mine(ow, vault, V, 'deposit', [parseUnits('10000', 6), owner.address]);
  const core = mockCore({ equity: 0 });
  await mine(kw, vault, V, 'sendToCore', [parseUnits('9000', 6)]);
  core.deposit(9000);

  const post = async ({ equity } = {}) => {
    const now = Number((await pub.getBlock()).timestamp);
    const b = await core.book('BTC', 1), e = await core.book('ETH', 1);
    await mine(kw, feed, F, 'postQuotes', [[0, 1], [toE8(b.bids[0].px), toE8(e.bids[0].px)], [toE8(b.asks[0].px), toE8(e.asks[0].px)], BigInt(now)]);
    const a = await core.account(coreAcct.address);
    await mine(kw, feed, F, 'postAccount', [coreAcct.address, BigInt(Math.round((equity ?? a.equity) * 1e6)), BigInt(Math.round(a.gross * 1e6)), BigInt(now)]);
    return (b.bids[0].px + b.asks[0].px) / 2;
  };
  let mid = await post();
  await mine(kw, vault, V, 'settleTransit', [parseUnits('9000', 6)]);
  const nav = Number(await pub.readContract({ address: vault, abi: V, functionName: 'totalAssets' })) / 1e6;
  console.log(`${c.b('vault')}   ${vault}   NAV ${nav.toLocaleString('en-US')} USDC`);
  console.log(`${c.b('laws')}    order ≤ 10% NAV · gross ≤ 1.5× · band ±0.30% · quote ≤ 10 s · 10 orders/min · breaker −10% · markets: BTC\n`);

  // --- the agent proposes; the vault decides
  const propose = async (label, { asset = 0, isBuy = true, px, sz, reduceOnly = false }) => {
    const args = [asset, isBuy, toE8(px), toE8(sz), reduceOnly, 1];
    const what = `${isBuy ? 'BUY ' : 'SELL'} ${sz} ${asset === 0 ? 'BTC' : asset === 1 ? 'ETH' : 'asset ' + asset} @ ${px.toFixed(0)}`;
    try {
      const { request, result } = await pub.simulateContract({ account: agent, address: vault, abi: V, functionName: 'submitOrder', args });
      await pub.waitForTransactionReceipt({ hash: await aw.writeContract(request) });
      console.log(`${c.g('✓ accepted')}  ${what.padEnd(30)} ${c.d(label)}  → OrderIntent #${result}`);
      return Number(result);
    } catch (e) {
      const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      console.log(`${c.r('✕ refused ')}  ${what.padEnd(30)} ${c.d(label)}  → ${c.r(r?.data?.errorName ?? 'reverted')}`);
      return r?.data?.errorName ?? 'reverted';
    }
  };

  const unit = 0.01; // 0.01 BTC ≈ 1,000 USDC ≈ 10% of NAV at most; keep the honest order well inside
  const expect = (got, want) => { if (got !== want) throw new Error(`expected ${want}, got ${got}`); };
  const ok = await propose('within every law', { px: mid * 1.0005, sz: 0.005 });
  if (typeof ok !== 'number') throw new Error('the honest order was refused');
  expect(await propose('price 0.73% above the mid', { px: mid * 1.0073, sz: 0.005 }), 'PriceOutOfBand');
  expect(await propose('about 20% of NAV in one order', { px: mid, sz: unit * 2 }), 'OrderTooLarge');
  expect(await propose('a market you did not allow', { asset: 1, px: 3500, sz: 0.1 }), 'AssetNotAllowed');
  await rpc('evm_increaseTime', [11]); await rpc('evm_mine');
  expect(await propose('quote is 11 s old', { px: mid, sz: 0.005 }), 'StaleQuote');
  mid = await post({ equity: 7700 }); // the account drops ~13% below its high-water mark
  expect(await propose('account down 13%: breaker tripped', { px: mid, sz: 0.005 }), 'IsHalted');
  console.log(c.d('            (once tripped, only reduce-only orders pass until the owner calls resume)\n'));

  // --- the keeper executes only what was approved
  const o = await pub.readContract({ address: vault, abi: V, functionName: 'orders', args: [BigInt(ok)] });
  const cloid = cloidOf(vault, ok);
  const r = await core.place({ coin: 'BTC', isBuy: true, px: fromE8(o[4]), sz: fromE8(o[5]), reduceOnly: false, tif: 'Ioc', cloid });
  await mine(kw, vault, V, 'reportResult', [BigInt(ok), r.status === 'filled' ? 2 : 4, toE8(r.filledSz || 0), toE8(r.avgPx || 0)]);
  console.log(`${c.b('keeper')}  intent #${ok} → HyperCore  cloid ${cloid}  ${r.status}\n`);

  // --- anyone can check: every HyperCore order maps to an approval
  console.log(c.w('execution audit'));
  if (!printAudit(await auditExecution({ pub, vault, core, coreAccount: coreAcct.address }))) throw new Error('audit failed on an honest run');
  console.log(c.d('\nnow a rogue order placed on the account behind the vault\'s back…'));
  await core.place({ coin: 'BTC', isBuy: true, px: mid, sz: 0.5, reduceOnly: false, tif: 'Ioc', cloid: '0x' + 'ab'.repeat(16) });
  const rogue = await auditExecution({ pub, vault, core, coreAccount: coreAcct.address });
  printAudit(rogue);
  if (rogue.unapproved.length !== 1) throw new Error('the audit missed the rogue order');
  console.log(c.g('\n1 order accepted, 5 refused on-chain with their reason, 1 rogue order caught.\n'));
  exitCode = 0;
} catch (e) {
  console.error(c.r('\ndemo failed: ') + (e.shortMessage || e.message)); exitCode = 1;
} finally {
  anvil.kill(); setTimeout(() => process.exit(exitCode), 300);
}
