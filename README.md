# Cross-Cluster Postgres Lease for Non-Flapping Active/Standby Fleet-Home Gating

*A per-worker fleet-home row in a shared database, acquired and refreshed by a
single atomic compare-and-set that encodes both the normal active-claim case and
an auto-failover promotion case — while structurally refusing to let a yielding
environment re-promote itself off a freed lease, so graceful failback never
flaps.*

---

> ## 📌 Defensive Publication / Prior Art Notice
>
> **This repository is a defensive publication.** It is published to establish
> dated, citable **prior art** so that the techniques described herein remain
> **free to practice by anyone** and **cannot be monopolized by a later patent**.
>
> - **Publication date:** 2026-06-26
> - **Publisher:** Gus IT LLC (Florida, USA)
> - **Author:** Gustavo Assuncao, PhD
> - **Version:** 1.0
> - **Document type:** Technical Defensive Publication (public prior art)
> - **Classification:** Public
> - **License:** AGPL-3.0-or-later (copyleft) + a commercial license available from Gus IT LLC

![status](https://img.shields.io/badge/status-published-success)
![type](https://img.shields.io/badge/type-defensive--publication-blue)
![license](https://img.shields.io/badge/license-AGPL--3.0-blue)
![prior-art](https://img.shields.io/badge/prior--art-established%202026--06--26-orange)

---

## Abstract

A single *logical* worker — for example one autonomous agent or one cron-style
job — is often replicated across two or more **disjoint Kubernetes clusters** for
disaster recovery or hybrid (cloud + on-premises) operation. Exactly one of those
replicas must be **active** at any instant; the others must stay **warm standby**.
A native Kubernetes `Lease` cannot solve this: a `Lease` object is **cluster-scoped**
and is invisible to pods in another cluster, so the standard leader-election
primitive does not reach across the cluster boundary. The usual cross-cluster
substitute — a database row plus a TTL plus a compare-and-set used as a
leader-election token — has a well-known **failback flapping** defect: when an
operator deliberately moves the "home" of a worker from environment B back to
environment A, environment B can re-acquire the very lease it was supposed to
release (the row is momentarily free), and the home oscillates.

This publication discloses a **cross-cluster Postgres lease** that fixes the
flapping defect structurally. Each logical worker owns one row in a shared
database carrying a **configured home environment**, a **current lease holder**,
and a **lease expiry**. A worker tick attempts to acquire or refresh the lease
with a **single atomic compare-and-set (one `UPDATE … WHERE … RETURNING`)** whose
`WHERE` clause matches in **exactly two cases**: (a) *I am the configured home and
the lease is mine or free* (normal claim/refresh); or (b) *I am not the home, but
the home environment itself held the lease and let it expire* (auto-failover — the
same statement atomically promotes the caller to home). Crucially, the predicate
**deliberately omits** the case "a non-home environment claims a merely-unclaimed
(NULL/expired-but-not-held-by-home) lease." That single omission is what makes
graceful failback **non-flapping**: a yielding environment can never re-promote
itself off a freed lease, so once an operator flips `home_env`, the yielding side
simply stops matching the predicate, lets its lease lapse within one TTL, and the
configured home claims via case (a). A long-running task is protected by an
**in-flight heartbeat** that refreshes the lease on a cadence at least twice as
fast as the TTL, so the active side keeps its lease across a multi-minute build and
no standby ever goes dual-active mid-task. The publication includes architecture,
state-machine, data-flow, and timeline diagrams; the full relational schema; the
exact compare-and-set predicate; a clean-room reference implementation; a prior-art
delta against lease-based leader election and replicated-DB failover; and an
enumerated list of inventive aspects.

## Why this is published

We are publishing this as a **defensive disclosure**, not as a patent application.
An independent patentability screen rated this subject matter low (the core
primitive — a DB row + TTL + compare-and-set standing in for a leader-election
lock — is textbook prior art, and a contemporaneous public article describes an
*identical* shared-PostgreSQL cross-cluster leader election), so the appropriate
posture is to place a **complete, enabling, timestamped description in the public
domain**. The one genuinely distinctive sub-mechanism — the **asymmetric,
non-self-re-promote failback expressed inside a single compare-and-set** — is broadly
useful infrastructure that should remain a freely-practiceable building block.
Publishing this disclosure makes the combination unavailable as novel subject
matter to a later filer. The accompanying source code is offered **open by default
under the AGPL-3.0 copyleft** (so downstream users who modify it and offer it as a
network service must release their corresponding source), **with a commercial
license available from Gus IT LLC** for proprietary or closed-source use. AGPL-3.0
(via GPLv3 section 11) also carries an express patent license.

## Table of Contents

| Document | What it contains |
|----------|------------------|
| **[DEFENSIVE-PUBLICATION.md](DEFENSIVE-PUBLICATION.md)** | The full technical whitepaper: motivation, architecture, the compare-and-set mechanics, the data model, the failback proof, failure modes, prior-art delta, and the enumerated inventive aspects. |
| [docs/PRIOR-ART.md](docs/PRIOR-ART.md) | Prior-art landscape, delta table, and honesty attestation. |
| [docs/FIGURES.md](docs/FIGURES.md) | All Mermaid figures with captions (Figure 1..N). |
| [docs/OPEN-SOURCE-APP.md](docs/OPEN-SOURCE-APP.md) | The planned open-source reference app and its deployment sketch. |
| [src/](src/) | Clean-room, illustrative reference implementation (Node.js + SQL). |
| [src/README.md](src/README.md) | How to run the reference implementation and self-check. |

## The published mechanism in one paragraph

Give each logical worker one row in a shared database: `(worker_id PK, home_env,
lease_holder, lease_expires_at)`. On every tick, a replica running in environment
`E` issues one statement — `UPDATE fleet_home SET lease_holder = E,
lease_expires_at = now() + TTL, home_env = (promote E iff auto-failover) WHERE
worker_id = W AND ( (home_env = E AND lease is mine/free) OR (home_env <> E AND
lease_holder = home_env AND lease expired) ) RETURNING *`. If a row comes back, `E`
is active and claims work; if not, `E` is standby and sleeps. The `home_env`
column is set to `E` **only** in the auto-failover branch; the normal branch leaves
it untouched. Because the predicate has **no branch** for "a non-home env claims a
free lease," a yielding environment can never reclaim a lease it just released, so
operator-driven failback converges in one TTL instead of oscillating. TTL ≥ 2×
heartbeat tolerates one missed refresh; an in-flight heartbeat keeps the lease warm
during long tasks.

## How to read this package

1. Start with the **Abstract** and **§7 Detailed Mechanics** in
   [DEFENSIVE-PUBLICATION.md](DEFENSIVE-PUBLICATION.md) — the compare-and-set
   predicate is the heart of the disclosure.
2. See the four state/timeline diagrams in [docs/FIGURES.md](docs/FIGURES.md) for
   the active / standby / failover / failback transitions.
3. Run the clean-room engine in [src/](src/): `node src/example.js` exercises the
   normal claim, the standby case, auto-failover, and the non-flapping failback in
   a deterministic in-memory simulation of the shared row.
4. Read [docs/PRIOR-ART.md](docs/PRIOR-ART.md) for the closest known art and the
   exact delta this disclosure adds.

## License & Citation

Dual-licensed: **open by default under the GNU Affero General Public License v3.0
(AGPL-3.0-or-later)** — a copyleft license that requires anyone who modifies this
software and offers it as a network service to release their corresponding source —
**with a commercial license available from Gus IT LLC** for proprietary or
closed-source use. See [LICENSE](LICENSE), [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md),
and [NOTICE](NOTICE). AGPL-3.0 (via GPLv3 section 11) also includes an **express
patent license**, consistent with a defensive open-source release.

To cite this disclosure, see [CITATION.cff](CITATION.cff). Suggested form:

> Assuncao, Gustavo. *Cross-Cluster Postgres Lease for Non-Flapping Active/Standby
> Fleet-Home Gating.* Technical Defensive Publication, Version 1.0. Gus IT LLC, 2026-06-26.

---

*Gus IT LLC, Florida, USA — Technical Defensive Publication — 2026-06-26.*
