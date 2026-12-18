import { randomUUID } from 'node:crypto';
import { getRedisClient } from '@/library/redis/client';
import { classifyRedisError } from '@/library/redis/errors';
import type { RedisErrorKind } from '@/library/redis/errors';
import {
  RateLimitConfigurationError,
  getKeyNamespace,
  pseudonymizeSubject,
  pseudonymizeUserId,
  readPseudonymSecret,
} from '@/library/rateLimit/keys';
import { CHAT_GLOBAL_POLICY, CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';
import { withDeadline } from '@/library/async/deadline';

/**
 * Server-only: generation reservations for /api/chat. ONE Lua script checks and reserves, in
 * one atomic step, the visitor's tier limits (an exact rolling-minute log and a UTC-day quota)
 * and — when enforced — the application-wide generation limits (`CHAT_GLOBAL_POLICY
 * .generation`, the same two shapes). Redis runs a script without interleaving other commands,
 * so concurrent requests can never jointly exceed any of the four limits, and a request
 * rejected by one limit consumes none.
 *
 * Entry points (one shared implementation):
 * - `reserveGeneration()` (Task 3.5.3): all four limits. Not yet called by `/api/chat`.
 * - `reserveChatQuota()`: TEMPORARY compatibility path for the current route — visitor limits
 *   only, the global keys are neither read nor written (`enforceGlobal = '0'`), and the
 *   original `QuotaDecision` shape. Task 3.5.4 switches the route to `reserveGeneration()` and
 *   then deletes this wrapper, `QuotaDecision`/`toQuotaDecision` and the script's
 *   `enforceGlobal` argument.
 *
 * A successful reservation is final (no refunds; see `CHAT_QUOTA_POLICY`). Fail closed: every
 * path that is not a validated result from Redis is `unavailable`, never `reserved`.
 */

const DAY_MS = 86_400_000;

/**
 * Who the quota belongs to. Anonymous visitors: the canonical IP subject (the same value the
 * IP limiter uses). Authenticated visitors: ONLY the user ID from server-side verification
 * (`verifyIdentity`) — so changing IP address never resets an authenticated user's quota.
 */
export type QuotaSubject =
  | { tier: 'anonymous'; ipSubject: string }
  | { tier: 'authenticated'; userId: string };

export type QuotaUnavailableKind =
  | RedisErrorKind
  | 'invalid-subject' // not a usable IP subject / user UUID (no Redis call made)
  | 'invalid-result' // the reply is outside the script's contract
  | 'invalid-arguments' // the script rejected our arguments (a bug; nothing was written)
  | 'invalid-state' // a stored counter is corrupt (nothing was written)
  | 'clock-skew' // |Redis now − app start| > 24 h (nothing was read or written)
  | 'duplicate-reservation'; // reservation ID already present (fails closed; see the script)

/** The result of `reserveGeneration()`. Global counters are never part of it (internal). */
export type GenerationReservation =
  | {
      outcome: 'reserved';
      tier: ChatQuotaTier;
      /** The visitor's admitted attempts today, including this one. */
      dailyUsed: number;
      dailyLimit: number;
      /** Redis clock − app clock (midpoint of the call), for observability. Approximate. */
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      /** The visitor's own limit (daily takes precedence over minute). Nothing was written. */
      outcome: 'visitor-limited';
      tier: ChatQuotaTier;
      limit: 'minute' | 'daily';
      /** Exact, on the Redis clock. */
      retryAfterSeconds: number;
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      /** Application-wide generation capacity (daily before minute). Nothing was written. */
      outcome: 'capacity-limited';
      tier: ChatQuotaTier;
      limit: 'minute' | 'daily';
      retryAfterSeconds: number;
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      outcome: 'unavailable';
      tier: ChatQuotaTier;
      errorKind: QuotaUnavailableKind;
      durationMs: number;
    };

/** TEMPORARY (removed in Task 3.5.4): the result of `reserveChatQuota()`, visitor limits only. */
export type QuotaDecision =
  | {
      outcome: 'reserved';
      tier: ChatQuotaTier;
      /** Admitted attempts today, including this one. */
      dailyUsed: number;
      dailyLimit: number;
      /** Redis clock − app clock (midpoint of the call), for observability. Approximate. */
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      outcome: 'limited';
      tier: ChatQuotaTier;
      /** `daily` takes precedence: an exhausted day is reported even if the minute is full. */
      limit: 'minute' | 'daily';
      /**
       * Exact, on the Redis clock: when the blocking entry leaves the window (the oldest
       * unless the log holds more than the limit, e.g. after a lowered limit) / 00:00 UTC.
       */
      retryAfterSeconds: number;
      clockSkewMs: number;
      durationMs: number;
    }
  | {
      outcome: 'unavailable';
      tier: ChatQuotaTier;
      errorKind: QuotaUnavailableKind;
      durationMs: number;
    };

/**
 * KEYS[1]     the visitor's minute log (member: reservation ID, score: admission time in ms)
 * KEYS[2..4]  the visitor's day counter for the app's UTC day − 1, day, day + 1
 * KEYS[5]     the global generation minute log
 * KEYS[6..8]  the global generation day counter for the app's UTC day − 1, day, day + 1
 * ARGV  perMinute, perDay, windowMs, appStartMs, reservationId, timeOverrideMs ('' = Redis TIME),
 *       maxClockSkewMs, globalPerMinute, globalPerDay, enforceGlobal ('1' | '0'; '0' is the
 *       temporary compatibility mode: the global keys are declared but never read or written)
 *
 * Returns integers only (the same codes as the pre-count admission script):
 *   {1, nowMs, used}      reserved (`used` = the visitor's count today, including this one)
 *   {2, nowMs, entryMs}   visitor minute limit     {3, nowMs, used}  visitor daily limit
 *   {4, nowMs, entryMs}   global minute limit      {5, nowMs, used}  global daily limit
 *   {10} bad arguments | {11, nowMs} corrupt state | {12, nowMs} clock skew |
 *   {13, nowMs} duplicate reservation ID
 *   entryMs: the entry whose expiry frees a slot — the oldest when a log holds exactly the
 *   limit; with n > L active entries (a lowered limit) the (n − L + 1)-th oldest (Session 30).
 *
 * Precedence (deterministic): visitor daily → visitor minute → global daily → global minute.
 *
 * Time: Redis's own clock (TIME) is the single authority for every instance, so the windows
 * and the UTC day never depend on an app server's clock. The app's clock is used for two
 * guards only, both evaluated before any read or write:
 * 1. Skew cutoff: |Redis now − app start| > maxClockSkewMs (24 h) → {12}. Compared in ms, so
 *    e.g. app 00:00:00.000 vs Redis 23:59:59.999 the next day (≈ 48 h, adjacent dates) is
 *    rejected, not accepted because the dates differ by only one.
 * 2. Candidate day: keys must be declared up front, so the app passes its day − 1, day and
 *    day + 1 keys and the script picks the one for Redis's day; any other day → {12}. With a
 *    cutoff ≤ 1 day this cannot trigger after (1); it is kept as defence in depth.
 * A Redis clock that steps back is not detected here: entries "in the future" simply stay in
 * the window longer, and the TypeScript side caps the minute Retry-After at one window.
 *
 * A runtime error inside a script does NOT roll back earlier writes (verified live), so all
 * reads and validation of all four limits come first; GET/ZCOUNT/ZRANGEBYSCORE raise WRONGTYPE
 * before any write, and an ordinary rejection writes nothing. The first writes are the two day
 * counters (SET with EXAT: value and expiry in one command), so any later failure — e.g. a
 * duplicate reservation ID, {13} — can only over-count, and every non-{1} reply is a refusal:
 * no generation is ever admitted without both reservations. Each minute-log ZADD is followed
 * immediately by that log's trim and PEXPIRE, so every key the script writes has a TTL even
 * when it stops part-way (PR #76 review).
 */
/** Exported for the live suite (argument validation and partial-failure checks on real Redis). */
export const RESERVE_SCRIPT = `
local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > 9007199254740991 or n ~= math.floor(n) then return nil end
  return n
end

local perMinute, perDay, windowMs = int(ARGV[1]), int(ARGV[2]), int(ARGV[3])
local appStartMs, reservationId, maxSkewMs = int(ARGV[4]), ARGV[5], int(ARGV[7])
local gPerMinute, gPerDay, enforceGlobal = int(ARGV[8]), int(ARGV[9]), ARGV[10]
if not perMinute or perMinute < 1 or not perDay or perDay < 1 or not windowMs or windowMs < 1
  or not appStartMs or type(reservationId) ~= 'string' or #reservationId < 1
  or #reservationId > 64 or not maxSkewMs or maxSkewMs > 86400000
  or not gPerMinute or gPerMinute < 1 or not gPerDay or gPerDay < 1
  or (enforceGlobal ~= '1' and enforceGlobal ~= '0') then
  return {10}
end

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

-- 2. Application-wide generation capacity.
local global = enforceGlobal == '1'
local globalDayKey = KEYS[7 + offset]
local gUsed = 0
if global then
  gUsed = counter(globalDayKey)
  if not gUsed then return {11, nowMs} end
  if gUsed >= gPerDay then return {5, nowMs, gUsed} end
  local gBlocking = blockingEntry(KEYS[5], gPerMinute)
  if gBlocking == -1 then return {11, nowMs} end
  if gBlocking then return {4, nowMs, gBlocking} end
end

-- 3. Reserve both together. Day counters first: a later failure can only over-count.
-- Each minute-log insert is followed at once by its trim and expiry, so a later failure
-- never leaves a log without a TTL (a log the visitor ZADD just created, for one).
local function insert(key)
  if redis.call('ZADD', key, 'NX', nowMs, reservationId) == 0 then return false end
  redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)
  redis.call('PEXPIRE', key, windowMs)
  return true
end
local expireAt = (day + 1) * 86400
redis.call('SET', visitorDayKey, used + 1, 'EXAT', expireAt)
if global then redis.call('SET', globalDayKey, gUsed + 1, 'EXAT', expireAt) end
if not insert(KEYS[1]) then return {13, nowMs} end
if global and not insert(KEYS[5]) then return {13, nowMs} end
return {1, nowMs, used + 1}
`;

export function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/** `2026-11-29` for a UTC day number. */
export function utcDayLabel(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/**
 * `{namespace}:quota:chat:{anon|user}:{HMAC}`. Separate namespaces: an anonymous visitor and
 * a user can never share a counter, and signing in starts the user's own count. Returns
 * undefined for an unusable subject.
 */
export function getChatQuotaKeyBase(subject: QuotaSubject, secret: Buffer): string | undefined {
  const pseudonym =
    subject.tier === 'anonymous'
      ? subject.ipSubject.length > 0
        ? pseudonymizeSubject(subject.ipSubject, secret)
        : undefined
      : pseudonymizeUserId(subject.userId, secret);
  if (!pseudonym) return undefined;
  const namespace = subject.tier === 'anonymous' ? 'anon' : 'user';
  return `${getKeyNamespace()}:quota:chat:${namespace}:${pseudonym}`;
}

/**
 * `{namespace}:quota:chat:global:gen` — one per environment, shared by all instances. Separate
 * from the counting keys (`…:global:count`, `chatAdmission.ts`) and from visitor bases.
 */
export function getGlobalGenerationKeyBase(): string {
  return `${getKeyNamespace()}:quota:chat:global:gen`;
}

export const minuteKey = (base: string) => `${base}:min`;
export const dayKey = (base: string, day: number) => `${base}:day:${utcDayLabel(day)}`;

/**
 * Minute Retry-After from the reply's blocking entry: when it leaves the window, normally in
 * (0, window]. A Redis clock that stepped back can push it further — capped at one window
 * rather than failing; anything else is outside the contract (undefined).
 */
export function minuteRetryAfterSeconds(entryMs: number, nowMs: number): number | undefined {
  const windowMs = CHAT_QUOTA_POLICY.minuteWindowMs;
  const retryMs = entryMs + windowMs - nowMs;
  if (retryMs <= 0 || retryMs > 2 * windowMs) return undefined;
  return Math.min(Math.ceil(retryMs / 1000), windowMs / 1000);
}

/** Seconds until 00:00 UTC on the Redis clock: in [1, 86,400]. */
export function dailyRetryAfterSeconds(nowMs: number): number {
  return Math.ceil(((utcDay(nowMs) + 1) * DAY_MS - nowMs) / 1000);
}

type Script = ReturnType<ReturnType<typeof getRedisClient>['createScript']>;

// One script handle per runtime instance (it caches the SHA-1 for EVALSHA). Lazy, so missing
// Redis configuration fails the request, not module load.
let script: Script | undefined;

export type ReserveOptions = {
  /**
   * TEST ONLY: run the script at this time instead of Redis's clock, so live tests can cross
   * minute windows and UTC midnight without waiting. Rejected (configuration error) outside
   * NODE_ENV=test; the API route never passes it.
   */
  scriptTimeMs?: number;
};

/**
 * Atomically checks the visitor's limits and the global generation limits and, only if all
 * four allow it, reserves one visitor attempt and one global attempt together. Reservation IDs
 * are generated here (random UUIDs); callers cannot supply them. Never throws.
 */
export function reserveGeneration(
  subject: QuotaSubject,
  options: ReserveOptions = {},
): Promise<GenerationReservation> {
  return runReservation(subject, true, options);
}

/**
 * TEMPORARY compatibility path for the current `/api/chat` (removed in Task 3.5.4): the same
 * script with the global limits switched off, mapped to the original `QuotaDecision`. Never
 * throws.
 */
export async function reserveChatQuota(
  subject: QuotaSubject,
  options: ReserveOptions = {},
): Promise<QuotaDecision> {
  return toLegacyDecision(await runReservation(subject, false, options));
}

async function runReservation(
  subject: QuotaSubject,
  enforceGlobal: boolean,
  options: ReserveOptions,
): Promise<GenerationReservation> {
  const { tier } = subject;
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const unavailable = (errorKind: QuotaUnavailableKind): GenerationReservation => ({
    outcome: 'unavailable',
    tier,
    errorKind,
    durationMs: elapsed(),
  });

  try {
    if (options.scriptTimeMs !== undefined && process.env.NODE_ENV !== 'test') {
      throw new RateLimitConfigurationError('scriptTimeMs is only allowed in tests');
    }
    const base = getChatQuotaKeyBase(subject, readPseudonymSecret());
    if (!base) return unavailable('invalid-subject');
    const globalBase = getGlobalGenerationKeyBase();

    const limits = CHAT_QUOTA_POLICY.tiers[tier];
    const global = CHAT_GLOBAL_POLICY.generation;
    const appStartMs = Date.now();
    const appDay = utcDay(appStartMs);
    const days = [appDay - 1, appDay, appDay + 1];
    script ??= getRedisClient().createScript<unknown>(RESERVE_SCRIPT);

    const result = await withDeadline(
      script.exec(
        [
          minuteKey(base),
          ...days.map((day) => dayKey(base, day)),
          minuteKey(globalBase),
          ...days.map((day) => dayKey(globalBase, day)),
        ],
        [
          String(limits.requestsPerMinute),
          String(limits.messagesPerDay),
          String(CHAT_QUOTA_POLICY.minuteWindowMs),
          String(appStartMs),
          randomUUID(),
          options.scriptTimeMs === undefined ? '' : String(options.scriptTimeMs),
          String(CHAT_QUOTA_POLICY.maxClockSkewMs),
          String(global.requestsPerMinute),
          String(global.requestsPerDay),
          enforceGlobal ? '1' : '0',
        ],
      ),
      CHAT_QUOTA_POLICY.operationTimeoutMs,
      'Quota reservation timed out',
    );
    const appMidpointMs = (appStartMs + Date.now()) / 2;
    return toGenerationReservation(result, {
      tier,
      appStartMs,
      appMidpointMs,
      durationMs: elapsed(),
      enforceGlobal,
    });
  } catch (error) {
    return unavailable(
      error instanceof RateLimitConfigurationError ? 'configuration' : classifyRedisError(error),
    );
  }
}

// The deadline bounds the whole operation (EVALSHA, then EVAL after NOSCRIPT). A script that
// completes after the deadline may still have reserved a request: over-counting, never
// under-counting, the same trade as the IP limiter.

type DecisionContext = {
  tier: ChatQuotaTier;
  /** The time sent to the script: the skew cutoff and candidate days are relative to it. */
  appStartMs: number;
  /** Midpoint of the call: only for the reported (approximate) `clockSkewMs`. */
  appMidpointMs: number;
  durationMs: number;
};

const SCRIPT_ERRORS: Record<number, QuotaUnavailableKind> = {
  10: 'invalid-arguments',
  11: 'invalid-state',
  12: 'clock-skew',
  13: 'duplicate-reservation',
};

/**
 * Exported for tests. Anything outside the script's contract is `unavailable`; with
 * `enforceGlobal: false` the global codes (4, 5) are outside it.
 */
export function toGenerationReservation(
  result: unknown,
  context: DecisionContext & { enforceGlobal: boolean },
): GenerationReservation {
  const { tier, appStartMs, appMidpointMs, durationMs, enforceGlobal } = context;
  const unavailable = (errorKind: QuotaUnavailableKind): GenerationReservation => ({
    outcome: 'unavailable',
    tier,
    errorKind,
    durationMs,
  });

  if (!Array.isArray(result) || result.length === 0 || !result.every(Number.isSafeInteger)) {
    return unavailable('invalid-result');
  }
  const [code, nowMs, value] = result as number[];
  if (code in SCRIPT_ERRORS) return unavailable(SCRIPT_ERRORS[code]);

  // The script's own guards, re-checked on the reply: skew cutoff (ms) and candidate day.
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

  const dailyLimit = CHAT_QUOTA_POLICY.tiers[tier].messagesPerDay;
  const globalDaily = CHAT_GLOBAL_POLICY.generation.requestsPerDay;
  const clockSkewMs = Math.round(nowMs - appMidpointMs);
  const limited = (
    outcome: 'visitor-limited' | 'capacity-limited',
    limit: 'minute' | 'daily',
    retryAfterSeconds: number | undefined,
  ): GenerationReservation =>
    retryAfterSeconds === undefined
      ? unavailable('invalid-result')
      : { outcome, tier, limit, retryAfterSeconds, clockSkewMs, durationMs };

  switch (code) {
    case 1:
      if (value < 1 || value > dailyLimit) return unavailable('invalid-result');
      return { outcome: 'reserved', tier, dailyUsed: value, dailyLimit, clockSkewMs, durationMs };
    case 2:
      return limited('visitor-limited', 'minute', minuteRetryAfterSeconds(value, nowMs));
    case 3:
      return limited(
        'visitor-limited',
        'daily',
        value >= dailyLimit ? dailyRetryAfterSeconds(nowMs) : undefined,
      );
    case 4:
      if (!enforceGlobal) return unavailable('invalid-result');
      return limited('capacity-limited', 'minute', minuteRetryAfterSeconds(value, nowMs));
    case 5:
      if (!enforceGlobal) return unavailable('invalid-result');
      return limited(
        'capacity-limited',
        'daily',
        value >= globalDaily ? dailyRetryAfterSeconds(nowMs) : undefined,
      );
    default:
      return unavailable('invalid-result');
  }
}

/** TEMPORARY (removed in Task 3.5.4): maps to the original visitor-only `QuotaDecision`. */
function toLegacyDecision(decision: GenerationReservation): QuotaDecision {
  switch (decision.outcome) {
    case 'reserved':
    case 'unavailable':
      return decision;
    case 'visitor-limited':
      return { ...decision, outcome: 'limited' };
    case 'capacity-limited': // impossible with the global limits off: outside the contract
      return {
        outcome: 'unavailable',
        tier: decision.tier,
        errorKind: 'invalid-result',
        durationMs: decision.durationMs,
      };
  }
}

/** TEMPORARY (removed in Task 3.5.4). Exported for tests: the compatibility-mode reply mapping. */
export function toQuotaDecision(result: unknown, context: DecisionContext): QuotaDecision {
  return toLegacyDecision(toGenerationReservation(result, { ...context, enforceGlobal: false }));
}
