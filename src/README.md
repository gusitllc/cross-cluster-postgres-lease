# Reference Implementation

*Clean-room, illustrative code for the method described in
[../DEFENSIVE-PUBLICATION.md](../DEFENSIVE-PUBLICATION.md).*

> **This is illustrative, not production, code.** It is original clean-room work
> written to demonstrate the disclosed mechanism and to **reduce the invention to
> practice** for the defensive publication. The shared store is modelled in memory
> (one object standing in for one SQL row); it copies no proprietary source. It is
> dependency-free and runs on plain Node.js. Dual-licensed AGPL-3.0-or-later (copyleft)
> or a commercial license from Gus IT LLC; (c) 2026 Gus IT LLC.

## Files

| File | What it is |
|------|-----------|
| `lease.js` | The engine: idempotent row seed, the **single atomic compare-and-set** (re-expressed in JS exactly as the SQL `WHERE`/`CASE`), the pre-poll gate (fail-closed on store error), the in-flight heartbeat with the `TTL >= 2 x heartbeat` invariant, and the operator `setHome` failback action. Contains no domain-specific symbol. |
| `example.js` | A runnable worked example: two environments (A, B) over **one shared row**. Asserts single-active, standby, crash auto-failover, **non-flapping graceful failback** (the yielding env cannot self-re-promote), and fail-closed yield on DB loss. |
| `schema.sql` | The relational data model **and** the canonical compare-and-set statement (PostgreSQL dialect), commented to map each branch to the disclosure. |

## Requirements

- Node.js 16+ (no npm dependencies).

## Run the self-check

```bash
node src/example.js
```

Expected: a list of `PASS` lines and a final `N passed, 0 failed`. Exit code `0`
indicates every assertion held; non-zero indicates a regression.

## What the self-check demonstrates (mapped to inventive aspects)

| Demonstration | Aspect |
|---------------|--------|
| One shared-DB row per logical worker; the configured-home/holder/expiry fields. | 1, 2 |
| One atomic compare-and-set returns the row (ACTIVE) or nothing (STANDBY). | 3, 8 |
| Two-case predicate: normal home-claim vs. auto-failover; no non-home free-claim branch. | 4, 5 |
| Auto-failover promotes the caller to home in the same statement; normal refresh leaves home unchanged. | 6, 7 |
| **Non-flapping failback**: after an operator home flip, the yielding env cannot re-promote off the freed lease. | 9 |
| In-flight heartbeat keeps the active lease warm; `TTL >= 2 x heartbeat`. | 10, 11, 12 |
| Fail-closed yield on DB loss (never self-promote). | 13 |
| Idempotent seed by the first starter. | 15 |
| Gate is a no-op when disabled / env id unset. | 16 |

## Embedding in an app

`lease.js` exports `createEngine(opts)`; wrap `gate(workerId, envId)` as a
pre-poll gate in any worker loop, and run the per-unit work claim under
`SELECT ... FOR UPDATE SKIP LOCKED` for the independent row-level safety layer
(aspect 14). `createEngine` accepts `{ now, store, heartbeatMs, ttlMs }` — the
`now` injector makes expiry deterministic in tests, and a Postgres-backed `store`
turns the in-memory simulation into a real cross-cluster lease.
