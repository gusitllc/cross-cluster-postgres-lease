-- Cross-Cluster Postgres Lease — relational data model + the canonical statement
-- (illustrative). Companion to DEFENSIVE-PUBLICATION.md. PostgreSQL dialect.
-- AGPL-3.0-or-later or a commercial license from Gus IT LLC. Copyright 2026 Gus IT LLC (Florida, USA).
--
-- ONE row per logical worker is the entire coordination state. No separate lock
-- table, no sidecar, no external lock service. Single-active selection across N
-- disjoint clusters costs one row and one UPDATE per tick.

CREATE TABLE IF NOT EXISTS fleet_home (
  worker_id         VARCHAR(200) PRIMARY KEY,   -- one logical worker per row
  home_env          VARCHAR(64)  NOT NULL,      -- configured home environment
  lease_holder      VARCHAR(64),                -- env currently holding the lease (NULL = free)
  lease_expires_at  TIMESTAMPTZ,                -- NULL or past = expired/free
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Idempotent seed: the first-starting replica seeds the home without overwriting
-- an existing configured home (re-seeding is harmless).
-- INSERT INTO fleet_home (worker_id, home_env, lease_holder, lease_expires_at)
-- VALUES (:worker, :env, NULL, NULL)
-- ON CONFLICT (worker_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- THE SINGLE ATOMIC COMPARE-AND-SET (run by replica :env every tick).
-- A returned row => this replica is ACTIVE (and row.home_env = :env by
-- construction). No row => STANDBY. :ttl is an interval, e.g. '2000 ms'.
--
-- The predicate matches in EXACTLY TWO cases:
--   (a) NORMAL  : I am the configured home and the lease is mine or free.
--   (b) FAILOVER: I am NOT the home, but the home env itself held the lease and
--                 let it expire -> the CASE atomically promotes me (home := me).
-- There is DELIBERATELY no branch for a non-home env claiming a merely-unclaimed
-- lease; that omission makes graceful failback non-flapping.
-- ---------------------------------------------------------------------------
-- UPDATE fleet_home
--    SET lease_holder     = :env,
--        lease_expires_at = now() + :ttl::interval,
--        home_env         = CASE
--                             WHEN home_env <> :env
--                              AND lease_holder = home_env
--                              AND lease_expires_at IS NOT NULL
--                              AND lease_expires_at < now()
--                             THEN :env          -- (b) auto-failover promotes me
--                             ELSE home_env      -- (a) normal: home unchanged
--                           END,
--        updated_at       = now()
--  WHERE worker_id = :worker
--    AND (
--          -- (a) I am the configured home: claim/refresh while mine or free.
--          (   home_env = :env
--          AND (   lease_holder = :env
--               OR lease_holder IS NULL
--               OR lease_expires_at IS NULL
--               OR lease_expires_at < now()))
--       OR
--          -- (b) Auto-failover: home env held the lease and went silent.
--          (   home_env <> :env
--          AND lease_holder = home_env
--          AND lease_expires_at IS NOT NULL
--          AND lease_expires_at < now())
--        )
--  RETURNING worker_id, home_env, lease_holder, lease_expires_at;
--
-- INVARIANT: choose :ttl >= 2 x heartbeat cadence so the lease tolerates one
-- missed/slow heartbeat and only lapses on a second consecutive miss.
--
-- COMPOSITION: this lease gives ENVIRONMENT-level single-active selection. The
-- per-unit work claim still runs under SELECT ... FOR UPDATE SKIP LOCKED on the
-- work queue, giving ROW-level double-claim safety independently and additively.
