import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { AdmissionRunner } from '../../src/admission/admission-runner';
import type { TurnwayStore } from '../../src/core/turnway.store';
import { normalizeSpec } from '../../src/config/spec';
import { RoomNotRegisteredError } from '../../src/errors';
import type { ResolvedAdmissionOptions } from '../../src/types/options';
import type { ApplyResult } from '../../src/types/status';
import { silentLogger } from '../integration/harness';

const ROOM = { roomId: 'room-a' };

const SPEC = normalizeSpec({ generation: 1, rooms: { 'room-a': { capacity: 2 } } });

const NOOP_APPLY: ApplyResult = { applied: false, stale: false, generation: 1, draining: [] };

function admissionOptions(overrides: Partial<ResolvedAdmissionOptions> = {}): ResolvedAdmissionOptions {
  return {
    enabled: true,
    intervalMs: 10,
    batchSize: 5,
    expiryScanLimit: 10,
    maxBackoffMs: 100,
    ...overrides,
  };
}

function fakeStore(
  promote: TurnwayStore['promote'],
  listRooms: TurnwayStore['listRooms'] = async () => [ROOM.roomId],
  apply: TurnwayStore['apply'] = async () => NOOP_APPLY,
): TurnwayStore {
  // Only the methods the runner calls are needed
  return { promote, listRooms, apply } as unknown as TurnwayStore;
}

describe('AdmissionRunner', () => {
  it('does not start when the worker is disabled', async () => {
    const promote = vi.fn();
    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions({ enabled: false }),
      silentLogger(),
    );

    runner.start();
    await sleep(50);

    expect(runner.isRunning).toBe(false);
    expect(promote).not.toHaveBeenCalled();
  });

  it('never overlaps ticks for the same process', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;

    const promote = vi.fn(async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(30);
      concurrent -= 1;
      return { roomId: ROOM.roomId, admitted: 0, expired: 0, availableSlots: 2, removed: false };
    });

    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions(),
      silentLogger(),
    );

    runner.start();
    await sleep(150);
    await runner.stop();

    expect(maxConcurrent).toBe(1);
    expect(promote.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps running after a failure and backs off', async () => {
    const promote = vi.fn(async () => {
      throw new Error('redis is down');
    });

    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions({ intervalMs: 10, maxBackoffMs: 40 }),
      silentLogger(),
    );

    runner.start();
    await sleep(150);
    await runner.stop();

    // Failures do not stop the loop, and the growing interval keeps the call count bounded
    expect(promote.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(promote.mock.calls.length).toBeLessThan(15);
  });

  it('never retries sooner than the normal interval when maxBackoffMs is below it', async () => {
    vi.useFakeTimers();
    try {
      const promote = vi.fn(async () => {
        throw new Error('redis is down');
      });
      const runner = new AdmissionRunner(
        fakeStore(promote as never),
        SPEC,
        admissionOptions({ intervalMs: 40, maxBackoffMs: 10 }),
        silentLogger(),
      );

      runner.start();
      await vi.advanceTimersByTimeAsync(150);
      await runner.stop();

      // Runs at 40, 80, and 120 ms. A delay capped at 10 ms would run every 10 ms after the first failure
      expect(promote).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the in-flight tick when stopping', async () => {
    let finished = false;

    const promote = vi.fn(async () => {
      await sleep(40);
      finished = true;
      return { roomId: ROOM.roomId, admitted: 0, expired: 0, availableSlots: 2, removed: false };
    });

    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions(),
      silentLogger(),
    );

    runner.start();
    await sleep(20);
    await runner.stop();

    expect(finished).toBe(true);
    expect(runner.isRunning).toBe(false);
  });

  it('gives up waiting when the in-flight tick outlives the stop timeout', async () => {
    let released: (() => void) | undefined;
    const promote = vi.fn(
      () =>
        new Promise((resolve) => {
          released = () =>
            resolve({ roomId: ROOM.roomId, admitted: 0, expired: 0, availableSlots: 2, removed: false });
        }),
    );
    const warn = vi.fn();

    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions(),
      { ...silentLogger(), warn },
    );

    runner.start();
    await sleep(20);
    await runner.stop(30);

    expect(warn).toHaveBeenCalledWith(
      'admission tick did not settle before shutdown timeout',
      { timeoutMs: 30 },
    );

    // Release the stalled run so no open handle is left behind
    released?.();
  });

  it('reconciles every room listed in Redis on each tick', async () => {
    const seen: string[] = [];
    const promote = vi.fn(async (roomId: string) => {
      seen.push(roomId);
      return { roomId, admitted: 0, expired: 0, availableSlots: 1, removed: false };
    });

    const runner = new AdmissionRunner(
      fakeStore(promote as never, async () => ['room-a', 'room-b']),
      SPEC,
      admissionOptions(),
      silentLogger(),
    );

    runner.start();
    await sleep(30);
    await runner.stop();

    expect(seen.slice(0, 2)).toEqual(['room-a', 'room-b']);
  });

  it('treats a room removed between listing and reconciling as success', async () => {
    const error = vi.fn();
    const promote = vi.fn(async () => {
      throw new RoomNotRegisteredError('room-a');
    });

    const runner = new AdmissionRunner(
      fakeStore(promote as never),
      SPEC,
      admissionOptions(),
      { ...silentLogger(), error },
    );

    runner.start();
    await sleep(60);
    await runner.stop();

    expect(error).not.toHaveBeenCalled();
    // Not a failure, so the loop keeps its normal interval without backoff
    expect(promote.mock.calls.length).toBeGreaterThan(2);
  });

  it('backs off when listing rooms fails', async () => {
    const listRooms = vi.fn(async () => {
      throw new Error('redis is down');
    });

    const runner = new AdmissionRunner(
      fakeStore(vi.fn() as never, listRooms),
      SPEC,
      admissionOptions({ intervalMs: 10, maxBackoffMs: 40 }),
      silentLogger(),
    );

    runner.start();
    await sleep(150);
    await runner.stop();

    expect(listRooms.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(listRooms.mock.calls.length).toBeLessThan(15);
  });

  it('re-applies its spec on each tick and warns only when something was written', async () => {
    const warn = vi.fn();
    const apply = vi
      .fn<TurnwayStore['apply']>()
      .mockResolvedValueOnce({ ...NOOP_APPLY, applied: true })
      .mockResolvedValue(NOOP_APPLY);
    const promote = vi.fn(async (roomId: string) => ({
      roomId,
      admitted: 0,
      expired: 0,
      availableSlots: 1,
      removed: false,
    }));

    const runner = new AdmissionRunner(
      fakeStore(promote as never, undefined, apply),
      SPEC,
      admissionOptions(),
      { ...silentLogger(), warn },
    );

    runner.start();
    await sleep(60);
    await runner.stop();

    expect(apply.mock.calls.length).toBeGreaterThan(1);
    expect(apply).toHaveBeenCalledWith(SPEC);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
