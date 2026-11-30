import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  check,
  evictions,
  lostWaiting,
  orderInversions,
  peakAdmitted,
  sequenceRollbacks,
} from './invariants.mjs';

function pass(overrides) {
  return {
    passId: overrides.passId ?? 'p',
    joinStart: 0,
    joinEnd: 1,
    lastSeenAlive: 0,
    lastOkAt: 0,
    end: { kind: 'running', at: 0 },
    ...overrides,
  };
}

function admitted(id, from, to, extra = {}) {
  return pass({
    passId: id,
    admittedAtRedis: from,
    firstSeenAdmitted: from,
    lastSeenAdmitted: to,
    lastSeenAlive: to,
    lastOkAt: to,
    ...extra,
  });
}

describe('peakAdmitted', () => {
  it('counts overlapping admitted intervals', () => {
    assert.equal(peakAdmitted([admitted('a', 0, 10), admitted('b', 5, 15), admitted('c', 11, 20)]), 2);
  });

  it('counts intervals touching at one instant as overlapping', () => {
    assert.equal(peakAdmitted([admitted('a', 0, 10), admitted('b', 10, 20)]), 2);
  });

  it('extends an interval by protected calls that passed after the last heartbeat', () => {
    assert.equal(peakAdmitted([admitted('a', 0, 10, { lastPassedAt: 20 }), admitted('b', 15, 30)]), 2);
  });

  it('ignores passes never seen admitted', () => {
    assert.equal(peakAdmitted([pass({ lastSeenAlive: 50 })]), 0);
  });
});

describe('orderInversions', () => {
  it('flags a lower sequence admitted after a higher one', () => {
    const a = admitted('a', 200, 300, { sequence: 1 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.deepEqual(orderInversions([a, b], 1000), { count: 1, samples: [{ earlier: a, later: b }] });
  });

  it('flags a lower sequence still waiting well after a higher one got in', () => {
    const a = pass({ passId: 'a', sequence: 1, lastSeenAlive: 5000 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).count, 1);
  });

  it('allows polling delay before calling a waiter overtaken', () => {
    const a = pass({ passId: 'a', sequence: 1, lastSeenAlive: 900 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).count, 0);
  });

  it('follows the sequence, not the client-observed join time', () => {
    // b's first attempt timed out but landed first, so its retry returned the earlier pass
    const a = admitted('a', 200, 300, { sequence: 2, joinStart: 0, joinEnd: 10 });
    const b = admitted('b', 100, 150, { sequence: 1, joinStart: 20, joinEnd: 30 });
    assert.equal(orderInversions([a, b], 1000).count, 0);
  });

  it('accepts admission in the same batch', () => {
    const a = admitted('a', 100, 300, { sequence: 1 });
    const b = admitted('b', 100, 300, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).count, 0);
  });
});

describe('sequenceRollbacks', () => {
  it('flags a fresh join that got a sequence not above an earlier finished join', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 10 });
    const b = pass({ passId: 'b', sequence: 5, joinStart: 20, joinEnd: 30 });
    assert.deepEqual(sequenceRollbacks([a, b]), { count: 1, samples: [{ earlier: a, later: b }] });
  });

  it('excludes a join retried after an ambiguous failure', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 10 });
    const b = pass({ passId: 'b', sequence: 3, joinStart: 20, joinEnd: 30, ambiguousJoin: true });
    assert.equal(sequenceRollbacks([a, b]).count, 0);
  });

  it('ignores joins that overlapped in time', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 25 });
    const b = pass({ passId: 'b', sequence: 4, joinStart: 20, joinEnd: 30 });
    assert.equal(sequenceRollbacks([a, b]).count, 0);
  });
});

// The pairwise definitions the sweep replaced, kept as the reference it must match
function referenceInversions(passes, settleMs) {
  let count = 0;
  for (const a of passes) {
    for (const b of passes) {
      if (b.firstSeenAdmitted === undefined || a.sequence >= b.sequence) continue;
      const aAdmittedLater = a.admittedAtRedis !== undefined && a.admittedAtRedis > b.admittedAtRedis;
      const aStillWaiting =
        a.admittedAtRedis === undefined && a.lastSeenAlive > b.firstSeenAdmitted + settleMs;
      if (aAdmittedLater || aStillWaiting) count += 1;
    }
  }
  return count;
}

function referenceRollbacks(passes) {
  let count = 0;
  for (const a of passes) {
    for (const b of passes) {
      if (a === b || b.ambiguousJoin || a.joinEnd >= b.joinStart) continue;
      if (b.sequence <= a.sequence) count += 1;
    }
  }
  return count;
}

/** Small integer ranges, so equal sequences and times (the boundary cases) come up often */
function randomPasses(random, size) {
  const int = (max) => Math.floor(random() * max);
  return Array.from({ length: size }, (_, i) => {
    const joinStart = int(50);
    const base = pass({
      passId: `p${i}`,
      sequence: int(30),
      ambiguousJoin: random() < 0.2,
      joinStart,
      joinEnd: joinStart + int(10),
      lastSeenAlive: int(100),
    });
    if (random() < 0.5) return base;
    const from = int(80);
    return { ...base, admittedAtRedis: from, firstSeenAdmitted: from + int(5), lastSeenAdmitted: from + 10 };
  });
}

/** Seeded generator, so a failure reproduces */
function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('sweep matches the pairwise definitions', () => {
  it('counts the same pairs on random histories', () => {
    let inversionPairs = 0;
    let rollbackPairs = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const passes = randomPasses(mulberry32(seed), 1 + (seed % 60));
      const inversions = referenceInversions(passes, 7);
      const rollbacks = referenceRollbacks(passes);
      assert.equal(orderInversions(passes, 7).count, inversions, `inversions, seed ${seed}`);
      assert.equal(sequenceRollbacks(passes).count, rollbacks, `rollbacks, seed ${seed}`);
      inversionPairs += inversions;
      rollbackPairs += rollbacks;
    }
    // The comparison means nothing unless the histories actually contain violations
    assert.ok(inversionPairs > 0 && rollbackPairs > 0);
  });

  it('samples only violating pairs', () => {
    const passes = randomPasses(mulberry32(42), 60);
    for (const { earlier, later } of sequenceRollbacks(passes).samples) {
      assert.ok(earlier.joinEnd < later.joinStart && later.sequence <= earlier.sequence && !later.ambiguousJoin);
    }
    for (const { earlier, later } of orderInversions(passes, 7).samples) {
      assert.ok(earlier.sequence < later.sequence);
    }
  });
});

describe('evictions', () => {
  it('flags an admitted pass Redis lost', () => {
    assert.equal(evictions([admitted('a', 0, 10, { end: { kind: 'lost', at: 11 } })], 10_000).length, 1);
  });

  it('flags an expiry while heartbeats were landing', () => {
    const p = admitted('a', 0, 10, { lastOkAt: 10, end: { kind: 'expired', at: 500 } });
    assert.equal(evictions([p], 10_000).length, 1);
  });

  it('accepts an expiry after an outage longer than the session TTL', () => {
    const p = admitted('a', 0, 10, { lastOkAt: 10, end: { kind: 'expired', at: 20_000 } });
    assert.equal(evictions([p], 10_000).length, 0);
  });

  it('accepts leaving', () => {
    assert.equal(evictions([admitted('a', 0, 10, { end: { kind: 'left', at: 11 } })], 10_000).length, 0);
  });
});

describe('check', () => {
  it('reports capacity overflow beyond the limit only', () => {
    const passes = [admitted('a', 0, 10), admitted('b', 0, 10), admitted('c', 0, 10)];
    const report = check(passes, { capacity: 2, sessionTtlMs: 10_000, settleMs: 1000 });
    assert.equal(report.violations.capacityExceeded, 1);
  });

  it('counts lost waiting passes separately from evictions', () => {
    const passes = [pass({ passId: 'w', end: { kind: 'lost', at: 5 } })];
    assert.equal(lostWaiting(passes).length, 1);
    const report = check(passes, { capacity: 2, sessionTtlMs: 10_000, settleMs: 1000 });
    assert.equal(report.violations.evictions, 0);
    assert.equal(report.lostWaitingPasses, 1);
  });
});
