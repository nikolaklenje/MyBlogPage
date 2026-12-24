import { randomUUID } from 'node:crypto';
import { getRedisClient } from '@/library/redis/client';
import { classifyRedisError } from '@/library/redis/errors';
import { withDeadline } from '@/library/async/deadline';
import {
  RateLimitConfigurationError,
  getKeyNamespace,
  readPseudonymSecret,
} from '@/library/rateLimit/keys';
import {
  dailyRetryAfterSeconds,
  dayKey,
  getChatControlKey,
  getChatQuotaKeyBase,
  minuteKey,
  minuteRetryAfterSeconds,
  switchReply,
  utcDay,
} from '@/library/rateLimit/chatQuota';
import type {
  QuotaSubject,
  QuotaUnavailableKind,
  SwitchDisabledReason,
} from '@/library/rateLimit/chatQuota';
import { CHAT_GLOBAL_POLICY, CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';

/**
 * Server-only: admission BEFORE token counting (Task 3.5.2; called by `/api/chat` since 3.5.4).
 * One Lua script, so it is atomic (Redis runs it without interleaving other commands):
 *
 * 0. The environment's emergency switch (`getChatControlKey()`, Task 3.6.2), read before
 *    anything else: unless it is exactly 'enabled', nothing is read or written, no counting
 *    attempt is reserved, and the route makes no `countTokens` call.
 * 1. A READ-ONLY check of the visitor's own generation quota (the same keys and limits as
 *    `reserveGeneration`). A visitor who is already limited gets their own reason and exact
 *    Retry-After, and no `countTokens` call is made for them. This check is ADVISORY: it writes
 *    nothing, concurrent requests can all pass it, and `reserveGeneration` remains the only
 *    decision that admits a generation.
 * 2. The application-wide counting limits (`CHAT_GLOBAL_POLICY.counting`): an exact rolling
 *    60 s log and a UTC-day count, shared by every visitor and runtime instance of the
 *    environment (keys depend only on the environment namespace).
 * 3. Only if both allow it: reserve exactly one global counting attempt. Never refunded — not
 *    for cancellation, a token-budget rejection (413) or a provider failure.
 *
 * Fail closed: anything that is not a validated reply is `unavailable`, never `admitted`.
 */

export type CountAdmissionDecision =
  | {
      outcome: 'admitted';
      tier: ChatQuotaTier;
      /** Global counting attempts reserved today, including this one. */
      globalUsedToday: number;
      globalDailyLimit: number;
      /** Redis clock − app clock (midpoint of the call), for observability. Approximate. */
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      /** The visitor's own quota is already exhausted (advisory; nothing was written). */
      outcome: 'visitor-limited';
      tier: ChatQuotaTier;
      limit: 'minute' | 'daily';
      retryAfterSeconds: number;
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      /** Application-wide counting capacity is exhausted (nothing was written). */
      outcome: 'capacity-limited';
      tier: ChatQuotaTier;
      limit: 'minute' | 'daily';
      retryAfterSeconds: number;
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      /** The emergency switch is off or missing. Nothing was written. */
      outcome: 'disabled';
      tier: ChatQuotaTier;
      reason: SwitchDisabledReason;
      durationMs: number;
    }
  | {
      outcome: 'unavailable';
      tier: ChatQuotaTier;
      errorKind: QuotaUnavailableKind;
      durationMs: number;
    };

/**
 * KEYS[1]     the visitor's minute log (read only)
 * KEYS[2..4]  the visitor's day counter for the app's UTC day − 1, day, day + 1 (read only)
 * KEYS[5]     the global counting minute log (member: reservation ID, score: time in ms)
 * KEYS[6..8]  the global counting day counter for the app's UTC day − 1, day, day + 1
 * KEYS[9]     the environment's emergency switch (the same key as the reservation script's
 *             KEYS[9]; read only, never written)
 * ARGV  visitorPerMinute, visitorPerDay, globalPerMinute, globalPerDay, windowMs, appStartMs,
 *       reservationId, timeOverrideMs ('' = Redis TIME), maxClockSkewMs
 *
 * Returns integers only:
 *   {1, nowMs, globalUsed}  admitted (one global counting attempt reserved)
 *   {2, nowMs, entryMs}     visitor minute limit      {3, nowMs, used}  visitor daily limit
 *   {4, nowMs, entryMs}     global minute limit       {5, nowMs, used}  global daily limit
 *   entryMs: the entry whose expiry frees a slot — the oldest when the log holds exactly the
 *   limit; with n > L active entries (the limit was lowered while entries were live) the
 *   (n − L + 1)-th oldest, so Retry-After stays exact during a policy reduction.
 *   {7} switch 'disabled' | {8} switch missing | {14} switch holds any other value
 *   {10} bad arguments | {11, nowMs} corrupt state | {12, nowMs} clock skew |
 *   {13, nowMs} duplicate reservation ID
 *
 * Order: arguments → emergency switch → clock → limits → write, exactly as in `chatQuota.ts`:
 * the switch wins over every limit, only the exact string 'enabled' continues, and a switch of
 * another type raises WRONGTYPE before any write.
 *
 * Precedence after the switch (deterministic): visitor daily → visitor minute → global daily → global minute.
 * The visitor's own reasons come first: such a request would be refused at reservation anyway,
 * so it gets its own exact Retry-After and consumes no shared capacity. Daily before minute in
 * each scope, so an exhausted day is reported even when the minute is also full.
 *
 * Time and skew: as in `chatQuota.ts` — Redis TIME is the only clock for windows and the UTC
 * day; the app clock only selects the candidate day keys and is rejected beyond ±24 h (ms).
 *
 * A Lua runtime error does NOT roll back earlier writes, so every read and validation comes
 * before the first write; GET/ZCOUNT/ZRANGEBYSCORE raise WRONGTYPE before any write. An ordinary
 * rejection writes nothing. The first write is the global day counter (SET with EXAT: value and
 * expiry in one command), so a later failure can only over-count global usage, never
 * under-count. The minute log is PEXPIREd directly after a ZADD that added a member, then
 * trimmed; an error raised by that PEXPIRE, or an interruption between the two commands, can
 * still leave a newly created log without a TTL (not guaranteed; same residual risk and repair
 * by the next successful admission as in `chatQuota.ts`). A duplicate ID ({13}) adds no member.
 */
/** Exported for the live suite (argument validation and duplicate-ID checks on real Redis). */
export const ADMIT_SCRIPT = `
local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > 9007199254740991 or n ~= math.floor(n) then return nil end
  return n
end

local vPerMinute, vPerDay = int(ARGV[1]), int(ARGV[2])
local gPerMinute, gPerDay = int(ARGV[3]), int(ARGV[4])
local windowMs, appStartMs = int(ARGV[5]), int(ARGV[6])
local reservationId, maxSkewMs = ARGV[7], int(ARGV[9])
if not vPerMinute or vPerMinute < 1 or not vPerDay or vPerDay < 1
  or not gPerMinute or gPerMinute < 1 or not gPerDay or gPerDay < 1
  or not windowMs or windowMs < 1 or not appStartMs
  or type(reservationId) ~= 'string' or #reservationId < 1 or #reservationId > 64
  or not maxSkewMs or maxSkewMs > 86400000 then
  return {10}
end

-- The emergency switch: read only, before anything else is read or written.
local switch = redis.call('GET', KEYS[9])
if not switch then return {8} end
if switch == 'disabled' then return {7} end
if switch ~= 'enabled' then return {14} end

local nowMs
if ARGV[8] == '' then
  local t = redis.call('TIME')
  nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
else
  nowMs = int(ARGV[8])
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

-- false while the log has room; otherwise the time of the entry whose expiry frees a slot.
-- With n active entries and a limit L (n > L after the limit was lowered), n − L + 1 must
-- leave the window: the (n − L + 1)-th oldest, at offset n − L. -1 = corrupt score.
local function blockingEntry(key, limit)
  local active = redis.call('ZCOUNT', key, '(' .. windowStart, '+inf')
  if active < limit then return false end
  local entry = redis.call('ZRANGEBYSCORE', key, '(' .. windowStart, '+inf',
    'WITHSCORES', 'LIMIT', active - limit, 1)
  return int(entry[2]) or -1
end

-- 1. The visitor's own quota: read only.
local vUsed = counter(KEYS[3 + offset])
if not vUsed then return {11, nowMs} end
if vUsed >= vPerDay then return {3, nowMs, vUsed} end
local vBlocking = blockingEntry(KEYS[1], vPerMinute)
if vBlocking == -1 then return {11, nowMs} end
if vBlocking then return {2, nowMs, vBlocking} end

-- 2. Global counting capacity.
local globalDayKey = KEYS[7 + offset]
local gUsed = counter(globalDayKey)
if not gUsed then return {11, nowMs} end
if gUsed >= gPerDay then return {5, nowMs, gUsed} end
local gBlocking = blockingEntry(KEYS[5], gPerMinute)
if gBlocking == -1 then return {11, nowMs} end
if gBlocking then return {4, nowMs, gBlocking} end

-- 3. Reserve one global counting attempt.
redis.call('SET', globalDayKey, gUsed + 1, 'EXAT', (day + 1) * 86400)
if redis.call('ZADD', KEYS[5], 'NX', nowMs, reservationId) == 0 then return {13, nowMs} end
redis.call('PEXPIRE', KEYS[5], windowMs) -- directly after the ZADD, before the trim
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', windowStart)
return {1, nowMs, gUsed + 1}
`;

/**
 * `{namespace}:quota:chat:global:count` — one per environment, shared by all instances. Never
 * collides with a visitor base (`…:quota:chat:anon:…` / `…:quota:chat:user:…`).
 */
export function getGlobalCountKeyBase(): string {
  return `${getKeyNamespace()}:quota:chat:global:count`;
}

type Script = ReturnType<ReturnType<typeof getRedisClient>['createScript']>;

// One script handle per runtime instance (it caches the SHA-1 for EVALSHA). Lazy.
let script: Script | undefined;

export type AdmitOptions = {
  /**
   * TEST ONLY: run the script at this time instead of Redis's clock. Rejected (configuration
   * error) outside NODE_ENV=test; the API route never passes it.
   */
  scriptTimeMs?: number;
};

/**
 * Checks the emergency switch, then the visitor's quota (read only) and the global counting
 * limits, and reserves one global counting attempt only if all allow it. Consumes no visitor
 * quota. Never throws.
 */
export async function admitTokenCount(
  subject: QuotaSubject,
  options: AdmitOptions = {},
): Promise<CountAdmissionDecision> {
  const { tier } = subject;
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const unavailable = (errorKind: QuotaUnavailableKind): CountAdmissionDecision => ({
    outcome: 'unavailable',
    tier,
    errorKind,
    durationMs: elapsed(),
  });

  try {
    if (options.scriptTimeMs !== undefined && process.env.NODE_ENV !== 'test') {
      throw new RateLimitConfigurationError('scriptTimeMs is only allowed in tests');
    }
    const visitorBase = getChatQuotaKeyBase(subject, readPseudonymSecret());
    if (!visitorBase) return unavailable('invalid-subject');
    const globalBase = getGlobalCountKeyBase();

    const visitor = CHAT_QUOTA_POLICY.tiers[tier];
    const global = CHAT_GLOBAL_POLICY.counting;
    const appStartMs = Date.now();
    const appDay = utcDay(appStartMs);
    const days = [appDay - 1, appDay, appDay + 1];
    script ??= getRedisClient().createScript<unknown>(ADMIT_SCRIPT);

    const result = await withDeadline(
      script.exec(
        [
          minuteKey(visitorBase),
          ...days.map((day) => dayKey(visitorBase, day)),
          minuteKey(globalBase),
          ...days.map((day) => dayKey(globalBase, day)),
          getChatControlKey(),
        ],
        [
          String(visitor.requestsPerMinute),
          String(visitor.messagesPerDay),
          String(global.requestsPerMinute),
          String(global.requestsPerDay),
          String(CHAT_QUOTA_POLICY.minuteWindowMs),
          String(appStartMs),
          randomUUID(),
          options.scriptTimeMs === undefined ? '' : String(options.scriptTimeMs),
          String(CHAT_QUOTA_POLICY.maxClockSkewMs),
        ],
      ),
      CHAT_QUOTA_POLICY.operationTimeoutMs,
      'Count admission timed out',
    );
    const appMidpointMs = (appStartMs + Date.now()) / 2;
    return toAdmissionDecision(result, { tier, appStartMs, appMidpointMs, durationMs: elapsed() });
  } catch (error) {
    return unavailable(
      error instanceof RateLimitConfigurationError ? 'configuration' : classifyRedisError(error),
    );
  }
}

// The deadline bounds the whole operation (EVALSHA, then EVAL after NOSCRIPT). A script that
// completes after the deadline may still have reserved a counting attempt: over-counting,
// never under-counting, the same trade as the quota store.

type DecisionContext = {
  tier: ChatQuotaTier;
  appStartMs: number;
  appMidpointMs: number;
  durationMs: number;
};

const SCRIPT_ERRORS: Record<number, QuotaUnavailableKind> = {
  10: 'invalid-arguments',
  11: 'invalid-state',
  12: 'clock-skew',
  13: 'duplicate-reservation',
  // 7, 8 and 14 (the emergency switch) are mapped by `switchReply`.
};

/** Exported for tests. Anything outside the script's contract is `unavailable`. */
export function toAdmissionDecision(
  result: unknown,
  context: DecisionContext,
): CountAdmissionDecision {
  const { tier, appStartMs, appMidpointMs, durationMs } = context;
  const unavailable = (errorKind: QuotaUnavailableKind): CountAdmissionDecision => ({
    outcome: 'unavailable',
    tier,
    errorKind,
    durationMs,
  });

  if (!Array.isArray(result) || result.length === 0 || !result.every(Number.isSafeInteger)) {
    return unavailable('invalid-result');
  }
  const switched = switchReply(result as number[]);
  if (switched?.kind === 'malformed') return unavailable('invalid-result');
  if (switched?.kind === 'invalid') return unavailable('invalid-switch');
  if (switched?.kind === 'disabled') {
    return { outcome: 'disabled', tier, reason: switched.reason, durationMs };
  }
  const [code, nowMs, value] = result as number[];
  if (code in SCRIPT_ERRORS) return unavailable(SCRIPT_ERRORS[code]);

  // The script's own guards, re-checked on the reply.
  const dayOffset = utcDay(nowMs) - utcDay(appStartMs);
  if (
    result.length !== 3 ||
    nowMs <= 0 ||
    Math.abs(nowMs - appStartMs) > CHAT_QUOTA_POLICY.maxClockSkewMs ||
    dayOffset < -1 ||
    dayOffset > 1
  ) {
    return unavailable('invalid-result');
  }

  const clockSkewMs = Math.round(nowMs - appMidpointMs);
  const visitorDaily = CHAT_QUOTA_POLICY.tiers[tier].messagesPerDay;
  const globalDaily = CHAT_GLOBAL_POLICY.counting.requestsPerDay;

  const minuteRetry = (entryMs: number) => minuteRetryAfterSeconds(entryMs, nowMs);
  const dailyRetry = () => dailyRetryAfterSeconds(nowMs);
  const limited = (
    outcome: 'visitor-limited' | 'capacity-limited',
    limit: 'minute' | 'daily',
    retryAfterSeconds: number | undefined,
  ): CountAdmissionDecision =>
    retryAfterSeconds === undefined
      ? unavailable('invalid-result')
      : { outcome, tier, limit, retryAfterSeconds, clockSkewMs, durationMs };

  switch (code) {
    case 1:
      if (value < 1 || value > globalDaily) return unavailable('invalid-result');
      return {
        outcome: 'admitted',
        tier,
        globalUsedToday: value,
        globalDailyLimit: globalDaily,
        clockSkewMs,
        durationMs,
      };
    case 2:
      return limited('visitor-limited', 'minute', minuteRetry(value));
    case 3:
      return limited('visitor-limited', 'daily', value >= visitorDaily ? dailyRetry() : undefined);
    case 4:
      return limited('capacity-limited', 'minute', minuteRetry(value));
    case 5:
      return limited('capacity-limited', 'daily', value >= globalDaily ? dailyRetry() : undefined);
    default:
      return unavailable('invalid-result');
  }
}
