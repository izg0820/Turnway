import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Redis } from 'ioredis';

/** Scripts that touch room state. Each is loaded with the shared prelude prepended */
export const ROOM_SCRIPTS = [
  'join',
  'check',
  'heartbeat',
  'leave',
  'promote',
  'status',
  'verify',
] as const;

export type RoomScriptName = (typeof ROOM_SCRIPTS)[number];
export type ScriptName = RoomScriptName | 'apply';

/** Room scripts take seq, waiting, waiting-expiry, active, config, and registry */
const ROOM_SCRIPT_KEY_COUNT = 6;

/** ioredis custom command name in the turnway_ namespace */
export function commandName(script: ScriptName): string {
  return `turnway_${script.replace(/-/g, '_')}`;
}

/**
 * Redis 7 shebang without the no-writes flag. Redis then refuses the whole script up front,
 * reads included, when it cannot write: a primary short of min-replicas-to-write (cut off from
 * its replicas), a replica, or out of memory. Without it, read-only scripts would keep
 * answering from a cut-off primary's stale state
 */
const SHEBANG = '#!lua';

function read(dir: string, name: string): string {
  return readFileSync(join(dir, `${name}.lua`), 'utf8');
}

/** Return the script sources with the shebang and prelude merged in */
export function loadScriptSources(): Record<ScriptName, string> {
  const dir = join(__dirname, '..', 'lua');
  const prelude = read(dir, '_prelude');
  const sources = {} as Record<ScriptName, string>;

  for (const name of ROOM_SCRIPTS) {
    sources[name] = `${SHEBANG}\n${prelude}\n\n-- ${name}.lua\n${read(dir, name)}`;
  }
  // Apply spans every room, so it runs without the per-room prelude
  sources.apply = `${SHEBANG}\n${read(dir, 'apply')}`;

  return sources;
}

/**
 * Register the scripts as ioredis custom commands.
 * ioredis handles resending when EVALSHA misses.
 * Registers turnway_* commands on both owned and injected connections.
 */
export function defineScripts(client: Redis): void {
  const sources = loadScriptSources();

  for (const name of ROOM_SCRIPTS) {
    client.defineCommand(commandName(name), {
      numberOfKeys: ROOM_SCRIPT_KEY_COUNT,
      lua: sources[name],
    });
  }
  client.defineCommand(commandName('apply'), { numberOfKeys: 2, lua: sources.apply });
}

/** Signature of an ioredis command registered with defineCommand() */
type ScriptCommand = (...params: Array<string | number>) => Promise<string>;

/** Invoke a registered script */
export function callScript(
  client: Redis,
  script: ScriptName,
  keys: string[],
  args: Array<string | number>,
): Promise<string> {
  const command = commandName(script);
  const invoke = (client as Redis & Partial<Record<string, ScriptCommand>>)[command];

  if (typeof invoke !== 'function') {
    throw new Error(`Turnway script "${script}" is not defined on this Redis client.`);
  }

  return invoke.call(client, ...keys, ...args);
}
