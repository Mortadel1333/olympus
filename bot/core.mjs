// HyperCore access for the keeper and the agent.
// realCore talks to Hyperliquid (testnet by default) through @nktkas/hyperliquid.
// mockCore simulates books, fills and an account, for local runs and tests.
import { HttpTransport, InfoClient, ExchangeClient } from '@nktkas/hyperliquid';
import { privateKeyToAccount } from 'viem/accounts';

// Vault asset ids are labels; each maps to a HyperCore coin.
export const MARKETS = { 0: { coin: 'BTC', szDecimals: 5 }, 1: { coin: 'ETH', szDecimals: 4 } };

export const toE8 = (x) => BigInt(Math.round(Number(x) * 1e8));
export const fromE8 = (x) => Number(x) / 1e8;

// HyperCore prices: at most 5 significant figures and at most (6 - szDecimals) decimals.
export function formatPx(px, szDecimals) {
  const maxDec = Math.max(0, 6 - szDecimals);
  let s = Number(px).toPrecision(5);
  let n = Number(s);
  return String(Number(n.toFixed(maxDec)));
}
export const formatSz = (sz, szDecimals) => String(Number(Number(sz).toFixed(szDecimals)));

export function realCore({ testnet = true, agentKey } = {}) {
  const transport = new HttpTransport({ isTestnet: testnet });
  const info = new InfoClient({ transport });
  const exchange = agentKey ? new ExchangeClient({ transport, wallet: privateKeyToAccount(agentKey) }) : null;
  let index = null;
  async function hlIndex(coin) {
    if (!index) { const meta = await info.meta(); index = Object.fromEntries(meta.universe.map((u, i) => [u.name, { i, szDecimals: u.szDecimals }])); }
    return index[coin];
  }
  return {
    name: testnet ? 'hyperliquid-testnet' : 'hyperliquid',
    async book(coin, depth = 10) {
      const b = await info.l2Book({ coin });
      const side = (l) => l.slice(0, depth).map((x) => ({ px: Number(x.px), sz: Number(x.sz) }));
      return { bids: side(b.levels[0]), asks: side(b.levels[1]), time: Math.floor(b.time / 1000) };
    },
    async account(user) {
      const s = await info.clearinghouseState({ user });
      const pos = Object.fromEntries(s.assetPositions.map((p) => [p.position.coin, Number(p.position.szi)]));
      return { equity: Number(s.marginSummary.accountValue), gross: Number(s.marginSummary.totalNtlPos), positions: pos, time: Math.floor(s.time / 1000) };
    },
    async place({ coin, isBuy, px, sz, reduceOnly, tif, cloid }) {
      const m = await hlIndex(coin);
      const r = await exchange.order({ orders: [{ a: m.i, b: isBuy, p: formatPx(px, m.szDecimals), s: formatSz(sz, m.szDecimals), r: reduceOnly, t: { limit: { tif } }, c: cloid }], grouping: 'na' });
      const st = r.response.data.statuses[0];
      if (st.filled) return { status: Number(st.filled.totalSz) >= sz * 0.999 ? 'filled' : 'partial', filledSz: Number(st.filled.totalSz), avgPx: Number(st.filled.avgPx) };
      if (st.resting) return { status: 'resting', filledSz: 0, avgPx: 0 };
      return { status: 'rejected', error: st.error || 'unknown', filledSz: 0, avgPx: 0 };
    },
    async cancel({ coin, cloid }) {
      const m = await hlIndex(coin);
      await exchange.cancelByCloid({ cancels: [{ asset: m.i, cloid }] });
    },
    // Every order HyperCore has seen on this account (most recent first), with its client order id.
    async history(user) {
      const h = await info.historicalOrders({ user });
      return h.map(({ order: o }) => ({ coin: o.coin, isBuy: o.side === 'B', px: Number(o.limitPx), sz: Number(o.origSz), cloid: o.cloid || null, time: Math.floor(o.timestamp / 1000) }));
    },
  };
}

// A small simulated HyperCore: random-walk mids, a few book levels, immediate IOC fills, one account.
export function mockCore({ equity = 10_000, seed = 7 } = {}) {
  let s = seed; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const mid = { BTC: 100_000, ETH: 3_500 };
  const pos = { BTC: 0, ETH: 0 };
  let cash = equity;
  const placed = [];
  const tick = () => { for (const c in mid) mid[c] *= 1 + (rnd() - 0.5) * 0.0008; };
  const levels = (c, dir) => Array.from({ length: 10 }, (_, i) => ({ px: mid[c] * (1 + dir * (0.00005 + i * 0.0001)), sz: +(rnd() * (c === 'BTC' ? 2 : 20)).toFixed(4) }));
  const eq = () => cash + Object.keys(pos).reduce((a, c) => a + pos[c] * mid[c], 0);
  return {
    name: 'mock-hypercore',
    deposit(usd) { cash += usd; },
    async book(coin) { tick(); return { bids: levels(coin, -1), asks: levels(coin, 1), time: Math.floor(Date.now() / 1000) }; },
    async account() {
      const gross = Object.keys(pos).reduce((a, c) => a + Math.abs(pos[c]) * mid[c], 0);
      return { equity: eq(), gross, positions: { ...pos }, time: Math.floor(Date.now() / 1000) };
    },
    async place({ coin, isBuy, px, sz, reduceOnly, cloid }) {
      placed.push({ coin, isBuy, px, sz, cloid: cloid || null, time: Math.floor(Date.now() / 1000) });
      const touch = isBuy ? mid[coin] * 1.00005 : mid[coin] * 0.99995;
      if (isBuy ? px < touch : px > touch) return { status: 'rejected', error: 'IOC not marketable', filledSz: 0, avgPx: 0 };
      let q = sz;
      if (reduceOnly) q = Math.min(sz, Math.abs(pos[coin])) * (pos[coin] !== 0 && (pos[coin] > 0) === !isBuy ? 1 : 0);
      if (q === 0) return { status: 'rejected', error: 'reduce only', filledSz: 0, avgPx: 0 };
      pos[coin] += isBuy ? q : -q; cash -= (isBuy ? q : -q) * touch; cash -= q * touch * 0.00035; // taker fee
      return { status: 'filled', filledSz: q, avgPx: touch };
    },
    async cancel() {},
    async history() { return [...placed].reverse(); },
  };
}
