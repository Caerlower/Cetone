# Security Policy

## Supported versions

Cetone currently targets **Cardano Preprod**. It is **not audited** and is **not intended for mainnet funds**.

| Network | Status |
| --- | --- |
| Cardano Preprod | Supported for demos and testing |
| Cardano Mainnet | **Not supported** — do not use |

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security-sensitive bugs.

Open a private security advisory on the repository (or contact the maintainers
through the project's private security channel) with:

1. A short description of the issue
2. Steps to reproduce
3. Impact (funds at risk, key exposure, DoS, etc.)
4. Any suggested fix

We will acknowledge receipt as soon as practical and coordinate disclosure.

## Security model (high level)

- **No backend.** Secrets are intended to stay in browser / extension memory.
- **Everyday** is a classical Ed25519 CIP-1852 account (not quantum-safe).
- **Protected** spends require an on-chain SLH-DSA-SHA2-128s signature via Plutus V3 withdraw-0.
- **CIP-30 extension** holds Everyday keys for dApp signing; approve every connect/sign in the popup.
- WebAuthn PRF and `CTN1-…` recovery codes derive both accounts via independent HKDF labels.

## Known limitations

- Everyday is not post-quantum safe.
- Protected transactions are large and more expensive (PV11 `max_tx_size` constraints).
- Protected cannot connect to CIP-30 dApps (Everyday only).
- ContractsLibrary and Cetone validators are pre-audit.
- Classical collateral still applies for Plutus scripts.
