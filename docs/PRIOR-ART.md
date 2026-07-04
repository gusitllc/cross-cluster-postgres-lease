# Prior-Art Landscape

*Companion to [../DEFENSIVE-PUBLICATION.md](../DEFENSIVE-PUBLICATION.md). This file
expands the prior-art discussion of the whitepaper.*

---

## 1. Purpose

This document situates the disclosed cross-cluster lease against the existing art
so that a reader (architect, examiner, or auditor) can quickly see **what is
already known**, **what the closest sources lack**, and **what this disclosure
adds**. It is published to make the disclosed combination unavailable as novel
subject matter to a later filer.

## 2. Closest known art

| Ref | Source | Established idea |
|-----|--------|------------------|
| **US 9,984,140 B1** | Lease-based leader election | A leader is elected by acquiring a time-bounded **lease** in a shared store; the holder renews before expiry; on expiry a contender takes over. The canonical "DB-row + TTL + acquire/renew" pattern. |
| **US 8,856,583** | Replicated-database failover | Promotion of a standby replica to primary on failure of the primary, with bounded detection and handover. |
| [ITNEXT, Apr-2026 — "Cross-cluster leader election for Kubernetes workloads (on shared PostgreSQL)"](https://itnext.io/cross-cluster-leader-election-for-kubernetes-workloads-3548f77b0531) | Public technical article | Describes electing a single leader for workloads spanning multiple clusters by using a **shared PostgreSQL** lease row (TTL + compare-and-set) precisely because a k8s `Lease` is cluster-scoped — i.e. the *same substrate and core idea* as this disclosure. |
| Kubernetes leader election | `coordination.k8s.io/Lease`; legacy `Endpoints`/`ConfigMap` locks (`client-go`, controller-runtime) | TTL-based leader election within **one** cluster; the holder renews `renewTime`; on expiry another candidate acquires. **Cluster-scoped.** |
| Consul / etcd sessions | HashiCorp Consul sessions + locks; etcd lease + `Txn` compare-and-swap | TTL-bound sessions/leases with atomic compare-and-swap; the standard external lock-service approach to leader election. |
| PostgreSQL advisory locks | `pg_advisory_lock` / `pg_try_advisory_lock` | Session- or transaction-scoped mutual exclusion keyed by an integer, used as a lightweight single-active lock. |
| `SELECT … FOR UPDATE SKIP LOCKED` | PostgreSQL row-level work-claiming | Concurrent consumers atomically claim distinct queue rows without blocking — the standard row-level double-claim-avoidance idiom. |

## 3. What the closest art lacks

None of the above, individually or in their documented combinations, provides the
combination disclosed here:

1. An **asymmetric** acquisition predicate that encodes a *configured home* policy
   — "the home should win a contested-but-free lease" — rather than the symmetric
   "any candidate may grab any free lease."
2. The **non-self-re-promote failback** property: a yielding environment **cannot**
   re-acquire a lease it just freed, because the predicate has **no branch** for a
   non-home env claiming a merely-unclaimed lease. (Lease-based leader election and
   the ITNEXT article both use the symmetric predicate and therefore exhibit the
   failback flap.)
3. **Normal claim and auto-failover encoded in a *single* compare-and-set**, where
   the auto-failover branch **atomically promotes** the caller to home (`home_env :=
   E`) while the normal branch leaves `home_env` untouched — so home reassignment
   is reachable only via auto-failover, never via a routine refresh.
4. The guarantee, by construction, that **"row returned ⇒ home_env = caller"**,
   making active status self-consistent without a second read.
5. The explicit **`TTL ≥ 2 × heartbeat`** invariant paired with an **in-flight
   heartbeat** that keeps the active lease warm across a task longer than the poll
   interval, with a *finish-in-flight-only* rule on detecting a mid-task home flip.
6. The deliberate **composition** with row-level `SELECT … FOR UPDATE SKIP LOCKED`
   so the lease handles environment-level single-active and `SKIP LOCKED` handles
   row-level double-claim, independently.

## 4. Prior-art delta table

| Prior source | What it has | What it LACKS | What THIS adds |
|--------------|-------------|---------------|----------------|
| US 9,984,140 B1 (lease leader election) | DB-row + TTL + acquire/renew; failover on expiry. | Asymmetric home policy; non-flapping graceful failback; single-CAS auto-failover promotion. | Configured-home predicate; no-self-re-promote branch omission; one statement does claim + failover. |
| US 8,856,583 (replicated-DB failover) | Standby→primary promotion on failure. | Cross-*cluster* worker gating via a shared app DB; graceful operator failback without flap; long-task heartbeat. | Worker-level (not DB-level) single-active across disjoint clusters; non-flapping failback; in-flight heartbeat. |
| ITNEXT Apr-2026 (shared-PG cross-cluster election) | Identical substrate (shared PG lease row) and motivation (k8s Lease is cluster-scoped). | The asymmetric, non-self-re-promote failback in one CAS; the TTL≥2×heartbeat in-flight-heartbeat rule. | The specific predicate that converts a symmetric, flapping lease into a non-flapping one. |
| k8s `Lease` leader election | TTL renew/acquire, in-cluster. | Cross-cluster reach; configured-home asymmetry. | A shared-DB substitute that spans clusters and adds the home policy. |
| Consul/etcd sessions | TTL leases + atomic CAS, external service. | Uses extra infrastructure; symmetric election; no home-policy failback. | Reuses the existing app DB; asymmetric non-flapping failback; no new lock service. |
| PG advisory locks | Lightweight single-active lock. | No TTL/expiry semantics across disconnects; no home policy; no auto-failover encoding. | TTL row-lease with home policy and single-CAS failover. |
| `FOR UPDATE SKIP LOCKED` | Row-level concurrent claim. | Environment-level single-active selection. | Composed *above* SKIP LOCKED as an independent environment-level layer. |

## 5. Patentability posture (why defensive publication)

An independent screen rated this subject matter low (approximately **US 40/100,
DE/EPO 30/100**). The core primitive — a DB row + TTL + compare-and-set used as a
leader-election substitute — is **textbook prior art**, and a contemporaneous
public article (ITNEXT, Apr-2026) describes an **identical** shared-PostgreSQL
cross-cluster leader election. Only the **asymmetric non-self-re-promote failback
expressed in one statement** is distinctive, and that is too thin to carry a
filing. The recommended and adopted posture is **defensive publication**: a
complete, enabling, timestamped disclosure that bars later patenting of the
combination by others, published in preference to filing.

## 6. Honesty attestation

The searches and comparisons in this document and in the whitepaper are
**directional, not exhaustive**. No formal freedom-to-operate analysis or
professional novelty/prior-art search was commissioned for this publication. Source
characterizations reflect the author's understanding as of the publication date and
may be incomplete. Nothing here is a legal opinion. The purpose is to place a
clear, dated, enabling technical description in the public domain — not to assert or
deny the validity of any patent claim, ours or anyone else's.
