import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { InvalidArgumentError } from '../errors';
import type { Duration, ResolvedRoom, ResolvedSpec, RoomSpec, TurnwaySpec } from '../types/options';
import {
  DEFAULT_FINISHED_RETENTION_MS,
  DEFAULT_MAX_SESSION_DURATION_MS,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_WAITING_TTL_MS,
  MAX_DURATION_MS,
  ROOM_ID_PATTERN,
} from './defaults';

const DURATION_PATTERN = /^(\d+)(ms|s|m|h)$/;

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

const SPEC_FIELDS = new Set(['generation', 'rooms']);

/**
 * 14 digits: Redis Lua cjson encodes numbers with 14 significant digits, so larger
 * values would come back rounded in status() and apply results. Fits YYYYMMDDHHmm
 */
const MAX_GENERATION = 99_999_999_999_999;

const ROOM_FIELDS = new Set(['capacity', 'waiting', 'session', 'maxStay', 'retention']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reject unknown keys so a typo like `capacty` fails instead of falling back to a default */
function assertKnownFields(value: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new InvalidArgumentError(`Unknown field "${path}${key}" in the spec.`, {
        field: `${path}${key}`,
      });
    }
  }
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidArgumentError(`"${field}" must be a positive integer.`, { field, value });
  }
  return value;
}

/** Duration string or millisecond integer to milliseconds */
export function parseDuration(value: Duration | undefined, field: string, fallback: number): number {
  if (value === undefined) return fallback;

  let ms: number;
  if (typeof value === 'number') {
    ms = value;
  } else {
    const match = typeof value === 'string' ? DURATION_PATTERN.exec(value) : null;
    if (!match) {
      throw new InvalidArgumentError(
        `"${field}" must be a duration like "500ms", "60s", "10m", "1h", or milliseconds.`,
        { field, value },
      );
    }
    // The pattern only matches known units, so the lookup always hits
    ms = Number(match[1]) * (UNIT_MS[match[2] ?? ''] ?? Number.NaN);
  }

  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_DURATION_MS) {
    throw new InvalidArgumentError(`"${field}" must be between 1ms and 7 days.`, { field, value });
  }
  return ms;
}

function normalizeRoom(roomId: string, raw: unknown): ResolvedRoom {
  const path = `rooms.${roomId}`;
  if (!ROOM_ID_PATTERN.test(roomId)) {
    throw new InvalidArgumentError(
      `Room id "${roomId}" must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.`,
      { roomId },
    );
  }
  if (!isPlainObject(raw)) {
    throw new InvalidArgumentError(`"${path}" must be a mapping.`, { field: path });
  }
  assertKnownFields(raw, ROOM_FIELDS, `${path}.`);

  // Known fields are checked above and each one is validated below
  const room = raw as Partial<RoomSpec>;
  const sessionTtlMs = parseDuration(room.session, `${path}.session`, DEFAULT_SESSION_TTL_MS);
  const maxSessionDurationMs = parseDuration(
    room.maxStay,
    `${path}.maxStay`,
    DEFAULT_MAX_SESSION_DURATION_MS,
  );
  if (maxSessionDurationMs < sessionTtlMs) {
    throw new InvalidArgumentError(`"${path}.maxStay" must not be shorter than "session".`, {
      roomId,
      sessionTtlMs,
      maxSessionDurationMs,
    });
  }

  return Object.freeze({
    roomId,
    capacity: positiveInt(room.capacity, `${path}.capacity`),
    waitingTtlMs: parseDuration(room.waiting, `${path}.waiting`, DEFAULT_WAITING_TTL_MS),
    sessionTtlMs,
    maxSessionDurationMs,
    finishedRetentionMs: parseDuration(
      room.retention,
      `${path}.retention`,
      DEFAULT_FINISHED_RETENTION_MS,
    ),
  });
}

/** Validate a spec and fill in defaults */
export function normalizeSpec(raw: unknown): ResolvedSpec {
  if (!isPlainObject(raw)) {
    throw new InvalidArgumentError('The spec must be a mapping with "generation" and "rooms".');
  }
  assertKnownFields(raw, SPEC_FIELDS, '');

  const generation = positiveInt(raw.generation, 'generation');
  if (generation > MAX_GENERATION) {
    throw new InvalidArgumentError(`"generation" must be at most ${MAX_GENERATION}.`, {
      field: 'generation',
      value: generation,
    });
  }
  if (!isPlainObject(raw.rooms) || Object.keys(raw.rooms).length === 0) {
    throw new InvalidArgumentError('"rooms" must contain at least one room.');
  }

  // Sorted so the canonical body does not depend on declaration order
  const rooms = new Map<string, ResolvedRoom>();
  for (const roomId of Object.keys(raw.rooms).sort()) {
    rooms.set(roomId, normalizeRoom(roomId, raw.rooms[roomId]));
  }

  return Object.freeze({
    generation,
    rooms,
    body: JSON.stringify([...rooms.values()]),
  });
}

/** Read and validate a rooms YAML file */
export function loadSpecFile(path: string): ResolvedSpec {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const cause = errorMessage(error);
    throw new InvalidArgumentError(`Cannot read spec file "${path}": ${cause}`, { path, cause });
  }

  let parsed: unknown;
  try {
    // Keys stay as written: unquoted 007 or True would otherwise load as room "7" or "true"
    parsed = parse(text, { stringKeys: true });
  } catch (error) {
    // The yaml parser message carries the line and column
    const cause = errorMessage(error);
    throw new InvalidArgumentError(`Invalid YAML in spec file "${path}": ${cause}`, { path, cause });
  }
  return normalizeSpec(parsed);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve the `spec` option: a file path or an inline spec */
export function resolveSpec(spec: string | TurnwaySpec): ResolvedSpec {
  return typeof spec === 'string' ? loadSpecFile(spec) : normalizeSpec(spec);
}
