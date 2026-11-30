// Fault injection against Redis primary + 2 replicas + Sentinel.
// Each scenario starts a fresh cluster, runs simulated users through several Turnway
// instances, injects one fault, and checks the client-observed history for violations.
//
//   node chaos/run.mjs                      every scenario
//   node chaos/run.mjs kill-primary         one scenario by name
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, connect } from 'node:net';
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
/** Sidecar sharing the primary's network namespace, for iptables partitions */
const NETCTL = 'turnway-chaos-netctl';
/** Every node but the primary: cut off together to isolate the primary */
const PRIMARY_PEERS = ['172.30.0.11', '172.30.0.12', '172.30.0.21', '172.30.0.22', '172.30.0.23'];
const ROOM = 'chaos';

/**
 * One large room. Waiting users poll every waitingPollMs and admitted users heartbeat every
 * heartbeatMs, about 25,000 calls a second in all. Both TTLs are three poll intervals, and the
 * session TTL is measured from admission, so it must outlast the waiting poll that reports it.
 */
const BASE_WORKLOAD = {
  users: 200_000,
  instances: 3,
  capacity: 5_000,
  waitingTtlMs: 30_000,
  sessionTtlMs: 30_000,
  waitingPollMs: 10_000,
  heartbeatMs: 2_000,
  // Users arrive spread over this window, so polls do not fire in lockstep
  arrivalMs: 10_000,
  holdMs: [30_000, 60_000],
  idleMs: [0, 2_000],
  durationMs: 240_000,
  faultAtMs: 60_000,
};

/** Workload of the scenario being run: the base with that scenario's overrides */
let WORKLOAD = BASE_WORKLOAD;

/** Container address to host port, so Sentinel's announced IPs are reachable from here */
const NAT_MAP = {
  '172.30.0.10:6379': { host: '127.0.0.1', port: 6410 },
  '172.30.0.11:6379': { host: '127.0.0.1', port: 6411 },
  '172.30.0.12:6379': { host: '127.0.0.1', port: 6412 },
};

const SENTINELS = [26410, 26411, 26412].map((port) => ({ host: '127.0.0.1', port }));

/** Isolate the primary from the replicas and Sentinels this long, then heal */
const PARTITION_MS = 12_000;

async function partitionPrimary({ minority }) {
  const rules = PRIMARY_PEERS.flatMap((ip) => [
    `iptables -A INPUT -s ${ip} -j DROP`,
    `iptables -A OUTPUT -d ${ip} -j DROP`,
  ]);
  docker('exec', NETCTL, 'sh', '-c', rules.join(' && '));
  for (const proxy of minority) proxy.cut();
  await sleep(PARTITION_MS);
  docker('exec', NETCTL, 'iptables', '-F');
  for (const proxy of minority) proxy.heal();
}

async function killPrimary() {
  docker('kill', PRIMARY);
  await sleep(10_000);
  // Comes back as a replica of whichever node Sentinel promoted
  docker('start', PRIMARY);
}

/**
 * Faults. Sentinel declares the primary down after 3 s of silence.
 *
 * `partition` scenarios put the last Turnway instance on the primary's side: it keeps its
 * connection to the old primary but loses the Sentinels, as an application server in the same
 * zone as the isolated primary would. `env` reaches docker compose.
 */
const SCENARIOS = {
  'no-fault': { fault: async () => {} },
  'pause-under-detection': {
    fault: async () => {
      docker('pause', PRIMARY);
      await sleep(1_500);
      docker('unpause', PRIMARY);
    },
  },
  'pause-past-detection': {
    fault: async () => {
      docker('pause', PRIMARY);
      await sleep(8_000);
      docker('unpause', PRIMARY);
    },
  },
  'kill-primary': { fault: killPrimary },
  // Short holds: several times the admission and leave rate of kill-primary
  'kill-primary-heavy': {
    fault: killPrimary,
    workload: { holdMs: [5_000, 15_000], idleMs: [0, 1_000] },
  },
  'partition-primary': { fault: partitionPrimary, partition: true },
  'partition-primary-min-replicas': {
    fault: partitionPrimary,
    partition: true,
    env: { MIN_REPLICAS: '1', MIN_REPLICAS_MAX_LAG: '1' },
  },
  'partition-primary-replica-acks': {
    fault: partitionPrimary,
    partition: true,
    env: { MIN_REPLICAS: '1', MIN_REPLICAS_MAX_LAG: '1' },
    turnway: { replicaAcks: 1 },
  },
  'kill-primary-replica-acks': {
    fault: killPrimary,
    env: { MIN_REPLICAS: '1', MIN_REPLICAS_MAX_LAG: '1' },
    turnway: { replicaAcks: 1 },
  },
};

/** Environment for docker compose, set per scenario */
let composeEnv = {};

function docker(...args) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...composeEnv },
  });
}

function randomBetween([min, max]) {
  return min + Math.random() * (max - min);
}

async function freshCluster() {
  // A sidecar left from an aborted run would pin the old primary's network namespace
  stopNetctl();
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
      if (Number(fields['num-slaves']) >= 2 && Number(fields['num-other-sentinels']) >= 2) break;
      if (attempt === 49) {
        throw new Error('Sentinel did not see the replicas and the other sentinels in time');
      }
      await sleep(200);
    }
  } finally {
    // Sentinel does not implement QUIT
    sentinel.disconnect();
  }
  await untilWritable();
}

/**
 * With min-replicas-to-write set, the primary refuses writes until enough replicas have
 * acknowledged recently, which takes a moment after start
 */
async function untilWritable() {
  const required = Number(composeEnv.MIN_REPLICAS ?? 0);
  if (required === 0) return;
  const primary = new Redis({ host: '127.0.0.1', port: 6410, lazyConnect: true });
  await primary.connect();
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const info = await primary.info('replication');
      const good = Number(/min_slaves_good_slaves:(\d+)/.exec(info)?.[1] ?? 0);
      if (good >= required) return;
      await sleep(200);
    }
    throw new Error(`Primary did not see ${required} good replicas in time`);
  } finally {
    primary.disconnect();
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

function sentinelClient(errors, sentinels = SENTINELS) {
  const client = new Redis({
    sentinels,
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
 * TCP relay to a host port that can be cut: open connections are dropped and new ones
 * refused until healed. Gives one Turnway instance a Sentinel view another can keep.
 */
async function cuttableProxy(targetPort) {
  const sockets = new Set();
  let cut = false;
  const server = createServer((inbound) => {
    if (cut) {
      inbound.destroy();
      return;
    }
    const outbound = connect(targetPort, '127.0.0.1');
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    cut() {
      cut = true;
      for (const socket of sockets) socket.destroy();
    },
    heal() {
      cut = false;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Start the iptables sidecar in the primary's network namespace, ready once iptables exists */
async function startNetctl() {
  docker(
    'run', '-d', '--rm', '--name', NETCTL,
    '--net', `container:${PRIMARY}`, '--cap-add', 'NET_ADMIN',
    'redis:7-alpine', 'sh', '-c', 'apk add --no-cache -q iptables && sleep 3600',
  );
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      docker('exec', NETCTL, 'iptables', '-S');
      return;
    } catch {
      await sleep(500);
    }
  }
  throw new Error('iptables sidecar did not become ready');
}

function stopNetctl() {
  try {
    docker('rm', '-f', NETCTL);
  } catch {
    // Not running
  }
}

/**
 * Poll each node directly for its role and the room's join counter, keeping only changes.
 * Shows which node served writes when, and whether the counter moved backwards on failover.
 */
function watchNodes(start) {
  const seqKey = `wr:{${ROOM}}:seq`;
  const nodes = { primary: 6410, replica: 6411, 'replica-2': 6412 };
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
function recordSuccess(stats, instance) {
  instance.successes += 1;
  stats.successes += 1;
  if (stats.outageStartedAt !== undefined && stats.recoveredAt === undefined) {
    stats.recoveredAt = Date.now();
  }
}

function recordFailure(stats, instance, error) {
  const code = error.code ?? 'UNKNOWN';
  instance.failures += 1;
  instance.firstFailureAt ??= Date.now();
  instance.lastFailureAt = Date.now();
  stats.failures += 1;
  stats.failureCodes[code] = (stats.failureCodes[code] ?? 0) + 1;
  if (stats.faultStartedAt !== undefined && stats.outageStartedAt === undefined) {
    stats.outageStartedAt = Date.now();
  }
}

/**
 * An admitted user's protected requests: verify admission every heartbeat interval until the
 * pass ends, independent of the heartbeat loop so its cadence is unchanged. A call that passes
 * extends the pass's admitted interval, so the capacity check covers protected calls too.
 */
async function protectedLoop(service, pass, deadline, counter) {
  const { heartbeatMs } = WORKLOAD;

  while (Date.now() < deadline && pass.end.kind === 'running') {
    await sleep(heartbeatMs);
    if (pass.firstSeenAdmitted === undefined || pass.end.kind !== 'running') continue;

    try {
      await service.assertAdmitted(ROOM, pass.userId, pass.passId);
      counter.ok += 1;
      pass.lastPassedAt = Date.now();
    } catch (error) {
      const code = error.code ?? 'UNKNOWN';
      counter.failed += 1;
      counter.codes[code] = (counter.codes[code] ?? 0) + 1;
    }
  }
}

/** One simulated user: join, poll until admitted, heartbeat through the hold, leave, rest, repeat */
async function runUser(userId, service, instance, deadline, passes, stats) {
  const { holdMs, idleMs, heartbeatMs, waitingPollMs, arrivalMs } = WORKLOAD;
  // A failed join may still have landed (timeout after Redis ran it), so the next join can
  // return that pass with its earlier sequence
  let ambiguousJoin = false;

  await sleep(randomBetween([0, arrivalMs]));
  while (Date.now() < deadline) {
    const joinStart = Date.now();
    let status;
    try {
      status = await service.join(ROOM, userId);
    } catch (error) {
      recordFailure(stats, instance, error);
      ambiguousJoin = true;
      await sleep(heartbeatMs);
      continue;
    }
    recordSuccess(stats, instance);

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
          // Started on admission only, so waiting users cost no timers; not awaited per pass,
          // so the user rejoins on the same cadence as before
          stats.background.push(protectedLoop(service, pass, deadline, stats.protected));
        }
        pass.lastSeenAdmitted = now;
      }
    };
    observe(status);

    while (Date.now() < deadline && pass.end.kind === 'running') {
      await sleep(pass.firstSeenAdmitted === undefined ? waitingPollMs : heartbeatMs);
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
        recordSuccess(stats, instance);
      } catch (error) {
        if (error.code === 'PASS_NOT_FOUND') {
          pass.end = { kind: 'lost', at: Date.now() };
          continue;
        }
        recordFailure(stats, instance, error);
      }
    }

    if (pass.end.kind !== 'running') await sleep(randomBetween(idleMs));
  }
}

async function runScenario(name) {
  const scenario = SCENARIOS[name];
  WORKLOAD = { ...BASE_WORKLOAD, ...scenario.workload };
  composeEnv = scenario.env ?? {};
  await freshCluster();
  const primaryBefore = await currentPrimary();

  // The last instance reaches the Sentinels through relays the partition cuts
  const minority = scenario.partition
    ? await Promise.all(SENTINELS.map(({ port }) => cuttableProxy(port)))
    : [];
  if (scenario.partition) await startNetctl();

  const errors = { connection: 0, lastConnection: undefined };
  const log = [];
  const clients = [];
  const handles = [];
  const spec = {
    generation: 1,
    rooms: {
      [ROOM]: {
        capacity: WORKLOAD.capacity,
        waiting: `${WORKLOAD.waitingTtlMs}ms`,
        session: `${WORKLOAD.sessionTtlMs}ms`,
        maxStay: '120s',
        retention: '60s',
      },
    },
  };

  for (let i = 0; i < WORKLOAD.instances; i += 1) {
    const onPrimarySide = scenario.partition && i === WORKLOAD.instances - 1;
    const client = sentinelClient(
      errors,
      onPrimarySide ? minority.map(({ port }) => ({ host: '127.0.0.1', port })) : SENTINELS,
    );
    clients.push(client);
    handles.push(
      await createTurnway({
        redis: { client },
        spec,
        // Up to 2,500 admissions a second, above the turnover of every workload here
        admission: { enabled: true, intervalMs: 200, batchSize: 500 },
        // Off unless the scenario turns it on, so each scenario names the protection it tests
        replicaAcks: 0,
        logger: collectingLogger(log),
        ...scenario.turnway,
      }),
    );
  }

  const passes = [];
  const stats = {
    successes: 0,
    failures: 0,
    failureCodes: {},
    protected: { ok: 0, failed: 0, codes: {} },
    background: [],
    instances: handles.map(() => ({ successes: 0, failures: 0 })),
  };
  const start = Date.now();
  const deadline = start + WORKLOAD.durationMs;

  const monitor = watchNodes(start);
  const users = Array.from({ length: WORKLOAD.users }, (_, i) =>
    runUser(
      `user-${i}`,
      handles[i % handles.length].service,
      stats.instances[i % handles.length],
      deadline,
      passes,
      stats,
    ),
  );

  await sleep(WORKLOAD.faultAtMs);
  const faultStart = Date.now();
  stats.faultStartedAt = faultStart;
  await scenario.fault({ minority });
  const faultEnd = Date.now();

  await Promise.all(users);
  await Promise.all(stats.background);
  const nodes = await monitor.stop();
  const primaryAfter = await currentPrimary();

  for (const handle of handles) await handle.close();
  for (const client of clients) client.disconnect();
  for (const proxy of minority) await proxy.close();
  stopNetctl();

  const report = {
    scenario: name,
    workload: WORKLOAD,
    redisEnv: composeEnv,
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
    calls: {
      successes: stats.successes,
      failures: stats.failures,
      perSecond: Math.round((stats.successes + stats.failures) / (WORKLOAD.durationMs / 1_000)),
      // assertAdmitted load on top of the calls above
      protectedPerSecond: Math.round(
        (stats.protected.ok + stats.protected.failed) / (WORKLOAD.durationMs / 1_000),
      ),
      failureCodes: stats.failureCodes,
    },
    // Per Turnway instance; in partition scenarios the last one sits on the old primary's side
    instances: stats.instances.map((instance) => ({
      successes: instance.successes,
      failures: instance.failures,
      firstFailureMs: instance.firstFailureAt === undefined ? null : instance.firstFailureAt - start,
      lastFailureMs: instance.lastFailureAt === undefined ? null : instance.lastFailureAt - start,
    })),
    connectionErrors: errors.connection,
    // assertAdmitted from users inside their hold window
    protectedCalls: stats.protected,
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
        callsPerSecond: report.calls.perSecond,
        protectedPerSecond: report.calls.protectedPerSecond,
        failureWindowMsByInstance: report.instances.map((i) => [i.firstFailureMs, i.lastFailureMs]),
        failures: report.calls.failures,
        failureCodes: report.calls.failureCodes,
        protectedFailed: report.protectedCalls.failed,
        outageMs: report.outageMs,
        recovered: report.recovered,
      }),
    );
  }
} finally {
  stopNetctl();
  docker(...COMPOSE, 'down', '--volumes', '--remove-orphans');
}

const file = join(outDir, `chaos-${Date.now()}.json`);
writeFileSync(file, `${JSON.stringify(reports, null, 2)}\n`);
console.log(`Result: ${file}`);
