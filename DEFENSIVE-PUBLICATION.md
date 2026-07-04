# Cross-Cluster Postgres Lease for Non-Flapping Active/Standby Fleet-Home Gating

### A per-worker shared-database lease whose single atomic compare-and-set encodes both normal active-claim and auto-failover promotion, while structurally refusing self-re-promotion off a freed lease so graceful failback never flaps

> **Defensive Publication — Public Prior Art.** Publisher: Gus IT LLC (Florida, USA).
> Author: Gustavo Assuncao, PhD. Version 1.0. Publication date: 2026-06-26.
> License: AGPL-3.0-or-later (copyleft) + commercial license available from Gus IT LLC.

---

## Abstract

A single logical worker replicated across **disjoint Kubernetes clusters** (e.g.
a managed cloud cluster plus an on-premises cluster) must elect **exactly one
active** replica while keeping the others as warm standbys. The native Kubernetes
`Lease` primitive is **cluster-scoped** and therefore useless across the cluster
boundary; the only substrate both sides can address is a **shared database**. The
naïve cross-cluster substitute — a DB row with a TTL and a compare-and-set used as
a leader-election token — suffers a **failback flapping** defect: when an operator
moves a worker's home environment from B back to A, environment B can momentarily
re-claim the lease it just freed, causing the home to oscillate.

This disclosure presents a **cross-cluster Postgres lease** with a single atomic
compare-and-set (one `UPDATE … WHERE … RETURNING`) whose predicate matches in
**exactly two** cases — *(a) I am the configured home and the lease is mine or
free*, or *(b) auto-failover: the home environment itself held the lease and let it
expire* — and which **deliberately omits** the case "a non-home environment claims
a merely-unclaimed lease." That omission makes graceful failback **non-flapping**:
a yielding environment can never re-promote itself off a freed lease. An in-flight
heartbeat (TTL ≥ 2× heartbeat) keeps the active replica's lease warm across long
tasks so no standby goes dual-active mid-task. We disclose the predicate in full,
the relational schema, the active/standby/failover/failback state machine, the
failure-mode matrix, the prior-art delta, and an enumerated list of inventive
aspects, plus a clean-room reference implementation.

---

## 1. Field

Cross-cluster coordination of replicated autonomous workers; distributed
leader-election / single-active selection; high-availability orchestration of
stateful jobs across disjoint Kubernetes clusters using a shared relational
database as the only common coordination substrate.

---

## 2. Background & Problem

### 2.1 The concrete problem

Operators frequently run **one logical worker** — one autonomous agent loop, one
poller, one cron-style job that must not run twice — and replicate it across **two
or more clusters** for resilience or hybrid operation (cloud + on-prem). At any
instant **exactly one** replica must be **active** (claiming and executing work);
the rest must be **warm standby** (alive, connected, ready to take over within a
bounded time, but doing no work). Two replicas active at once causes
double-execution: duplicate side effects, duplicate builds, duplicate outbound
messages, corrupted shared state.

### 2.2 Why the obvious primitive does not apply

Kubernetes provides **leader election** via the `coordination.k8s.io/Lease` object
(and the older `Endpoints`/`ConfigMap` lock). Every controller-runtime and
`client-go` leader-election helper uses it. But a `Lease` lives in the API server
of **one** cluster; a pod in a **different** cluster cannot see, acquire, or renew
it. There is no native cross-cluster `Lease`. Therefore, when the replicas span
disjoint clusters, the standard primitive is structurally unavailable, and the
only object both sides can reliably address is a **shared external store** —
here, a shared PostgreSQL database that both clusters already use for application
data.

### 2.3 The flapping defect of the naïve DB-lease

The textbook cross-cluster substitute is: a row `(worker, holder, expires_at)`; a
replica claims leadership with `UPDATE … SET holder = me, expires = now()+TTL
WHERE holder IS NULL OR expires < now()`. This works for crash-failover, but it
**flaps on graceful failback**. Consider two environments A and B, where A is the
intended permanent home:

1. A is down; B legitimately takes over (the lease was free).
2. A recovers; the operator wants the home to return to A.
3. The operator flips a "preferred home" flag to A. B, still running its loop,
   sees a momentarily-free lease at the next renewal boundary and **re-claims it**,
   because the naïve predicate (`holder IS NULL OR expired`) has no notion of who
   the home *should* be. The home oscillates A↔B until something external breaks
   the tie.

The defect is that the acquisition predicate is **symmetric** — any replica may
grab any free lease — so it cannot express the **asymmetric** policy "the
configured home should win a contested-but-free lease."

### 2.4 Requirements

Any acceptable mechanism must:

- **R1 — Cross-cluster reach.** Use only a substrate addressable from every
  cluster (a shared DB), not a cluster-scoped primitive.
- **R2 — Single-active.** Guarantee at most one active replica per logical worker
  under normal operation.
- **R3 — Race-free acquisition.** Acquire/refresh in one atomic statement with no
  read-then-write window.
- **R4 — Crash auto-failover.** If the active replica dies silently, a standby
  takes over within a bounded time (≤ TTL after the lease lapses).
- **R5 — Non-flapping graceful failback.** When an operator returns the home to its
  configured environment, the system converges to that home in bounded time and
  does **not** oscillate.
- **R6 — Long-task safety.** A task longer than one poll interval must not let the
  active lease lapse and a standby go dual-active mid-task.
- **R7 — Fail-safe on DB loss.** If a replica loses the shared DB, it must yield
  (stop acting), not assume leadership.

---

## 3. Summary of the Disclosed Mechanism

Maintain, in the shared database, **one row per logical worker**:

```
fleet_home(worker_id PK, home_env, lease_holder, lease_expires_at, updated_at)
```

- `home_env` — the **configured** home environment for this worker (set by an
  operator, or seeded by the first starter).
- `lease_holder` — the environment that **currently** holds the lease.
- `lease_expires_at` — when the current lease lapses.

Each replica is parameterized by its own environment id `E` (e.g. `ENV_ID=aks` or
`ENV_ID=onprem`). On every tick, replica `E` runs **one atomic compare-and-set**:

```sql
UPDATE fleet_home
   SET lease_holder     = :E,
       lease_expires_at  = now() + :ttl,
       home_env          = CASE
                             WHEN home_env <> :E              -- not the home, and
                              AND lease_holder = home_env     -- the home held it, and
                              AND lease_expires_at IS NOT NULL
                              AND lease_expires_at < now()     -- it let it expire
                             THEN :E                          -- => auto-failover promotes me
                             ELSE home_env                    -- else leave home unchanged
                           END,
       updated_at        = now()
 WHERE worker_id = :W
   AND (
         -- (a) NORMAL: I am the configured home; lease is mine or free.
         (    home_env = :E
          AND (    lease_holder = :E
                OR lease_holder IS NULL
                OR lease_expires_at IS NULL
                OR lease_expires_at < now()))
      OR
         -- (b) AUTO-FAILOVER: the home env held the lease and went silent.
         (    home_env <> :E
          AND lease_holder = home_env
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < now())
       )
 RETURNING worker_id, home_env, lease_holder, lease_expires_at;
```

- **A row returns ⇒ this replica is ACTIVE.** By construction the returned row
  always carries `home_env = E`: case (a) is only true when `E` is already the
  home, and case (b) promotes `E` to home inside the same statement.
- **No row returns ⇒ this replica is STANDBY.** Another environment holds a valid
  lease, or this replica is a non-home env that has nothing to fail over to. It
  sleeps and re-ticks.

The **defining property** is the **deliberate absence of a third branch**: there
is **no** predicate clause that lets a *non-home* environment claim a *merely
unclaimed* lease (a free lease that the home did *not* itself just hold). That is
the asymmetry that converts a symmetric, flapping lease into a non-flapping one.

---

## 4. Detailed Description

### 4.1 The four operating modes (one predicate produces all four)

| Mode | Pre-state | Predicate branch taken | Outcome |
|------|-----------|------------------------|---------|
| **Active claim/refresh** | `home_env = E`, lease mine/free | (a) | Row returns; `E` keeps/takes lease, claims work. |
| **Standby** | another env holds a valid lease | none matches | No row; `E` sleeps. |
| **Auto-failover** | `home_env = B`, B silent > TTL | (b) | Row returns; `home_env` flips to `E`; `E` becomes home and active. |
| **Graceful failback (yield)** | operator flipped `home_env` from `E` to `A` | none matches | `E` stops matching, ceases refresh, lease lapses ≤ TTL; `A` claims via (a). |

The same `UPDATE` statement, evaluated by whichever replica ticks, realizes every
mode. No replica needs to know the global state; it only needs its own `E` and the
row.

### 4.2 Why failback does not flap (the central argument)

When the operator flips `home_env` from `E` to `A`:

- On `E`'s next tick, branch (a) requires `home_env = E` — now false. Branch (b)
  requires `home_env <> E AND lease_holder = home_env AND expired` — but the lease
  is currently held by `E` (`lease_holder = E`, not `home_env = A`) and is **not
  expired** (E was just refreshing it). So **neither branch matches**: `E` gets no
  row and **stops refreshing**. Its lease lapses within one TTL.
- On `A`'s ticks, branch (a) requires `home_env = A` (true) and the lease to be
  mine-or-free. While `E`'s lease is still valid, (a)'s "mine or free" sub-clause
  is false, so `A` waits. Once `E`'s lease lapses, (a) becomes true and `A` claims.
- `E` can **never** re-acquire: there is no branch by which a non-home env claims a
  free lease, and branch (b) requires the lease to have been held by the *home*
  (`A`), not by `E`. So `E` cannot self-re-promote off the lease it just freed.

Convergence is therefore **monotone**: exactly one handover, bounded by one TTL,
with no oscillation. This is the property the symmetric naïve lease lacks.

### 4.3 The in-flight heartbeat (long-task safety, R6)

A single tick may start a task far longer than the poll interval (e.g. a build).
Without renewal, the active lease would lapse mid-task and a standby would
auto-fail-over while the original is still running — dual-active. To prevent this,
the active replica starts an **in-flight heartbeat** when it begins a task: a timer
that re-runs the same compare-and-set every `heartbeat` interval until the task
finishes. The invariant **`TTL ≥ 2 × heartbeat`** guarantees the lease tolerates
one missed/slow heartbeat and only lapses on the second consecutive miss — at which
point the active replica is genuinely wedged and yielding is correct. If a
heartbeat observes `home_env ≠ E` (the operator failed it back mid-task), the
replica logs the loss and finishes only the **in-flight** unit of work, claiming no
new work. Heartbeat refresh failures are **swallowed** (a lapsed lease yields to a
standby, which is the safe direction).

### 4.4 Seeding and idempotent row creation

The first replica to start seeds the row idempotently:

```sql
INSERT INTO fleet_home (worker_id, home_env, lease_holder, lease_expires_at)
VALUES (:W, :E, NULL, NULL)
ON CONFLICT (worker_id) DO NOTHING;
```

This sets the initial home to the first starter without overwriting an existing
configured home, so re-seeding is harmless.

### 4.5 The pre-poll gate

Acquisition is wired as a **pre-poll gate**: a worker first runs the gate; only if
a row returns does it proceed to claim a unit of work. The gate **does not weaken**
the per-unit work-claim, which still runs under `SELECT … FOR UPDATE SKIP LOCKED`
inside the same shared DB. The lease provides **environment-level** single-active
selection; `SKIP LOCKED` provides **row-level** double-claim safety. They are
independent and composable: even in the (transient, ≤ TTL) window where two
environments might both believe they are active during a failover, `SKIP LOCKED`
prevents two replicas from claiming the same work row.

### 4.6 Fail-safe on DB loss (R7)

If a replica cannot reach the shared DB, the gate catches the error and **returns
"standby"** (do not act). The lease the replica was holding lapses naturally after
TTL, and a reachable standby auto-fails-over. Loss of the coordination substrate
therefore degrades to *fewer* active replicas, never *more* — fail-closed with
respect to the single-active invariant.

### 4.7 Configuration surface

| Parameter | Meaning | Default posture |
|-----------|---------|-----------------|
| `GATING_ENABLED` | Master on/off; off ⇒ the gate is a no-op (always active). | Off until a second cluster joins. |
| `ENV_ID` (`E`) | This replica's environment id. | Required when enabled; absence ⇒ gate bypassed (fail-safe for single-cluster). |
| `HEARTBEAT_MS` | In-flight refresh cadence. | One poll interval. |
| `TTL_MS` | Lease lifetime; **must be ≥ 2 × heartbeat**. | `2 × heartbeat`. |
| Empirically-tuned cadence/jitter values | Production heartbeat/TTL tuning, retry/backoff, cooldown constants. | **[WITHHELD — trade secret]** |

---

## 5. Data Model

```sql
CREATE TABLE fleet_home (
  worker_id         VARCHAR(200) PRIMARY KEY,   -- one logical worker per row
  home_env          VARCHAR(64)  NOT NULL,      -- configured home environment
  lease_holder      VARCHAR(64),                -- env currently holding the lease (NULL = free)
  lease_expires_at  TIMESTAMPTZ,                -- NULL or past = expired/free
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now()
);
```

The row is the entire coordination state. There is no separate lock table, no
sidecar, no external lock service. Single-active selection across N clusters costs
**one row and one UPDATE per tick**.

---

## 6. Advantages / Effect

- **Cross-cluster single-active without any cluster-scoped coordinator** — works
  where a k8s `Lease` cannot, using only a shared DB both clusters already address.
- **Non-flapping graceful failback** — the asymmetric predicate converges to the
  configured home in one TTL with a single handover, eliminating the oscillation
  inherent to symmetric DB leases.
- **One statement, four behaviors** — normal claim, standby, crash auto-failover,
  and graceful yield are all produced by one race-free compare-and-set; no
  read-then-write window, no separate failover controller.
- **Bounded, tunable recovery** — `TTL ≥ 2 × heartbeat` makes crash-failover time
  and missed-heartbeat tolerance explicit and configurable.
- **Long-task safe** — the in-flight heartbeat keeps the active lease warm across
  multi-minute tasks; no dual-active mid-task.
- **Fail-closed on substrate loss** — DB loss yields, never self-promotes.
- **Composable with row-level safety** — independent of, and additive to,
  `SELECT … FOR UPDATE SKIP LOCKED` on the work queue.
- **Zero new infrastructure** — no Consul/etcd/ZooKeeper; reuses the application's
  existing relational database.

---

## 7. Enumerated Inventive Aspects

1. A method for **cross-cluster active/standby gating** of a single logical worker
   replicated across two or more disjoint Kubernetes clusters, using a **row in a
   shared relational database** as the coordination substrate in place of a
   cluster-scoped leader-election primitive.
2. The method of aspect 1 wherein the shared-database row carries a **configured
   home-environment field**, a **current lease-holder field**, and a **lease-expiry
   field** for the logical worker.
3. The method of aspect 1 wherein each replica is parameterized by its own
   **environment identifier**, and acquisition/refresh of the lease is performed by
   a **single atomic compare-and-set statement** that returns the row on success
   and nothing on failure, with no read-then-write window.
4. The method of aspect 3 wherein the compare-and-set predicate matches in
   **exactly two cases**: (a) the caller is the configured home and the lease is
   held by the caller or is free/expired; or (b) the caller is **not** the home but
   the **home environment itself** previously held the lease and allowed it to
   expire.
5. The method of aspect 4 wherein the predicate **deliberately excludes** any case
   in which a **non-home** environment claims a **merely-unclaimed** lease (one not
   last held by the home), thereby preventing a yielding environment from
   re-promoting itself off a freed lease.
6. The method of aspect 4 wherein, in case (b) (auto-failover), the **same**
   compare-and-set statement **atomically promotes** the caller to the home by
   setting the home-environment field to the caller's environment identifier.
7. The method of aspect 6 wherein, in case (a) (normal claim/refresh), the
   home-environment field is **left unchanged**, so that the home is reassigned
   only via the auto-failover branch and never by a normal refresh.
8. The method of aspect 4 wherein a returned row is guaranteed by construction to
   carry a home-environment field equal to the caller's environment identifier, so
   that "row returned" is a sufficient and self-consistent signal of active status.
9. The method of aspect 1 wherein **graceful failback** is effected by an operator
   changing only the configured home-environment field, after which the previously
   active environment **ceases to match the compare-and-set predicate**, stops
   refreshing, and lets its lease lapse within one lease lifetime, whereupon the
   newly-configured home claims via case (a) — yielding **non-flapping**,
   single-handover convergence.
10. The method of aspect 1 further comprising an **in-flight heartbeat** that
    re-issues the compare-and-set on a cadence while a task longer than the poll
    interval executes, keeping the active lease warm across the task.
11. The method of aspect 10 wherein the lease lifetime is constrained to be **at
    least twice the heartbeat cadence**, so the lease tolerates one missed/slow
    heartbeat and only lapses on a second consecutive miss.
12. The method of aspect 10 wherein, if a heartbeat observes that the
    home-environment field no longer equals the caller, the caller **finishes only
    the in-flight unit of work and claims no new work**.
13. The method of aspect 1 wherein, upon loss of connectivity to the shared
    database, a replica **yields** (returns standby) rather than assuming activity,
    so that substrate loss reduces the number of active replicas (fail-closed on
    the single-active invariant).
14. The method of aspect 1 wherein the lease gate provides **environment-level**
    single-active selection that is **composed with, and independent of**, a
    **row-level** work-claim performed under `SELECT … FOR UPDATE SKIP LOCKED`, so
    that even during a transient bounded-time overlap no two replicas claim the
    same unit of work.
15. The method of aspect 1 wherein the worker row is created idempotently by the
    first-starting replica via an insert with `ON CONFLICT (worker_id) DO NOTHING`,
    seeding the home to the first starter without overwriting an existing configured
    home.
16. The method of aspect 1 wherein the gate is gated by a master enable flag such
    that, when disabled or when the environment identifier is unset, the gate is a
    no-op and a single-cluster deployment is unaffected (fail-safe default).
17. A non-transitory computer-readable medium and a system embodying the method of
    any of aspects 1–16, comprising a shared relational database holding the
    per-worker row and a plurality of worker replicas executing in disjoint
    clusters, each issuing the single compare-and-set per tick.

---

## 8. Prior Art

See [docs/PRIOR-ART.md](docs/PRIOR-ART.md) for the full landscape and delta table.
The closest known art is lease-based leader election (US 9,984,140 B1),
replicated-database failover (US 8,856,583), a contemporaneous public article
describing cross-cluster leader election on shared PostgreSQL, Kubernetes `Lease`/
`Endpoints` leader election, Consul/etcd sessions, PostgreSQL advisory locks, and
`SELECT … FOR UPDATE SKIP LOCKED`. None of these discloses the **asymmetric,
non-self-re-promote failback expressed inside a single compare-and-set** that is
the distinctive contribution here.

## 9. Honesty Attestation

The searches in this disclosure are directional, not exhaustive. No formal
freedom-to-operate or professional novelty search was commissioned. An independent
screen rated this subject matter low for patentability (the DB-row + TTL + CAS
leader-election substrate is textbook art and a contemporaneous public article
describes an identical shared-PostgreSQL cross-cluster leader election); the
purpose of this document is to place a clear, dated, enabling technical description
in the public domain, not to assert the validity of any claim.

---

*Gus IT LLC, Florida, USA — Technical Defensive Publication — 2026-06-26.*
