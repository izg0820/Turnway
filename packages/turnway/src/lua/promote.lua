-- Reconcile one room toward its applied config.
--   Active:   prune expired entries, then promote the queue head up to capacity
--   Draining: expire waiting passes, keep admitted sessions until they end,
--             then delete the room keys and drop it from the registry
-- ARGV: [1] prefix, [2] batchSize, [3] pruneLimit
local batchSize = tonumber(ARGV[2])
local pruneLimit = tonumber(ARGV[3])

local cfg = load_config('roomId', 'generation', 'observedGeneration', 'capacity', 'sessionTtlMs', 'maxSessionDurationMs', 'finishedRetentionMs')
if not cfg then return fail('ROOM_NOT_REGISTERED') end

local capacity = cfg.capacity
local sessionTtl = cfg.sessionTtlMs
local maxSessionDuration = cfg.maxSessionDurationMs
local retention = cfg.finishedRetentionMs

-- Written only on change, so a steady room adds no write per tick
if (cfg.observedGeneration or 0) ~= cfg.generation then
  redis.call('HSET', KEY_CONFIG, 'observedGeneration', cfg.generation)
end

local now = now_ms()

if cfg.phase == 'Draining' then
  -- A draining room never admits again, so waiting passes end now instead of at their TTL
  local queued = redis.call('ZRANGE', KEY_WAITING, 0, pruneLimit - 1)
  for i = 1, #queued do
    local owner = redis.call('HGET', pass_key(queued[i]), 'owner')
    finish_pass(queued[i], owner or '', 'EXPIRED', now, retention)
  end
  local expired = #queued + prune_expired(now, pruneLimit, retention)

  local empty = redis.call('ZCARD', KEY_WAITING) == 0
    and redis.call('ZCARD', KEY_WAITING_EXPIRY) == 0
    and redis.call('ZCARD', KEY_ACTIVE) == 0

  if empty then
    -- Pass and user keys keep their own TTLs and expire on their own
    redis.call('DEL', KEY_SEQ, KEY_WAITING, KEY_WAITING_EXPIRY, KEY_ACTIVE, KEY_CONFIG)
    redis.call('SREM', KEY_REGISTRY, cfg.roomId)
  end

  return reply({
    ok = true,
    admitted = 0,
    expired = expired,
    availableSlots = 0,
    removed = empty,
  })
end

local expired = prune_expired(now, pruneLimit, retention)

-- Count unexpired sessions, as in status.lua; pending cleanup does not consume capacity.
local liveBound = string.format('(%d', now)
local activeCount = redis.call('ZCOUNT', KEY_ACTIVE, liveBound, '+inf')
local free = capacity - activeCount

if free <= 0 then
  return reply({
    ok = true,
    admitted = 0,
    expired = expired,
    availableSlots = 0,
    removed = false,
  })
end

local take = free
if take > batchSize then take = batchSize end

local admitted = 0
local scanned = 0
local scanLimit = take + pruneLimit

while admitted < take and scanned < scanLimit do
  local head = redis.call('ZRANGE', KEY_WAITING, 0, 0)
  if #head == 0 then break end

  local passId = head[1]
  scanned = scanned + 1

  local pass = read_pass(passId)
  local expiry = redis.call('ZSCORE', KEY_WAITING_EXPIRY, passId)
  local usable = pass and pass['status'] == 'WAITING' and expiry and now < tonumber(expiry)

  if not usable then
    local owner = ''
    if pass then owner = pass['owner'] or '' end
    finish_pass(passId, owner, 'EXPIRED', now, retention)
    expired = expired + 1
  else
    local owner = pass['owner']
    local deadline = now + maxSessionDuration
    local sessionExpiry = now + sessionTtl
    if sessionExpiry > deadline then sessionExpiry = deadline end

    redis.call('ZREM', KEY_WAITING, passId)
    redis.call('ZREM', KEY_WAITING_EXPIRY, passId)
    redis.call('ZADD', KEY_ACTIVE, sessionExpiry, passId)

    local pKey = pass_key(passId)
    redis.call('HSET', pKey,
      'status', 'ADMITTED',
      'admittedAt', now,
      'sessionEndsAt', deadline)
    redis.call('PEXPIRE', pKey, maxSessionDuration + retention)
    redis.call('SET', user_key(owner), passId, 'PX', maxSessionDuration + retention)

    admitted = admitted + 1
  end
end

local remaining = capacity - redis.call('ZCOUNT', KEY_ACTIVE, liveBound, '+inf')
if remaining < 0 then remaining = 0 end

return reply({
  ok = true,
  admitted = admitted,
  expired = expired,
  availableSlots = remaining,
  removed = false,
})
