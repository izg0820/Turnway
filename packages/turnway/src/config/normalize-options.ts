import { InvalidArgumentError } from '../errors';
import type {
  AdmissionOptions,
  ResolvedAdmissionOptions,
  ResolvedTurnwayOptions,
  TurnwayModuleOptions,
} from '../types/options';
import { DEFAULT_ADMISSION_OPTIONS, DEFAULT_KEY_PREFIX } from './defaults';
import { resolveSpec } from './spec';

/** Validate a positive integer */
function positiveInt(value: unknown, field: string, fallback?: number): number {
  const resolved = value === undefined ? fallback : value;
  if (resolved === undefined) {
    throw new InvalidArgumentError(`"${field}" is required.`, { field });
  }
  if (typeof resolved !== 'number' || !Number.isInteger(resolved) || resolved <= 0) {
    throw new InvalidArgumentError(`"${field}" must be a positive integer.`, {
      field,
      value: resolved,
    });
  }
  return resolved;
}

/** Normalize the admission worker configuration */
export function normalizeAdmission(admission: AdmissionOptions = {}): ResolvedAdmissionOptions {
  const enabled = admission.enabled ?? DEFAULT_ADMISSION_OPTIONS.enabled;
  if (typeof enabled !== 'boolean') {
    throw new InvalidArgumentError('"admission.enabled" must be a boolean.', { enabled });
  }

  return {
    enabled,
    intervalMs: positiveInt(
      admission.intervalMs,
      'admission.intervalMs',
      DEFAULT_ADMISSION_OPTIONS.intervalMs,
    ),
    batchSize: positiveInt(
      admission.batchSize,
      'admission.batchSize',
      DEFAULT_ADMISSION_OPTIONS.batchSize,
    ),
    expiryScanLimit: positiveInt(
      admission.expiryScanLimit,
      'admission.expiryScanLimit',
      DEFAULT_ADMISSION_OPTIONS.expiryScanLimit,
    ),
    maxBackoffMs: positiveInt(
      admission.maxBackoffMs,
      'admission.maxBackoffMs',
      DEFAULT_ADMISSION_OPTIONS.maxBackoffMs,
    ),
  };
}

/** Validate the Redis connection options */
function assertRedisOptions(options: TurnwayModuleOptions): void {
  const redis = options.redis;
  if (!redis || typeof redis !== 'object') {
    throw new InvalidArgumentError('"redis" is required.');
  }

  const hasClient = 'client' in redis && redis.client !== undefined;
  const hasUrl = 'url' in redis && redis.url !== undefined;
  const hasOptions = 'options' in redis && redis.options !== undefined;

  if (!hasClient && !hasUrl && !hasOptions) {
    throw new InvalidArgumentError('"redis" must provide one of "client", "url", or "options".');
  }
  if (hasClient && (hasUrl || hasOptions)) {
    throw new InvalidArgumentError(
      '"redis.client" cannot be combined with "redis.url" or "redis.options".',
    );
  }
  if (hasUrl && typeof (redis as { url: unknown }).url !== 'string') {
    throw new InvalidArgumentError('"redis.url" must be a string.');
  }
}

/** Normalize every module option. Invalid configuration fails at init */
export function normalizeOptions(options: TurnwayModuleOptions): ResolvedTurnwayOptions {
  if (!options || typeof options !== 'object') {
    throw new InvalidArgumentError('Waiting room module options are required.');
  }
  assertRedisOptions(options);

  if (options.spec === undefined) {
    throw new InvalidArgumentError('"spec" is required: a rooms YAML path or a spec object.');
  }

  const keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
  if (typeof keyPrefix !== 'string' || keyPrefix.length === 0 || /[\s{}]/.test(keyPrefix)) {
    throw new InvalidArgumentError(
      '"keyPrefix" must be a non-empty string without whitespace or braces.',
      { keyPrefix },
    );
  }

  const replicaAcks = options.replicaAcks ?? 1;
  if (typeof replicaAcks !== 'number' || !Number.isInteger(replicaAcks) || replicaAcks < 0) {
    throw new InvalidArgumentError('"replicaAcks" must be a non-negative integer.', {
      replicaAcks,
    });
  }

  return {
    redis: options.redis,
    spec: resolveSpec(options.spec),
    admission: normalizeAdmission(options.admission),
    keyPrefix,
    replicaAcks,
    logger: options.logger,
  };
}
