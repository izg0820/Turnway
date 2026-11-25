import {
  PassNotFoundError,
  PassOwnerMismatchError,
  RoomDrainingError,
  RoomNotRegisteredError,
  WaitingRoomError,
} from '../errors';
import type {
  AdmittedStatus,
  ExpiredStatus,
  LeftStatus,
  RoomPhase,
  WaitingRoomStatus,
  WaitingStatus,
} from '../types/status';

/** Status payload returned by the Lua scripts */
export interface RawStatusPayload {
  ok: true;
  state: 'WAITING' | 'ADMITTED' | 'LEFT' | 'EXPIRED';
  passId: string;
  userId: string;
  sequence: number;
  joinedAt: number;
  position?: number;
  expiresAt?: number;
  admittedAt?: number;
  sessionEndsAt?: number;
  endedAt?: number;
}

export interface RawFailurePayload {
  ok: false;
  code: string;
  /** Rooms body already applied, on GENERATION_CONFLICT */
  applied?: string;
}

/** One admission run, as returned by promote.lua */
export interface RawAdmissionPayload {
  ok: true;
  admitted: number;
  expired: number;
  availableSlots: number;
  removed: boolean;
}

/** Applied config and counts, as returned by status.lua */
export interface RawRoomStatusPayload {
  ok: true;
  phase: RoomPhase;
  generation: number;
  observedGeneration: number;
  capacity: number;
  waitingTtlMs: number;
  sessionTtlMs: number;
  maxSessionDurationMs: number;
  finishedRetentionMs: number;
  waiting: number;
  admitted: number;
  availableSlots: number;
}

/**
 * Apply result, as returned by apply.lua.
 * cjson encodes an empty Lua table as `{}`, so `draining` may arrive as an object
 */
export interface RawApplyPayload {
  ok: true;
  applied: boolean;
  stale: boolean;
  generation: number;
  draining?: string[] | Record<string, never>;
}

/** Turn a failure payload into a domain error */
export function failureToError(
  payload: RawFailurePayload,
  context: { roomId: string; userId?: string; passId?: string },
): WaitingRoomError {
  if (payload.code === 'ROOM_NOT_REGISTERED') {
    return new RoomNotRegisteredError(context.roomId);
  }

  if (payload.code === 'ROOM_DRAINING') {
    return new RoomDrainingError(context.roomId);
  }

  if (payload.code === 'PASS_NOT_FOUND') {
    return new PassNotFoundError(context.roomId, context.passId ?? '');
  }

  if (payload.code === 'PASS_OWNER_MISMATCH') {
    return new PassOwnerMismatchError(context.roomId, context.passId ?? '', context.userId ?? '');
  }

  return new WaitingRoomError('STORAGE_FAILURE', `Unexpected script failure: ${payload.code}`, {
    ...context,
    code: payload.code,
  });
}

/** Identify an error reply by its ok flag */
export function isFailure(payload: unknown): payload is RawFailurePayload {
  return (payload as { ok?: unknown }).ok === false;
}

/** Lua payload to the public status type */
export function toStatus(roomId: string, payload: RawStatusPayload): WaitingRoomStatus {
  const identity = {
    roomId,
    userId: payload.userId,
    passId: payload.passId,
    sequence: payload.sequence,
    joinedAt: payload.joinedAt,
  };

  if (payload.state === 'WAITING') {
    return {
      ...identity,
      state: 'WAITING',
      position: payload.position ?? 1,
      expiresAt: payload.expiresAt ?? 0,
    } satisfies WaitingStatus;
  }

  if (payload.state === 'ADMITTED') {
    return {
      ...identity,
      state: 'ADMITTED',
      admittedAt: payload.admittedAt ?? 0,
      expiresAt: payload.expiresAt ?? 0,
      sessionEndsAt: payload.sessionEndsAt ?? 0,
    } satisfies AdmittedStatus;
  }

  if (payload.state === 'LEFT') {
    return { ...identity, state: 'LEFT', endedAt: payload.endedAt ?? 0 } satisfies LeftStatus;
  }

  if (payload.state === 'EXPIRED') {
    return { ...identity, state: 'EXPIRED', endedAt: payload.endedAt ?? 0 } satisfies ExpiredStatus;
  }

  throw new WaitingRoomError('STORAGE_FAILURE', `Unknown pass state: ${payload.state}`, {
    roomId,
    state: payload.state,
  });
}
