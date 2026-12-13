# Architecture

Cetone is a Cardano protocol monorepo: on-chain Aiken validators produce a CIP-57 blueprint; an off-chain MeshJS library builds transactions; a browser frontend and optional CIP-30 extension consume that library.

## System context

```mermaid
flowchart TB
  subgraph User
    Browser[Browser · Web wallet]
    Ext[Chrome MV3 CIP-30 Extension]
  end

  subgraph LocalSecrets[Secrets stay local]
    Passkey[WebAuthn PRF / CTN1 recovery]
    HKDF[HKDF-SHA256 dual labels]
    Everyday[Everyday Ed25519 BIP39]
    PQ[SLH-DSA-SHA2-128s seed]
  end

  Passkey --> HKDF
  HKDF --> Everyday
  HKDF --> PQ

  Browser --> Offchain[cetone-off-chain MeshJS SDK]
  Ext --> Everyday
  Ext -->|window.cardano.cetone| dApps[CIP-30 dApps]

  Offchain --> BF[Blockfrost Preprod]
  Offchain --> CL["@contracts-library/meshjs"]
  Onchain[Aiken validators] --> BP[blueprint/plutus.json]
  BP --> Offchain
  CLA[contracts-library-aiken] --> Onchain
  CL --> Offchain
  BF --> Preprod[Cardano Preprod PV11]
```

## Dual-balance model

| Account | Key material | Role |
| --- | --- | --- |
| **Everyday** | CIP-1852 Ed25519 from HKDF label `cetone/v1/everyday-cardano-bip39-entropy` | Fees, collateral, staking, CIP-30, setup deposits |
| **Protected** | SLH-DSA-SHA2-128s from HKDF label `cetone/v1/slh-dsa-sha2-128s-seed` | Long-term vault at `pq_smart_wallet` + withdraw-0 credential |

One seed (PRF output or recovery secret) → two isolated accounts. Recovery code format: checksummed `CTN1-…`.

## On-chain validators

| Validator | Params | ContractsLibrary usage |
| --- | --- | --- |
| `pq_smart_wallet` | seed UTxO, token name, owner | `smart_wallet/*`, `authorization.is_authorized` |
| `swap_order` | none | `authorization.is_authorized` for cancel |
| `pq_vesting` | none | Linear vesting aligned with CL `vesting/linear` |

Compiled artifacts live in `blueprint/plutus.json` (also mirrored under `on-chain/plutus.json` during build).

## Off-chain

`off-chain/` publishes `cetone-off-chain`:

- Blueprint bundling (`scripts/bundle-blueprint.mjs`)
- `CetoneProtocol` transaction builders
- Auth (WebAuthn PRF, KDF, recovery)
- Payment requests, staking helpers, command parser / optional LLM
- Devnet + unit tests; Preprod deploy / solver scripts

## Frontend & extension

- **frontend/** — Vite + React: marketing site + wallet (Chat, Balances, Swap, Streams, Stake, Pay, Settings).
- **extension/** — Chrome MV3 CIP-30 Spending account; website session bridge for passkey unlock.
- **extension/** — MV3 service worker + popup UI; Everyday CIP-30 provider; passkey / website-bridge unlock.

## Trust boundaries

1. No application backend; provider keys (Blockfrost) are user-supplied.
2. Secrets must not be written to `localStorage` / `sessionStorage` in the web app.
3. Extension stores an encrypted vault only when using password/recovery mode; passkey mode keeps words in worker / session memory.
4. Every CIP-30 connect / sign requires popup approval.

## Related docs

- [README.md](../README.md) — quick start, Preprod artifacts, license
- [PRODUCT.md](../PRODUCT.md) — product intent
- [SECURITY.md](../SECURITY.md) — reporting & limitations
- [spec/](../spec/) — protocol notes
