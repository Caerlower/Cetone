# Protocol specification

This folder holds the **specification** of Cetone: what the protocol does and why it is safe, written as Markdown for people to read. Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature. List documents below.
- Each document describes **actors**, **assets**, **validators**, **transactions**, and **invariants**.
- Keep the spec in step with the code: a PR that changes a validator updates its spec in the same change.

## Documents

- [`cetone.md`](cetone.md): dual-balance PQ wallet, swap orders, and linear vesting.
