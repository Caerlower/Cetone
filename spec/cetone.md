# Cetone protocol

Dual-balance post-quantum wallet on Cardano Preprod (Plutus V3), plus swap orders and linear vesting streams.

## Overview

A user derives two accounts from one master secret (WebAuthn PRF or `CTN1-…` recovery):

| Account | Control | Role |
| --- | --- | --- |
| **Everyday** | CIP-1852 Ed25519 | Fees, collateral, staking, CIP-30 dApps |
| **Protected** | SLH-DSA-SHA2-128s via withdraw-0 + `pq_smart_wallet` | Long-term holdings |

Protected spends require an on-chain FIPS 205 SLH-DSA-SHA2-128s signature. Everyday remains classical.

## Actors

| Actor | Role |
| --- | --- |
| Owner | Holds Everyday keys and the PQ keypair; authorizes Protected moves |
| Solver | Independent Everyday wallet that fills open `swap_order` UTxOs |
| Beneficiary / locker | Vesting stream parties (Everyday keys or Protected PQ credentials) |

## Validators

### `pq_smart_wallet`

Parameterized by `(seed_utxo, wallet_token_name, owner)`.

- Composed from ContractsLibrary `smart_wallet` + `authorization.is_authorized`.
- Mints a single wallet NFT; holds ADA/assets at the script address.
- Spends require owner authorization (Everyday signature or PQ withdraw-0).

### `swap_order`

Zero parameters. Escrows an offered asset until:

- **Fill** — before deadline, pays `>= min_amount` of the wanted asset to `recipient`, tagged to prevent double satisfaction; or
- **Cancel** — owner via `authorization.is_authorized` (Everyday or Protected).

### `pq_vesting`

Zero parameters. Linear vesting aligned with ContractsLibrary `vesting/linear`:

- **Claim** — beneficiary withdraws vested amount over time.
- **Cancel / reclaim** — locker after `recovery_time`.

Locker and beneficiary may be Everyday keys or Protected PQ credentials.

## Off-chain

`cetone-off-chain` builds transactions with MeshJS and `@contracts-library/meshjs`, signs Protected spends with a two-pass PQ patcher, and drives the web wallet and CIP-30 Spending extension.

## Invariants

1. Protected funds leave `pq_smart_wallet` only with valid owner authorization (incl. PQ withdraw-0 when required).
2. Each Protected wallet NFT/policy is unique per seed UTxO parameterization.
3. Swap fills cannot double-satisfy the same order reference.
4. Vesting claims never exceed the linear schedule; reclaim only after recovery time.
5. Secrets for derivation must not be persisted by the web app to web storage.
