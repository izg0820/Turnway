import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TurnwayModule } from 'turnway';
import { DemoBots } from './demo-bots';
import { DemoController } from './demo.controller';

/** Waiting room module for the demo. Rooms are declared in rooms.yaml next to package.json */
@Module({
  imports: [
    TurnwayModule.forRoot({
      redis: { url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6399' },
      keyPrefix: process.env.TURNWAY_KEY_PREFIX,
      // Resolved from dist/, so the path does not depend on the working directory
      spec: join(__dirname, '..', 'rooms.yaml'),
      admission: { enabled: true, intervalMs: 1_000, batchSize: 50 },
      // The demo runs on one Redis without replicas
      replicaAcks: 0,
    }),
  ],
  controllers: [DemoController],
  providers: [DemoBots],
})
export class AppModule {}
