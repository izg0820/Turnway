import type { Redis } from 'ioredis';
import { GenerationConflictError, StorageFailureError, WaitingRoomError } from '../errors';
import { buildRoomKeys, registryKey, specKey } from '../redis/keys';
import { callScript, type ScriptName } from '../redis/script-loader';
import type { ScriptArgs, ScriptReply } from './script-contract';
import type { ResolvedSpec } from '../types/options';
import {
  DEFAULT_FINISHED_RETENTION_MS,
  DEFAULT_MAX_SESSION_DURATION_MS,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_WAITING_TTL_MS,
} from '../config/defaults';
import type {
  AdmissionRunResult,
  ApplyResult,
  RoomStatus,
  WaitingRoomStatus,
} from '../types/status';
import { failureToError, isFailure, toStatus, type RawFailurePayload } from './raw-payload';

/** Durations for a draining room whose config was lost. Capacity 0, since it never admits again */
const DRAIN_DEFAULTS = JSON.stringify({
  capacity: 0,
  waitingTtlMs: DEFAULT_WAITING_TTL_MS,
  sessionTtlMs: DEFAULT_SESSION_TTL_MS,
  maxSessionDurationMs: DEFAULT_MAX_SESSION_DURATION_MS,
  finishedRetentionMs: DEFAULT_FINISHED_RETENTION_MS,
});

/**
 * Scripts whose writes carry a promise to the user: a place in line, a session extension, a
 * leave, an admission. Reads, expiry cleanup, and apply (re-applied by the worker) are not waited on
 */
const ACKED_SCRIPTS: ReadonlySet<ScriptName> = new Set(['join', 'heartbeat', 'leave', 'promote']);

/**
 * WAIT timeout. Longer than a healthy replica round trip, shorter than Sentinel's failure
 * detection, so a cut-off primary fails calls before it is replaced
 */
const REPLICA_ACK_TIMEOUT_MS = 1_000;

/** A write waiting for replicas, with the connection epoch from before its script was sent */
interface AckWaiter {
  epoch: number;
  resolve(): void;
  reject(error: Error): void;
}

/** Redis script calls and conversion to service results and errors */
export class TurnwayStore {
  /** Bumped on every connection close, so a WAIT that ioredis resent after a reconnect is caught */
  private connectionEpoch = 0;
  /** Writes that replied and wait for the next WAIT */
  private pendingAcks: AckWaiter[] = [];
  private isAckLoopRunning = false;
  /** Set by detach(): with the close listener gone, a reconnect can no longer be detected */
  private isDetached = false;
  /** Kept as a field so detach() can remove exactly this listener */
  private readonly onClose = (): void => {
    this.connectionEpoch++;
  };

  constructor(
    private readonly client: Redis,
    private readonly keyPrefix: string,
    /** Replicas that must acknowledge each write script before it is reported; 0 is off */
    private readonly replicaAcks = 0,
  ) {
    if (replicaAcks > 0) client.on('close', this.onClose);
  }

  /**
   * Remove the listener this store added to the client. The client itself is left open:
   * an injected one belongs to the caller. Writes that need replica acknowledgement fail from
   * here on, since a reconnect would go unseen and a resent WAIT could not be told apart
   */
  detach(): void {
    this.isDetached = true;
    this.client.removeListener('close', this.onClose);
  }

  private get clientKeyPrefix(): string {
    return this.client.options.keyPrefix ?? '';
  }

  /** Run a script, wrapping Redis and reply parsing errors in StorageFailureError */
  private async run<K extends ScriptName>(
    script: K,
    keys: string[],
    args: ScriptArgs<K>,
  ): Promise<ScriptReply<K>> {
    try {
      const isAcked = this.replicaAcks > 0 && ACKED_SCRIPTS.has(script);
      // Refused before sending, so a write that could not be reported never lands in Redis
      if (isAcked && this.isDetached) throw new Error('Turnway is closed');
      const epoch = this.connectionEpoch;
      const raw = await callScript(this.client, script, keys, args);
      if (isAcked) await this.awaitReplicas(epoch);
      // The reply shape is fixed by the Lua script, see ScriptContract
      return JSON.parse(raw) as ScriptReply<K>;
    } catch (error) {
      if (error instanceof WaitingRoomError) throw error;
      throw new StorageFailureError(script, error);
    }
  }

  /**
   * Resolve once enough replicas hold this write. A shortfall means the write may exist only on
   * this node and a failover could drop it, so the call fails instead of reporting a result Redis
   * might lose.
   * WAIT covers every write its connection sent before it, so writes that replied before a WAIT
   * was sent share it (group commit). A write that replied while a WAIT was in flight may have run
   * after it, so it waits for the next one.
   * WAIT counts only writes on its own connection: after a reconnect ioredis resends it on a fresh
   * connection with no writes, possibly to a new primary, where it returns at once. A connection
   * closed since the script was sent therefore fails the call too
   */
  private awaitReplicas(epoch: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pendingAcks.push({ epoch, resolve, reject });
      if (this.isAckLoopRunning) return;
      this.isAckLoopRunning = true;
      // Deferred past the current I/O callbacks, so replies parsed from one socket read share a WAIT
      setImmediate(() => void this.runAckLoop());
    });
  }

  /** Send one WAIT per group of waiting writes until none are left */
  private async runAckLoop(): Promise<void> {
    while (this.pendingAcks.length > 0) {
      const group = this.pendingAcks;
      this.pendingAcks = [];
      let outcome: number | Error;
      try {
        outcome = await this.client.wait(this.replicaAcks, REPLICA_ACK_TIMEOUT_MS);
      } catch (error) {
        // Covers a synchronous throw too, so the loop never stops with writes left pending
        outcome = error instanceof Error ? error : new Error(String(error));
      }
      for (const waiter of group) this.settleAck(waiter, outcome);
    }
    this.isAckLoopRunning = false;
  }

  private settleAck(waiter: AckWaiter, outcome: number | Error): void {
    if (outcome instanceof Error) return waiter.reject(outcome);
    if (this.isDetached) {
      return waiter.reject(new Error('Turnway closed before replicas acknowledged the write'));
    }
    if (this.connectionEpoch !== waiter.epoch) {
      return waiter.reject(new Error('the connection closed before replicas acknowledged the write'));
    }
    if (outcome < this.replicaAcks) {
      return waiter.reject(new Error(`${outcome} of ${this.replicaAcks} replicas acknowledged the write`));
    }
    waiter.resolve();
  }

  private roomKeyArgs(roomId: string): { keys: string[]; prefix: string } {
    // Built on every call, not cached: room ids come from callers, and a cache keyed by them
    // would keep one entry for every id ever passed in, registered or not.
    // ioredis only prefixes KEYS, so the Lua prefix gets the client prefix applied here
    const keys = buildRoomKeys(this.keyPrefix, roomId, this.clientKeyPrefix);
    return {
      keys: [keys.seq, keys.waiting, keys.waitingExpiry, keys.active, keys.config, keys.registry],
      prefix: keys.prefix,
    };
  }

  /** Run a pass script and map a failure code to its domain error */
  private async passCall(
    script: 'join' | 'check' | 'heartbeat' | 'leave' | 'verify',
    roomId: string,
    userId: string,
    passId: string,
    pruneLimit: number,
  ): Promise<WaitingRoomStatus> {
    const { keys, prefix } = this.roomKeyArgs(roomId);
    const args: [string, string, string, number] = [prefix, userId, passId, pruneLimit];
    const payload =
      script === 'leave' || script === 'verify'
        ? await this.run(script, keys, [prefix, userId, passId])
        : await this.run(script, keys, args);

    if (isFailure(payload)) {
      throw failureToError(payload, { roomId, userId, passId });
    }
    return toStatus(roomId, payload);
  }

  /** Join the queue */
  join(roomId: string, userId: string, passId: string, pruneLimit: number) {
    return this.passCall('join', roomId, userId, passId, pruneLimit);
  }

  /** Read the current status */
  check(roomId: string, userId: string, passId: string, pruneLimit: number) {
    return this.passCall('check', roomId, userId, passId, pruneLimit);
  }

  /** Extend the session */
  heartbeat(roomId: string, userId: string, passId: string, pruneLimit: number) {
    return this.passCall('heartbeat', roomId, userId, passId, pruneLimit);
  }

  /** Cancel a wait or leave */
  leave(roomId: string, userId: string, passId: string) {
    return this.passCall('leave', roomId, userId, passId, 0);
  }

  /** Admission check that reads the current state without writing */
  verify(roomId: string, userId: string, passId: string) {
    return this.passCall('verify', roomId, userId, passId, 0);
  }

  /** Reconcile one room: admit up to capacity, or drain and remove */
  async promote(
    roomId: string,
    batchSize: number,
    pruneLimit: number,
  ): Promise<AdmissionRunResult> {
    const { keys, prefix } = this.roomKeyArgs(roomId);
    const payload = await this.run('promote', keys, [prefix, batchSize, pruneLimit]);
    if (isFailure(payload)) {
      throw failureToError(payload, { roomId });
    }

    return {
      roomId,
      admitted: payload.admitted,
      expired: payload.expired,
      availableSlots: payload.availableSlots,
      removed: payload.removed,
    };
  }

  /** Applied config and live counts */
  async status(roomId: string, pruneLimit: number): Promise<RoomStatus> {
    const { keys, prefix } = this.roomKeyArgs(roomId);
    const payload = await this.run('status', keys, [prefix, pruneLimit]);
    if (isFailure(payload)) {
      throw failureToError(payload, { roomId });
    }

    const { ok: _ok, ...status } = payload;
    return { roomId, ...status };
  }

  /** Raw INFO replication reply, for the startup configuration check */
  replicationInfo(): Promise<string> {
    return this.client.info('replication');
  }

  /** Room ids in the applied spec, draining rooms included */
  async listRooms(): Promise<string[]> {
    try {
      const rooms = await this.client.smembers(registryKey(this.keyPrefix));
      return rooms.sort();
    } catch (error) {
      throw new StorageFailureError('listRooms', error);
    }
  }

  /**
   * Apply a spec. The highest generation wins.
   * @throws GenerationConflictError if the same generation is applied with different rooms
   */
  async apply(spec: ResolvedSpec): Promise<ApplyResult> {
    const payload = await this.run(
      'apply',
      [specKey(this.keyPrefix), registryKey(this.keyPrefix)],
      // Room config keys are built inside the script, so the client prefix is applied here
      [`${this.clientKeyPrefix}${this.keyPrefix}`, spec.generation, spec.body, DRAIN_DEFAULTS],
    );

    if (isFailure(payload)) {
      const failure: RawFailurePayload = payload;
      if (failure.code === 'GENERATION_CONFLICT') {
        throw new GenerationConflictError(spec.generation, failure.applied ?? '', spec.body);
      }
      throw new StorageFailureError('apply', new Error(failure.code));
    }

    return {
      applied: payload.applied,
      stale: payload.stale,
      generation: payload.generation,
      draining: Array.isArray(payload.draining) ? payload.draining : [],
    };
  }
}
