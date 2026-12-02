# Security

Olympus moves real money on Hyperliquid. Treat every report seriously, including
reports about the bot and the contracts. See [THREAT_MODEL.md](THREAT_MODEL.md) for what is defended and what is still trusted.

## Reporting a vulnerability

Do **not** open a public issue for a security problem.

Use GitHub's private reporting instead:
https://github.com/Mortadel1333/olympus/security/advisories/new

Include:

- what you found and where (file, contract, endpoint)
- how to reproduce it (a failing test or a small script is ideal)
- the impact you think it has
- any suggested fix

You will get an acknowledgement as soon as possible. Please give us time to ship
a fix before publishing details.

## Scope

In scope:

- `contracts/` — `OlympusVault`, `KeeperFeedReader`, deployment script
- `bot/` — keeper, agent, key handling, order construction
- `bot/verify.mjs` — the execution audit

Out of scope:

- unavoidable Hyperliquid or Elysium protocol risk
- unaudited beta behaviour that is already documented in the README
- denial of service against your own machine
- leaked keys that were committed to your own fork

## Handling keys

- `bot/.env` holds private keys. It is git-ignored. Never paste its contents in an issue.
- The keeper key is a Hyperliquid API wallet: it can trade but cannot withdraw.
- If a key leaks, revoke the API wallet on Hyperliquid and create a new one.
  Move funds out of the vault if the vault owner key is exposed.

## No bounty

There is no paid bug bounty. Credit will be given in the advisory if you want it.
