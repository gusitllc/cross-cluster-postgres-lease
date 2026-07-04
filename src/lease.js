'use strict';

/**
 * Cross-Cluster Postgres Lease — clean-room, illustrative reference implementation.
 *
 * Defensive publication companion code. Demonstrates the disclosed method:
 *   - one shared-database row per logical worker (worker_id, home_env,
 *     lease_holder, lease_expires_at)
 *   - a SINGLE atomic compare-and-set that encodes BOTH normal active-claim AND
 *     auto-failover promotion, and DELIBERATELY omits the branch by which a
 *     non-home environment could claim a merely-unclaimed lease
 *   - non-flapping graceful failback (a yielding env cannot self-re-promote)
 *   - an in-flight heartbeat with the invariant TTL >= 2 * heartbeat
 *   - fail-closed yield on substrate (DB) loss
 *
 * This is original, dependency-free, illustrative code — NOT production code.
 * The store here is an in-memory object that models ONE shared SQL row; the SQL
 * dialect of the equivalent statement is in src/schema.sql. The compare-and-set
 * is re-expressed in JS exactly as the SQL WHERE/CASE so the two agree.
 *
 * Dual-licensed AGPL-3.0-or-later or a commercial license from Gus IT LLC.
 * Copyright 2026 Gus IT LLC (Florida, USA).
 */

/**
 * Create a lease engine over a shared store.
 *
 * @param {object} opts
 * @param {() => number} [opts.now]        injectable clock (ms epoch) for tests
 * @param {object}       [opts.store]      shared store (default: in-memory)
 * @param {number}       [opts.heartbeatMs]
 * @param {number}       [opts.ttlMs]      MUST be >= 2 * heartbeatMs (asserted)
 */
function createEngine(opts = {}) {
  const now = opts.now || (() => Date.now());
  const heartbeatMs = opts.heartbeatMs || 1000;
  const ttlMs = opts.ttlMs || heartbeatMs * 2;
  if (ttlMs < heartbeatMs * 2) {
    throw new Error('invariant violated: ttlMs must be >= 2 * heartbeatMs');
  }
  // The shared store models exactly ONE SQL table: rows keyed by worker_id.
  const store = opts.store || createMemoryStore();

  /**
   * Idempotently seed the row for a worker, home = this env, lease free.
   * Equivalent to: INSERT ... ON CONFLICT (worker_id) DO NOTHING.
   */
  function ensureRow(workerId, envId) {
    store.insertIfAbsent({
      worker_id: workerId,
      home_env: envId,
      lease_holder: null,
      lease_expires_at: null,
      updated_at: now(),
    });
  }

  /**
   * The single atomic compare-and-set. Returns the updated row (always with
   * home_env === envId) when this env may be ACTIVE, or null for STANDBY.
   *
   * This mirrors the SQL UPDATE ... WHERE ... RETURNING in src/schema.sql:
   *   (a) NORMAL: home_env = E AND lease is mine/free  -> claim/refresh, home unchanged
   *   (b) FAILOVER: home_env != E AND lease_holder = home_env AND expired -> promote E
   * There is NO branch for a non-home env claiming a merely-unclaimed lease.
   */
  function acquire(workerId, envId) {
    return store.atomicUpdate(workerId, (row) => {
      if (!row) return null;
      const t = now();
      const expired =
        row.lease_expires_at === null || row.lease_expires_at < t;

      const branchA =
        row.home_env === envId &&
        (row.lease_holder === envId ||
          row.lease_holder === null ||
          expired);

      const branchB =
        row.home_env !== envId &&
        row.lease_holder === row.home_env &&
        row.lease_expires_at !== null &&
        row.lease_expires_at < t;

      if (!branchA && !branchB) return null; // -> STANDBY

      const next = {
        ...row,
        lease_holder: envId,
        lease_expires_at: t + ttlMs,
        // home_env reassigned ONLY in the auto-failover branch:
        home_env: branchB ? envId : row.home_env,
        updated_at: t,
      };
      return next; // committed by the store; returned to caller => ACTIVE
    });
  }

  /**
   * Pre-poll gate: true iff this env should claim work this tick.
   * Fail-closed: any store error -> yield (return false / STANDBY).
   */
  function gate(workerId, envId) {
    try {
      ensureRow(workerId, envId);
      const row = acquire(workerId, envId);
      if (!row) return { active: false, reason: 'standby' };
      if (row.home_env !== envId) {
        // Defensive: acquire only ever returns home_env === envId.
        return { active: false, reason: 'unexpected-home' };
      }
      return { active: true, row };
    } catch (e) {
      // DB unreachable -> yield; lease lapses -> a reachable standby fails over.
      return { active: false, reason: 'db-error', error: e.message };
    }
  }

  /**
   * Start an in-flight heartbeat for a long task. Returns stop().
   * Refresh failures are swallowed (a lapsed lease yields — the safe direction).
   */
  function startHeartbeat(workerId, envId, onLost) {
    const timer = setInterval(() => {
      try {
        const row = acquire(workerId, envId);
        if (!row || row.home_env !== envId) onLost && onLost();
      } catch (_e) {
        /* swallow: lapse -> failover */
      }
    }, heartbeatMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }

  /** Operator action: graceful failback — set the configured home. */
  function setHome(workerId, newHomeEnv) {
    store.atomicUpdate(workerId, (row) =>
      row ? { ...row, home_env: newHomeEnv, updated_at: now() } : null);
  }

  function readRow(workerId) {
    return store.read(workerId);
  }

  return { ensureRow, acquire, gate, startHeartbeat, setHome, readRow, ttlMs, heartbeatMs };
}

/**
 * Trivial in-memory store modelling ONE SQL row per worker_id with an
 * atomicUpdate that applies a transform and commits — standing in for an
 * `UPDATE ... WHERE ... RETURNING` executed by the database engine.
 */
function createMemoryStore() {
  const rows = new Map();
  return {
    insertIfAbsent(row) {
      if (!rows.has(row.worker_id)) rows.set(row.worker_id, { ...row });
    },
    read(workerId) {
      const r = rows.get(workerId);
      return r ? { ...r } : null;
    },
    atomicUpdate(workerId, transform) {
      const current = rows.get(workerId) || null;
      const next = transform(current ? { ...current } : null);
      if (next === null) return null;          // predicate did not match
      rows.set(workerId, { ...next });
      return { ...next };                      // RETURNING row
    },
  };
}

module.exports = { createEngine, createMemoryStore };
