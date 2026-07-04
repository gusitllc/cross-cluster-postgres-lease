'use strict';

/**
 * Worked example + self-check for the Cross-Cluster Postgres Lease engine.
 *
 * Drives one shared row with two environments A and B and asserts:
 *   - single-active under normal operation
 *   - standby for the non-home env while the home holds a valid lease
 *   - crash auto-failover (home goes silent past TTL)
 *   - NON-FLAPPING graceful failback (yielding env cannot self-re-promote)
 *   - fail-closed yield on DB loss
 *
 * Run:  node src/example.js
 * Exit code 0 = all assertions passed.  AGPL-3.0-or-later or a commercial license
 * from Gus IT LLC. Copyright 2026 Gus IT LLC.
 */

const { createEngine, createMemoryStore } = require('./lease');

let passed = 0, failed = 0;
function check(label, got, want) {
  const ok = got === want;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (got ${got}, want ${want})`);
  ok ? passed++ : failed++;
}

// Deterministic, advanceable clock so TTL/expiry tests are stable.
let clock = 0;
const now = () => clock;
const advance = (ms) => { clock += ms; };

const HEARTBEAT = 1000;
const TTL = 2000; // == 2 * heartbeat (the invariant)

// One SHARED store, two engines (= two environments / clusters) over the SAME row.
const store = createMemoryStore();
const W = 'logical-worker-1';
const A = createEngine({ now, store, heartbeatMs: HEARTBEAT, ttlMs: TTL });
const B = createEngine({ now, store, heartbeatMs: HEARTBEAT, ttlMs: TTL });

// ── Boot: first starter (A) seeds the row; home = A ──────────────────────────
A.ensureRow(W, 'A');
check('boot: home seeded to first starter A', A.readRow(W).home_env, 'A');

// ── Normal: A is home and active; B is standby ───────────────────────────────
check('A active (home, free lease)', A.gate(W, 'A').active, true);
check('B standby (A holds valid lease)', B.gate(W, 'B').active, false);

// A keeps refreshing within TTL; B stays standby.
advance(HEARTBEAT);
check('A refresh still active', A.gate(W, 'A').active, true);
check('B still standby', B.gate(W, 'B').active, false);

// ── Crash auto-failover: A goes silent past TTL; B promotes itself ───────────
advance(TTL + 1); // A misses two heartbeats -> lease lapses
check('B auto-failover becomes active', B.gate(W, 'B').active, true);
check('home flipped to B by failover branch', B.readRow(W).home_env, 'B');
check('A now standby (B is home with a valid lease)', A.gate(W, 'A').active, false);

// ── Graceful failback: operator sets home back to A (non-flapping) ───────────
// B keeps refreshing right up to the flip.
advance(HEARTBEAT);
B.gate(W, 'B'); // B refreshes, lease valid, held by B, home still B
A.setHome(W, 'A'); // operator: return home to A

// On B's next tick: home_env=A (not B) and lease_holder=B (not home) => no branch.
check('B yields after home flip (cannot match predicate)', B.gate(W, 'B').active, false);
// A waits while B's (now un-refreshed) lease is still valid.
check('A waits while B lease still valid', A.gate(W, 'A').active, false);

// B's lease lapses (B stopped refreshing). A claims via the NORMAL branch.
advance(TTL + 1);
check('A reclaims home via normal branch', A.gate(W, 'A').active, true);
check('home is A again (single handover)', A.readRow(W).home_env, 'A');
// THE KEY ANTI-FLAP ASSERTION: B can never re-promote off the freed lease.
check('B cannot re-promote off freed lease (no flap)', B.gate(W, 'B').active, false);

// ── Fail-closed: DB loss -> yield, not self-promote ──────────────────────────
const brokenStore = {
  insertIfAbsent() {},
  read() { return null; },
  atomicUpdate() { throw new Error('db unreachable'); },
};
const C = createEngine({ now, store: brokenStore, heartbeatMs: HEARTBEAT, ttlMs: TTL });
const res = C.gate(W, 'C');
check('DB loss yields (fail-closed)', res.active, false);
check('DB loss reason is db-error', res.reason, 'db-error');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
