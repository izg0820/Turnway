import type { Redis, RedisOptions } from 'ioredis';

/** Duration as a unit string ('500ms', '60s', '10m', '1h') or a millisecond integer */
export type Duration = string | number;

/** Desired state of one room, keyed by room id in the spec */
export interface RoomSpec {
  /** Concurrent admission limit, counted in active sessions */
  capacity: number;
  /** Waiting pass TTL, renewed by heartbeat. Defaults to 60s */
  waiting?: Duration;
  /** Admitted session lifetime, extended by heartbeats. Defaults to 60s */
  session?: Duration;
  /** Max stay measured from first admission. Defaults to 10m */
  maxStay?: Duration;
  /** Retention of finished passes. Defaults to 60s */
  retention?: Duration;
}

/**
 * Declared state of every room.
 * A higher generation replaces the applied spec; rooms left out are drained and removed.
 */
export interface TurnwaySpec {
  /** Positive integer. Raise it whenever the rooms change */
  generation: number;
  /** Room id to room spec. At least one is required */
  rooms: Record<string, RoomSpec>;
}

/** Validated room spec with defaults applied, in milliseconds */
export interface ResolvedRoom {
  readonly roomId: string;
  readonly capacity: number;
  readonly waitingTtlMs: number;
  readonly sessionTtlMs: number;
  readonly maxSessionDurationMs: number;
  readonly finishedRetentionMs: number;
}

/** Validated spec */
export interface ResolvedSpec {
  readonly generation: number;
  readonly rooms: ReadonlyMap<string, ResolvedRoom>;
  /** Canonical JSON of the rooms. Equal specs produce equal bodies */
  readonly body: string;
}

/** Admission worker configuration. Per process, not part of the spec */
export interface AdmissionOptions {
  /** Start the worker during initialization. Defaults to true */
  enabled?: boolean;
  /** Delay in ms after each completed run. Defaults to 1_000 */
  intervalMs?: number;
  /** Max users admitted per run. Defaults to 50 */
  batchSize?: number;
  /**
   * Per-room limit for expiry cleanup in each run. Defaults to 100.
   * Admission may also remove expired passes while scanning the queue head.
   */
  expiryScanLimit?: number;
  /**
   * Upper bound of the backoff interval in ms after repeated failures. The interval never drops
   * below intervalMs, so a smaller value only turns the backoff off. Defaults to 30_000
   */
  maxBackoffMs?: number;
}

export type ResolvedAdmissionOptions = Required<AdmissionOptions>;

/** Inject an existing ioredis connection. The caller keeps ownership */
export interface ExistingRedisConnection {
  client: Redis;
}

/** Create a connection from a URL. The library owns it and closes it on shutdown */
export interface RedisUrlConnection {
  url: string;
  options?: RedisOptions;
}

/** Create a connection from ioredis options. The library owns it */
export interface RedisOptionsConnection {
  options: RedisOptions;
}

export type RedisConnectionOptions =
  | ExistingRedisConnection
  | RedisUrlConnection
  | RedisOptionsConnection;

/** Logger for background work and configuration failures */
export interface WaitingRoomLogger {
  debug(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

/** Module registration options */
export interface TurnwayModuleOptions {
  /** An existing Redis connection, or how to create one */
  redis: RedisConnectionOptions;
  /** Path to a rooms YAML file, or the spec itself */
  spec: string | TurnwaySpec;
  /** Admission worker configuration */
  admission?: AdmissionOptions;
  /** Redis key prefix. Defaults to 'wr' */
  keyPrefix?: string;
  /**
   * Replicas that must acknowledge a join, heartbeat, leave, or admission before it is reported
   * as done; otherwise the call fails with STORAGE_FAILURE. Defaults to 1, so startup fails
   * against a primary with fewer connected replicas. Pass 0 for a Redis without replicas
   */
  replicaAcks?: number;
  /** Defaults to NestJS Logger in the module, or stderr logging in createTurnway() */
  logger?: WaitingRoomLogger;
}

export interface ResolvedTurnwayOptions {
  redis: RedisConnectionOptions;
  spec: ResolvedSpec;
  admission: ResolvedAdmissionOptions;
  keyPrefix: string;
  replicaAcks: number;
  logger?: WaitingRoomLogger;
}
