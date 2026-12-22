import { describe, expect, it, vi } from 'vitest';
import type { AdmissionRunner } from '../../src/admission/admission-runner';
import { onlineReplicas, TurnwayRuntime, unguardedReplicas } from '../../src/core/turnway-runtime';
import type { TurnwayStore } from '../../src/core/turnway.store';
import { InvalidArgumentError } from '../../src/errors';
import type { RedisConnectionRef } from '../../src/redis/redis-connection';
import type { ResolvedTurnwayOptions, WaitingRoomLogger } from '../../src/types/options';

function info(lines: string[]): string {
  return ['# Replication', ...lines, 'master_failover_state:no-failover', ''].join('\r\n');
}

describe('unguardedReplicas', () => {
  it('reports replicas on a primary without min-replicas-to-write', () => {
    expect(unguardedReplicas(info(['role:master', 'connected_slaves:2']))).toBe(2);
  });

  it('accepts a primary with min-replicas-to-write set', () => {
    const reply = info(['role:master', 'connected_slaves:2', 'min_slaves_good_slaves:2']);
    expect(unguardedReplicas(reply)).toBeUndefined();
  });

  it('ignores a single Redis without replicas', () => {
    expect(unguardedReplicas(info(['role:master', 'connected_slaves:0']))).toBeUndefined();
  });

  it('ignores a replica and an unreadable reply', () => {
    expect(unguardedReplicas(info(['role:slave', 'connected_slaves:0']))).toBeUndefined();
    expect(unguardedReplicas('')).toBeUndefined();
  });
});

const silent: WaitingRoomLogger = { debug() {}, warn() {}, error() {} };

/** Runtime over stubs: INFO answers with the given reply, or fails when it is an Error */
function runtime(replicaAcks: number, reply: string | Error) {
  const store = {
    replicationInfo: vi.fn(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    }),
    apply: vi.fn(async () => ({ generation: 1, applied: true, stale: false, draining: [] })),
    detach: vi.fn(),
  };
  const runner = { start: vi.fn(), stop: vi.fn(async () => {}) };
  const connection = { close: vi.fn(async () => {}) };
  const options = { spec: { generation: 1, rooms: new Map() }, replicaAcks };
  // Only the members onModuleInit touches exist, so the casts are limited to this test
  const instance = new TurnwayRuntime(
    options as unknown as ResolvedTurnwayOptions,
    store as unknown as TurnwayStore,
    runner as unknown as AdmissionRunner,
    connection as unknown as RedisConnectionRef,
    silent,
  );
  return { instance, store, runner, connection };
}

describe('startup replica check', () => {
  it('refuses to start, before applying the spec, with fewer replicas than replicaAcks', async () => {
    const { instance, store, runner, connection } = runtime(1, info(['role:master', 'connected_slaves:0']));

    await expect(instance.onModuleInit()).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(store.apply).not.toHaveBeenCalled();
    expect(runner.start).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalled();
    expect(store.detach).toHaveBeenCalled();
  });

  it('does not count a replica still syncing', async () => {
    const reply = info([
      'role:master',
      'connected_slaves:2',
      'slave0:ip=10.0.0.2,port=6379,state=online,offset=10,lag=0',
      'slave1:ip=10.0.0.3,port=6379,state=wait_bgsave,offset=0,lag=0',
    ]);
    expect(onlineReplicas(reply)).toBe(1);

    const { instance } = runtime(2, reply);
    await expect(instance.onModuleInit()).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('reads replica lines with an IPv6 address, and skips a replica node', () => {
    const reply = info(['role:master', 'connected_slaves:1', 'slave0:ip=::1,port=6379,state=online,offset=10,lag=0']);
    expect(onlineReplicas(reply)).toBe(1);
    expect(onlineReplicas(info(['role:slave', 'connected_slaves:0']))).toBeUndefined();
    expect(onlineReplicas('')).toBeUndefined();
  });

  it('starts with enough replicas, with replicaAcks off, or when INFO is unavailable', async () => {
    for (const [acks, reply] of [
      [
        2,
        info([
          'role:master',
          'connected_slaves:2',
          'slave0:ip=10.0.0.2,port=6379,state=online,offset=10,lag=0',
          'slave1:ip=10.0.0.3,port=6379,state=online,offset=10,lag=0',
          'min_slaves_good_slaves:2',
        ]),
      ],
      [0, info(['role:master', 'connected_slaves:0'])],
      [1, new Error('ERR unknown command')],
    ] as const) {
      const { instance, runner } = runtime(acks, reply);
      await instance.onModuleInit();
      expect(runner.start, `replicaAcks ${acks}`).toHaveBeenCalled();
    }
  });
});
