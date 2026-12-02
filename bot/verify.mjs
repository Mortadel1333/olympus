// Execution audit: proves that every order on the HyperCore trading account was approved by the vault.
//
// Each order the vault accepts emits OrderIntent(nonce, ...). The keeper places it on HyperCore with
// cloid = keccak256(vault, nonce)[:16 bytes]. So for any order HyperCore shows on the account we can find
// the on-chain approval it claims, and check that the order HyperCore saw is no bigger and no more
// aggressive than what the vault approved. Anything without a matching intent is flagged.
//
//   node verify.mjs            (uses VAULT, CORE_ACCOUNT, ELYSIUM_RPC, HL_MAINNET from bot/.env)
import './env.mjs';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http, keccak256, encodePacked } from 'viem';
import { MARKETS, fromE8, realCore } from './core.mjs';

const VAULT_ABI = JSON.parse(fs.readFileSync(new URL('./abi-OlympusVault.json', import.meta.url)));
const PX_TOLERANCE = 1e-4; // HyperCore rounds prices to 5 significant figures

export const cloidOf = (vault, nonce) => keccak256(encodePacked(['address', 'uint256'], [vault, BigInt(nonce)])).slice(0, 34).toLowerCase();

/**
 * @returns {{ intents: number, orders: number, matched: number, unapproved: object[], mismatched: object[] }}
 */
export async function auditExecution({ pub, vault, core, coreAccount, fromBlock = 0n, since = 0 }) {
  const evs = await pub.getContractEvents({ address: vault, abi: VAULT_ABI, eventName: 'OrderIntent', fromBlock, toBlock: 'latest' });
  const intents = new Map();
  for (const e of evs) {
    const m = MARKETS[e.args.asset];
    intents.set(cloidOf(vault, e.args.nonce), { nonce: Number(e.args.nonce), coin: m?.coin, isBuy: e.args.isBuy, px: fromE8(e.args.limitPx), sz: fromE8(e.args.sz) });
  }
  const orders = (await core.history(coreAccount)).filter((o) => o.time >= since);
  const unapproved = [], mismatched = [];
  let matched = 0;
  for (const o of orders) {
    const i = o.cloid ? intents.get(o.cloid.toLowerCase()) : null;
    if (!i) { unapproved.push(o); continue; }
    const problems = [];
    if (i.coin !== o.coin) problems.push(`market ${o.coin} != approved ${i.coin}`);
    if (i.isBuy !== o.isBuy) problems.push('side differs from approval');
    if (o.sz > i.sz * (1 + 1e-9)) problems.push(`size ${o.sz} > approved ${i.sz}`);
    if (i.isBuy ? o.px > i.px * (1 + PX_TOLERANCE) : o.px < i.px * (1 - PX_TOLERANCE)) problems.push(`price ${o.px} worse than approved ${i.px}`);
    if (problems.length) mismatched.push({ nonce: i.nonce, ...o, problems }); else matched++;
  }
  return { intents: intents.size, orders: orders.length, matched, unapproved, mismatched };
}

export function printAudit(r) {
  console.log(`approvals on Elysium: ${r.intents}   orders on HyperCore: ${r.orders}   matched: ${r.matched}`);
  for (const o of r.unapproved) console.log(`  UNAPPROVED  ${o.isBuy ? 'BUY ' : 'SELL'} ${o.sz} ${o.coin} @ ${o.px}  cloid ${o.cloid || '(none)'}`);
  for (const o of r.mismatched) console.log(`  MISMATCH    #${o.nonce}: ${o.problems.join('; ')}`);
  const ok = !r.unapproved.length && !r.mismatched.length;
  console.log(ok ? 'OK: every order on the account was approved by the vault.' : 'FAIL: the account traded outside the vault.');
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (!env.VAULT || !env.CORE_ACCOUNT) { console.log('Set VAULT and CORE_ACCOUNT in bot/.env first.'); process.exit(1); }
  const pub = createPublicClient({ transport: http(env.ELYSIUM_RPC) });
  const core = realCore({ testnet: env.HL_MAINNET !== '1' });
  const r = await auditExecution({ pub, vault: env.VAULT, core, coreAccount: env.CORE_ACCOUNT, since: Number(env.AUDIT_SINCE || 0) });
  process.exit(printAudit(r) ? 0 : 1);
}
