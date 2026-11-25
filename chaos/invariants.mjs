// Invariant checks over client-observed pass histories.
//
// Every time below except admittedAtRedis is the load generator's own clock, so intervals
// from different passes compare directly. A violation is reported only when the client saw
// it, which makes the counts a lower bound on what Redis actually did.
//
// Pass record:
//   sequence                  join sequence issued by Redis
//   ambiguousJoin             the user's previous join attempt failed in a way that may have landed
//   joinStart, joinEnd        client time around the join call
//   admittedAtRedis           admittedAt from the first ADMITTED response (Redis clock)
//   firstSeenAdmitted         client time of the first ADMITTED response
//   lastSeenAdmitted          client time of the last ADMITTED response
//   lastSeenAlive             client time of the last WAITING or ADMITTED response
//   lastOkAt                  client time of the last successful call on this pass
//   end                       { kind: 'left' | 'expired' | 'lost' | 'running', at }

/**
 * Peak number of passes the clients saw admitted at the same moment.
 * An interval runs from the first to the last ADMITTED response of a pass, so every
 * pass counted at a moment was confirmed admitted both before and after it.
 */
export function peakAdmitted(passes) {
  const edges = [];
  for (const pass of passes) {
    if (pass.firstSeenAdmitted === undefined) continue;
    edges.push([pass.firstSeenAdmitted, 1], [pass.lastSeenAdmitted, -1]);
  }
  // At equal times, add before removing: both responses held at that instant
  edges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  let current = 0;
  let peak = 0;
  for (const [, delta] of edges) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/**
 * Pairs where A holds a lower join sequence, was still in line, and B got in first.
 * The sequence is the order Redis processed the joins, which is the promised admission order.
 * `settleMs` absorbs polling delay: A must be seen alive and unadmitted that long after B.
 */
export function orderInversions(passes, settleMs) {
  const admitted = passes.filter((pass) => pass.firstSeenAdmitted !== undefined);
  const inversions = [];

  for (const a of passes) {
    for (const b of admitted) {
      if (a.sequence >= b.sequence) continue;

      const aAdmittedLater =
        a.admittedAtRedis !== undefined && a.admittedAtRedis > b.admittedAtRedis;
      const aStillWaiting =
        a.admittedAtRedis === undefined && a.lastSeenAlive > b.firstSeenAdmitted + settleMs;
      if (aAdmittedLater || aStillWaiting) inversions.push({ earlier: a, later: b });
    }
  }
  return inversions;
}

/**
 * Pairs where A finished joining before B started a fresh join, yet B's sequence is not higher.
 * The join counter moved backwards, which means a failover dropped acknowledged writes.
 *
 * A join retried after an ambiguous failure (a timeout that may have landed) can return the
 * pass the first attempt created, with its earlier sequence, so those are excluded.
 */
export function sequenceRollbacks(passes) {
  const rollbacks = [];
  for (const a of passes) {
    for (const b of passes) {
      if (a === b || b.ambiguousJoin || a.joinEnd >= b.joinStart) continue;
      if (b.sequence <= a.sequence) rollbacks.push({ earlier: a, later: b });
    }
  }
  return rollbacks;
}

/**
 * Admitted passes that ended without the user leaving, while heartbeats were still landing.
 * An expiry after an outage longer than the session TTL is expiry by design and is not counted.
 */
export function evictions(passes, sessionTtlMs) {
  return passes.filter((pass) => {
    if (pass.firstSeenAdmitted === undefined) return false;
    if (pass.end.kind === 'lost') return true;
    return pass.end.kind === 'expired' && pass.end.at - pass.lastOkAt < sessionTtlMs;
  });
}

/** Waiting passes Redis forgot: the user lost their place in line */
export function lostWaiting(passes) {
  return passes.filter((pass) => pass.firstSeenAdmitted === undefined && pass.end.kind === 'lost');
}

/** Run every check and summarize */
export function check(passes, { capacity, sessionTtlMs, settleMs }) {
  const peak = peakAdmitted(passes);
  const inversions = orderInversions(passes, settleMs);
  const rollbacks = sequenceRollbacks(passes);
  const evicted = evictions(passes, sessionTtlMs);
  const lost = lostWaiting(passes);

  return {
    passes: passes.length,
    admittedPasses: passes.filter((pass) => pass.firstSeenAdmitted !== undefined).length,
    violations: {
      capacityExceeded: Math.max(0, peak - capacity),
      orderInversions: inversions.length,
      sequenceRollbacks: rollbacks.length,
      evictions: evicted.length,
    },
    lostWaitingPasses: lost.length,
    ambiguousJoins: passes.filter((pass) => pass.ambiguousJoin).length,
    peakAdmitted: peak,
    // Full timelines, so a violation can be diagnosed from the report alone
    samples: {
      inversions: inversions.slice(0, 5),
      rollbacks: rollbacks.slice(0, 5),
      evictions: evicted.slice(0, 5),
      lostWaiting: lost.slice(0, 5),
    },
  };
}
