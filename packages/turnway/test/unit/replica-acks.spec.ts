import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { TurnwayStore } from '../../src/core/turnway.store';
import { StorageFailureError } from '../../src/errors';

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
});
