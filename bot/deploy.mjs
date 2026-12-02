// Step 2: deploys Olympus on Elysium MAINNET from this computer.
// The deployer key is typed here, used once, and never saved.
import './env.mjs';
import { saveEnv } from './env.mjs';
import fs from 'node:fs';
import readline from 'node:readline';
import { createPublicClient, createWalletClient, http, defineChain, isAddress, getAddress, formatEther, formatUnits, parseUnits, erc20Abi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.ELYSIUM_RPC || 'https://rpc.elysium.kinetiq.xyz';
const EXPLORER = 'https://elysium.kinetiq.xyz/explorer';
const chain = defineChain({ id: 99901, name: 'Elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const art = (n) => JSON.parse(fs.readFileSync(new URL(`./artifact-${n}.json`, import.meta.url)));

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let muted = false;
rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); else if (s !== '\r\n' && s !== '\n') rl.output.write('*'); };
const lines = rl[Symbol.asyncIterator]();
async function ask(q, hidden = false) {
  process.stdout.write(q); muted = hidden;
  const { value } = await lines.next(); muted = false;
  if (hidden) process.stdout.write('\n');
  return (value || '').trim();
}
const stop = (m) => { console.log('\nSTOP: ' + m); rl.close(); process.exit(1); };

const id = await pub.getChainId().catch(() => 0);
if (id !== 99901) stop(`the RPC ${RPC} does not answer as Elysium mainnet (chain ${id}).`);
if (!process.env.AGENT_KEY || !process.env.KEEPER_KEY) stop('run 1-create-wallets first.');
const agent = privateKeyToAccount(process.env.AGENT_KEY).address, keeper = privateKeyToAccount(process.env.KEEPER_KEY).address;

console.log('\n=== Olympus: mainnet deployment on Elysium (chain 99901) ===\n');
let usdc = await ask('USDC address on Elysium (copy it from the official Elysium explorer or docs): ');
if (!isAddress(usdc)) stop('not an address.'); usdc = getAddress(usdc);
const [sym, name, dec] = await Promise.all([
  pub.readContract({ address: usdc, abi: erc20Abi, functionName: 'symbol' }),
  pub.readContract({ address: usdc, abi: erc20Abi, functionName: 'name' }),
  pub.readContract({ address: usdc, abi: erc20Abi, functionName: 'decimals' }),
]).catch(() => stop('no ERC-20 token at that address on Elysium.'));
console.log(`  token: ${name} (${sym}), ${dec} decimals`);
if (dec !== 6) stop('this token does not have 6 decimals, it is not USDC.');

let core = await ask('Vault trading wallet (a NEW wallet used only for the vault, same address on Elysium and Hyperliquid): ');
if (!isAddress(core)) stop('not an address.'); core = getAddress(core);
const capIn = (await ask('Deposit cap in USDC [none]: ')) || '';
const cap = capIn ? parseUnits(capIn, 6) : 0n;

const pk = await ask('Deployer private key (hidden, not saved): ', true);
const account = privateKeyToAccount(pk.startsWith('0x') ? pk : '0x' + pk);
const bal = await pub.getBalance({ address: account.address });
console.log(`  deployer ${account.address}, ${formatEther(bal)} HYPE`);
if (bal === 0n) stop('the deployer has no HYPE on Elysium for gas.');

console.log(`\nAbout to deploy:\n  owner    ${account.address}\n  agent    ${agent}\n  keeper   ${keeper}\n  vault trading wallet ${core}\n  USDC     ${usdc}\n  cap      ${capIn ? capIn + ' USDC' : 'none'}\n  markets  BTC, ETH perps\n`);
if ((await ask('Type DEPLOY to continue: ')) !== 'DEPLOY') stop('cancelled.');

const w = createWalletClient({ account, chain, transport: http(RPC) });
const deploy = async (n, args) => {
  const a = art(n);
  const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`  ${n}: ${r.contractAddress}`); return r.contractAddress;
};
const call = async (address, abi, functionName, args) => {
  const { request } = await pub.simulateContract({ account, address, abi, functionName, args });
  await pub.waitForTransactionReceipt({ hash: await w.writeContract(request) });
  console.log(`  ${functionName}(${args.join(', ')})`);
};
const rails = { maxOrderBps: 1000, maxGrossBps: 15000, maxSlippageBps: 30, maxDrawdownBps: 1000, maxQuoteAge: 10, maxAccountAge: 120, maxOrdersPerWindow: 10, window: 60 };
const feed = await deploy('KeeperFeedReader', [keeper]);
const vault = await deploy('OlympusVault', [usdc, 'Olympus BTC-ETH Vault', 'olyUSDC', feed, agent, keeper, core, core, rails]);
const V = art('OlympusVault').abi;
await call(vault, V, 'setAllowedAsset', [0, true]);
await call(vault, V, 'setAllowedAsset', [1, true]);
if (cap) await call(vault, V, 'setDepositCap', [cap]);

saveEnv({ VAULT: vault, FEED: feed, CORE_ACCOUNT: core, CHAIN_ID: 99901, ELYSIUM_RPC: RPC, HL_MAINNET: 1 });
console.log(`\nDone. Vault ${EXPLORER}/address/${vault}`);
console.log('Start the bot with npm run bot (Windows: scripts/windows/3-start-bot.bat).');
rl.close();
