-- Applied config plus live waiting and admitted counts.
-- Uses the expiry indexes to skip entries cleanup has not reached yet.
-- ARGV: [1] prefix, [2] pruneLimit
local pruneLimit = tonumber(ARGV[2])

local cfg = load_config('generation', 'observedGeneration', 'capacity', 'waitingTtlMs', 'sessionTtlMs', 'maxSessionDurationMs', 'finishedRetentionMs')
if not cfg then return fail('ROOM_NOT_REGISTERED') end

local now = now_ms()
prune_expired(now, pruneLimit, cfg.finishedRetentionMs)

local bound = string.format('(%d', now)
local waiting = redis.call('ZCOUNT', KEY_WAITING_EXPIRY, bound, '+inf')
local admitted = redis.call('ZCOUNT', KEY_ACTIVE, bound, '+inf')

local remaining = cfg.capacity - admitted
if remaining < 0 or cfg.phase == 'Draining' then remaining = 0 end

return reply({
  ok = true,
  phase = cfg.phase,
  generation = cfg.generation,
  observedGeneration = cfg.observedGeneration or 0,
  capacity = cfg.capacity,
  waitingTtlMs = cfg.waitingTtlMs,
  sessionTtlMs = cfg.sessionTtlMs,
  maxSessionDurationMs = cfg.maxSessionDurationMs,
  finishedRetentionMs = cfg.finishedRetentionMs,
  waiting = waiting,
  admitted = admitted,
  availableSlots = remaining,
})
