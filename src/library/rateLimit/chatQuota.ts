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
import { CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';
import { withDeadline } from '@/library/async/deadline';

/**
 * Server-only: per-visitor tier limits for /api/chat — an exact per-minute sliding log and a
 * UTC-day quota — checked and reserved by ONE Lua script, so both limits are enforced
 * atomically: Redis runs a script without interleaving other commands, so concurrent requests
 * can never jointly exceed either limit, and a request rejected by one limit consumes neither.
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
      /** Exact, on the Redis clock: when the oldest entry leaves the window / 00:00 UTC. */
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
 * KEYS[1]  minute sorted set (member: reservation ID, score: admission time in ms)
 * KEYS[2..4]  the day counter for the app's UTC day − 1, the app's day, and its day + 1
 * ARGV  perMinute, perDay, windowMs, appStartMs, reservationId, timeOverrideMs ('' = Redis TIME),
 *       maxClockSkewMs
 *
 * Returns integers only: {1, nowMs, used} reserved | {2, nowMs, oldestMs} minute-limited |
 * {3, nowMs, used} daily-limited | {10} bad arguments | {11, nowMs} corrupt state |
 * {12, nowMs} clock skew | {13, nowMs} duplicate reservation.
 *
 * Time: Redis's own clock (TIME) is the single authority for every instance, so the minute
 * window and the UTC day never depend on an app server's clock. The app's clock is used for
 * two guards only, both evaluated before any read or write:
 * 1. Skew cutoff: |Redis now − app start| > maxClockSkewMs (24 h) → {12}. Compared in ms, so
 *    e.g. app 00:00:00.000 vs Redis 23:59:59.999 the next day (≈ 48 h, adjacent dates) is
 *    rejected, not accepted because the dates differ by only one.
 * 2. Candidate day: keys must be declared up front, so the app passes its day − 1, day and
 *    day + 1 keys and the script picks the one for Redis's day; any other day → {12}. With a
 *    cutoff ≤ 1 day this cannot trigger after (1); it is kept as defence in depth.
 *
 * A runtime error inside a script does NOT roll back earlier writes (verified live), so all
 * reads and validation come first. GET/ZRANGEBYSCORE also raise WRONGTYPE before any write.
 * The first write is the day counter (SET with EXAT: value and expiry in one command), so any
 * later failure can only over-count, never under-count.
 */
const RESERVE_SCRIPT = `
local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > 9007199254740991 or n ~= math.floor(n) then return nil end
  return n
end

local perMinute, perDay, windowMs = int(ARGV[1]), int(ARGV[2]), int(ARGV[3])
local appStartMs, reservationId, maxSkewMs = int(ARGV[4]), ARGV[5], int(ARGV[7])
if not perMinute or perMinute < 1 or not perDay or perDay < 1 or not windowMs or windowMs < 1
  or not appStartMs or type(reservationId) ~= 'string' or #reservationId < 1
  or #reservationId > 64 or not maxSkewMs or maxSkewMs > 86400000 then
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
local dayKey = KEYS[3 + offset]

local rawUsed = redis.call('GET', dayKey)
local used = 0
if rawUsed then
  used = int(rawUsed)
  if not used then return {11, nowMs} end
end
if used >= perDay then return {3, nowMs, used} end

local windowStart = nowMs - windowMs
local recent = redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. windowStart, '+inf',
  'WITHSCORES', 'LIMIT', 0, perMinute)
if #recent / 2 >= perMinute then
  local oldest = int(recent[2])
  if not oldest then return {11, nowMs} end
  return {2, nowMs, oldest}
end

redis.call('SET', dayKey, used + 1, 'EXAT', (day + 1) * 86400)
if redis.call('ZADD', KEYS[1], 'NX', nowMs, reservationId) == 0 then return {13, nowMs} end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', windowStart)
redis.call('PEXPIRE', KEYS[1], windowMs)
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

export const minuteKey = (base: string) => `${base}:min`;
export const dayKey = (base: string, day: number) => `${base}:day:${utcDayLabel(day)}`;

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
 * Atomically checks both tier limits and, only if both allow it, reserves one request.
 * Reservation IDs are generated here (random UUIDs); callers cannot supply them.
 * Never throws.
 */
export async function reserveChatQuota(
  subject: QuotaSubject,
  options: ReserveOptions = {},
): Promise<QuotaDecision> {
  const { tier } = subject;
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const unavailable = (errorKind: QuotaUnavailableKind): QuotaDecision => ({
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

    const limits = CHAT_QUOTA_POLICY.tiers[tier];
    const appStartMs = Date.now();
    const appDay = utcDay(appStartMs);
    script ??= getRedisClient().createScript<unknown>(RESERVE_SCRIPT);

    const result = await withDeadline(
      script.exec(
        [minuteKey(base), dayKey(base, appDay - 1), dayKey(base, appDay), dayKey(base, appDay + 1)],
        [
          String(limits.requestsPerMinute),
          String(limits.messagesPerDay),
          String(CHAT_QUOTA_POLICY.minuteWindowMs),
          String(appStartMs),
          randomUUID(),
          options.scriptTimeMs === undefined ? '' : String(options.scriptTimeMs),
          String(CHAT_QUOTA_POLICY.maxClockSkewMs),
        ],
      ),
      CHAT_QUOTA_POLICY.operationTimeoutMs,
      'Quota reservation timed out',
    );
    const appMidpointMs = (appStartMs + Date.now()) / 2;
    return toQuotaDecision(result, { tier, appStartMs, appMidpointMs, durationMs: elapsed() });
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

/** Exported for tests. Anything outside the script's contract is `unavailable`. */
export function toQuotaDecision(result: unknown, context: DecisionContext): QuotaDecision {
  const { tier, appStartMs, appMidpointMs, durationMs } = context;
  const unavailable = (errorKind: QuotaUnavailableKind): QuotaDecision => ({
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
  const windowMs = CHAT_QUOTA_POLICY.minuteWindowMs;
  const clockSkewMs = Math.round(nowMs - appMidpointMs);

  if (code === 1) {
    if (value < 1 || value > dailyLimit) return unavailable('invalid-result');
    return { outcome: 'reserved', tier, dailyUsed: value, dailyLimit, clockSkewMs, durationMs };
  }
  if (code === 2) {
    // The slot frees when the oldest entry leaves the window. Normally (0, window]; a Redis
    // clock that stepped back can push it further — capped at one window rather than failing.
    const retryMs = value + windowMs - nowMs;
    if (retryMs <= 0 || retryMs > 2 * windowMs) return unavailable('invalid-result');
    const retryAfterSeconds = Math.min(Math.ceil(retryMs / 1000), windowMs / 1000);
    return {
      outcome: 'limited',
      tier,
      limit: 'minute',
      retryAfterSeconds,
      clockSkewMs,
      durationMs,
    };
  }
  if (code === 3) {
    if (value < dailyLimit) return unavailable('invalid-result');
    const untilMidnightMs = (utcDay(nowMs) + 1) * DAY_MS - nowMs; // in (0, 1 day]
    return {
      outcome: 'limited',
      tier,
      limit: 'daily',
      retryAfterSeconds: Math.ceil(untilMidnightMs / 1000),
      clockSkewMs,
      durationMs,
    };
  }
  return unavailable('invalid-result');
}
