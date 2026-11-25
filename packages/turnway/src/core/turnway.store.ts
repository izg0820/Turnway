import type { Redis } from 'ioredis';
import { GenerationConflictError, StorageFailureError, WaitingRoomError } from '../errors';
import { buildRoomKeys, registryKey, specKey, type RoomKeys } from '../redis/keys';
import { callScript, type ScriptName } from '../redis/script-loader';
import type { ScriptArgs, ScriptReply } from './script-contract';
import type { ResolvedSpec } from '../types/options';
import type {
  AdmissionRunResult,
  ApplyResult,
  RoomStatus,
  WaitingRoomStatus,
} from '../types/status';
import { failureToError, isFailure, toStatus, type RawFailurePayload } from './raw-payload';

/** Redis script calls and conversion to service results and errors */
export class TurnwayStore {
  private readonly keyCache = new Map<string, RoomKeys>();

  constructor(
    private readonly client: Redis,
    private readonly keyPrefix: string,
  ) {}

  private get clientKeyPrefix(): string {
    return this.client.options.keyPrefix ?? '';
  }

  private keys(roomId: string): RoomKeys {
    let keys = this.keyCache.get(roomId);
    if (!keys) {
      // ioredis only prefixes KEYS, so the Lua prefix gets the client prefix applied here
      keys = buildRoomKeys(this.keyPrefix, roomId, this.clientKeyPrefix);
      this.keyCache.set(roomId, keys);
    }
    return keys;
  }

  /** Run a script, wrapping Redis and reply parsing errors in StorageFailureError */
  private async run<K extends ScriptName>(
    script: K,
    keys: string[],
    args: ScriptArgs<K>,
  ): Promise<ScriptReply<K>> {
    try {
      const raw = await callScript(this.client, script, keys, args);
      // The reply shape is fixed by the Lua script, see ScriptContract
      return JSON.parse(raw) as ScriptReply<K>;
    } catch (error) {
      if (error instanceof WaitingRoomError) throw error;
      throw new StorageFailureError(script, error);
    }
  }

  private roomKeyArgs(roomId: string): { keys: string[]; prefix: string } {
    const keys = this.keys(roomId);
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
      [`${this.clientKeyPrefix}${this.keyPrefix}`, spec.generation, spec.body],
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
