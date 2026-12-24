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
  CANONICAL_INT_LUA,
  GENERATION_ACCOUNTING_LUA,
  dailyRetryAfterSeconds,
  dayKey,
  getChatControlKey,
  getChatQuotaKeyBase,
  getGlobalGenerationKeyBase,
  getGlobalSpendKeyBase,
  minuteKey,
  minuteRetryAfterSeconds,
  reservationCostBounds,
  reservationCostNanoUsd,
  switchReply,
  utcDay,
} from '@/library/rateLimit/chatQuota';
import type {
  QuotaSubject,
  QuotaUnavailableKind,
  SwitchDisabledReason,
} from '@/library/rateLimit/chatQuota';
import { MAX_COST_NANO_USD } from '@/library/ai/pricing';
import {
  CHAT_GLOBAL_POLICY,
  CHAT_QUOTA_POLICY,
  CHAT_SPEND_POLICY,
} from '@/library/rateLimit/policy';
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
 * 2. A READ-ONLY, ADVISORY spending check (Task 3.6.3b, ADR-21): today's generation accounting
 *    is validated exactly as `reserveGeneration` validates it (shared Lua), and the request is
 *    refused if not even the verified tier's SMALLEST possible reservation still fits in the
 *    daily budget. No money is reserved and no generation state is written; the reservation
 *    re-checks the request's full estimated cost. Such a refusal can precede the input-budget
 *    check, so an over-budget input then gets the 503 instead of a 413.
 * 3. The application-wide counting limits (`CHAT_GLOBAL_POLICY.counting`): an exact rolling
 *    60 s log and a UTC-day count, shared by every visitor and runtime instance of the
 *    environment (keys depend only on the environment namespace).
 * 4. Only if all allow it: reserve exactly one global counting attempt. Never refunded — not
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
      /**
       * Application-wide capacity (nothing was written): the counting limits (`minute`,
       * `daily`), or `spend` — not even this tier's smallest reservation fits in what is left of
       * today's estimated-cost budget (advisory; resets at 00:00 UTC).
       */
      outcome: 'capacity-limited';
      tier: ChatQuotaTier;
      limit: 'minute' | 'daily' | 'spend';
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
 * KEYS[1]      the visitor's minute log (read only)
 * KEYS[2..4]   the visitor's day counter for the app's UTC day − 1, day, day + 1 (read only)
 * KEYS[5]      the global COUNTING minute log (member: reservation ID, score: time in ms)
 * KEYS[6..8]   the global COUNTING day counter for the app's UTC day − 1, day, day + 1
 * KEYS[9]      the environment's emergency switch (the same key as the reservation script's
 *              KEYS[9]; read only, never written)
 * KEYS[10..12] the global GENERATION day counter for the same three days (Task 3.6.3b; the
 *              reservation script's KEYS[6..8]; read only, never written)
 * KEYS[13..15] the spending ledger for the same three days (the reservation script's
 *              KEYS[10..12]; read only, never written)
 * ARGV  visitorPerMinute, visitorPerDay, globalPerMinute, globalPerDay, windowMs, appStartMs,
 *       reservationId, timeOverrideMs ('' = Redis TIME), maxClockSkewMs,
 *       tierMinReservationNanoUsd, dailyBudgetNanoUsd, minReservationNanoUsd, maxReservationNanoUsd
 *
 * Returns integers only:
 *   {1, nowMs, globalUsed}  admitted (one global counting attempt reserved)
 *   {2, nowMs, entryMs}     visitor minute limit      {3, nowMs, used}  visitor daily limit
 *   {4, nowMs, entryMs}     global minute limit       {5, nowMs, used}  global daily limit
 *   {6, nowMs}              spending: not even this tier's smallest reservation fits today
 *   entryMs: the entry whose expiry frees a slot — the oldest when the log holds exactly the
 *   limit; with n > L active entries (the limit was lowered while entries were live) the
 *   (n − L + 1)-th oldest, so Retry-After stays exact during a policy reduction.
 *   {7} switch 'disabled' | {8} switch missing | {14} switch holds any other value
 *   {10} bad arguments | {11, nowMs} corrupt state | {12, nowMs} clock skew |
 *   {13, nowMs} duplicate reservation ID | {15, nowMs} inconsistent spending accounting
 *
 * Order: arguments → emergency switch → clock → visitor daily → visitor minute → generation
 * accounting consistency → advisory spending → global counting daily → global counting minute →
 * write. The switch wins over every limit, only the exact string 'enabled' continues, and a
 * switch of another type raises WRONGTYPE before any write (as in `chatQuota.ts`).
 *
 * The visitor's own reasons come first: such a request would be refused at reservation anyway,
 * so it gets its own exact Retry-After and consumes no shared capacity. Accounting and spending
 * come before the counting limits, in the reservation's order (consistency, then capacity) and
 * because a spent budget is the longer, true reason (until 00:00 UTC) where a full counting
 * minute would invite a pointless early retry. Daily before minute in each scope.
 *
 * Advisory spending (Task 3.6.3b, ADR-21): the generation counter and ledger of Redis's day are
 * validated by the SAME Lua as the reservation (`GENERATION_ACCOUNTING_LUA`), then the request is
 * refused ({6}) only if spent + tierMinReservation > budget, where tierMinReservation is the
 * smallest reservation this tier can make (one input token plus its output cap). An exact fit
 * proceeds. Like the visitor check this is ADVISORY: it reserves no money, concurrent requests
 * can all pass it, and `reserveGeneration` re-checks the request's full estimated cost.
 *
 * Time and skew: as in `chatQuota.ts` — Redis TIME is the only clock for windows and the UTC
 * day; the app clock only selects the candidate day keys and is rejected beyond ±24 h (ms). The
 * counting, generation and ledger keys of Redis's day share one offset, so they always refer to
 * the same UTC day and environment.
 *
 * A Lua runtime error does NOT roll back earlier writes, so every read and validation comes
 * before the first write; GET/ZCOUNT/ZRANGEBYSCORE raise WRONGTYPE before any write. An ordinary
 * rejection writes nothing. The ONLY keys written are the counting day counter and the counting
 * minute log: the visitor, generation and ledger keys are never written, initialized, repaired,
 * reset or expired here. The first write is the counting day counter (SET with EXAT: value and
 * expiry in one command), so a later failure can only over-count global usage, never
 * under-count. The minute log is PEXPIREd directly after a ZADD that added a member, then
 * trimmed; an error raised by that PEXPIRE, or an interruption between the two commands, can
 * still leave a newly created log without a TTL (not guaranteed; same residual risk and repair
 * by the next successful admission as in `chatQuota.ts`). A duplicate ID ({13}) adds no member.
 */
/** Exported for the live suite (argument validation and duplicate-ID checks on real Redis). */
export const ADMIT_SCRIPT = `
local MAX_COST = 10000000000000

local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > 9007199254740991 or n ~= math.floor(n) then return nil end
  return n
end

${CANONICAL_INT_LUA}
local vPerMinute, vPerDay = int(ARGV[1]), int(ARGV[2])
local gPerMinute, gPerDay = int(ARGV[3]), int(ARGV[4])
local windowMs, appStartMs = int(ARGV[5]), int(ARGV[6])
local reservationId, maxSkewMs = ARGV[7], int(ARGV[9])
local tierMinCost, budget = int(ARGV[10]), int(ARGV[11])
local minCost, maxCost = int(ARGV[12]), int(ARGV[13])
if not vPerMinute or vPerMinute < 1 or not vPerDay or vPerDay < 1
  or not gPerMinute or gPerMinute < 1 or not gPerDay or gPerDay < 1
  or not windowMs or windowMs < 1 or not appStartMs
  or type(reservationId) ~= 'string' or #reservationId < 1 or #reservationId > 64
  or not maxSkewMs or maxSkewMs > 86400000
  or not minCost or minCost < 1 or not maxCost or maxCost < minCost or maxCost > MAX_COST
  or not tierMinCost or tierMinCost < minCost or tierMinCost > maxCost
  or not budget or budget < 1 or budget > MAX_COST then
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

-- 2. Generation accounting and the advisory spending check: READ ONLY. Inside this block
-- \`globalDayKey\` is the GENERATION day counter (the name the shared fragment reads, as in the
-- reservation script); the counting day counter below is \`countDayKey\`.
do
  local globalDayKey, spendKey = KEYS[11 + offset], KEYS[14 + offset]
${GENERATION_ACCOUNTING_LUA}  if spent + tierMinCost > budget then return {6, nowMs} end
end

-- 3. Global counting capacity.
local countDayKey = KEYS[7 + offset]
local countUsed = counter(countDayKey)
if not countUsed then return {11, nowMs} end
if countUsed >= gPerDay then return {5, nowMs, countUsed} end
local countBlocking = blockingEntry(KEYS[5], gPerMinute)
if countBlocking == -1 then return {11, nowMs} end
if countBlocking then return {4, nowMs, countBlocking} end

-- 4. Reserve one global counting attempt.
redis.call('SET', countDayKey, countUsed + 1, 'EXAT', (day + 1) * 86400)
if redis.call('ZADD', KEYS[5], 'NX', nowMs, reservationId) == 0 then return {13, nowMs} end
redis.call('PEXPIRE', KEYS[5], windowMs) -- directly after the ZADD, before the trim
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', windowStart)
return {1, nowMs, countUsed + 1}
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
 * Checks the emergency switch, then the visitor's quota and today's spending (both read only)
 * and the global counting limits, and reserves one global counting attempt only if all allow
 * it. Consumes no visitor quota, reserves no money and writes no generation state. Never throws.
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
    const countBase = getGlobalCountKeyBase();
    const generationBase = getGlobalGenerationKeyBase();
    const spendBase = getGlobalSpendKeyBase();

    // The tier's smallest reservation (one input token plus its output cap) and the bounds the
    // reservation uses to validate the ledger: from the same pricing and token policy.
    const tierMinCost = reservationCostNanoUsd(tier, 1);
    const bounds = reservationCostBounds();
    if (tierMinCost === undefined || bounds === undefined) return unavailable('invalid-cost');
    const budget = CHAT_SPEND_POLICY.dailyBudgetNanoUsd;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > MAX_COST_NANO_USD) {
      throw new RateLimitConfigurationError('CHAT_SPEND_POLICY.dailyBudgetNanoUsd is invalid');
    }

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
          minuteKey(countBase),
          ...days.map((day) => dayKey(countBase, day)),
          getChatControlKey(),
          ...days.map((day) => dayKey(generationBase, day)),
          ...days.map((day) => dayKey(spendBase, day)),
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
          String(tierMinCost),
          String(budget),
          String(bounds.min),
          String(bounds.max),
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
  15: 'invalid-accounting',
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

  // The script's own guards, re-checked on the reply. Every limit reply carries a value except
  // the spending refusal, exactly {6, nowMs} (no monetary value ever leaves the script).
  const dayOffset = utcDay(nowMs) - utcDay(appStartMs);
  if (
    result.length !== (code === 6 ? 2 : 3) ||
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
  type Limited = Extract<
    CountAdmissionDecision,
    { outcome: 'visitor-limited' | 'capacity-limited' }
  >;
  const limited = <O extends Limited['outcome']>(
    outcome: O,
    limit: Extract<Limited, { outcome: O }>['limit'],
    retryAfterSeconds: number | undefined,
  ): CountAdmissionDecision =>
    retryAfterSeconds === undefined
      ? unavailable('invalid-result')
      : ({ outcome, tier, limit, retryAfterSeconds, clockSkewMs, durationMs } as Limited);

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
    case 6:
      // The budget resets with the ledger's day key at 00:00 UTC (Redis clock).
      return limited('capacity-limited', 'spend', dailyRetry());
    default:
      return unavailable('invalid-result');
  }
}
