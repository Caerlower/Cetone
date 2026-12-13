# DESIGN.md — Cetone (public web)

## Mode

**Persuade** on marketing. **Transact** in the wallet as a full-viewport sidebar app.

## World

Light SaaS: `#fafafa` ground, near-black ink, `#e5e5e5` borders, black CTAs, soft blue only for Protected accents. Not sage mist, not dark neon crypto, not cream/terracotta.

## Palette

| Token | Value | Role |
| --- | --- | --- |
| `--void` / `--bg` | `#fafafa` | Page ground |
| `--ink` | `#0a0a0a` | Primary text / CTA fill |
| `--ink-dim` | `#737373` | Secondary text |
| `--accent` | `#0a0a0a` | Primary actions (near-black) |
| `--brand` | `#2563eb` | Protected wash / focus blue |
| `--panel` / `--surface` | `#ffffff` | Cards / panes |
| `--line` | `#e5e5e5` | Hairlines |

## Typography

- **UI + display:** Inter (SaaS stack)
- **Data:** JetBrains Mono

## Layout

- Marketing: hero + platform + tools + proof + FAQ + CTA. Subtle grid wash in hero. GSAP word-rise + preview tilt + section reveals.
- Wallet: full-bleed white sidebar, black active nav. Navbar only hides inside unlocked wallet.

## Do not

- Sage / forest green marketing palette
- Lock document overflow when marketing is showing
- Claim audit / mainnet / quantum-proof Everyday
