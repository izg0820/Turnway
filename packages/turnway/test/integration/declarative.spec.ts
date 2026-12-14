import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomDrainingError, RoomNotRegisteredError } from '../../src/errors';
import { createHarness, sleep, specOf, TEST_ROOM_ID, testRoom, type Harness } from './harness';

const OTHER_ROOM_ID = 'other-room';

describe('declarative spec', () => {
  const opened: Harness[] = [];

  /** Two harnesses on one prefix stand in for two deployments sharing Redis */
  async function instance(spec: ReturnType<typeof specOf>, keyPrefix: string): Promise<Harness> {
    const harness = await createHarness({ keyPrefix, spec });
    opened.push(harness);
    return harness;
  }

  function newPrefix(): string {
    return `turnway-decl-${randomUUID().slice(0, 8)}`;
  }

  afterEach(async () => {
    // Close in reverse so the key cleanup of the first one runs last
    for (const harness of opened.reverse()) await harness.close();
    opened.length = 0;
  });

  it('a higher generation changes capacity for instances already running', async () => {
    const prefix = newPrefix();
    const old = await instance(specOf([testRoom({ capacity: 1 })], 1), prefix);
    for (const user of ['u1', 'u2', 'u3']) await old.service.join(TEST_ROOM_ID, user);

    await instance(specOf([testRoom({ capacity: 3 })], 2), prefix);

    expect(await old.service.status(TEST_ROOM_ID)).toMatchObject({ capacity: 3, generation: 2 });
    expect((await old.service.runAdmission(TEST_ROOM_ID)).admitted).toBe(3);
  });

  it('a lower generation starts without overwriting the applied spec', async () => {
    const prefix = newPrefix();
    await instance(specOf([testRoom({ capacity: 3 })], 2), prefix);

    const outdated = await instance(specOf([testRoom({ capacity: 1 })], 1), prefix);

    expect(await outdated.service.status(TEST_ROOM_ID)).toMatchObject({
      capacity: 3,
      generation: 2,
    });
  });

  it('observedGeneration catches up after the next reconcile', async () => {
    const prefix = newPrefix();
    const first = await instance(specOf([testRoom()], 1), prefix);
    await first.service.runAdmission(TEST_ROOM_ID);

    await instance(specOf([testRoom({ capacity: 5 })], 2), prefix);
    expect(await first.service.status(TEST_ROOM_ID)).toMatchObject({
      generation: 2,
      observedGeneration: 1,
    });

    await first.service.runAdmission(TEST_ROOM_ID);
    expect((await first.service.status(TEST_ROOM_ID)).observedGeneration).toBe(2);
  });

  it('lowering capacity keeps admitted users and stops new admissions', async () => {
    const prefix = newPrefix();
    const first = await instance(specOf([testRoom({ capacity: 2 })], 1), prefix);
    const a = await first.service.join(TEST_ROOM_ID, 'u1');
    await first.service.join(TEST_ROOM_ID, 'u2');
    await first.service.join(TEST_ROOM_ID, 'u3');
    await first.service.runAdmission(TEST_ROOM_ID);

    await instance(specOf([testRoom({ capacity: 1 })], 2), prefix);

    await expect(first.service.assertAdmitted(TEST_ROOM_ID, 'u1', a.passId)).resolves.toBeDefined();
    expect((await first.service.runAdmission(TEST_ROOM_ID)).admitted).toBe(0);
    expect(await first.service.status(TEST_ROOM_ID)).toMatchObject({
      admitted: 2,
      capacity: 1,
      availableSlots: 0,
    });
  });

  it('a room left out of the spec drains, then disappears', async () => {
    const prefix = newPrefix();
    const old = await instance(
      specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID, capacity: 1 })], 1),
      prefix,
    );
    const admitted = await old.service.join(OTHER_ROOM_ID, 'u1');
    const waiting = await old.service.join(OTHER_ROOM_ID, 'u2');
    await old.service.runAdmission(OTHER_ROOM_ID);

    const next = await instance(specOf([testRoom()], 2), prefix);

    expect((await old.service.status(OTHER_ROOM_ID)).phase).toBe('Draining');
    await expect(old.service.join(OTHER_ROOM_ID, 'u3')).rejects.toBeInstanceOf(RoomDrainingError);

    // Waiting passes end at once; the admitted session stays until it ends
    expect((await old.service.runAdmission(OTHER_ROOM_ID)).removed).toBe(false);
    expect((await old.service.check(OTHER_ROOM_ID, 'u2', waiting.passId)).state).toBe('EXPIRED');
    await expect(
      old.service.assertAdmitted(OTHER_ROOM_ID, 'u1', admitted.passId),
    ).resolves.toBeDefined();

    await old.service.leave(OTHER_ROOM_ID, 'u1', admitted.passId);
    expect((await old.service.runAdmission(OTHER_ROOM_ID)).removed).toBe(true);

    expect(await next.service.rooms()).toEqual([TEST_ROOM_ID]);
    // The old instance still declares the room, but its generation cannot bring it back
    await expect(old.service.status(OTHER_ROOM_ID)).rejects.toBeInstanceOf(RoomNotRegisteredError);
  });

  it('a room drains even when its config was lost before it left the spec', async () => {
    const prefix = newPrefix();
    const old = await instance(
      specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID, capacity: 1 })], 1),
      prefix,
    );
    const admitted = await old.service.join(OTHER_ROOM_ID, 'u1');
    const waiting = await old.service.join(OTHER_ROOM_ID, 'u2');
    await old.service.runAdmission(OTHER_ROOM_ID);
    await old.redis.del(`${prefix}:{${OTHER_ROOM_ID}}:config`);

    await instance(specOf([testRoom()], 2), prefix);

    expect((await old.service.runAdmission(OTHER_ROOM_ID)).removed).toBe(false);
    expect((await old.service.check(OTHER_ROOM_ID, 'u2', waiting.passId)).state).toBe('EXPIRED');
    await expect(
      old.service.heartbeat(OTHER_ROOM_ID, 'u1', admitted.passId),
    ).resolves.toMatchObject({ state: 'ADMITTED' });

    await old.service.leave(OTHER_ROOM_ID, 'u1', admitted.passId);
    expect((await old.service.runAdmission(OTHER_ROOM_ID)).removed).toBe(true);
  });

  it('a later generation can bring a draining room back', async () => {
    const prefix = newPrefix();
    await instance(specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID })], 1), prefix);
    const drained = await instance(specOf([testRoom()], 2), prefix);

    await instance(specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID })], 3), prefix);

    expect((await drained.service.status(OTHER_ROOM_ID)).phase).toBe('Active');
    await expect(drained.service.join(OTHER_ROOM_ID, 'u1')).resolves.toMatchObject({
      state: 'WAITING',
    });
  });

  it('re-applies its spec when Redis lost the room config', async () => {
    const harness = await instance(specOf([testRoom()], 1), newPrefix());
    const keys = await harness.redis.keys(`${harness.keyPrefix}:*`);
    await harness.redis.del(...keys);

    await expect(harness.service.join(TEST_ROOM_ID, 'u1')).resolves.toMatchObject({
      state: 'WAITING',
    });
  });

  it('restores a room config lost while the spec itself survived', async () => {
    const harness = await instance(specOf([testRoom({ capacity: 4 })], 1), newPrefix());
    await harness.redis.del(`${harness.keyPrefix}:{${TEST_ROOM_ID}}:config`);

    await expect(harness.service.join(TEST_ROOM_ID, 'u1')).resolves.toMatchObject({
      state: 'WAITING',
    });
    expect((await harness.service.status(TEST_ROOM_ID)).capacity).toBe(4);
  });

  it('after a data loss, the worker of the newest generation wins back over an older apply', async () => {
    const prefix = newPrefix();
    const old = await instance(specOf([testRoom({ capacity: 1 })], 1), prefix);
    const newer = await createHarness({
      keyPrefix: prefix,
      spec: specOf([testRoom({ capacity: 3 })], 2),
      admission: { enabled: true, intervalMs: 50, batchSize: 10, expiryScanLimit: 50 },
    });
    opened.push(newer);

    // Redis loses everything, then the outdated instance applies first
    await old.redis.del(...(await old.redis.keys(`${prefix}:*`)));
    await old.service.join(TEST_ROOM_ID, 'u1');
    expect((await old.service.status(TEST_ROOM_ID)).generation).toBe(1);

    await sleep(300);
    expect(await old.service.status(TEST_ROOM_ID)).toMatchObject({ generation: 2, capacity: 3 });
  });

  it('a draining room still returns a live pass to its holder', async () => {
    const prefix = newPrefix();
    const old = await instance(
      specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID, capacity: 1 })], 1),
      prefix,
    );
    const admitted = await old.service.join(OTHER_ROOM_ID, 'u1');
    await old.service.runAdmission(OTHER_ROOM_ID);

    await instance(specOf([testRoom()], 2), prefix);

    await expect(old.service.join(OTHER_ROOM_ID, 'u1')).resolves.toMatchObject({
      state: 'ADMITTED',
      passId: admitted.passId,
    });
  });

  it('an admitted session survives a drain and re-add, and still counts toward capacity', async () => {
    const prefix = newPrefix();
    const old = await instance(
      specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID, capacity: 1 })], 1),
      prefix,
    );
    const admitted = await old.service.join(OTHER_ROOM_ID, 'u1');
    await old.service.runAdmission(OTHER_ROOM_ID);

    await instance(specOf([testRoom()], 2), prefix);
    await instance(specOf([testRoom(), testRoom({ roomId: OTHER_ROOM_ID, capacity: 1 })], 3), prefix);

    await old.service.join(OTHER_ROOM_ID, 'u2');
    expect((await old.service.runAdmission(OTHER_ROOM_ID)).admitted).toBe(0);
    await expect(
      old.service.assertAdmitted(OTHER_ROOM_ID, 'u1', admitted.passId),
    ).resolves.toBeDefined();
  });

  it('rejects a generation past what Redis can report back exactly', async () => {
    await expect(
      createHarness({ spec: specOf([testRoom()], 100_000_000_000_000) }),
    ).rejects.toThrow(/generation/);
  });

  it('loads the spec from a YAML file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turnway-yaml-'));
    try {
      const path = join(dir, 'rooms.yaml');
      writeFileSync(
        path,
        ['generation: 4', 'rooms:', `  ${TEST_ROOM_ID}:`, '    capacity: 9', '    session: 30s', ''].join(
          '\n',
        ),
      );

      const harness = await createHarness({ spec: path });
      opened.push(harness);

      expect(await harness.service.status(TEST_ROOM_ID)).toMatchObject({
        generation: 4,
        capacity: 9,
        sessionTtlMs: 30_000,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
