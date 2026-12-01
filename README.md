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

## How it works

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

1. **Create the bot wallets.** Run `1-create-wallets.bat` (Windows) or `cd bot && npm install && npm run wallets`. It creates an agent wallet and a keeper wallet in `bot/.env`. Send each about 0.05 HYPE on Elysium.
2. **Authorize the keeper on Hyperliquid.** On app.hyperliquid.xyz, with your trading account: More -> API -> create an API wallet. Paste its private key in `bot/.env` as `HL_AGENT_KEY=...`. An API wallet can trade but can never withdraw.
3. **Create your vault.** Open the Olympus app -> *Create your vault*, connect your wallet, paste the agent and keeper addresses, pick your guardrails, deploy. Paste the block it gives you (`VAULT`, `FEED`, `CORE_ACCOUNT`) in `bot/.env`.
4. **Start the bot.** Run `3-start-bot.bat` or `npm run bot`. Keep it running.

### Local dashboard

Prefer buttons to a terminal? Run `4-dashboard.bat` (Windows) or `cd bot && npm run dashboard`, then open http://127.0.0.1:4200. From there you can:

- start and stop the bot (keeper + agent, or either one alone)
- watch NAV, share price and the vault's guardrails live
- see every order the agent proposes and whether the vault accepts or refuses it

The dashboard listens on `127.0.0.1` only and never reads or sends your private keys. It is a local UI over the same `bot.mjs`, not a hosted service.

Prefer the command line? `2-deploy-mainnet.bat` (or `cd bot && npm run deploy`) deploys a vault from the terminal (the deployer key is typed once and never saved).

## Trust model today

Elysium's HyperCore market-data precompile and `ElysiumCoreWriter` are not live yet. Until they are, your own keeper posts Hyperliquid prices and your account equity to your vault (`KeeperFeedReader`). Since you run the keeper, you only trust yourself.

When the precompile ships, `KeeperFeedReader` is replaced by an adapter that reads HyperCore directly (same `IHyperCoreReader` interface), and orders go through `ElysiumCoreWriter`.

## Repository

```
contracts/   Foundry: OlympusVault (ERC-4626), KeeperFeedReader, tests
bot/         keeper + agent (Node, viem, @nktkas/hyperliquid), local dashboard, wallet setup, CLI deploy
site/        landing page and app (static)
```

```bash
# contracts need Foundry: https://getfoundry.sh
cd contracts && npm install && forge install foundry-rs/forge-std --no-git && forge test
cd bot && npm install && npm run e2e      # local run against a simulated Hyperliquid (needs anvil)
```

The agent strategy lives in `decide()` in `bot/bot.mjs`. Swap it for your own model: the vault's guardrails apply whatever it decides.

## Deploy the site

`site/` is plain static files. To publish it with Vercel, run `site/publish-vercel.bat`, or point any static host at the folder. Set `site/config.json` to your chain and vault addresses once deployed.

## Security

- Never commit `bot/.env`. It holds private keys. It is git-ignored.
- The keeper key can trade but not withdraw. Keep it on the machine that runs the bot.
- The vault owner can pause and update guardrails. Use a wallet you control.
- This code is unaudited. Review it before putting real money behind it.

## License

MIT
