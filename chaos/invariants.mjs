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
//   lastPassedAt              client time of the last assertAdmitted that passed
//   lastSeenAlive             client time of the last WAITING or ADMITTED response
//   lastOkAt                  client time of the last successful call on this pass
//   end                       { kind: 'left' | 'expired' | 'lost' | 'running', at }

/**
 * Peak number of passes the clients saw admitted at the same moment.
 * An interval runs from the first ADMITTED response of a pass to the later of its last ADMITTED
 * response and its last passing assertAdmitted, so every pass counted at a moment was confirmed
 * admitted both before and after it, and protected calls that got through count as well.
 */
export function peakAdmitted(passes) {
  return peakOverlap(
    passes
      .filter((pass) => pass.firstSeenAdmitted !== undefined)
      .map((pass) => [
        pass.firstSeenAdmitted,
        Math.max(pass.lastSeenAdmitted, pass.lastPassedAt ?? 0),
      ]),
  );
}

/** Peak overlap of [from, to] intervals; at equal times, add before removing */
function peakOverlap(intervals) {
  const edges = [];
  for (const [from, to] of intervals) edges.push([from, 1], [to, -1]);
  edges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  let current = 0;
  let peak = 0;
  for (const [, delta] of edges) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/** Violating pairs kept in a report, enough to diagnose one from its timelines */
const SAMPLE_LIMIT = 5;

/**
 * Pairs where A holds a lower join sequence, was still in line, and B got in first.
 * The sequence is the order Redis processed the joins, which is the promised admission order.
 * `settleMs` absorbs polling delay: A must be seen alive and unadmitted that long after B.
 * Returns the pair count and a few sample pairs.
 */
export function orderInversions(passes, settleMs) {
  const seenAdmitted = passes.filter((pass) => pass.firstSeenAdmitted !== undefined);

  // A admitted at Redis after B
  const admittedLater = countPairs(
    passes
      .filter((pass) => pass.admittedAtRedis !== undefined)
      .map((a) => ({ key: a.sequence, value: a.admittedAtRedis, item: a })),
    seenAdmitted
      .filter((pass) => pass.admittedAtRedis !== undefined)
      .map((b) => ({ key: b.sequence, threshold: b.admittedAtRedis, item: b })),
    { inclusive: false },
  );
  // A never admitted and still seen waiting well after B got in
  const stillWaiting = countPairs(
    passes
      .filter((pass) => pass.admittedAtRedis === undefined)
      .map((a) => ({ key: a.sequence, value: a.lastSeenAlive, item: a })),
    seenAdmitted.map((b) => ({ key: b.sequence, threshold: b.firstSeenAdmitted + settleMs, item: b })),
    { inclusive: false },
  );

  return {
    count: admittedLater.count + stillWaiting.count,
    samples: [...admittedLater.samples, ...stillWaiting.samples].slice(0, SAMPLE_LIMIT),
  };
}

/**
 * Pairs where A finished joining before B started a fresh join, yet B's sequence is not higher.
 * The join counter moved backwards, which means a failover dropped acknowledged writes.
 *
 * A join retried after an ambiguous failure (a timeout that may have landed) can return the
 * pass the first attempt created, with its earlier sequence, so those are excluded.
 * Returns the pair count and a few sample pairs.
 */
export function sequenceRollbacks(passes) {
  return countPairs(
    passes.map((a) => ({ key: a.joinEnd, value: a.sequence, item: a })),
    passes
      .filter((pass) => !pass.ambiguousJoin)
      .map((b) => ({ key: b.joinStart, threshold: b.sequence, item: b })),
    { inclusive: true },
  );
}

/**
 * Count pairs (A from `earlier`, B from `later`) with A.key < B.key and A.value above
 * B.threshold (at or above when inclusive), in O(n log n): sweep B by key, add every A with a
 * smaller key to a Fenwick tree over A's values, and count the added values past the threshold.
 * Each sample pairs B with the largest value added so far, which is a violating A whenever one exists.
 */
function countPairs(earlier, later, { inclusive }) {
  const values = [...new Set(earlier.map((a) => a.value))].sort((x, y) => x - y);
  const tree = new Fenwick(values.length);
  const sortedEarlier = [...earlier].sort((x, y) => x.key - y.key);
  const sortedLater = [...later].sort((x, y) => x.key - y.key);

  let next = 0;
  let largest;
  let count = 0;
  const samples = [];
  for (const b of sortedLater) {
    while (next < sortedEarlier.length && sortedEarlier[next].key < b.key) {
      const a = sortedEarlier[next++];
      tree.add(lowerBound(values, a.value) + 1);
      if (largest === undefined || a.value > largest.value) largest = a;
    }
    // Added values that do not violate: below the threshold, or equal to it when not inclusive
    const allowed = inclusive ? lowerBound(values, b.threshold) : upperBound(values, b.threshold);
    const violating = tree.total - tree.atMost(allowed);
    if (violating === 0) continue;
    count += violating;
    if (samples.length < SAMPLE_LIMIT) samples.push({ earlier: largest.item, later: b.item });
  }
  return { count, samples };
}

/** Fenwick tree counting added ranks 1..size */
class Fenwick {
  constructor(size) {
    this.tree = new Float64Array(size + 1);
    this.total = 0;
  }

  add(rank) {
    this.total += 1;
    for (let i = rank; i < this.tree.length; i += i & -i) this.tree[i] += 1;
  }

  /** Number of added ranks at or below `rank` */
  atMost(rank) {
    let sum = 0;
    for (let i = rank; i > 0; i -= i & -i) sum += this.tree[i];
    return sum;
  }
}

/** Number of sorted values strictly below `target` */
function lowerBound(sorted, target) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Number of sorted values at or below `target` */
function upperBound(sorted, target) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] <= target) low = mid + 1;
    else high = mid;
  }
  return low;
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
      orderInversions: inversions.count,
      sequenceRollbacks: rollbacks.count,
      evictions: evicted.length,
    },
    lostWaitingPasses: lost.length,
    ambiguousJoins: passes.filter((pass) => pass.ambiguousJoin).length,
    peakAdmitted: peak,
    // Full timelines, so a violation can be diagnosed from the report alone
    samples: {
      inversions: inversions.samples,
      rollbacks: rollbacks.samples,
      evictions: evicted.slice(0, SAMPLE_LIMIT),
      lostWaiting: lost.slice(0, SAMPLE_LIMIT),
    },
  };
}
