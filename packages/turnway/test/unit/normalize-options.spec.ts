import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { normalizeAdmission, normalizeOptions } from '../../src/config/normalize-options';
import { loadSpecFile, normalizeSpec, parseDuration } from '../../src/config/spec';
import { InvalidArgumentError } from '../../src/errors';
import type { TurnwayModuleOptions } from '../../src/types/options';

function baseOptions(): TurnwayModuleOptions {
  return {
    redis: { url: 'redis://127.0.0.1:6399' },
    spec: { generation: 1, rooms: { 'room-a': { capacity: 5 } } },
  };
}

describe('parseDuration', () => {
  it('reads unit strings and millisecond integers', () => {
    expect(parseDuration('500ms', 'f', 1)).toBe(500);
    expect(parseDuration('60s', 'f', 1)).toBe(60_000);
    expect(parseDuration('10m', 'f', 1)).toBe(600_000);
    expect(parseDuration('1h', 'f', 1)).toBe(3_600_000);
    expect(parseDuration(250, 'f', 1)).toBe(250);
    expect(parseDuration(undefined, 'f', 42)).toBe(42);
  });

  it('rejects unknown units, zero, fractions, and values past 7 days', () => {
    for (const value of ['60x', '1.5s', 's', '0s', 0, -1, 1.5, '169h']) {
      expect(() => parseDuration(value, 'f', 1)).toThrow(InvalidArgumentError);
    }
  });
});

describe('normalizeSpec', () => {
  it('fills defaults for optional timings', () => {
    const spec = normalizeSpec({ generation: 1, rooms: { 'room-a': { capacity: 3 } } });

    expect(spec.generation).toBe(1);
    expect(spec.rooms.get('room-a')).toEqual({
      roomId: 'room-a',
      capacity: 3,
      waitingTtlMs: 60_000,
      sessionTtlMs: 60_000,
      maxSessionDurationMs: 600_000,
      finishedRetentionMs: 60_000,
    });
  });

  it('produces the same body regardless of declaration order', () => {
    const a = normalizeSpec({ generation: 1, rooms: { a: { capacity: 1 }, b: { capacity: 2 } } });
    const b = normalizeSpec({ generation: 1, rooms: { b: { capacity: 2 }, a: { capacity: 1 } } });

    expect(a.body).toBe(b.body);
    expect([...a.rooms.keys()]).toEqual(['a', 'b']);
  });

  it('rejects a room id that would break key construction', () => {
    expect(() => normalizeSpec({ generation: 1, rooms: { 'room {a}': { capacity: 1 } } })).toThrow(
      InvalidArgumentError,
    );
  });

  it('rejects a non-positive capacity or generation', () => {
    expect(() => normalizeSpec({ generation: 1, rooms: { a: { capacity: 0 } } })).toThrow(
      InvalidArgumentError,
    );
    expect(() => normalizeSpec({ generation: 0, rooms: { a: { capacity: 1 } } })).toThrow(
      InvalidArgumentError,
    );
  });

  it('rejects a max stay shorter than the session', () => {
    expect(() =>
      normalizeSpec({ generation: 1, rooms: { a: { capacity: 1, session: '10s', maxStay: '5s' } } }),
    ).toThrow(InvalidArgumentError);
  });

  it('rejects unknown fields so a typo does not fall back to a default', () => {
    const error = (() => {
      try {
        normalizeSpec({ generation: 1, rooms: { a: { capacity: 1, waitng: '10s' } } });
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as InvalidArgumentError).details).toEqual({ field: 'rooms.a.waitng' });
  });

  it('requires at least one room', () => {
    expect(() => normalizeSpec({ generation: 1, rooms: {} })).toThrow(InvalidArgumentError);
  });
});

describe('loadSpecFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'turnway-spec-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function file(name: string, text: string): string {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  }

  it('loads a YAML spec', () => {
    const path = file(
      'rooms.yaml',
      ['generation: 3', 'rooms:', '  ticket-sale:', '    capacity: 500', '    maxStay: 10m', ''].join(
        '\n',
      ),
    );

    const spec = loadSpecFile(path);

    expect(spec.generation).toBe(3);
    expect(spec.rooms.get('ticket-sale')).toMatchObject({
      capacity: 500,
      maxSessionDurationMs: 600_000,
    });
  });

  it('keeps room ids as written, even ones YAML would read as numbers or booleans', () => {
    const path = file(
      'numeric-ids.yaml',
      [
        'generation: 1',
        'rooms:',
        '  007:',
        '    capacity: 1',
        '  1e3:',
        '    capacity: 2',
        '  True:',
        '    capacity: 3',
        '',
      ].join('\n'),
    );

    const spec = loadSpecFile(path);

    expect([...spec.rooms.keys()]).toEqual(['007', '1e3', 'True']);
    expect(spec.rooms.get('007')?.capacity).toBe(1);
  });

  it('reports the line of a YAML syntax error', () => {
    const path = file('broken.yaml', ['generation: 1', 'rooms:', '  a: [capacity: 1', ''].join('\n'));

    expect(() => loadSpecFile(path)).toThrow(/line \d+/);
  });

  it('fails on a missing file', () => {
    expect(() => loadSpecFile(join(dir, 'missing.yaml'))).toThrow(InvalidArgumentError);
  });
});

describe('normalizeAdmission', () => {
  it('enables the worker by default', () => {
    expect(normalizeAdmission()).toEqual({
      enabled: true,
      intervalMs: 1_000,
      batchSize: 50,
      expiryScanLimit: 100,
      maxBackoffMs: 30_000,
    });
  });

  it('keeps an explicit disabled flag', () => {
    expect(normalizeAdmission({ enabled: false }).enabled).toBe(false);
  });

  it('rejects a non-positive interval', () => {
    expect(() => normalizeAdmission({ intervalMs: 0 })).toThrow(InvalidArgumentError);
  });
});

describe('normalizeOptions', () => {
  it('resolves the spec and the key prefix', () => {
    const resolved = normalizeOptions(baseOptions());

    expect([...resolved.spec.rooms.keys()]).toEqual(['room-a']);
    expect(resolved.keyPrefix).toBe('wr');
  });

  it('defaults replicaAcks to 1 and accepts a non-negative integer', () => {
    expect(normalizeOptions(baseOptions()).replicaAcks).toBe(1);
    expect(normalizeOptions({ ...baseOptions(), replicaAcks: 0 }).replicaAcks).toBe(0);
    for (const value of [-1, 1.5, '1']) {
      expect(() => normalizeOptions({ ...baseOptions(), replicaAcks: value as never })).toThrow(
        InvalidArgumentError,
      );
    }
  });

  it('requires a spec', () => {
    expect(() => normalizeOptions({ ...baseOptions(), spec: undefined as never })).toThrow(
      InvalidArgumentError,
    );
  });

  it('requires a redis connection source', () => {
    expect(() => normalizeOptions({ ...baseOptions(), redis: {} as never })).toThrow(
      InvalidArgumentError,
    );
  });

  it('rejects mixing an injected client with connection settings', () => {
    expect(() =>
      normalizeOptions({
        ...baseOptions(),
        redis: { client: {} as never, url: 'redis://localhost:6379' } as never,
      }),
    ).toThrow(InvalidArgumentError);
  });

  it('rejects a key prefix containing braces', () => {
    expect(() => normalizeOptions({ ...baseOptions(), keyPrefix: 'wr{1}' })).toThrow(
      InvalidArgumentError,
    );
  });
});
