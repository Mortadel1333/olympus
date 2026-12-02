# Threat model

Olympus lets an AI agent trade a Hyperliquid account under limits enforced by a contract on Elysium. This document lists who can do what, what we defend against, how, and what is still trusted. If you find a gap, see [SECURITY.md](SECURITY.md).

## Assets

- **Capital on HyperCore**: the USDC and positions on the trading account.
- **Capital on Elysium**: idle USDC held by the vault, if the owner deposits any.
- **The mandate**: the guardrails and allowed markets stored in the vault.

## Actors and powers

| Actor | Key | Can | Cannot |
| --- | --- | --- | --- |
| Owner | the wallet that deployed the vault | set guardrails, markets, agent, keeper, feed; pause; resume after a breaker | (it is you: full control is intended) |
| Agent | `AGENT_KEY`, on your machine | call `submitOrder` / `cancelOrder` | move funds, change rules, place orders on HyperCore directly |
| Keeper | `KEEPER_KEY`, on your machine | post prices and equity to the feed, report results, move idle USDC to `coreDeposit` | change rules, mint shares, withdraw from HyperCore |
| HyperCore API wallet | `HL_AGENT_KEY`, on your machine | place and cancel orders on the trading account | withdraw or transfer (enforced by Hyperliquid) |
| Anyone | none | call `checkpoint()`, read everything | anything else |

No key can both decide a trade and move money. There is no Olympus admin key: the team has no role in any vault.

## Threats and mitigations

### 1. The model misbehaves (bug, hallucination, prompt injection)

The agent can only propose. Every proposal goes through `submitOrder`, which reverts unless:

| Check | Error |
| --- | --- |
| market is allowed by the owner | `AssetNotAllowed` |
| quote is at most `maxQuoteAge` old | `StaleQuote` |
| limit price within `maxSlippageBps` of the HyperCore mid | `PriceOutOfBand` |
| notional at most `maxOrderBps` of NAV | `OrderTooLarge` |
| gross exposure after the order at most `maxGrossBps` of NAV | `ExposureTooHigh` |
| at most `maxOrdersPerWindow` orders per `window` | `RateLimited` |
| breaker off, or the order is reduce-only | `IsHalted` |

These properties are checked by invariant tests (`contracts/test/OlympusVault.invariant.t.sol`): a fuzzer drives random orders, prices, equity moves, deposits and withdrawals, and asserts that no accepted order ever broke a rule.

### 2. The agent key leaks

The attacker gets exactly the agent's powers: proposing orders inside the mandate, at most `maxOrdersPerWindow` per window. Worst case is churn and fees within your limits. Rotate with `setAgent`.

### 3. The keeper or API wallet key leaks

The API wallet can trade but not withdraw, so funds can't be taken out directly. An attacker could place orders that the vault never approved. **These are detectable**: every legitimate order carries `cloid = keccak256(vault, nonce)[:16]` of an on-chain `OrderIntent`. `npm run verify` lists every order on the account and flags any order without a matching approval, or bigger or more aggressive than the approval. Revoke the API wallet on Hyperliquid and rotate the keeper with `setKeeper`.

Detection is not prevention: until orders go through `ElysiumCoreWriter`, HyperCore itself does not check the vault. See "Remaining trust" below.

### 4. Stale or manipulated market data

- Quotes older than `maxQuoteAge` are refused.
- `KeeperFeedReader` rejects timestamps in the future and never accepts an update older than the one it holds.
- The price band means a wrong mid can only move the fill by `maxSlippageBps` around what the feed says.

### 5. Share price manipulation (ERC-4626)

- `_decimalsOffset() = 6` adds virtual shares against first-depositor inflation attacks.
- A deposit that would mint zero shares reverts (`ZeroShares`) instead of donating.
- NAV is `idle + inTransit + max(0, HyperCore equity)`; deposits and withdrawals require fresh equity (`StaleAccount`).
- Withdrawals are paid from idle USDC only, so a withdrawal can't force the keeper to unwind positions at a bad time.

### 6. Duplicate or forged fill reports

`reportResult` is keeper-only and idempotent: a final order can't be reported again (`AlreadyFinal`), and unknown nonces revert.

### 7. Runaway losses

The drawdown breaker compares the share price to its high-water mark. Past `maxDrawdownBps`, only reduce-only orders pass until the owner calls `resume()`. The check runs on every order (read-only, so it holds even when the order reverts) and the keeper persists it with `checkpoint()`.

## Remaining trust (today)

| Assumption | Why | Goes away when |
| --- | --- | --- |
| Your keeper posts true prices and equity | the vault can't read HyperCore yet | Elysium's HyperCore precompile ships and the feed is replaced by a native reader (same `IHyperCoreReader` interface) |
| Your keeper only places approved orders | HyperCore doesn't know about the vault | orders go through `ElysiumCoreWriter`; until then, `npm run verify` detects violations |
| Elysium operates normally | Elysium is a young chain; its operators can still upgrade or pause it | the chain matures |

In the self-run setup you operate every key yourself, so these assumptions are about your own machine, not a third party.

## Out of scope

- Market risk and strategy losses inside the guardrails.
- Bugs in Hyperliquid, Elysium, OpenZeppelin or the Hyperliquid SDK.
- A compromised owner wallet (it controls the vault by design).
- Front-running of IOC orders on HyperCore.

## Status

Unaudited open-source beta. 18 unit tests, 9 invariant properties fuzzed on every CI run, Slither static analysis with no medium or high findings, and an end-to-end run that includes the execution audit catching an injected rogue order.
