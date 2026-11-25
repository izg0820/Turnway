import { randomUUID } from 'node:crypto';
import { AdmissionRunner } from './admission/admission-runner';
import { ROOM_ID_PATTERN } from './config/defaults';
import { TurnwayStore } from './core/turnway.store';
import { InvalidArgumentError, NotAdmittedError, RoomNotRegisteredError } from './errors';
import { assertIdentifier } from './redis/keys';
import type { ResolvedTurnwayOptions, WaitingRoomLogger } from './types/options';
import type {
  AdmissionRunResult,
  AdmittedStatus,
  RoomStatus,
  WaitingRoomStatus,
} from './types/status';

/**
 * Public service for joining, checking, extending, leaving, and verifying admission.
 *
 * Room settings come from the spec applied to Redis, not from this process,
 * so every instance follows the highest applied generation.
 *
 * Authenticating the user and passing a trustworthy `userId` is the caller's responsibility.
 * A `passId` is not a credential; ownership is confirmed against Redis state.
 *
 * Available through TurnwayModule or createTurnway().
 */
export class TurnwayService {
  constructor(
    private readonly options: ResolvedTurnwayOptions,
    private readonly store: TurnwayStore,
    private readonly admission: AdmissionRunner,
    private readonly logger: WaitingRoomLogger,
  ) {}

  /** Room ids in the applied spec, draining rooms included */
  rooms(): Promise<string[]> {
    return this.store.listRooms();
  }

  /**
   * Join the queue.
   * A user who already holds a live pass gets that pass back instead of a new one.
   * There is no fast path that skips the queue, even when capacity is free.
   *
   * @throws RoomDrainingError if the room was removed from the spec
   */
  async join(roomId: string, userId: string): Promise<WaitingRoomStatus> {
    assertRoomId(roomId);
    assertIdentifier(userId, 'userId');

    return this.withRoom(roomId, () =>
      this.store.join(roomId, userId, randomUUID(), this.pruneLimit),
    );
  }

  /** Read the waiting state, position, and expiry */
  async check(roomId: string, userId: string, passId: string): Promise<WaitingRoomStatus> {
    this.assertPassArgs(roomId, userId, passId);
    return this.withRoom(roomId, () => this.store.check(roomId, userId, passId, this.pruneLimit));
  }

  /**
   * Extend a live session only.
   * An already expired pass is not revived; the expired status is returned.
   */
  async heartbeat(roomId: string, userId: string, passId: string): Promise<WaitingRoomStatus> {
    this.assertPassArgs(roomId, userId, passId);
    return this.withRoom(roomId, () =>
      this.store.heartbeat(roomId, userId, passId, this.pruneLimit),
    );
  }

  /**
   * Cancel a wait or leave a session.
   * Repeat calls within the retention window change neither capacity nor anyone else's state.
   */
  async leave(roomId: string, userId: string, passId: string): Promise<WaitingRoomStatus> {
    this.assertPassArgs(roomId, userId, passId);
    return this.withRoom(roomId, () => this.store.leave(roomId, userId, passId));
  }

  /**
   * Admission check to call right before running protected logic.
   * Neither extends the session nor consumes extra capacity.
   *
   * @throws NotAdmittedError if the pass is waiting, left or expired
   * @throws PassNotFoundError if the pass is missing or has been deleted
   * @throws PassOwnerMismatchError if the pass belongs to another user
   */
  async assertAdmitted(roomId: string, userId: string, passId: string): Promise<AdmittedStatus> {
    this.assertPassArgs(roomId, userId, passId);

    const status = await this.withRoom(roomId, () => this.store.verify(roomId, userId, passId));
    if (status.state !== 'ADMITTED') {
      throw new NotAdmittedError(status);
    }
    return status;
  }

  /** Applied config, phase, generations, and live counts */
  async status(roomId: string): Promise<RoomStatus> {
    assertRoomId(roomId);
    return this.withRoom(roomId, () => this.store.status(roomId, this.pruneLimit));
  }

  /**
   * Run reconciliation once.
   * For tests or setups with the worker disabled, where promotion timing is driven by hand.
   */
  async runAdmission(roomId: string): Promise<AdmissionRunResult> {
    assertRoomId(roomId);
    return this.withRoom(roomId, () => this.admission.runOnce(roomId));
  }

  private get pruneLimit(): number {
    return this.options.admission.expiryScanLimit;
  }

  private assertPassArgs(roomId: string, userId: string, passId: string): void {
    assertRoomId(roomId);
    assertIdentifier(userId, 'userId');
    assertIdentifier(passId, 'passId');
  }

  /**
   * Run a room call. When the room config is missing from Redis but this process
   * declares the room, its spec is applied again and the call retried once.
   * Covers lost Redis data on instances with the admission worker off; the worker
   * re-applies on every tick. When the apply writes nothing (a newer generation
   * dropped the room), the original error is thrown without a retry.
   */
  private async withRoom<T>(roomId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RoomNotRegisteredError) || !this.options.spec.rooms.has(roomId)) {
        throw error;
      }

      const result = await this.store.apply(this.options.spec);
      if (!result.applied) throw error;

      this.logger.warn('room config missing in Redis, spec re-applied', {
        roomId,
        generation: result.generation,
      });
      return call();
    }
  }
}

function assertRoomId(roomId: unknown): asserts roomId is string {
  if (typeof roomId !== 'string' || !ROOM_ID_PATTERN.test(roomId)) {
    throw new InvalidArgumentError('"roomId" must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.', {
      roomId,
    });
  }
}
