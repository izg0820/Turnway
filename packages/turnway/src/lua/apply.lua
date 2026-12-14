-- Apply a declared spec. The highest generation wins.
--   lower generation           -> no write, reports the applied generation
--   same generation, same body -> rewrites only room configs that went missing
--   same generation, new body  -> GENERATION_CONFLICT
--   higher generation          -> rooms written as Active, rooms left out marked Draining
-- KEYS: [1] spec, [2] registry
-- ARGV: [1] key prefix with the client prefix applied, [2] generation, [3] canonical rooms JSON,
--       [4] JSON of default durations for a draining room whose config was lost
local KEY_SPEC = KEYS[1]
local KEY_REGISTRY = KEYS[2]
local base = ARGV[1]
local generation = tonumber(ARGV[2])
local body = ARGV[3]
local drainDefaults = cjson.decode(ARGV[4])

-- Room config keys are built here, so the client prefix travels in ARGV[1]
local function config_key(roomId)
  return base .. ':{' .. roomId .. '}:config'
end

local function write_room(room)
  redis.call('HSET', config_key(room.roomId),
    'roomId', room.roomId,
    'phase', 'Active',
    'generation', generation,
    'capacity', room.capacity,
    'waitingTtlMs', room.waitingTtlMs,
    'sessionTtlMs', room.sessionTtlMs,
    'maxSessionDurationMs', room.maxSessionDurationMs,
    'finishedRetentionMs', room.finishedRetentionMs)
  redis.call('SADD', KEY_REGISTRY, room.roomId)
end

local stored = redis.call('HMGET', KEY_SPEC, 'generation', 'body')
local storedGeneration = tonumber(stored[1])

if storedGeneration then
  if generation < storedGeneration then
    return cjson.encode({ ok = true, applied = false, stale = true, generation = storedGeneration })
  end
  if generation == storedGeneration then
    if stored[2] ~= body then
      return cjson.encode({ ok = false, code = 'GENERATION_CONFLICT', applied = stored[2] })
    end
    -- Same spec: repair rooms whose config was lost (eviction, manual deletion)
    local restored = 0
    for _, room in ipairs(cjson.decode(body)) do
      if redis.call('EXISTS', config_key(room.roomId)) == 0 then
        write_room(room)
        restored = restored + 1
      end
    end
    return cjson.encode({ ok = true, applied = restored > 0, stale = false, generation = generation })
  end
end

local declared = {}
for _, room in ipairs(cjson.decode(body)) do
  declared[room.roomId] = true
  write_room(room)
end

local draining = {}
for _, roomId in ipairs(redis.call('SMEMBERS', KEY_REGISTRY)) do
  if not declared[roomId] then
    -- roomId too: if the config was lost, promote still needs it to leave the registry
    local key = config_key(roomId)
    redis.call('HSET', key, 'roomId', roomId, 'phase', 'Draining', 'generation', generation)
    -- A lost config leaves no durations; defaults let the room finish draining. Kept ones win
    for field, value in pairs(drainDefaults) do
      redis.call('HSETNX', key, field, value)
    end
    table.insert(draining, roomId)
  end
end

redis.call('HSET', KEY_SPEC, 'generation', generation, 'body', body)

return cjson.encode({
  ok = true,
  applied = true,
  stale = false,
  generation = generation,
  draining = draining,
})
