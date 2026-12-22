import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { AdmissionRunner } from '../../src/admission/admission-runner';
import { normalizeSpec } from '../../src/config/spec';
import { TurnwayRuntime } from '../../src/core/turnway-runtime';
import { TurnwayStore } from '../../src/core/turnway.store';
import { StorageFailureError } from '../../src/errors';
import { RedisConnectionRef } from '../../src/redis/redis-connection';
import type { ResolvedAdmissionOptions, ResolvedTurnwayOptions } from '../../src/types/options';
import type { ApplyResult } from '../../src/types/status';

const JOIN_REPLY = JSON.stringify({
  ok: true, state: 'WAITING', passId: 'p1', userId: 'u1', sequence: 1, joinedAt: 1_000,
  position: 1, expiresAt: 2_000,
});

const STATUS_REPLY = JSON.stringify({
  ok: true, capacity: 1, admitted: 0, waiting: 0, draining: false,
});

interface FakeClient {
  client: Redis;
  /** Replica counts of the WAITs sent so far, resolved by the test */
  waits: Array<(acked: number) => void>;
  /** Close the connection, as a reconnect would */
  close(): void;
}

/** Stand-in client with only the join and status scripts and WAIT, each WAIT answered by the test */
function fakeClient(): FakeClient {
  const waits: Array<(acked: number) => void> = [];
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    options: {},
    turnway_join: async () => JOIN_REPLY,
    turnway_status: async () => STATUS_REPLY,
    wait: () => new Promise<number>((resolve) => waits.push(resolve)),
  });
  // Only the members the store touches here exist, so the cast is limited to this test
  return { client: client as unknown as Redis, waits, close: () => emitter.emit('close') };
}

/**
 * Let pending script replies run, then the deferred WAIT send. The store queues its setImmediate
 * after ours, so it runs a turn later
 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Answer the index-th WAIT with a replica count */
function answer(fake: FakeClient, index: number, acked: number): void {
  const resolve = fake.waits[index];
  if (!resolve) throw new Error(`WAIT ${index} was not sent`);
  resolve(acked);
}

describe('replicaAcks', () => {
  it('reports a write the replica acknowledged on the same connection', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);

    const join = store.join('r', 'u1', 'p1', 0);
    await settle();
    answer(fake, 0, 1);

    await expect(join).resolves.toMatchObject({ state: 'WAITING' });
  });

  it('fails a write whose WAIT ran on a reconnected connection', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);

    const join = store.join('r', 'u1', 'p1', 0);
    await settle();
    // A resent WAIT runs on a connection with no writes and returns the replica count at once
    fake.close();
    answer(fake, 0, 1);

    await expect(join).rejects.toBeInstanceOf(StorageFailureError);
  });

  it('covers writes that replied together with one WAIT', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);

    const joins = [1, 2, 3].map((i) => store.join('r', `u${i}`, `p${i}`, 0));
    await settle();
    expect(fake.waits).toHaveLength(1);
    answer(fake, 0, 1);

    await expect(Promise.all(joins)).resolves.toHaveLength(3);
  });

  it('holds a write that replied during a WAIT for the next one', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);

    const first = store.join('r', 'u1', 'p1', 0);
    await settle();
    const second = store.join('r', 'u2', 'p2', 0);
    await settle();
    // The WAIT in flight may have been processed before the second write
    expect(fake.waits).toHaveLength(1);

    let isSecondDone = false;
    void second.then(() => (isSecondDone = true), () => (isSecondDone = true));
    answer(fake, 0, 1);
    await expect(first).resolves.toMatchObject({ state: 'WAITING' });
    await settle();
    expect(isSecondDone).toBe(false);
    expect(fake.waits).toHaveLength(2);

    answer(fake, 1, 1);
    await expect(second).resolves.toMatchObject({ state: 'WAITING' });
  });

  it('fails every write a short WAIT covered, and not the next group', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);

    const failed = [1, 2].map((i) => store.join('r', `u${i}`, `p${i}`, 0));
    await settle();
    const next = store.join('r', 'u3', 'p3', 0);
    await settle();
    answer(fake, 0, 0);
    for (const join of failed) await expect(join).rejects.toBeInstanceOf(StorageFailureError);

    await settle();
    answer(fake, 1, 1);
    await expect(next).resolves.toMatchObject({ state: 'WAITING' });
  });

  it('fails the group when WAIT errors, and keeps serving the next group', async () => {
    const fake = fakeClient();
    let isFirstWait = true;
    const realWait = (fake.client as unknown as { wait: () => Promise<number> }).wait;
    // The first WAIT throws synchronously, the worst case for the loop
    Object.assign(fake.client, {
      wait: () => {
        if (!isFirstWait) return realWait();
        isFirstWait = false;
        throw new Error('connection is closed');
      },
    });
    const store = new TurnwayStore(fake.client, 'tw', 1);

    await expect(store.join('r', 'u1', 'p1', 0)).rejects.toBeInstanceOf(StorageFailureError);
    const next = store.join('r', 'u2', 'p2', 0);
    await settle();
    answer(fake, 0, 1);
    await expect(next).resolves.toMatchObject({ state: 'WAITING' });
  });

  it('sends no WAIT for reads, or when off', async () => {
    const fake = fakeClient();
    await new TurnwayStore(fake.client, 'tw', 1).status('r', 10);
    await new TurnwayStore(fake.client, 'tw', 0).join('r', 'u1', 'p1', 0);

    expect(fake.waits).toHaveLength(0);
  });

  it('removes its close listener on shutdown, and leaves an injected client open', async () => {
    const fake = fakeClient();
    const quit = vi.fn();
    Object.assign(fake.client, { quit });
    const appListener = (): void => {};
    fake.client.on('close', appListener);

    // Start and close Turnway on one injected client again and again, as tests or hot reloads do
    for (let i = 0; i < 12; i += 1) {
      await runtimeOn(fake, new TurnwayStore(fake.client, 'tw', 1)).stop();
    }

    // Only Turnway's own listeners come off: the one the app added stays
    expect(fake.client.listeners('close')).toEqual([appListener]);
    expect(quit).not.toHaveBeenCalled();
  });

  it('fails a write still waiting for replicas when Turnway closes', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 1);
    const join = store.join('r', 'u1', 'p1', 0);
    await settle();

    await runtimeOn(fake, store).stop();
    // Without the listener a reconnect goes unseen, so a resent WAIT's answer cannot be trusted
    fake.close();
    answer(fake, 0, 1);

    await expect(join).rejects.toBeInstanceOf(StorageFailureError);
  });

  it('refuses a write after Turnway closed, before it reaches Redis', async () => {
    const fake = fakeClient();
    const script = vi.fn(async () => JOIN_REPLY);
    Object.assign(fake.client, { turnway_join: script });
    const store = new TurnwayStore(fake.client, 'tw', 1);
    await runtimeOn(fake, store).stop();

    const join = store.join('r', 'u1', 'p1', 0);
    // Checked before awaiting: a script that did go out would wait on a WAIT nobody answers
    expect(script).not.toHaveBeenCalled();
    await expect(join).rejects.toBeInstanceOf(StorageFailureError);
    // Reads need no replica acknowledgement, so they still work
    await expect(store.status('r', 10)).resolves.toBeDefined();
  });

  it.each([
    ['heartbeat', (store: TurnwayStore) => store.heartbeat('r', 'u1', 'p1', 0)],
    ['leave', (store: TurnwayStore) => store.leave('r', 'u1', 'p1')],
    ['promote', (store: TurnwayStore) => store.promote('r', 5, 10)],
  ])('refuses %s after Turnway closed too', async (name, write) => {
    const fake = fakeClient();
    const script = vi.fn(async () => JOIN_REPLY);
    Object.assign(fake.client, { [`turnway_${name}`]: script });
    const store = new TurnwayStore(fake.client, 'tw', 1);
    await runtimeOn(fake, store).stop();

    const call = write(store);
    expect(script).not.toHaveBeenCalled();
    await expect(call).rejects.toBeInstanceOf(StorageFailureError);
  });

  it('keeps writing after close when replica acknowledgement is off', async () => {
    const fake = fakeClient();
    const store = new TurnwayStore(fake.client, 'tw', 0);
    await runtimeOn(fake, store).stop();

    // Nothing waits on a WAIT, so there is no reconnect to miss
    await expect(store.join('r', 'u1', 'p1', 0)).resolves.toMatchObject({ state: 'WAITING' });
  });

  it('lets an in-flight admission finish before removing the listener', async () => {
    const fake = fakeClient();
    const promote = vi.fn(async () => PROMOTE_REPLY);
    Object.assign(fake.client, { turnway_promote: promote });
    const store = new TurnwayStore(fake.client, 'tw', 1);
    // Only promote goes to the fake client; the rest of the tick is not under test
    Object.assign(store, { apply: async () => NOOP_APPLY, listRooms: async () => ['r'] });
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runner = new AdmissionRunner(store, SPEC, ADMISSION, logger);
    const runtime = new TurnwayRuntime(
      // stop() reads no options, so an empty object is enough for this test
      {} as ResolvedTurnwayOptions,
      store,
      runner,
      new RedisConnectionRef(fake.client, false),
      logger,
    );

    runner.start();
    await vi.waitFor(() => expect(fake.waits).toHaveLength(1));
    const stopping = runtime.stop();
    await settle();
    // Still waiting for the tick: the listener is in place while promote waits for its WAIT
    expect(fake.client.listenerCount('close')).toBe(1);

    answer(fake, 0, 1);
    await stopping;

    expect(promote).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
    expect(fake.client.listenerCount('close')).toBe(0);
  });
});

const PROMOTE_REPLY = JSON.stringify({
  ok: true, admitted: 1, expired: 0, availableSlots: 0, removed: false,
});

const NOOP_APPLY: ApplyResult = { applied: false, stale: false, generation: 1, draining: [] };

const SPEC = normalizeSpec({ generation: 1, rooms: { r: { capacity: 1 } } });

const ADMISSION: ResolvedAdmissionOptions = {
  enabled: true,
  intervalMs: 1,
  batchSize: 5,
  expiryScanLimit: 10,
  maxBackoffMs: 100,
};

/** Runtime on an injected client, with a stub admission runner */
function runtimeOn(fake: FakeClient, store: TurnwayStore): TurnwayRuntime {
  const runner = { stop: vi.fn(async () => {}) };
  const silent = { debug() {}, warn() {}, error() {} };
  return new TurnwayRuntime(
    // stop() reads no options and only runner.stop(), so the stubs are cast for this test
    {} as ResolvedTurnwayOptions,
    store,
    runner as unknown as AdmissionRunner,
    new RedisConnectionRef(fake.client, false),
    silent,
  );
}
