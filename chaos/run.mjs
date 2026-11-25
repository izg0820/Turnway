// Fault injection against Redis primary + replica + Sentinel.
// Each scenario starts a fresh cluster, runs simulated users through several Turnway
// instances, injects one fault, and checks the client-observed history for violations.
//
//   node chaos/run.mjs                      every scenario
//   node chaos/run.mjs kill-primary         one scenario by name
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTurnway } from '../packages/turnway/dist/standalone.js';
import { check } from './invariants.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
// ioredis is installed for the turnway package, not the workspace root
const { Redis } = createRequire(join(root, 'packages/turnway/package.json'))('ioredis');

const COMPOSE = ['compose', '-f', join(here, 'docker-compose.yml')];
const PRIMARY = 'turnway-chaos-primary';
const ROOM = 'chaos';

const WORKLOAD = {
  users: 120,
  instances: 3,
  capacity: 20,
  sessionTtlMs: 10_000,
  heartbeatMs: 1_000,
  holdMs: [2_000, 5_000],
  idleMs: [0, 2_000],
  durationMs: 45_000,
  faultAtMs: 15_000,
};

/** Container address to host port, so Sentinel's announced IPs are reachable from here */
const NAT_MAP = {
  '172.30.0.10:6379': { host: '127.0.0.1', port: 6410 },
  '172.30.0.11:6379': { host: '127.0.0.1', port: 6411 },
};

const SENTINELS = [26410, 26411, 26412].map((port) => ({ host: '127.0.0.1', port }));

/** Faults. Sentinel declares the primary down after 3 s of silence */
const SCENARIOS = {
  'no-fault': async () => {},
  'pause-under-detection': async () => {
    docker('pause', PRIMARY);
    await sleep(1_500);
    docker('unpause', PRIMARY);
  },
  'pause-past-detection': async () => {
    docker('pause', PRIMARY);
    await sleep(8_000);
    docker('unpause', PRIMARY);
  },
  'kill-primary': async () => {
    docker('kill', PRIMARY);
    await sleep(10_000);
    // Comes back as a replica of whichever node Sentinel promoted
    docker('start', PRIMARY);
  },
};

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function randomBetween([min, max]) {
  return min + Math.random() * (max - min);
}

async function freshCluster() {
  docker(...COMPOSE, 'down', '--volumes', '--remove-orphans');
  docker(...COMPOSE, 'up', '-d', '--wait');

  // Sentinels need a moment to discover the replica and each other
  const sentinel = new Redis({ ...SENTINELS[0], lazyConnect: true });
  await sentinel.connect();
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const info = await sentinel.call('SENTINEL', 'MASTER', 'turnway');
      const fields = Object.fromEntries(
        Array.from({ length: info.length / 2 }, (_, i) => [info[2 * i], info[2 * i + 1]]),
      );
      if (Number(fields['num-slaves']) >= 1 && Number(fields['num-other-sentinels']) >= 2) return;
      await sleep(200);
    }
    throw new Error('Sentinel did not see the replica and the other sentinels in time');
  } finally {
    // Sentinel does not implement QUIT
    sentinel.disconnect();
  }
}

/** Current primary as Sentinel reports it */
async function currentPrimary() {
  const sentinel = new Redis({ ...SENTINELS[0], lazyConnect: true });
  await sentinel.connect();
  try {
    const [host, port] = await sentinel.call('SENTINEL', 'GET-MASTER-ADDR-BY-NAME', 'turnway');
    return `${host}:${port}`;
  } finally {
    // Sentinel does not implement QUIT
    sentinel.disconnect();
  }
}

function sentinelClient(errors) {
  const client = new Redis({
    sentinels: SENTINELS,
    name: 'turnway',
    natMap: NAT_MAP,
    // Announced sentinel addresses are container IPs; keep the host-reachable list
    updateSentinels: false,
    failoverDetector: true,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 1,
  });
  client.on('error', (error) => {
    errors.connection += 1;
    errors.lastConnection = error.message;
  });
  return client;
}

function collectingLogger(log) {
  const push = (level) => (message, context) => log.push({ at: Date.now(), level, message, context });
  return { debug: () => undefined, warn: push('warn'), error: push('error') };
}

/**
 * Poll each node directly for its role and the room's join counter, keeping only changes.
 * Shows which node served writes when, and whether the counter moved backwards on failover.
 */
function watchNodes(start) {
  const seqKey = `wr:{${ROOM}}:seq`;
  const nodes = { primary: 6410, replica: 6411 };
  const clients = Object.entries(nodes).map(([node, port]) => {
    const client = new Redis({
      host: '127.0.0.1',
      port,
      commandTimeout: 200,
      maxRetriesPerRequest: 0,
      retryStrategy: () => 100,
    });
    client.on('error', () => undefined);
    return { node, client };
  });

  const timeline = [];
  const last = {};
  let running = true;

  const loop = (async () => {
    while (running) {
      await Promise.all(
        clients.map(async ({ node, client }) => {
          let sample;
          try {
            const [role] = await client.call('ROLE');
            sample = { role, seq: Number(await client.get(seqKey)) };
          } catch {
            sample = { role: 'unreachable', seq: null };
          }
          const key = `${sample.role}:${sample.seq}`;
          if (last[node] === key) return;
          last[node] = key;
          timeline.push({ atMs: Date.now() - start, node, ...sample });
        }),
      );
      await sleep(100);
    }
  })();

  return {
    async stop() {
      running = false;
      await loop;
      for (const { client } of clients) client.disconnect();
      return timeline;
    },
  };
}

/**
 * Call outcome bookkeeping. Recovery is the first success after the first failure that
 * followed the fault, so calls that merely stalled through a pause do not count as an outage.
 */
function recordSuccess(stats) {
  stats.successes += 1;
  if (stats.outageStartedAt !== undefined && stats.recoveredAt === undefined) {
    stats.recoveredAt = Date.now();
  }
}

function recordFailure(stats, error) {
  const code = error.code ?? 'UNKNOWN';
  stats.failures += 1;
  stats.failureCodes[code] = (stats.failureCodes[code] ?? 0) + 1;
  if (stats.faultStartedAt !== undefined && stats.outageStartedAt === undefined) {
    stats.outageStartedAt = Date.now();
  }
}

/** One simulated user: join, heartbeat until admitted, hold, leave, rest, repeat */
async function runUser(userId, service, deadline, passes, stats) {
  const { holdMs, idleMs, heartbeatMs } = WORKLOAD;
  // A failed join may still have landed (timeout after Redis ran it), so the next join can
  // return that pass with its earlier sequence
  let ambiguousJoin = false;

  while (Date.now() < deadline) {
    const joinStart = Date.now();
    let status;
    try {
      status = await service.join(ROOM, userId);
    } catch (error) {
      recordFailure(stats, error);
      ambiguousJoin = true;
      await sleep(heartbeatMs);
      continue;
    }
    recordSuccess(stats);

    const pass = {
      passId: status.passId,
      sequence: status.sequence,
      ambiguousJoin,
      userId,
      joinStart,
      joinEnd: Date.now(),
      lastSeenAlive: Date.now(),
      lastOkAt: Date.now(),
      end: { kind: 'running', at: 0 },
    };
    passes.push(pass);
    ambiguousJoin = false;
    let releaseAt;

    const observe = (next) => {
      const now = Date.now();
      pass.lastOkAt = now;
      if (next.state === 'WAITING' || next.state === 'ADMITTED') pass.lastSeenAlive = now;
      if (next.state === 'ADMITTED') {
        if (pass.firstSeenAdmitted === undefined) {
          pass.firstSeenAdmitted = now;
          pass.admittedAtRedis = next.admittedAt;
          releaseAt = now + randomBetween(holdMs);
        }
        pass.lastSeenAdmitted = now;
      }
    };
    observe(status);

    while (Date.now() < deadline && pass.end.kind === 'running') {
      await sleep(heartbeatMs);
      try {
        if (releaseAt !== undefined && Date.now() >= releaseAt) {
          await service.leave(ROOM, userId, pass.passId);
          pass.end = { kind: 'left', at: Date.now() };
        } else {
          const next = await service.heartbeat(ROOM, userId, pass.passId);
          observe(next);
          if (next.state === 'EXPIRED' || next.state === 'LEFT') {
            pass.end = { kind: 'expired', at: Date.now() };
          }
        }
        recordSuccess(stats);
      } catch (error) {
        if (error.code === 'PASS_NOT_FOUND') {
          pass.end = { kind: 'lost', at: Date.now() };
          continue;
        }
        recordFailure(stats, error);
      }
    }

    if (pass.end.kind !== 'running') await sleep(randomBetween(idleMs));
  }
}

async function runScenario(name) {
  const fault = SCENARIOS[name];
  await freshCluster();
  const primaryBefore = await currentPrimary();

  const errors = { connection: 0, lastConnection: undefined };
  const log = [];
  const clients = [];
  const handles = [];
  const spec = {
    generation: 1,
    rooms: {
      [ROOM]: {
        capacity: WORKLOAD.capacity,
        waiting: `${WORKLOAD.sessionTtlMs}ms`,
        session: `${WORKLOAD.sessionTtlMs}ms`,
        maxStay: '60s',
        retention: '30s',
      },
    },
  };

  for (let i = 0; i < WORKLOAD.instances; i += 1) {
    const client = sentinelClient(errors);
    clients.push(client);
    handles.push(
      await createTurnway({
        redis: { client },
        spec,
        admission: { enabled: true, intervalMs: 200, batchSize: 5 },
        logger: collectingLogger(log),
      }),
    );
  }

  const passes = [];
  const stats = { successes: 0, failures: 0, failureCodes: {} };
  const start = Date.now();
  const deadline = start + WORKLOAD.durationMs;

  const monitor = watchNodes(start);
  const users = Array.from({ length: WORKLOAD.users }, (_, i) =>
    runUser(`user-${i}`, handles[i % handles.length].service, deadline, passes, stats),
  );

  await sleep(WORKLOAD.faultAtMs);
  const faultStart = Date.now();
  stats.faultStartedAt = faultStart;
  await fault();
  const faultEnd = Date.now();

  await Promise.all(users);
  const nodes = await monitor.stop();
  const primaryAfter = await currentPrimary();

  for (const handle of handles) await handle.close();
  for (const client of clients) client.disconnect();

  const report = {
    scenario: name,
    workload: WORKLOAD,
    startedAt: start,
    primary: { before: primaryBefore, after: primaryAfter, failedOver: primaryBefore !== primaryAfter },
    fault: { fromMs: faultStart - start, toMs: faultEnd - start },
    faultMs: faultEnd - faultStart,
    // Role and join counter of each node over time, recorded on change; times from start
    nodes,
    // Failure window seen by clients, null when no call failed
    outageMs:
      stats.outageStartedAt === undefined
        ? null
        : (stats.recoveredAt ?? deadline) - stats.outageStartedAt,
    recovered: stats.outageStartedAt === undefined || stats.recoveredAt !== undefined,
    calls: { successes: stats.successes, failures: stats.failures, failureCodes: stats.failureCodes },
    connectionErrors: errors.connection,
    libraryLog: {
      warn: log.filter((entry) => entry.level === 'warn').length,
      error: log.filter((entry) => entry.level === 'error').length,
    },
    ...check(passes, {
      capacity: WORKLOAD.capacity,
      sessionTtlMs: WORKLOAD.sessionTtlMs,
      settleMs: 2 * WORKLOAD.heartbeatMs,
    }),
  };
  return report;
}

const requested = process.argv.slice(2);
const names = requested.length > 0 ? requested : Object.keys(SCENARIOS);
for (const name of names) {
  if (!SCENARIOS[name]) throw new Error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
}

const outDir = join(root, 'docs', 'chaos');
mkdirSync(outDir, { recursive: true });
const reports = [];

try {
  for (const name of names) {
    console.log(`[chaos] ${name} ...`);
    const report = await runScenario(name);
    reports.push(report);
    console.log(
      JSON.stringify({
        scenario: report.scenario,
        failedOver: report.primary.failedOver,
        violations: report.violations,
        lostWaitingPasses: report.lostWaitingPasses,
        ambiguousJoins: report.ambiguousJoins,
        peakAdmitted: report.peakAdmitted,
        passes: report.passes,
        failures: report.calls.failures,
        outageMs: report.outageMs,
        recovered: report.recovered,
      }),
    );
  }
} finally {
  docker(...COMPOSE, 'down', '--volumes', '--remove-orphans');
}

const file = join(outDir, `chaos-${Date.now()}.json`);
writeFileSync(file, `${JSON.stringify(reports, null, 2)}\n`);
console.log(`Result: ${file}`);
