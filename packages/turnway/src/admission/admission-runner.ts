import { DEFAULT_ADMISSION_STOP_TIMEOUT_MS } from '../config/defaults';
import type { TurnwayStore } from '../core/turnway.store';
import { RoomNotRegisteredError } from '../errors';
import type {
  ResolvedAdmissionOptions,
  ResolvedSpec,
  WaitingRoomLogger,
} from '../types/options';
import type { AdmissionRunResult } from '../types/status';

/**
 * Background reconcile loop.
 * Each run first re-applies this process's spec, which restores room configs lost
 * from Redis and lets the highest declared generation win again after a data loss.
 * It then reads the room list from Redis, so rooms added or removed by a newer
 * spec are picked up without a restart.
 * Within a process the next run is scheduled only after the previous one finishes;
 * contention across processes is resolved inside the Redis Lua scripts.
 */
export class AdmissionRunner {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private inFlight: Promise<void> | null = null;
  private consecutiveFailures = 0;

  constructor(
    private readonly store: TurnwayStore,
    private readonly spec: ResolvedSpec,
    private readonly options: ResolvedAdmissionOptions,
    private readonly logger: WaitingRoomLogger,
  ) {}

  /** Whether the worker is running */
  get isRunning(): boolean {
    return !this.stopped;
  }

  /** Start the automatic run loop. Does nothing when disabled by configuration */
  start(): void {
    if (!this.options.enabled || !this.stopped) return;
    this.stopped = false;
    this.schedule(this.options.intervalMs);
  }

  /**
   * Clear the timer, then wait for an in-flight run to finish.
   * A storage failure can stall the run, so the wait is bounded.
   */
  async stop(timeoutMs: number = DEFAULT_ADMISSION_STOP_TIMEOUT_MS): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const settled = await this.awaitInFlight(timeoutMs);
    if (!settled) {
      // The in-flight Redis command cannot be cancelled
      this.logger.warn('admission tick did not settle before shutdown timeout', { timeoutMs });
    }
  }

  /** Wait for the in-flight run. True when it finished within the timeout */
  private async awaitInFlight(timeoutMs: number): Promise<boolean> {
    const inFlight = this.inFlight;
    if (!inFlight) return true;

    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([inFlight.then(() => true, () => true), expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Process one room once, for tests and manual runs */
  async runOnce(roomId: string): Promise<AdmissionRunResult> {
    return this.store.promote(roomId, this.options.batchSize, this.options.expiryScanLimit);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;

    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.tick().finally(() => {
        this.inFlight = null;
      });
    }, delayMs);

    // Unref so the timer never holds the process open
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    let failed = false;

    try {
      await this.reapplySpec();
      for (const roomId of await this.store.listRooms()) {
        if (this.stopped) break;
        if (!(await this.reconcile(roomId))) failed = true;
      }
    } catch (error) {
      failed = true;
      this.logger.error('admission tick failed', { error: errorMessage(error) });
    }

    this.consecutiveFailures = failed ? this.consecutiveFailures + 1 : 0;
    this.schedule(this.nextDelayMs());
  }

  /**
   * Apply this process's spec again. A no-op unless Redis lost state, so a write here
   * means something was repaired. A stale result is expected during rolling deploys.
   */
  private async reapplySpec(): Promise<void> {
    const result = await this.store.apply(this.spec);
    if (result.applied) {
      this.logger.warn('spec re-applied to Redis by the admission worker', {
        generation: result.generation,
      });
    }
  }

  /** Reconcile one room. False when it failed; the error is logged and the tick moves on */
  private async reconcile(roomId: string): Promise<boolean> {
    try {
      const result = await this.runOnce(roomId);
      if (result.removed) {
        this.logger.debug('drained room removed', { roomId });
      } else if (result.admitted > 0 || result.expired > 0) {
        this.logger.debug('admission tick', {
          roomId,
          admitted: result.admitted,
          expired: result.expired,
          availableSlots: result.availableSlots,
        });
      }
      return true;
    } catch (error) {
      // Listed but without config: drained by another instance mid-tick, or the config was lost.
      // Not counted as a failure; the next tick's re-apply repairs a lost config
      if (error instanceof RoomNotRegisteredError) {
        this.logger.warn('room listed in Redis has no config', { roomId });
        return true;
      }

      this.logger.error('admission tick failed', { roomId, error: errorMessage(error) });
      return false;
    }
  }

  /** Grow the retry interval within a bounded range after consecutive failures */
  private nextDelayMs(): number {
    if (this.consecutiveFailures === 0) return this.options.intervalMs;

    const backoff = this.options.intervalMs * 2 ** Math.min(this.consecutiveFailures, 10);
    // maxBackoffMs caps the growth, but a cap below the interval must not make retries sooner
    return Math.max(this.options.intervalMs, Math.min(backoff, this.options.maxBackoffMs));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
