import type { AdmissionRunner } from '../admission/admission-runner';
import { InvalidArgumentError } from '../errors';
import type { RedisConnectionRef } from '../redis/redis-connection';
import type { ResolvedTurnwayOptions, WaitingRoomLogger } from '../types/options';
import type { TurnwayStore } from './turnway.store';

function replicationFields(info: string): Map<string, string | undefined> {
  // Split at the first colon only: a replica line holds its IP, which can be IPv6
  return new Map(
    info.split(/\r?\n/).map((line) => {
      const colon = line.indexOf(':');
      return colon === -1 ? [line, undefined] : [line.slice(0, colon), line.slice(colon + 1)];
    }),
  );
}

/**
 * Replicas of a primary that finished syncing and can acknowledge writes, from an INFO
 * replication reply. Undefined for a replica or a reply that cannot be read
 */
export function onlineReplicas(info: string): number | undefined {
  const fields = replicationFields(info);
  if (fields.get('role') !== 'master' || !fields.has('connected_slaves')) return undefined;

  // connected_slaves also counts replicas still in a full sync, which cannot acknowledge yet
  return [...fields].filter(([key, value]) => /^slave\d+$/.test(key) && value?.includes('state=online'))
    .length;
}

/**
 * Replica count of a primary that has replicas but no min-replicas-to-write, from an
 * INFO replication reply. Redis lists min_slaves_good_slaves only when the setting is on.
 * Undefined for a replica, a primary without replicas, or a reply that cannot be read
 */
export function unguardedReplicas(info: string): number | undefined {
  const fields = replicationFields(info);
  if (fields.get('role') !== 'master' || fields.has('min_slaves_good_slaves')) return undefined;

  const replicas = Number(fields.get('connected_slaves'));
  return replicas > 0 ? replicas : undefined;
}

/**
 * Lifecycle hooks without a NestJS runtime dependency.
 * Shares the startup and shutdown order between the NestJS module and the standalone factory.
 */
export class TurnwayRuntime {
  constructor(
    private readonly options: ResolvedTurnwayOptions,
    private readonly store: TurnwayStore,
    private readonly runner: AdmissionRunner,
    private readonly connection: RedisConnectionRef,
    private readonly logger: WaitingRoomLogger,
  ) {}

  /** Apply the spec, then start admission. On failure the owned connection is cleaned up and the error propagates */
  async onModuleInit(): Promise<void> {
    try {
      // Before the spec is written, so a refused start changes nothing
      await this.checkReplication();

      const { spec } = this.options;
      const result = await this.store.apply(spec);

      if (result.stale) {
        // A newer deployment already applied a higher generation; this process follows it
        this.logger.warn('spec generation is older than the applied one, using the applied spec', {
          declared: spec.generation,
          applied: result.generation,
        });
      } else {
        this.logger.debug('spec applied', {
          generation: result.generation,
          written: result.applied,
          rooms: [...spec.rooms.keys()],
          draining: result.draining,
        });
      }

      this.runner.start();
    } catch (error) {
      // A failed start never reaches the shutdown path, so the owned connection is closed here
      await this.cleanupAfterFailedStart();
      throw error;
    }
  }

  /**
   * Refuse to start when the primary has fewer replicas than replicaAcks, since every write would
   * then fail after the WAIT timeout. Warn when it has replicas but no min-replicas-to-write: a
   * primary cut off from its replicas then keeps acknowledging writes that a failover discards.
   * INFO can be disabled on managed Redis, so a failed read skips both checks, logged at debug
   */
  private async checkReplication(): Promise<void> {
    let info: string;
    try {
      info = await this.store.replicationInfo();
    } catch (error) {
      const context = { error: error instanceof Error ? error.message : String(error) };
      // With replicaAcks on, an unchecked shortfall fails every write later, so say so loudly
      if (this.options.replicaAcks > 0) {
        this.logger.warn(
          'replication check skipped; if the primary has fewer replicas than replicaAcks, every join, heartbeat, leave, and admission will fail',
          { ...context, replicaAcks: this.options.replicaAcks },
        );
        return;
      }
      this.logger.debug('replication check skipped', context);
      return;
    }

    const { replicaAcks } = this.options;
    const online = onlineReplicas(info);
    if (online !== undefined && online < replicaAcks) {
      throw new InvalidArgumentError(
        `"replicaAcks" is ${replicaAcks} but the Redis primary has ${online} online replicas. Attach replicas, or pass replicaAcks: 0 for a Redis without replicas.`,
        { replicaAcks, online },
      );
    }

    const replicas = unguardedReplicas(info);
    if (replicas === undefined) return;
    this.logger.warn(
      'Redis primary has replicas but min-replicas-to-write is off; a network partition can lose acknowledged writes. Set min-replicas-to-write 1 and min-replicas-max-lag 1 on every node',
      { replicas },
    );
  }

  /** Stop the admission worker only */
  async onModuleDestroy(): Promise<void> {
    await this.runner.stop();
  }

  /** Close only an owned connection, then remove the store's listener from the client */
  async onApplicationShutdown(): Promise<void> {
    await this.connection.close();
    // An injected client stays open, so the listener the store added to it has to come off
    this.store.detach();
  }

  /** Stop the worker, then close the connection */
  async stop(): Promise<void> {
    await this.onModuleDestroy();
    await this.onApplicationShutdown();
  }

  /**
   * Cleanup for the failed-start path.
   * Errors during cleanup are logged and swallowed so the original failure stays visible.
   */
  private async cleanupAfterFailedStart(): Promise<void> {
    try {
      await this.onModuleDestroy();
    } catch (error) {
      this.logger.error('admission runner cleanup failed during start rollback', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      await this.onApplicationShutdown();
    } catch (error) {
      this.logger.error('redis connection cleanup failed during start rollback', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
