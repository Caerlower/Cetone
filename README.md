# Cetone

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Cardano](https://img.shields.io/badge/Cardano-Preprod%20PV11-0133AD.svg)](https://preprod.cardanoscan.io/)
[![ContractsLibrary](https://img.shields.io/badge/ContractsLibrary-v0.2.0-0a0a0a.svg)](https://github.com/input-output-hk/contracts-library)
[![Aiken](https://img.shields.io/badge/Aiken-v1.1.24-purple.svg)](https://aiken-lang.org/)

**Post-quantum smart wallet for Cardano** — Spending (Ed25519) for fees & dApps, Protected (FIPS 205 SLH-DSA-SHA2-128s) for long-term holdings. Zero backend. Secrets stay in memory.

**Live Preprod wallet:** [https://cetone-wallet.vercel.app](https://cetone-wallet.vercel.app)

---

## Table of contents

- [Try the live wallet](#try-the-live-wallet)
- [Why Cetone](#why-cetone)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Chrome CIP-30 extension](#chrome-cip-30-extension)
- [Preprod deployment](#preprod-deployment)
- [Features](#features)
- [Third-party attribution](#third-party-attribution)
- [Known limits](#known-limits)
- [Contributing & license](#contributing--license)

---

## Try the live wallet

1. Open **[cetone-wallet.vercel.app](https://cetone-wallet.vercel.app)** in Chrome or Chromium.
2. Choose **Open the wallet**, create or unlock with a **passkey** (or `CTN1-…` recovery code).
3. Use **Spending** for dApps and fees, **Protected** for the quantum-safe vault.

**Preprod only** — do not use mainnet funds. The hosted build needs a Blockfrost Preprod project ID set in [Vercel environment variables](https://vercel.com/docs/projects/environment-variables) (`VITE_BLOCKFROST_PROJECT_ID`) at deploy time; restrict that key to your deployment domain in the [Blockfrost dashboard](https://blockfrost.io/).

For **local development**, use `just frontend` on `http://localhost:4200` with `.env.local` (see [Quick start](#quick-start)).

---

## Why Cetone

Cardano users need a practical split between:

1. **Everyday** — classical CIP-1852 account for fees, collateral, staking, and CIP-30 dApps.
2. **Protected** — `pq_smart_wallet` script address that only spends with an on-chain **SLH-DSA-SHA2-128s** signature (Plutus V3 withdraw-0).

One WebAuthn PRF passkey or `CTN1-…` recovery code derives both via independent HKDF-SHA256 labels. No server stores keys.

Also included: on-chain swap orders + solver, linear vesting / payroll streams, CIP-20 payment requests, Everyday staking, intent chat → confirmation card (never auto-signs), and a Chrome MV3 CIP-30 extension for Everyday.

---

## Architecture

Full write-up: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).

```mermaid
flowchart LR
  Passkey[Passkey PRF / CTN1] --> HKDF[HKDF dual labels]
  HKDF --> Everyday[Everyday Ed25519]
  HKDF --> PQ[SLH-DSA seed]

  UI[Web wallet] --> SDK[cetone-off-chain]
  Ext[CIP-30 Extension] --> Everyday
  SDK --> CL["ContractsLibrary MeshJS"]
  SDK --> BF[Blockfrost Preprod]
  Aiken[Aiken validators] --> BP[blueprint/plutus.json]
  CLA[contracts-library-aiken] --> Aiken
  BP --> SDK
```

| Layer | Stack |
| --- | --- |
| On-chain | Aiken Plutus V3 + ContractsLibrary `smart_wallet`, `authorization`, vesting |
| Off-chain | TypeScript, MeshJS 2, `@contracts-library/meshjs` `0.2.0` |
| App | Vite + React (wallet + marketing) |
| Extension | Chrome MV3 · `window.cardano.cetone` |
| Network | Cardano Preprod · Protocol Version 11 |

---

## Repository layout

```
cetone/
├── on-chain/          # Aiken validators → blueprint
├── off-chain/         # MeshJS SDK + tests + solver / deploy scripts
├── frontend/          # Vite React app (just frontend)
├── extension/         # Chrome CIP-30 Spending wallet
├── landing-page.png   # Marketing hero product screenshot
├── blueprint/         # Generated plutus.json (CIP-57)
├── devnet/            # Yaci DevKit e2e harness
├── spec/              # Protocol notes
├── docs/              # Architecture
├── third_party/       # Attributed upstream (SLH-DSA)
├── Justfile           # just build | test | frontend
├── vercel.json        # Hosted web wallet build (Vercel)
├── .env.example       # Externally provided Blockfrost Preprod key
└── preprod-deployment.json
```

---

## Quick start

### Prerequisites

- [Aiken](https://aiken-lang.org/) `v1.1.24`
- Node.js `>= 22`
- [`just`](https://github.com/casey/just)
- [`yaci-devkit`](https://devkit.yaci.xyz/) (for `just test` integration)
- Free [Blockfrost](https://blockfrost.io/) **Preprod** project ID

### Build, test, run

```bash
just build              # on-chain → off-chain → frontend
just test               # Aiken checks + off-chain + Yaci DevKit e2e
just build-extension    # Chrome MV3 → extension/dist

cp .env.example .env.local
# set VITE_BLOCKFROST_PROJECT_ID=preprod...  (never pasted in the UI)
just frontend           # Web wallet against Preprod
```

`just frontend` also syncs `BLOCKFROST_PROJECT_ID` from `off-chain/.env` into `.env.local` when present. Optional `VITE_LLM_API_KEY` enables freer Chat phrasing; without it, built-in command grammar still works.

### Tests (judges)

`just test` builds the blueprint, then runs:

| Suite | Command | What it covers |
| --- | --- | --- |
| Aiken unit tests | `aiken check` via `just test-on-chain` | **41** tests on Cetone validators: `pq_smart_wallet` (27), `swap_order` (11), `pq_vesting` (3). Lives next to the validators in `on-chain/validators/*.ak`. |
| Off-chain unit tests | `just test-off-chain` | HKDF/passkey, SLH-DSA vectors, payment requests, command parser, PQ helpers. |
| Yaci DevKit e2e | `just test-integration` | Ephemeral local chain (PV 11): Protected wallet + 5-attack suite, swap fill/cancel + attacks, linear vesting claims, SLH-DSA withdraw-0. |

Install [Aiken](https://aiken-lang.org/) `v1.1.24` and [`yaci-devkit`](https://devkit.yaci.xyz/) (`npm install -g @bloxbean/yaci-devkit`) so the e2e suite actually runs (do not rely on the skip path). `just build` and `just test` must both exit 0.

Other tasks:

```bash
just frontend           # Starts Vite + the Preprod swap solver automatically
just solver             # Optional: run the market solver alone
# Claim tUSDM for your wallet (or the solver) at https://tusdm.moneta.global/
```

---

## Chrome CIP-30 extension

The extension is **not** in the Chrome Web Store yet. Others install it from this repo as an **unpacked** developer extension (Chrome → **Extensions** → enable **Developer mode** → **Load unpacked** → select `extension/dist` after a build).

```bash
just build-extension    # writes extension/dist (Blockfrost key baked from ../.env.local when present)
```

### For visitors using the hosted wallet

1. Build and load the extension as above, then open the extension **Settings** tab.
2. Set **Website URL** to **`https://cetone-wallet.vercel.app`** (must match the tab you use to unlock).
3. On the website, unlock the wallet, then **Settings → Link extension** (or open the wallet once; it auto-links when the extension is installed).

The extension exposes **Spending** only via `window.cardano.cetone` (CIP-30): each dApp connect and transaction needs approval in the popup. Unlock options: passkey in the extension, **Use website passkey** (opens the hosted site), or `CTN1-…` recovery.

### For local development

Keep **Website URL** as `http://localhost:4200` and run `just frontend`.

---

## Preprod deployment

Deployed on **Cardano Preprod** (PV 11.0, `max_tx_size = 16,384`). Canonical JSON: [`preprod-deployment.json`](./preprod-deployment.json).

### Script addresses, hashes & policy IDs

| Artifact | Value |
| --- | --- |
| **Protected Wallet Script Address** (`pq_smart_wallet`) | `addr_test1wp2c5hz880w7qsyrltgrhrfvat5wk35a0psh6se78t6uvgsa9x8ra` |
| **Parameterized `pq_smart_wallet` Script Hash** | `558a5c473bdde04083fad03b8d2ceae8eb469d78617d433e3af5c622` |
| **Protected Wallet NFT Policy ID** | `558a5c473bdde04083fad03b8d2ceae8eb469d78617d433e3af5c622` (token `CETONE` / `4345544f4e45`, seed UTxO `9f4adb18…5281#0`) |
| **Unparameterized `pq_smart_wallet` Blueprint Hash** | `652a0e5c2f844400f9a8ae8f43a09761e702e26401dc7d639ee98da1` |
| **PQ Withdraw-0 Credential Script Hash** (`slh_dsa_wallet_v3`) | `2afa5b4d848a9842c26f2d595cbcf49097bf57b0436dbf12b179f87e` |
| **`swap_order` Script Address** | `addr_test1wzmt28gwhwcmu6vf72e46g4xwun8svgzechq4k32zjxqcxcufypqm` |
| **`swap_order` Script Hash** | `b6b51d0ebbb1be6989f2b35d22a67726783102ce2e0ada2a148c0c1b` |
| **`pq_vesting` Script Address** | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| **`pq_vesting` Script Hash** | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| **Preprod Market Token (`tUSDM`) Policy ID** | `16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722ddde` (asset `0014df10745553444d`, 6 decimals, [claim](https://tusdm.moneta.global/)) |
| **Everyday Address** | `addr_test1qrfa99qta5cpm6wf6v8cr23j6fwzhrqj8uqnnltqswf2r9saqac59huv820u08vlfntd92j0qraex5z7ad27829dcekqs6w9sz` |
| **Everyday Stake Address** | `stake_test1uqwswu2zm7xr4878nk05e4kj4f8sp7un2p0wk40r4zkuvmqxphv78` |
| **Solver Address** | `addr_test1qq5xg8azpu66ckmn5e3em0yzjj2ups3jf5tdjsgrwchycqazuxq4rnk86809xw72mvpxv9gxzpj5z26luurmtfmma9us8dxztp` |

> `pq_smart_wallet` is parameterized per wallet by `(seed_utxo, wallet_token_name, owner)`, so each Protected wallet has its own script hash / NFT policy. `swap_order` and `pq_vesting` have no minting policies.

### Example Preprod transactions

| # | Feature / Action | Size | Fee | Block | Cardanoscan |
| --- | --- | ---: | ---: | ---: | --- |
| 1 | Protected setup (1/2): Register PQ stake credential | 11,544 B | 1.041231 ADA | 5516930 | [tx](https://preprod.cardanoscan.io/transaction/9f4adb18cc0f4ee4c97981b2a077cca8cb128cfc1372695642e50dd52f0c5281) |
| 2 | Protected setup (2/2): Mint Protected wallet NFT | 16,067 B | 1.292888 ADA | 5516932 | [tx](https://preprod.cardanoscan.io/transaction/d0116b31d3fdc565ab69e7cbb6e83fad1eaeb0b9a4cdce4051e5fe8417fa93b0) |
| 3 | Move to Protected (5 ADA) | 265 B | 0.167085 ADA | 5516934 | [tx](https://preprod.cardanoscan.io/transaction/f593143a196a35d4d6b75532f111e72ad197806dd6ff8786900a4d439130833c) |
| 4 | Send from Protected (SLH-DSA) | 16,070 B | 1.257683 ADA | 5516935 | [tx](https://preprod.cardanoscan.io/transaction/cf271255457dbcd645fa292f57e4653be2419fc7b4aa8b5150446ecb70dc7095) |
| 5 | Move to Everyday (SLH-DSA) | 16,070 B | 1.257683 ADA | 5516941 | [tx](https://preprod.cardanoscan.io/transaction/63186a8d1ad545923f943dae0c6796fd152d17184cddd590ffee7b152d523ffe) |
| 6 | Swap create (Protected) | 16,236 B | 1.282295 ADA | 5517023 | [tx](https://preprod.cardanoscan.io/transaction/f9b935c239c9ee8ac75b82c32beb2c355b946e6a30cd0bf92b346bb372cfb29f) |
| 7 | Swap fill (Solver) | 1,482 B | 0.227416 ADA | 5517025 | [tx](https://preprod.cardanoscan.io/transaction/66558379f20076f799b5d9797996f509e73b5be542ce0d27337f4f2fffa886ee) |
| 8 | Swap create (Everyday) | 441 B | 0.174961 ADA | 5517028 | [tx](https://preprod.cardanoscan.io/transaction/c4b153220a48335e2bc7df11d6aa14b1063f6dc70cd0f1a18a044084cf7d7629) |
| 9 | Swap cancel | 1,407 B | 0.219663 ADA | 5517031 | [tx](https://preprod.cardanoscan.io/transaction/d83eb9aa0d7b1ef2c20ef35b6edc8d6c5704ef0631c9aa5d066af626758daa2e) |
| 10 | Stream create (Protected) | 16,308 B | 1.302771 ADA | 5517530 | [tx](https://preprod.cardanoscan.io/transaction/392d506ffcf5519d54d786335b5edc71f45e65379442bb59c7cb29eb7da1d3fa) |
| 11 | Stream claim (Protected PQ) | 13,516 B | 1.180644 ADA | 5517531 | [tx](https://preprod.cardanoscan.io/transaction/495aebae617a49f2add0a2c58e7d0ab768895cd3f7167709bff77277f9b9fe1d) |
| 12 | Stream create (Everyday) | 386 B | 0.172409 ADA | 5517532 | [tx](https://preprod.cardanoscan.io/transaction/5f2fd3fa7aee125c2ae9b56a96d8c70533cdc2eb5efe350670d167d9a3842538) |
| 13 | Stream reclaim | 2,325 B | 0.262239 ADA | 5517533 | [tx](https://preprod.cardanoscan.io/transaction/42df47447fb66ba26362950d8ad12295a5237b894176f9a9e2dad59f20cfcf74) |
| 14 | Payment request (CIP-20 `674`) | 393 B | 0.172717 ADA | 5517606 | [tx](https://preprod.cardanoscan.io/transaction/a8281e36fb55343ddd963cf16807011a3217fd0f941b7d3d5d1d79409a3ed7ac) |
| 15 | Everyday stake register + delegate | 437 B | 0.174653 ADA | 5517591 | [tx](https://preprod.cardanoscan.io/transaction/95ed4a55aad5af2685551125acd0a392637eda37782634f22cac6be261f64918) |

---

## Features

- **Validators** (`on-chain/validators/`): `pq_smart_wallet`, `swap_order`, `pq_vesting` — composed with ContractsLibrary authorization / smart-wallet / linear vesting; unit tests included.
- **Off-chain SDK**: PQ Plutus Data + V3 intent digest, two-pass `patchAndSignPqTx`, HKDF dual-account auth, swaps, vesting, payment requests, staking, solver.
- **Web wallet + CIP-30 extension**: Dual balances, swap, streams/payroll, pay links/QR, staking, confirmation cards, intent chat.

---

## Third-party attribution

| Component | Upstream | License | Use |
| --- | --- | --- | --- |
| SLH-DSA script & vectors (`third_party/slh-dsa/`) | [cardanobikes/cardano-slh-dsa-wallet](https://github.com/cardanobikes/cardano-slh-dsa-wallet) | Apache-2.0 | Unmodified `slh_dsa_wallet_v3` + test vectors |
| ContractsLibrary `v0.2.0` | [input-output-hk/contracts-library](https://github.com/input-output-hk/contracts-library) | Apache-2.0 | Smart wallet, `authorization`, vesting codecs / builders |
| MeshJS `@meshsdk/core` `2.0.1` | [MeshJS/mesh](https://github.com/MeshJS/mesh) | Apache-2.0 | Tx building, wallets, providers |
| Noble / Scure crypto | paulmillr | MIT | SLH-DSA, HKDF, BIP39 |
| QRCode | soldair/node-qrcode | MIT | Payment request QR |
| Project scaffold | [cardano-init](https://github.com/input-output-hk/cardano-init) | — | Protocol monorepo layout |

See also [`NOTICE`](./NOTICE).

---

## Known limits

- Everyday is **not** quantum-safe; only Protected requires SLH-DSA to spend.
- Protected txs are larger / more expensive (~7.5× fee vs Everyday sends in measured Preprod samples).
- Protected is not CIP-30 connectable; extension exposes Everyday only.
- **Unaudited** — do not use with mainnet funds.
- Collateral / fees remain classical (Everyday).
- One PQ signature per tx under PV11 `max_tx_size` (Protected setup is two txs).

---

## Contributing & license

- Contributing guide: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Code of conduct: [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
- Security reports: [`SECURITY.md`](./SECURITY.md)
- Architecture: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)

**License:** [Apache License 2.0](./LICENSE)  
Copyright 2026 Cetone contributors.
