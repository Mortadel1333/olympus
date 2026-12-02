# Contributing

Thanks for helping. Keep changes small, tested and easy to review.

## Setup

Requirements:

- Node.js 20 or newer
- [Foundry](https://getfoundry.sh) (`forge`, `anvil`)
- git

```bash
# contracts
cd contracts
npm install
forge install foundry-rs/forge-std --no-git
forge test

# bot
cd ../bot
npm install
npm run e2e 10        # needs anvil, runs against a local simulated Hyperliquid
```

## What to work on

- Guardrail logic and tests in `contracts/`.
- Order construction, reconciliation and key handling in `bot/`.
- The execution audit in `bot/verify.mjs`.
- The agent strategy lives in `decide()` in `bot/bot.mjs`. It is meant to be
  replaced; changes there are welcome but say what the strategy assumes.

Open an issue before a large change so we can agree on the approach.

## Pull requests

- One topic per pull request.
- `forge test` (unit + invariants) and `npm run e2e 10` must pass, and Slither must stay clean.
- `node dashboard.mjs --check` must pass if you touched `bot/dashboard.mjs` or `bot/ui/`.
- Add or update tests for behaviour you change.
- Do not commit `bot/.env`, keys, `contracts/out/`, `contracts/cache/` or `node_modules/`.
- Keep the README accurate if you change setup or behaviour.
- English only in code, comments, docs and commit messages.

## Style

- Solidity: `forge fmt`.
- JavaScript: 2 spaces, ES modules, no build step.
- Comments explain why, not what.

## Security

Do not report vulnerabilities in a public issue. See `SECURITY.md`.
