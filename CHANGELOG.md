# Changelog

## Unreleased

- `npm run demo`: a guided run on a local chain. One order is accepted, then one order per law is refused on-chain with the contract's own error (`PriceOutOfBand`, `OrderTooLarge`, `AssetNotAllowed`, `StaleQuote`, `IsHalted`). The keeper executes the accepted order, and the execution audit matches it and catches a rogue order. Runs in CI.
- README: links to the site and X, and a one-command demo section.

## 0.1.0

- `OlympusVault` (ERC-4626) with on-chain guardrails: allowed markets, order size, gross exposure, price band around the HyperCore mid, quote and account freshness, rate limit, drawdown breaker, deposit cap.
- Intent model: the vault emits `OrderIntent`, the keeper places it on HyperCore with `cloid = keccak256(vault, nonce)`.
- `KeeperFeedReader` behind `IHyperCoreReader`, to be swapped for Elysium's HyperCore precompile.
- Keeper, agent (`decide()`), local dashboard, CLI deploy, execution audit (`npm run verify`).
- 18 unit tests, 9 fuzzed invariants, Slither in CI, threat model.
