import type { ScriptName } from '../redis/script-loader';
import type {
  RawAdmissionPayload,
  RawApplyPayload,
  RawFailurePayload,
  RawRoomStatusPayload,
  RawStatusPayload,
} from './raw-payload';

/** A script that reports pass state, or fails with a domain code */
type StatusReply = RawStatusPayload | RawFailurePayload;

/**
 * ARGV and reply contract of every Lua script.
 *
 * Each entry mirrors the `-- ARGV:` header of the matching file in `src/lua`.
 * Changing one side means changing the other — the type only binds the
 * TypeScript callers, so a Lua edit still needs the integration tests.
 *
 * Room settings (capacity, TTLs) are not passed here: the scripts read them
 * from the applied config in Redis.
 */
export interface ScriptContract {
  join: {
    args: [prefix: string, userId: string, passId: string, pruneLimit: number];
    reply: StatusReply;
  };
  check: {
    args: [prefix: string, userId: string, passId: string, pruneLimit: number];
    reply: StatusReply;
  };
  heartbeat: {
    args: [prefix: string, userId: string, passId: string, pruneLimit: number];
    reply: StatusReply;
  };
  leave: {
    args: [prefix: string, userId: string, passId: string];
    reply: StatusReply;
  };
  verify: {
    args: [prefix: string, userId: string, passId: string];
    reply: StatusReply;
  };
  promote: {
    args: [prefix: string, batchSize: number, pruneLimit: number];
    reply: RawAdmissionPayload | RawFailurePayload;
  };
  status: {
    args: [prefix: string, pruneLimit: number];
    reply: RawRoomStatusPayload | RawFailurePayload;
  };
  apply: {
    args: [keyPrefix: string, generation: number, body: string, drainDefaults: string];
    reply: RawApplyPayload | RawFailurePayload;
  };
}

export type ScriptArgs<K extends ScriptName> = ScriptContract[K]['args'];
export type ScriptReply<K extends ScriptName> = ScriptContract[K]['reply'];
