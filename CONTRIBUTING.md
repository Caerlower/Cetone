# Contributing to Cetone

Thanks for your interest in contributing. Cetone is a Cardano protocol project scaffolded with [`cardano-init`](https://github.com/input-output-hk/cardano-init) and composed with [ContractsLibrary](https://github.com/input-output-hk/contracts-library).

## Development setup

**Prerequisites**

- [Aiken](https://aiken-lang.org/) `v1.1.24`
- Node.js `>= 22`
- [`just`](https://github.com/casey/just)
- [`yaci-devkit`](https://devkit.yaci.xyz/) (for `just test` integration tests)
- A free [Blockfrost](https://blockfrost.io/) Preprod project ID

**Build & test**

```bash
just build
just test
just frontend   # loads VITE_* from .env.local (synced from off-chain/.env when needed)
```

## Repository layout

| Path | Role |
| --- | --- |
| `on-chain/` | Aiken validators + ContractsLibrary deps → `blueprint/plutus.json` |
| `off-chain/` | TypeScript / MeshJS SDK (`cetone-off-chain`) |
| `frontend/` | Vite + React wallet app + marketing site |
| `extension/` | Chrome MV3 CIP-30 Spending wallet |
| `devnet/` | Yaci DevKit integration harness |
| `spec/` | Protocol notes |
| `third_party/` | Vendored / attributed third-party material |

Components compose through the blueprint and published off-chain APIs — do not add cross-directory imports that bypass that contract.

## Version pins

Keep these in sync when bumping ContractsLibrary:

- `on-chain/aiken.toml` → `input-output-hk/contracts-library-aiken`
- `off-chain/package.json` → `@contracts-library/meshjs`

## Pull requests

1. Fork and create a feature branch from `master`.
2. Run `just build` and `just test` locally.
3. Keep PRs focused; describe **why** in the PR body.
4. Do not commit secrets (`.env`, recovery codes, mnemonics, API keys).
5. Follow the existing code style; prefer small, reviewable diffs.

## Code of conduct

Participation is governed by [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](./SECURITY.md) for vulnerability reporting. Do not file public issues for fund-risking bugs.
