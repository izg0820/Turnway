import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Test, type TestingModule } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { TurnwayModule } from '../../src/turnway.module';
import { TurnwayService } from '../../src/turnway.service';
import type { RoomSpec, TurnwayModuleOptions, TurnwaySpec } from '../../src/types/options';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6399';

export const TEST_ROOM_ID = 'test-room';

export interface TestRoom extends RoomSpec {
  roomId: string;
}

/** Default room for integration tests. Short TTLs reproduce expiry boundaries quickly */
export function testRoom(overrides: Partial<TestRoom> = {}): TestRoom {
  return {
    roomId: TEST_ROOM_ID,
    capacity: 2,
    waiting: '2s',
    session: '2s',
    maxStay: '10s',
    retention: '2s',
    ...overrides,
  };
}

/** Build a spec from test rooms */
export function specOf(rooms: TestRoom[], generation = 1): TurnwaySpec {
  return {
    generation,
    rooms: Object.fromEntries(rooms.map(({ roomId, ...room }) => [roomId, room])),
  };
}

export interface Harness {
  moduleRef: TestingModule;
  service: TurnwayService;
  keyPrefix: string;
  redis: Redis;
  close(): Promise<void>;
}

/** Boot a NestJS module with a key prefix unique to each test */
export async function createHarness(
  overrides: Partial<TurnwayModuleOptions> = {},
): Promise<Harness> {
  // Pass a prefix to reproduce several instances sharing one room
  const keyPrefix = overrides.keyPrefix ?? `turnway-test-${randomUUID().slice(0, 8)}`;

  const moduleRef = await Test.createTestingModule({
    imports: [
      TurnwayModule.forRoot({
        redis: { url: REDIS_URL },
        spec: specOf([testRoom()]),
        keyPrefix,
        // The test drives promotion timing itself
        admission: { enabled: false, intervalMs: 50, batchSize: 10, expiryScanLimit: 50 },
        // The test Redis has no replicas
        replicaAcks: 0,
        logger: silentLogger(),
        ...overrides,
      }),
    ],
  }).compile();

  await moduleRef.init();

  const redis = new Redis(REDIS_URL);

  return {
    moduleRef,
    service: moduleRef.get(TurnwayService),
    keyPrefix,
    redis,
    close: async () => {
      await deleteKeys(redis, keyPrefix);
      await redis.quit();
      await moduleRef.close();
    },
  };
}

/** Delete only the keys this test created */
export async function deleteKeys(redis: Redis, keyPrefix: string): Promise<void> {
  const keys = await redis.keys(`${keyPrefix}:*`);
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

export function silentLogger() {
  return { debug: () => undefined, warn: () => undefined, error: () => undefined };
}

/** Wait until the connection can actually accept commands */
export async function waitForReady(client: Redis, timeoutMs = 5_000): Promise<Redis> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      if (client.status === 'end') {
        await client.connect().catch(() => undefined);
      }
      await client.ping();
      return client;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(20);
    }
  }
}

export { sleep };
