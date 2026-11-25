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

  it('ignores passes never seen admitted', () => {
    assert.equal(peakAdmitted([pass({ lastSeenAlive: 50 })]), 0);
  });
});

describe('orderInversions', () => {
  it('flags a lower sequence admitted after a higher one', () => {
    const a = admitted('a', 200, 300, { sequence: 1 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.deepEqual(orderInversions([a, b], 1000), [{ earlier: a, later: b }]);
  });

  it('flags a lower sequence still waiting well after a higher one got in', () => {
    const a = pass({ passId: 'a', sequence: 1, lastSeenAlive: 5000 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).length, 1);
  });

  it('allows polling delay before calling a waiter overtaken', () => {
    const a = pass({ passId: 'a', sequence: 1, lastSeenAlive: 900 });
    const b = admitted('b', 100, 150, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).length, 0);
  });

  it('follows the sequence, not the client-observed join time', () => {
    // b's first attempt timed out but landed first, so its retry returned the earlier pass
    const a = admitted('a', 200, 300, { sequence: 2, joinStart: 0, joinEnd: 10 });
    const b = admitted('b', 100, 150, { sequence: 1, joinStart: 20, joinEnd: 30 });
    assert.equal(orderInversions([a, b], 1000).length, 0);
  });

  it('accepts admission in the same batch', () => {
    const a = admitted('a', 100, 300, { sequence: 1 });
    const b = admitted('b', 100, 300, { sequence: 2 });
    assert.equal(orderInversions([a, b], 1000).length, 0);
  });
});

describe('sequenceRollbacks', () => {
  it('flags a fresh join that got a sequence not above an earlier finished join', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 10 });
    const b = pass({ passId: 'b', sequence: 5, joinStart: 20, joinEnd: 30 });
    assert.deepEqual(sequenceRollbacks([a, b]), [{ earlier: a, later: b }]);
  });

  it('excludes a join retried after an ambiguous failure', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 10 });
    const b = pass({ passId: 'b', sequence: 3, joinStart: 20, joinEnd: 30, ambiguousJoin: true });
    assert.equal(sequenceRollbacks([a, b]).length, 0);
  });

  it('ignores joins that overlapped in time', () => {
    const a = pass({ passId: 'a', sequence: 5, joinStart: 0, joinEnd: 25 });
    const b = pass({ passId: 'b', sequence: 4, joinStart: 20, joinEnd: 30 });
    assert.equal(sequenceRollbacks([a, b]).length, 0);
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
