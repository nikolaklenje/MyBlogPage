
local MAX_SAFE, MAX_COST = 9007199254740991, 10000000000000

local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > MAX_SAFE or n ~= math.floor(n) then return nil end
  return n
end

-- A stored integer in canonical form only (no sign, spaces, exponent or leading zeros).
local function canonical(value)
  if type(value) ~= 'string' or not string.match(value, '^%d+$') then return nil end
  local n = int(value)
  if n == nil or string.format('%.0f', n) ~= value then return nil end
  return n
end

local perMinute, perDay, windowMs = int(ARGV[1]), int(ARGV[2]), int(ARGV[3])
local appStartMs, reservationId, maxSkewMs = int(ARGV[4]), ARGV[5], int(ARGV[7])
local gPerMinute, gPerDay = int(ARGV[8]), int(ARGV[9])
local cost, budget = int(ARGV[10]), int(ARGV[11])
local minCost, maxCost = int(ARGV[12]), int(ARGV[13])
if not perMinute or perMinute < 1 or not perDay or perDay < 1 or not windowMs or windowMs < 1
  or not appStartMs or type(reservationId) ~= 'string' or #reservationId < 1
  or #reservationId > 64 or not maxSkewMs or maxSkewMs > 86400000
  or not gPerMinute or gPerMinute < 1 or not gPerDay or gPerDay < 1
  or not minCost or minCost < 1 or not maxCost or maxCost < minCost or maxCost > MAX_COST
  or not cost or cost < minCost or cost > maxCost
  or not budget or budget < 1 or budget > MAX_COST then
  return {10}
end

-- The emergency switch: read only, before anything else is read or written.
local switch = redis.call('GET', KEYS[9])
if not switch then return {8} end
if switch == 'disabled' then return {7} end
if switch ~= 'enabled' then return {14} end

local nowMs
if ARGV[6] == '' then
  local t = redis.call('TIME')
  nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
else
  nowMs = int(ARGV[6])
  if not nowMs then return {10} end
end

if math.abs(nowMs - appStartMs) > maxSkewMs then return {12, nowMs} end
local day = math.floor(nowMs / 86400000)
local offset = day - math.floor(appStartMs / 86400000)
if offset < -1 or offset > 1 then return {12, nowMs} end
local windowStart = nowMs - windowMs

local function counter(key)
  local raw = redis.call('GET', key)
  if not raw then return 0 end
  return int(raw)
end

-- false while the log has room; otherwise the time of the entry whose expiry frees a slot:
-- with n active entries and limit L, the (n − L + 1)-th oldest (offset n − L). -1 = corrupt.
local function blockingEntry(key, limit)
  local active = redis.call('ZCOUNT', key, '(' .. windowStart, '+inf')
  if active < limit then return false end
  local entry = redis.call('ZRANGEBYSCORE', key, '(' .. windowStart, '+inf',
    'WITHSCORES', 'LIMIT', active - limit, 1)
  return int(entry[2]) or -1
end

-- 1. The visitor's limits.
local visitorDayKey = KEYS[3 + offset]
local used = counter(visitorDayKey)
if not used then return {11, nowMs} end
if used >= perDay then return {3, nowMs, used} end
local vBlocking = blockingEntry(KEYS[1], perMinute)
if vBlocking == -1 then return {11, nowMs} end
if vBlocking then return {2, nowMs, vBlocking} end

-- 2. Application-wide accounting: the generation day counter and the spending ledger, read by
-- presence first (absent is never treated as 0 before both are known), then checked together.
local globalDayKey, spendKey = KEYS[7 + offset], KEYS[11 + offset]
local gRaw = redis.call('GET', globalDayKey)
local sRaw = redis.call('GET', spendKey)
local gUsed, spent = 0, 0
if gRaw or sRaw then
  if not gRaw or not sRaw then return {15, nowMs} end
  gUsed = canonical(gRaw)
  if not gUsed then return {11, nowMs} end
  local sText, aText = string.match(sRaw, '^(%d+):(%d+)$')
  local accounted = canonical(aText)
  spent = canonical(sText)
  if gUsed < 1 or not spent or not accounted or accounted ~= gUsed or spent > MAX_COST
    or accounted * minCost > spent or spent > accounted * maxCost then
    return {15, nowMs}
  end
end

-- 3. Application-wide generation capacity and the spending budget.
if gUsed >= gPerDay then return {5, nowMs, gUsed} end
if spent + cost > budget then return {6, nowMs} end
local gBlocking = blockingEntry(KEYS[5], gPerMinute)
if gBlocking == -1 then return {11, nowMs} end
if gBlocking then return {4, nowMs, gBlocking} end

-- 4. Reserve everything together (write order and partial-failure analysis above).
-- PEXPIRE directly after the ZADD (no command in between), then the trim: see the TTL notes.
local function insert(key)
  if redis.call('ZADD', key, 'NX', nowMs, reservationId) == 0 then return false end
  redis.call('PEXPIRE', key, windowMs)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)
  return true
end
local expireAt = (day + 1) * 86400
redis.call('SET', visitorDayKey, used + 1, 'EXAT', expireAt)
redis.call('SET', globalDayKey, string.format('%.0f', gUsed + 1), 'EXAT', expireAt)
redis.call('SET', spendKey, string.format('%.0f:%.0f', spent + cost, gUsed + 1), 'EXAT', expireAt)
if not insert(KEYS[1]) then return {13, nowMs} end
if not insert(KEYS[5]) then return {13, nowMs} end
return {1, nowMs, used + 1}
