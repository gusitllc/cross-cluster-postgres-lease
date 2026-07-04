# Figures

*All Mermaid figures referenced by [../DEFENSIVE-PUBLICATION.md](../DEFENSIVE-PUBLICATION.md),
collected with captions. They render natively on GitHub.*

---

## Figure 1 — System architecture

One logical worker is replicated across two disjoint clusters (cloud + on-prem).
A native Kubernetes `Lease` is cluster-scoped and cannot span them; the **only**
shared substrate both reach is the shared PostgreSQL database, which holds **one
`fleet_home` row** per logical worker. Each replica ticks the same compare-and-set
against that row.

```mermaid
flowchart TB
    subgraph ClusterA["Cluster A (e.g. cloud AKS)"]
        WA["Worker replica<br/>ENV_ID = A"]
        LA["k8s Lease (A)<br/>cluster-scoped — INVISIBLE to B"]
    end
    subgraph ClusterB["Cluster B (e.g. on-prem)"]
        WB["Worker replica<br/>ENV_ID = B"]
        LB["k8s Lease (B)<br/>cluster-scoped — INVISIBLE to A"]
    end

    DB[("Shared PostgreSQL<br/><b>fleet_home</b> row<br/>(worker_id, home_env,<br/>lease_holder, lease_expires_at)")]

    WA -- "single CAS per tick" --> DB
    WB -- "single CAS per tick" --> DB
    DB -- "row returned ⇒ ACTIVE / no row ⇒ STANDBY" --> WA
    DB -- "row returned ⇒ ACTIVE / no row ⇒ STANDBY" --> WB

    WA -. "cannot see" .- LB
    WB -. "cannot see" .- LA
```

---

## Figure 2 — Acquisition decision (the single compare-and-set)

The exact predicate evaluated by one tick. Exactly two branches can match; there
is **no** branch by which a non-home environment claims a merely-unclaimed lease —
that omission is the disclosure's defining property.

```mermaid
flowchart TD
    START([Tick: replica E runs the CAS<br/>on fleet_home WHERE worker_id = W])
    START --> Q1{home_env = E ?}

    Q1 -- yes --> Q2{lease mine OR free?<br/>holder=E / NULL / expired}
    Q2 -- yes --> A["BRANCH (a) NORMAL<br/>claim/refresh; home_env UNCHANGED"]
    Q2 -- no --> NOROW1["no match"]

    Q1 -- no --> Q3{home env held it<br/>AND it expired?<br/>holder=home_env AND expired}
    Q3 -- yes --> B["BRANCH (b) AUTO-FAILOVER<br/>promote: home_env := E"]
    Q3 -- no --> NOROW2["no match<br/>(incl. free-but-not-home: NO branch)"]

    A --> ROW["RETURNING row ⇒ ACTIVE<br/>(row.home_env = E by construction)"]
    B --> ROW
    NOROW1 --> NULL["no row ⇒ STANDBY (sleep)"]
    NOROW2 --> NULL
```

---

## Figure 3 — Lifecycle state machine (active / standby / failover / failback)

The four modes a replica passes through, all driven by the same statement. The
failback edge is the non-flapping one: a yielding env can only leave, never
re-enter, the active state off the lease it freed.

```mermaid
stateDiagram-v2
    [*] --> Standby
    Standby: STANDBY (warm) — no row returned
    Active: ACTIVE — row returned, home_env = E

    Standby --> Active: branch (a) I am home and lease free\nOR branch (b) home silent > TTL (auto-failover, promote me)
    Active --> Active: heartbeat refresh keeps lease warm
    Active --> Standby: heartbeat/refresh fails > TTL (crash) — lease lapses
    Active --> Yield: operator flips home_env away from E
    Yield: YIELDING — predicate no longer matches; stop refreshing
    Yield --> Standby: lease lapses <= 1 TTL; cannot self-re-promote
    Standby --> [*]: (gating disabled)

    note right of Yield
      No predicate branch lets a non-home
      env claim a free lease, so E cannot
      flap the home back. Convergence is
      monotone: one handover, <= 1 TTL.
    end note
```

---

## Figure 4 — Non-flapping failback timeline (sequence)

Operator returns the home from B to A. B stops matching, lets its lease lapse,
and A claims exactly once — no oscillation. Contrast: a symmetric naïve lease
would let B re-grab the free lease and flap.

```mermaid
sequenceDiagram
    participant Op as Operator
    participant A as Replica A (becoming home)
    participant DB as Shared fleet_home row
    participant B as Replica B (yielding)

    Note over DB: home_env=B, lease_holder=B (valid)
    Op->>DB: SET home_env = A   (graceful failback)
    B->>DB: CAS tick
    Note over DB: branch(a) needs home_env=B (now false)<br/>branch(b) needs holder=home_env (holder=B,home=A → false)
    DB-->>B: no row ⇒ B STOPS refreshing
    A->>DB: CAS tick
    Note over DB: branch(a) home_env=A ✓ but lease still B's & valid → no row yet
    DB-->>A: no row (wait)
    Note over DB: B's lease lapses (<= 1 TTL)
    A->>DB: CAS tick
    Note over DB: branch(a) home_env=A ✓ AND lease expired ✓
    DB-->>A: ROW ⇒ A ACTIVE (single handover)
    B->>DB: CAS tick (later)
    DB-->>B: no row — B can never re-promote off the freed lease
```

---

## Figure 5 — In-flight heartbeat keeps a long task safe

While a task runs longer than the poll interval, the active replica re-issues the
CAS on the heartbeat cadence. With `TTL ≥ 2 × heartbeat`, one missed beat is
tolerated; only a second consecutive miss lapses the lease and triggers failover.

```mermaid
sequenceDiagram
    participant W as Active replica (E)
    participant DB as fleet_home row
    participant S as Standby replica

    W->>DB: claim work (gate passed, row returned)
    W->>W: start long task (e.g. multi-minute build)
    loop every heartbeat (TTL >= 2x)
        W->>DB: CAS refresh — lease_expires_at = now()+TTL
        DB-->>W: row (lease warm)
    end
    Note over S: standby keeps ticking — sees a valid lease → no row → sleeps
    W->>W: task done → stop heartbeat
    Note over W,S: lease lapses naturally next interval if W idles;<br/>if W crashed mid-task, lapse <= TTL → S auto-fails-over
```

---

## Figure 6 — Composition with row-level SKIP LOCKED

The lease gives environment-level single-active selection; `FOR UPDATE SKIP
LOCKED` on the work queue gives row-level double-claim safety. Even in the
transient (≤ TTL) overlap during a failover, no two replicas claim the same work
row.

```mermaid
flowchart LR
    GATE["Pre-poll gate<br/>(cross-cluster lease CAS)"] -->|row returned| CLAIM["Work-claim<br/>SELECT ... FOR UPDATE<br/>SKIP LOCKED"]
    GATE -->|no row| SLEEP["sleep / re-tick"]
    CLAIM --> WORK["execute one unit of work"]
    subgraph Layers["two independent safety layers"]
      L1["L1: environment-level<br/>(lease) — at most one active env"]
      L2["L2: row-level<br/>(SKIP LOCKED) — no double work-claim<br/>even during transient overlap"]
    end
    GATE -.-> L1
    CLAIM -.-> L2
```
