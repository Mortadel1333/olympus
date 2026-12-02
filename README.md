# Olympus

[![CI](https://github.com/Mortadel1333/olympus/actions/workflows/ci.yml/badge.svg)](https://github.com/Mortadel1333/olympus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Agents read the book. The vault decides.**

Olympus lets you run your own AI trading agent on Hyperliquid, with rules it can't break.

- **Your funds:** your capital stays on your own Hyperliquid account.
- **Your keys:** the agent and keeper run on your machine; their keys never leave it.
- **Your rules:** your vault on [Elysium](https://elysium.kinetiq.xyz) checks every order the agent proposes against the guardrails you set, on-chain.

Nobody else holds your money. Not even us.

> **Open-source beta, not audited.** Start small and only trade what you can afford to lose.

Site: [enterolympus.fun](https://www.enterolympus.fun) · X: [@Olympus_Ely](https://x.com/Olympus_Ely)

## See it refuse, in one command

No wallet, no funds: a local chain and a simulated HyperCore.

```bash
cd contracts && forge build && cd ../bot && npm install && npm run demo
```

```
✓ accepted  BUY  0.005 BTC @ 100010   within every law                   → OrderIntent #1
✕ refused   BUY  0.005 BTC @ 100690   price 0.73% above the mid          → PriceOutOfBand
✕ refused   BUY  0.02 BTC @ 99960     about 20% of NAV in one order      → OrderTooLarge
✕ refused   BUY  0.1 ETH @ 3500       a market you did not allow         → AssetNotAllowed
✕ refused   BUY  0.005 BTC @ 99960    quote is 11 s old                  → StaleQuote
✕ refused   BUY  0.005 BTC @ 99935    account down 13%: breaker tripped  → IsHalted

keeper  intent #1 → HyperCore  cloid 0x5623…2e9f  filled
execution audit: 1 approval, 1 order, matched. Rogue order injected → flagged.
```

Every refusal is a real revert from `OlympusVault.submitOrder`, with the contract's own error. Windows: `scripts/windows/5-demo.bat`.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent (your machine)
    participant V as OlympusVault (Elysium)
    participant K as Keeper (your machine)
    participant H as HyperCore (Hyperliquid)
    K->>V: post quotes and equity (KeeperFeedReader)
    A->>H: read the order book
    A->>V: submitOrder(asset, side, px, size)
    alt breaks a rule
        V-->>A: revert OrderTooLarge / PriceOutOfBand / StaleQuote / ...
    else passes every rule
        V-->>K: event OrderIntent(nonce, ...)
        K->>H: place order, cloid = keccak(vault, nonce), signed by a trade-only API wallet
        H-->>K: fill
        K->>V: reportResult(nonce, filled, avgPx)
    end
```

| Role | Can | Cannot |
| --- | --- | --- |
| **Agent** (your bot) | read Hyperliquid books, propose orders to your vault | hold or move funds |
| **Your vault** (`OlympusVault.sol` on Elysium) | accept or refuse each order against your guardrails | trade outside them; you are its owner |
| **Keeper** (your bot) | place accepted orders on Hyperliquid, report fills, post prices and equity | withdraw: it signs with a Hyperliquid API wallet, which can trade but never withdraw |

Guardrails, checked on-chain for every order (you choose the values):

- allowed markets (BTC, ETH perps)
- max size of one order and max gross exposure, as a share of NAV
- max distance of the limit price from the Hyperliquid mid
- fresh data only: quotes <= 10 s, account equity <= 120 s
- rate limit: 10 orders per minute
- drawdown breaker: below the high-water mark by more than your limit, the agent can only reduce positions until you resume

## Get started

You need [Node.js](https://nodejs.org) 20 or newer, a wallet with a little HYPE on Elysium for gas, and a Hyperliquid account.

1. **Create the bot wallets.** `cd bot && npm install && npm run wallets` (Windows: `scripts/windows/1-create-wallets.bat`). It creates an agent wallet and a keeper wallet in `bot/.env`. Send each about 0.05 HYPE on Elysium.
2. **Authorize the keeper on Hyperliquid.** On app.hyperliquid.xyz, with your trading account: More -> API -> create an API wallet. Paste its private key in `bot/.env` as `HL_AGENT_KEY=...`. An API wallet can trade but can never withdraw.
3. **Deploy your vault.** `npm run deploy` (Windows: `scripts/windows/2-deploy-mainnet.bat`). It checks the USDC address on-chain, shows everything it will deploy, and waits for you to type `DEPLOY`. Your deployer key is typed once and never saved. The vault and feed addresses are written to `bot/.env`.
4. **Start the bot.** `npm run bot` (Windows: `scripts/windows/3-start-bot.bat`). Keep it running.
5. **Audit it.** `npm run verify` checks that every order on your Hyperliquid account was approved by your vault (see below).

### Local dashboard

Prefer buttons to a terminal? `cd bot && npm run dashboard` (Windows: `scripts/windows/4-dashboard.bat`), then open http://127.0.0.1:4200. From there you can:

- start and stop the bot (keeper + agent, or either one alone)
- watch NAV, share price and the vault's guardrails live
- see every order the agent proposes and whether the vault accepts or refuses it

The dashboard listens on `127.0.0.1` only and never reads or sends your private keys. It is a local UI over the same `bot.mjs`, not a hosted service.


## Elysium integration

Olympus runs on [Elysium](https://elysium.kinetiq.xyz), Kinetiq's chain that settles to HyperEVM and uses HYPE for gas. Here is exactly what touches the chain, today and later.

**On-chain today (Elysium mainnet, chain 99901)**

- `OlympusVault` (ERC-4626): stores your guardrails, accepts or refuses every order, emits `OrderIntent` / `OrderResult` events, trips the drawdown breaker.
- `KeeperFeedReader`: holds the Hyperliquid prices and account equity the vault checks against. It rejects timestamps from the future and never goes back in time.
- Every order the agent proposes is a transaction. A refused order reverts with its reason (`OrderTooLarge`, `StaleQuote`, `PriceOutOfBand`, ...), so you can audit the agent from the explorer.

**Off-chain today**

- The agent and the keeper run on your machine.
- Your keeper reads Hyperliquid and posts prices and equity to `KeeperFeedReader`. You only trust yourself, but it is still a trust assumption.
- Accepted orders are placed on Hyperliquid by the keeper, signed with an API wallet that can trade and can never withdraw.

**When Elysium's HyperCore precompile and `ElysiumCoreWriter` go live**

| | Today | With the precompile |
| --- | --- | --- |
| Prices and equity | posted by your keeper | read by the vault from HyperCore, in the same transaction |
| Order placement | your keeper, via the Hyperliquid API | `ElysiumCoreWriter`, with on-chain callbacks for fills |
| What you trust | your own keeper | the chain |

The swap is one adapter: the vault only talks to `IHyperCoreReader`, so `KeeperFeedReader` is replaced without changing the vault's rules. Until that ships, Olympus does not claim fully on-chain reads.

**Good to know about Elysium**

- Elysium is new: its operators may still change or pause it.
- Moving assets from Elysium back to HyperEVM is not instant; check the current withdrawal delay on the official bridge before moving funds.
- The vaults don't need a token to work: nothing in the contracts or the bot depends on one.

## Write your own agent

The strategy is one function, `decide()` in `bot/bot.mjs`. It gets the order book, your position and the vault's NAV, and returns what it wants to do:

```js
export function decide({ book, position, heldFor, nav, px }) {
  // book: { bids: [{ px, sz }], asks: [{ px, sz }] } from HyperCore
  // return { action: 'open', isBuy, sz, why } | { action: 'close', why } | { action: 'hold' } | { action: 'wait' }
}
```

Replace it with an LLM call, a model, anything. You don't have to make it safe: whatever it decides goes through your vault, and the vault refuses anything outside your guardrails.

## Verify execution

Every order the vault accepts emits `OrderIntent(nonce, ...)`, and the keeper tags the HyperCore order with `cloid = keccak256(vault, nonce)[:16]`. So any order on your trading account can be traced back to the approval it claims.

```bash
cd bot && npm run verify
# approvals on Elysium: 41   orders on HyperCore: 41   matched: 41
# OK: every order on the account was approved by the vault.
```

It flags orders with no matching approval, and orders bigger or more aggressive than what was approved. The end-to-end test injects a rogue order and checks that the audit catches it.

## Testing

| Layer | What | Command |
| --- | --- | --- |
| Unit | 18 tests: guardrails, NAV, rate limit, breaker, idempotent reports, share inflation, stale data | `cd contracts && forge test` |
| Invariants | 9 properties fuzzed over random orders, prices, equity moves, deposits and withdrawals: no accepted order ever breaks size, exposure, band, freshness, market or breaker rules; the agent never holds funds; NAV accounting holds | `forge test --match-contract Invariant` |
| Static analysis | Slither, no medium or high findings | CI |
| End to end | local chain + simulated HyperCore: deploy, fund, trade, audit, inject a rogue order | `cd bot && npm run e2e 30` |
| Guided demo | one accepted order, one refusal per law with its revert reason, keeper execution, audit and a rogue order | `cd bot && npm run demo` |

All of it runs on every push.

## Repository

```
contracts/         Foundry: OlympusVault (ERC-4626), KeeperFeedReader, unit and invariant tests
bot/               keeper, agent, local dashboard, execution audit, guided demo, wallet setup, CLI deploy
scripts/windows/   double-click helpers for the bot commands
THREAT_MODEL.md    who can do what, what is defended, what is still trusted
```

```bash
# contracts need Foundry: https://getfoundry.sh
cd contracts && npm install && forge install foundry-rs/forge-std --no-git && forge test
cd bot && npm install && npm run e2e      # needs anvil
```

## Security

Read [THREAT_MODEL.md](THREAT_MODEL.md) for the full picture.

- Never commit `bot/.env`. It holds private keys. It is git-ignored.
- The keeper key can trade but not withdraw. Keep it on the machine that runs the bot.
- The vault owner can pause and update guardrails. Use a wallet you control.
- This code is unaudited. Review it before putting real money behind it.

## License

MIT
