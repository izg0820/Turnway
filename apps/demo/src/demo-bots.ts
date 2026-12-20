import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { TurnwayService, type WaitingRoomStatus } from 'turnway';
import { DEMO_ROOM_ID } from './constants';

// Tuned so the room stays full with about 300 people in line, and a new joiner gets in within
// roughly 15 seconds: 100 slots / 4 s average stay = 25 admissions per second
const DEFAULT_BOTS = 400;
const START_SPREAD_MS = 2_000;
const POLL_MS = 1_000;
const HEARTBEAT_MS = 5_000;
const STAY_MS: [number, number] = [2_000, 6_000];
const REJOIN_MS: [number, number] = [0, 3_000];
const RETRY_MS = 2_000;

const between = ([min, max]: [number, number]) => min + Math.random() * (max - min);

/**
 * Simulated users that keep the demo room busy: join, wait with heartbeats, stay a few seconds,
 * leave, and line up again. Set DEMO_BOTS=0 to turn them off.
 */
@Injectable()
export class DemoBots implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('DemoBots');
  private readonly stop = new AbortController();

  constructor(private readonly turnway: TurnwayService) {}

  onApplicationBootstrap(): void {
    const count = Number(process.env.DEMO_BOTS ?? DEFAULT_BOTS);
    if (!Number.isInteger(count) || count <= 0) return;
    // run() catches every error itself, so these loops are never left with a rejection
    for (let i = 0; i < count; i += 1) void this.run(`bot-${i}`, (START_SPREAD_MS * i) / count);
    this.logger.log(`${count} simulated users are lining up`);
  }

  onModuleDestroy(): void {
    this.stop.abort();
  }

  /** Repeat visits until shutdown. A failed call only pauses this bot */
  private async run(userId: string, delayMs: number): Promise<void> {
    await this.pause(delayMs);
    while (!this.stop.signal.aborted) {
      try {
        await this.visit(userId);
        await this.pause(between(REJOIN_MS));
      } catch {
        // Expected during a Redis outage or shutdown; logging 400 bots would drown the server log
        await this.pause(RETRY_MS);
      }
    }
  }

  /** One visit: join, wait until admitted, stay, leave */
  private async visit(userId: string): Promise<void> {
    let pass: WaitingRoomStatus = await this.turnway.join(DEMO_ROOM_ID, userId);
    let lastHeartbeat = Date.now();
    while (pass.state === 'WAITING') {
      await this.pause(POLL_MS);
      if (this.stop.signal.aborted) return;
      const due = Date.now() - lastHeartbeat >= HEARTBEAT_MS;
      pass = due
        ? await this.turnway.heartbeat(DEMO_ROOM_ID, userId, pass.passId)
        : await this.turnway.check(DEMO_ROOM_ID, userId, pass.passId);
      if (due) lastHeartbeat = Date.now();
    }
    if (pass.state !== 'ADMITTED') return;

    // A stay shorter than the session TTL needs no heartbeat
    await this.pause(between(STAY_MS));
    if (this.stop.signal.aborted) return;
    await this.turnway.leave(DEMO_ROOM_ID, userId, pass.passId);
  }

  /** Sleep that ends early on shutdown */
  private pause(ms: number): Promise<void> {
    return sleep(ms, undefined, { signal: this.stop.signal }).catch(() => undefined);
  }
}
