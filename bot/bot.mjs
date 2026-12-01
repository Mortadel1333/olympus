// Olympus bot: the keeper and the agent.
//
//   node bot.mjs keeper   posts HyperCore quotes and equity to the feed, executes order intents on HyperCore,
//                         reports results, keeps the drawdown breaker up to date
//   node bot.mjs agent    reads HyperCore books, decides, and proposes orders to the vault (which may refuse)
//   node bot.mjs both     runs both in one process
//
// Env: ELYSIUM_RPC, VAULT, FEED, CORE_ACCOUNT, KEEPER_KEY (Elysium), AGENT_KEY (Elysium),
//      HL_AGENT_KEY (HyperCore API agent approved by CORE_ACCOUNT: can trade, cannot withdraw),
//      MOCK_CORE=1 to simulate HyperCore, HL_MAINNET=1 to use Hyperliquid mainnet (default testnet).
import './env.mjs';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicClient, createWalletClient, http, defineChain, keccak256, encodePacked, BaseError, ContractFunctionRevertedError } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { MARKETS, realCore, mockCore, toE8, fromE8 } from './core.mjs';

const VAULT_ABI = JSON.parse(fs.readFileSync(new URL('./abi-OlympusVault.json', import.meta.url)));
const FEED_ABI = JSON.parse(fs.readFileSync(new URL('./abi-KeeperFeedReader.json', import.meta.url)));
const env = process.env;
const log = (who, ...a) => console.log(new Date().toISOString().slice(11, 23), who.padEnd(6), ...a);

// Machine-readable events for the local dashboard (dashboard.mjs). Off by default so the CLI stays clean.
const EVENTS = process.env.OLYMPUS_EVENTS === '1';
const emit = (type, data = {}) => {
  if (EVENTS) console.log('@@OLYMPUS@@' + JSON.stringify({ type, at: Date.now(), ...data }));
};

export const elysiumTestnet = defineChain({
  id: Number(env.CHAIN_ID || 99801), name: Number(env.CHAIN_ID || 99801) === 99901 ? 'Elysium' : 'Elysium Testnet',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [env.ELYSIUM_RPC || 'https://testnet-rpc.elysium.kinetiq.xyz'] } },
});

const TIF = ['Gtc', 'Ioc', 'Alo'];
const STATUS = { filled: 2, partial: 3, cancelled: 4, rejected: 5 };

function reason(e) {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r) return r.data?.errorName || r.shortMessage;
    return e.shortMessage;
  }
  return e.message;
}

export function makeCtx({ core } = {}) {
  const pub = createPublicClient({ chain: elysiumTestnet, transport: http(process.env.ELYSIUM_RPC) });
  return {
    pub,
    core: core || (env.MOCK_CORE === '1' ? mockCore() : realCore({ testnet: env.HL_MAINNET !== '1', agentKey: env.HL_AGENT_KEY })),
    vault: env.VAULT, feed: env.FEED, coreAccount: env.CORE_ACCOUNT,
  };
}

const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: elysiumTestnet, transport: http(process.env.ELYSIUM_RPC) });

// ------------------------------------------------------------------ keeper
export async function startKeeper(ctx, { key = env.KEEPER_KEY, every = Number(env.KEEPER_MS || 1000), once = false } = {}) {
  const w = wallet(key);
  const send = async (address, abi, functionName, args) => {
    const { request } = await ctx.pub.simulateContract({ account: w.account, address, abi, functionName, args });
    const hash = await w.writeContract(request);
    return ctx.pub.waitForTransactionReceipt({ hash });
  };
  let from = await ctx.pub.getBlockNumber();
  const done = new Set();
  let n = 0;

  async function cycle() {
    const block = await ctx.pub.getBlock();
    const now = Number(block.timestamp);
    // 1. HyperCore quotes and account -> feed (stand-in for Elysium's market-data precompile)
    const ids = Object.keys(MARKETS).map(Number);
    const books = await Promise.all(ids.map((id) => ctx.core.book(MARKETS[id].coin, 1)));
    const at = BigInt(Math.min(now, ...books.map((b) => b.time)));
    await send(ctx.feed, FEED_ABI, 'postQuotes', [ids, books.map((b) => toE8(b.bids[0].px)), books.map((b) => toE8(b.asks[0].px)), at]);
    const acct = await ctx.core.account(ctx.coreAccount);
    await send(ctx.feed, FEED_ABI, 'postAccount', [ctx.coreAccount, BigInt(Math.round(acct.equity * 1e6)), BigInt(Math.round(acct.gross * 1e6)), BigInt(Math.min(now, acct.time))]);
    // 2. order intents -> HyperCore
    const to = await ctx.pub.getBlockNumber();
    if (to >= from) {
      const evs = await ctx.pub.getContractEvents({ address: ctx.vault, abi: VAULT_ABI, fromBlock: from, toBlock: to });
      from = to + 1n;
      for (const ev of evs) {
        const id = ev.args.nonce;
        if (ev.eventName === 'OrderIntent' && !done.has(id)) {
          done.add(id);
          const m = MARKETS[ev.args.asset];
          const cloid = keccak256(encodePacked(['address', 'uint256'], [ctx.vault, id])).slice(0, 34);
          const sz = fromE8(ev.args.sz);
          const px = fromE8(ev.args.limitPx);
          const r = await ctx.core.place({ coin: m.coin, isBuy: ev.args.isBuy, px, sz, reduceOnly: ev.args.reduceOnly, tif: TIF[ev.args.tif], cloid });
          log('keeper', `#${id} ${ev.args.isBuy ? 'BUY ' : 'SELL'} ${sz} ${m.coin} @ ${px.toFixed(2)} -> ${r.status}${r.error ? ' (' + r.error + ')' : ''}`);
          emit('order', { id: Number(id), side: ev.args.isBuy ? 'BUY' : 'SELL', coin: m.coin, sz, px, status: r.status, error: r.error || null, filled: r.filledSz || 0, avgPx: r.avgPx || 0 });
          if (r.status !== 'resting') await send(ctx.vault, VAULT_ABI, 'reportResult', [id, STATUS[r.status], toE8(r.filledSz), toE8(r.avgPx)]);
        }
        if (ev.eventName === 'CancelIntent') {
          const m = MARKETS[ev.args.asset];
          const cloid = keccak256(encodePacked(['address', 'uint256'], [ctx.vault, id])).slice(0, 34);
          await ctx.core.cancel({ coin: m.coin, cloid });
          await send(ctx.vault, VAULT_ABI, 'reportResult', [id, STATUS.cancelled, 0n, 0n]);
          emit('cancelled', { id: Number(id), coin: m.coin });
        }
      }
    }
    // 3. breaker
    if (++n % 5 === 0) await send(ctx.vault, VAULT_ABI, 'checkpoint', []);
  }

  const loop = async () => {
    try { await cycle(); } catch (e) { log('keeper', 'error:', reason(e)); emit('error', { role: 'keeper', message: reason(e) }); }
    if (!once) setTimeout(loop, every);
  };
  log('keeper', `running on ${ctx.core.name}, every ${every} ms`);
  emit('ready', { role: 'keeper', core: ctx.core.name, every });
  await loop();
}

// ------------------------------------------------------------------ agent
// Strategy: order-book imbalance on the top levels, small size, short holding time, always flattens.
// Replace decide() with an LLM or any model: the vault's guardrails stay the same.
export function decide({ book, position, heldFor, nav, px }) {
  const top = (side) => side.slice(0, 5).reduce((a, l) => a + l.sz, 0);
  const b = top(book.bids), a = top(book.asks);
  const imb = (b - a) / (b + a);
  if (position !== 0) {
    const against = (position > 0 && imb < -0.2) || (position < 0 && imb > 0.2);
    if (against || heldFor > 45) return { action: 'close', why: against ? `imbalance flipped (${imb.toFixed(2)})` : 'max hold time' };
    return { action: 'hold' };
  }
  if (Math.abs(imb) > 0.35) {
    const usd = nav * 0.05;
    return { action: 'open', isBuy: imb > 0, sz: usd / px, why: `imbalance ${imb.toFixed(2)}` };
  }
  return { action: 'wait' };
}

export async function startAgent(ctx, { key = env.AGENT_KEY, every = Number(env.AGENT_MS || 2000), once = false } = {}) {
  const w = wallet(key);
  const opened = {};
  async function cycle() {
    const nav = Number(await ctx.pub.readContract({ address: ctx.vault, abi: VAULT_ABI, functionName: 'totalAssets' })) / 1e6;
    emit('nav', { nav });
    const acct = await ctx.core.account(ctx.coreAccount);
    for (const [id, m] of Object.entries(MARKETS)) {
      const book = await ctx.core.book(m.coin, 10);
      const position = acct.positions[m.coin] || 0;
      const px = (book.bids[0].px + book.asks[0].px) / 2;
      const d = decide({ book, position, heldFor: opened[m.coin] ? (Date.now() - opened[m.coin]) / 1000 : 0, nav, px });
      if (d.action !== 'open' && d.action !== 'close') continue;
      const isBuy = d.action === 'open' ? d.isBuy : position < 0;
      const sz = d.action === 'open' ? Number(d.sz.toFixed(m.szDecimals)) : Math.abs(position);
      if (sz <= 0) continue;
      const limit = isBuy ? book.asks[0].px * 1.0005 : book.bids[0].px * 0.9995; // marketable IOC
      try {
        const { request } = await ctx.pub.simulateContract({ account: w.account, address: ctx.vault, abi: VAULT_ABI, functionName: 'submitOrder',
          args: [Number(id), isBuy, toE8(limit), toE8(sz), d.action === 'close', 1] });
        await ctx.pub.waitForTransactionReceipt({ hash: await w.writeContract(request) });
        log('agent', `${d.action} ${isBuy ? 'BUY' : 'SELL'} ${sz} ${m.coin}: ${d.why}`);
        emit('proposed', { action: d.action, side: isBuy ? 'BUY' : 'SELL', coin: m.coin, sz, why: d.why });
        opened[m.coin] = d.action === 'open' ? Date.now() : 0;
      } catch (e) {
        log('agent', `refused by the vault: ${reason(e)} (${d.action} ${m.coin})`);
        emit('refused', { action: d.action, coin: m.coin, reason: reason(e) });
      }
    }
  }
  const loop = async () => {
    try { await cycle(); } catch (e) { log('agent', 'error:', reason(e)); emit('error', { role: 'agent', message: reason(e) }); }
    if (!once) setTimeout(loop, every);
  };
  log('agent', `running, every ${every} ms`);
  emit('ready', { role: 'agent', every });
  await loop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (env.HL_MAINNET === '1') log('bot', 'MAINNET: Elysium', env.CHAIN_ID, '+ Hyperliquid mainnet, vault', env.VAULT);
  const mode = process.argv[2] || 'both';
  const ctx = makeCtx();
  if (mode === 'keeper' || mode === 'both') startKeeper(ctx);
  if (mode === 'agent' || mode === 'both') startAgent(ctx);
}
