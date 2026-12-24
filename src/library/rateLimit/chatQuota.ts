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
import {
  CHAT_GLOBAL_POLICY,
  CHAT_QUOTA_POLICY,
  CHAT_SPEND_POLICY,
} from '@/library/rateLimit/policy';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';
import { withDeadline } from '@/library/async/deadline';
import {
  MAX_COST_NANO_USD,
  estimateReservedCostNanoUsd,
  maxReservedCostNanoUsd,
} from '@/library/ai/pricing';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';

/**
 * Server-only: generation reservations for /api/chat (`reserveGeneration()`, called after the
 * token count and input budget). ONE Lua script first checks the environment's emergency switch
 * (`getChatControlKey()`, Task 3.6.2), then checks and reserves, in one atomic step, the
 * visitor's tier limits (an exact rolling-minute log and a UTC-day quota), the
 * application-wide generation limits (`CHAT_GLOBAL_POLICY.generation`, the same two shapes) and
 * the daily estimated-cost budget (`CHAT_SPEND_POLICY`, Task 3.6.3): the request's estimated
 * cost is added to a per-environment UTC-day ledger. Redis runs a script without interleaving
 * other commands, so concurrent requests can never jointly exceed any of the five limits, and a
 * request rejected by the switch or by one limit consumes none.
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
  | 'duplicate-reservation' // reservation ID already present (fails closed; see the script)
  | 'invalid-switch' // the control key holds neither 'enabled' nor 'disabled' (nothing written)
  | 'invalid-cost' // no valid cost estimate for this request (no Redis call made)
  | 'invalid-accounting'; // generation counter and spending ledger disagree (nothing written)

/**
 * Why the emergency switch refused (nothing was read or written past the switch). Both are
 * deliberate fail-closed states, not infrastructure failures: `switch-off` is an operator's
 * shutdown; `switch-missing` means the control key was never initialized (or was lost).
 */
export type SwitchDisabledReason = 'switch-off' | 'switch-missing';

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
      /**
       * The estimated cost this reservation added to today's spending ledger: exactly the
       * `costNanoUsd` sent to the script (Task 3.6.4, observability only). Present only on a
       * confirmed reservation; never derived from the script reply.
       */
      reservedCostNanoUsd: number;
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
      /**
       * Application-wide generation capacity (daily, then the spending budget, then minute).
       * Nothing was written. `spend`: this request's estimated cost does not fit in what is left
       * of today's budget (a smaller request may still fit); it resets at 00:00 UTC.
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
 * KEYS[1]     the visitor's minute log (member: reservation ID, score: admission time in ms)
 * KEYS[2..4]  the visitor's day counter for the app's UTC day − 1, day, day + 1
 * KEYS[5]     the global generation minute log
 * KEYS[6..8]  the global generation day counter for the app's UTC day − 1, day, day + 1
 * KEYS[9]     the environment's emergency switch (`getChatControlKey()`; read only, never written)
 * KEYS[10..12] the spending ledger for the app's UTC day − 1, day, day + 1 (Task 3.6.3)
 * ARGV  perMinute, perDay, windowMs, appStartMs, reservationId, timeOverrideMs ('' = Redis TIME),
 *       maxClockSkewMs, globalPerMinute, globalPerDay, costNanoUsd, dailyBudgetNanoUsd,
 *       minReservationNanoUsd, maxReservationNanoUsd
 *
 * Returns integers only (the same codes as the pre-count admission script, plus 6 and 15):
 *   {1, nowMs, used}      reserved (`used` = the visitor's count today, including this one)
 *   {2, nowMs, entryMs}   visitor minute limit     {3, nowMs, used}  visitor daily limit
 *   {4, nowMs, entryMs}   global minute limit      {5, nowMs, used}  global daily limit
 *   {6, nowMs}            spending budget: this cost does not fit in what is left today
 *   {7} switch 'disabled' | {8} switch missing | {14} switch holds any other value
 *   {10} bad arguments | {11, nowMs} corrupt state | {12, nowMs} clock skew |
 *   {13, nowMs} duplicate reservation ID | {15, nowMs} inconsistent spending accounting
 *   entryMs: the entry whose expiry frees a slot — the oldest when a log holds exactly the
 *   limit; with n > L active entries (a lowered limit) the (n − L + 1)-th oldest (Session 30).
 *
 * Order: arguments → emergency switch → clock → limits → writes. The switch is read before
 * TIME and before any quota key, so a disabled, missing or invalid switch reads nothing else
 * and writes nothing; it wins over every quota limit. Only the exact string 'enabled' lets the
 * script continue (case-sensitive, no trimming). A switch key of another type raises WRONGTYPE
 * at that GET — before any write — and the call fails closed as a Redis error.
 *
 * Precedence after the switch (deterministic): visitor daily → visitor minute → [accounting
 * consistency] → global daily → spending budget → global minute. Daily limits before minute
 * ones, so an exhausted day (or budget) reports the longer, true Retry-After.
 *
 * Spending ledger (Task 3.6.3): one string per environment and UTC day,
 * `<spentNanoUsd>:<accountedGenerations>`, written with the global generation day counter in the
 * same script and with the same EXAT. Integer nano-USD (see `pricing.ts`). The two keys must
 * agree, and anything the script cannot prove consistent fails closed ({15}) — it never repairs,
 * resets or reconstructs:
 * - both absent: a fresh day (spent 0, accounted 0) — also what simultaneous loss of BOTH keys
 *   looks like; that case is indistinguishable without other durable state.
 * - exactly one present (a lost key, a partial write, an old app version): {15}.
 * - both present: the counter must be a canonical integer ≥ 1 ({11} if not an integer), the
 *   ledger two canonical integers with accounted = the counter, spent ≤ 10^13, and
 *   accounted × minReservation ≤ spent ≤ accounted × maxReservation (every reservation of the
 *   day cost between the two bounds). Present zeros ("0", "0:0") are never written by the
 *   script, so they are impossible states: {15}.
 * A spending refusal ({6}) needs spent + cost > budget on a consistent ledger; it writes nothing.
 * Products in the bound checks are exact or harmlessly large: spent ≤ 10^13 < 2^53, so a product
 * that loses precision is far above spent and compares correctly. The two values the script
 * parses canonically — the counter and the ledger — are formatted by the script itself with
 * '%.0f' (exact for any integer below 2^53 held in a double): never '%d', whose C integer width
 * the script cannot rely on, and never left to the engine's number-to-string conversion.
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
 * A runtime error inside a script does NOT roll back earlier writes (verified live), so every
 * read, validation and consistency check comes first; GET/ZCOUNT/ZRANGEBYSCORE raise WRONGTYPE
 * before any write, and an ordinary rejection writes nothing. Write order, each SET with EXAT
 * (value and expiry in one command):
 *   1. visitor day counter   2. global generation day counter   3. spending ledger
 *   4. visitor minute log (ZADD NX, PEXPIRE, trim)   5. global minute log (same)
 * Three different ways a script can stop, and what each leaves behind:
 * - An ordinary limit/switch/state rejection returns before the first write: nothing written.
 * - A duplicate reservation ID is the one KNOWN failure after writes: ZADD NX returns 0 at step
 *   4 or 5 and the script returns {13}. Steps 1–3 (and step 4, if the duplicate is in the
 *   global log) remain: over-counted, with the counter and ledger consistent.
 * - An exceptional Redis runtime error between any two commands (e.g. a write refused at the
 *   memory limit) cannot be ruled out; the script stops there, with no rollback.
 * Financial accounting under any of them: every non-{1} reply refuses the generation, so nothing
 * is ever admitted without all writes; a stop after 1 only over-counts the visitor; a stop
 * between 2 and 3 leaves the counter one ahead of the ledger, which every later call detects
 * ({15}, fail closed); a stop after 3 leaves both consistent and over-counted (money reserved
 * for a refused request). The ledger's new total is at most the budget (≤ 10^13).
 * TTLs: the three day keys get value and expiry in ONE command (SET … EXAT), so they never exist
 * without a TTL. A minute log needs two commands — Redis has no ZADD with an expiry — so it is
 * PEXPIREd directly after a ZADD that added a member, before the trim. This leaves no command
 * between the two, but it is NOT a guarantee: an error raised by the PEXPIRE itself, or an
 * interruption between the two commands, leaves a log created by that ZADD without a TTL.
 * Residual effect: one small sorted set per affected key, harmless to the limits (ZCOUNT counts
 * only active entries) and repaired by the next successful insert into the same key (PEXPIRE
 * again; the global log on the next reservation, a visitor's log only if that visitor returns).
 * A duplicate ({13}) adds no member, so it neither creates a log nor changes an existing TTL.
 */
/**
 * Shared Lua (Task 3.6.3b): the spending-accounting validation of ADR-20, spliced VERBATIM into
 * both quota scripts so the generation reservation and the advisory admission check apply
 * exactly the same rules. Text fragments, not functions: `RESERVE_SCRIPT` must stay
 * byte-identical to its live-verified version (`db9212f`, pinned by `spendAdmission.test.ts`).
 *
 * `CANONICAL_INT_LUA` defines `canonical(value)`. Requires, defined before it: `int(value)`.
 */
export const CANONICAL_INT_LUA = `-- A stored integer in canonical form only (no sign, spaces, exponent or leading zeros).
local function canonical(value)
  if type(value) ~= 'string' or not string.match(value, '^%d+$') then return nil end
  local n = int(value)
  if n == nil or string.format('%.0f', n) ~= value then return nil end
  return n
end
`;

/**
 * `GENERATION_ACCOUNTING_LUA` reads the GLOBAL GENERATION day counter and the spending ledger
 * (never the counting counter) and validates them together, read-only:
 * - both absent → `gUsed, spent = 0, 0` (a fresh day);
 * - exactly one present → `return {15, nowMs}`; a non-canonical counter → `return {11, nowMs}`;
 * - a non-canonical, mismatched, above-10^13 or implausible ledger (outside
 *   [accounted × minCost, accounted × maxCost]) or present zeros → `return {15, nowMs}`;
 * - a key of another type raises WRONGTYPE at its GET (a Redis error, fails closed).
 * Requires these locals, in scope before it: `globalDayKey` (the generation day key of Redis's
 * day), `spendKey` (the ledger of the same day and environment), `minCost`, `maxCost`,
 * `MAX_COST`, `nowMs` and `canonical` (`CANONICAL_INT_LUA`). Defines `gUsed` and `spent` as
 * locals of the enclosing block. Two GETs; it never writes.
 */
export const GENERATION_ACCOUNTING_LUA = `local gRaw = redis.call('GET', globalDayKey)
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
`;

/** Exported for the live suite (argument validation and partial-failure checks on real Redis). */
export const RESERVE_SCRIPT = `
local MAX_SAFE, MAX_COST = 9007199254740991, 10000000000000

local function int(value)
  local n = tonumber(value)
  if n == nil or n ~= n or n < 0 or n > MAX_SAFE or n ~= math.floor(n) then return nil end
  return n
end

${CANONICAL_INT_LUA}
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
${GENERATION_ACCOUNTING_LUA}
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

/**
 * `{namespace}:quota:chat:global:spend` — the spending ledger's base (day keys via `dayKey`), one
 * per environment. Here rather than in `keys.ts` for the same reason as `getChatControlKey()`.
 */
export function getGlobalSpendKeyBase(): string {
  return `${getKeyNamespace()}:quota:chat:global:spend`;
}

/**
 * The smallest and largest reservation any tier can make under the current token policy and
 * prices: one input token plus the smallest output cap, and the largest full-tier reservation.
 * The script refuses a cost outside them and uses them to reject impossible ledgers. Undefined
 * if the policy yields no valid estimate (fails closed as `invalid-cost`).
 */
export function reservationCostBounds(): { min: number; max: number } | undefined {
  const tiers = Object.values(CHAT_TOKEN_POLICY.tiers);
  const mins = tiers.map((limits) => estimateReservedCostNanoUsd(1, limits.maxOutputTokens));
  const maxes = tiers.map((limits) => maxReservedCostNanoUsd(limits));
  if (![...mins, ...maxes].every((cost) => cost !== undefined)) return undefined;
  return { min: Math.min(...(mins as number[])), max: Math.max(...(maxes as number[])) };
}

/**
 * This request's reservation: the server-validated preflight input count (at most the tier's
 * input budget) at the standard input rate plus the tier's output cap at the output rate. Every
 * input comes from server state — the verified tier, `CHAT_TOKEN_POLICY`, the provider count —
 * never from the client. Undefined for anything invalid (fails closed).
 */
export function reservationCostNanoUsd(
  tier: ChatQuotaTier,
  preflightInputTokens: number,
): number | undefined {
  const limits = CHAT_TOKEN_POLICY.tiers[tier];
  if (!Number.isSafeInteger(preflightInputTokens)) return undefined;
  if (preflightInputTokens < 1 || preflightInputTokens > limits.maxInputTokens) return undefined;
  return estimateReservedCostNanoUsd(preflightInputTokens, limits.maxOutputTokens);
}

/**
 * `{namespace}:control:chat` — the environment's emergency switch (Task 3.6.2), read as
 * KEYS[9] by BOTH quota scripts (count admission and generation reservation). A plain string,
 * exactly `enabled` or `disabled`; missing or anything else refuses. The application never
 * writes it: operators set it (persistent, no expiry), so a missing key can never turn into
 * an enabled chat. Defined here (not in `keys.ts`) so it resolves `getKeyNamespace` through the
 * module import, which the live suites replace with their own random scope.
 */
export function getChatControlKey(): string {
  return `${getKeyNamespace()}:control:chat`;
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
 * Atomically checks the emergency switch, then the visitor's limits, the global generation
 * limits and the daily spending budget and, only if the switch is enabled and all five allow it,
 * reserves one visitor attempt, one global attempt and this request's estimated cost together.
 *
 * `preflightInputTokens` is mandatory — there is no reservation without a cost: the provider's
 * count of exactly what generation will send, already checked against the tier's input budget.
 * The cost is computed here from it and the subject's tier (`reservationCostNanoUsd`), so a
 * caller cannot pass a cost, budget or output cap. An invalid count fails closed without a Redis
 * call. Reservation IDs are generated here (random UUIDs). Never throws.
 */
export async function reserveGeneration(
  subject: QuotaSubject,
  preflightInputTokens: number,
  options: ReserveOptions = {},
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
    const spendBase = getGlobalSpendKeyBase();

    const costNanoUsd = reservationCostNanoUsd(tier, preflightInputTokens);
    const bounds = reservationCostBounds();
    if (costNanoUsd === undefined || bounds === undefined) return unavailable('invalid-cost');
    const budget = CHAT_SPEND_POLICY.dailyBudgetNanoUsd;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > MAX_COST_NANO_USD) {
      throw new RateLimitConfigurationError('CHAT_SPEND_POLICY.dailyBudgetNanoUsd is invalid');
    }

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
          getChatControlKey(),
          ...days.map((day) => dayKey(spendBase, day)),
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
          String(costNanoUsd),
          String(budget),
          String(bounds.min),
          String(bounds.max),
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
      reservedCostNanoUsd: costNanoUsd,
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
  /** The cost argument sent to the script; returned only on a confirmed reservation. */
  reservedCostNanoUsd: number;
};

const SCRIPT_ERRORS: Record<number, QuotaUnavailableKind> = {
  10: 'invalid-arguments',
  11: 'invalid-state',
  12: 'clock-skew',
  13: 'duplicate-reservation',
  15: 'invalid-accounting',
  // 7, 8 and 14 (the emergency switch) are mapped by `switchReply`.
};

/**
 * The three emergency-switch replies (`{7}`, `{8}`, `{14}`), shared with the count admission
 * script, which uses the same codes. Each is valid only as a one-element reply; any other
 * length is outside the contract (`invalid-result`). `undefined` for every other code.
 */
export function switchReply(
  result: readonly number[],
):
  | { kind: 'disabled'; reason: SwitchDisabledReason }
  | { kind: 'invalid' | 'malformed' }
  | undefined {
  const [code] = result;
  if (code !== 7 && code !== 8 && code !== 14) return undefined;
  if (result.length !== 1) return { kind: 'malformed' };
  if (code === 14) return { kind: 'invalid' };
  return { kind: 'disabled', reason: code === 7 ? 'switch-off' : 'switch-missing' };
}

/** Exported for tests. Anything outside the script's contract is `unavailable`. */
export function toGenerationReservation(
  result: unknown,
  context: DecisionContext,
): GenerationReservation {
  const { tier, appStartMs, appMidpointMs, durationMs, reservedCostNanoUsd } = context;
  const unavailable = (errorKind: QuotaUnavailableKind): GenerationReservation => ({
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

  // The script's own guards, re-checked on the reply: skew cutoff (ms) and candidate day.
  // Every limit reply carries a value except the spending refusal, which carries none (no
  // monetary value ever leaves the script).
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

  const dailyLimit = CHAT_QUOTA_POLICY.tiers[tier].messagesPerDay;
  const globalDaily = CHAT_GLOBAL_POLICY.generation.requestsPerDay;
  const clockSkewMs = Math.round(nowMs - appMidpointMs);
  type Limited = Extract<
    GenerationReservation,
    { outcome: 'visitor-limited' | 'capacity-limited' }
  >;
  const limited = <O extends Limited['outcome']>(
    outcome: O,
    limit: Extract<Limited, { outcome: O }>['limit'],
    retryAfterSeconds: number | undefined,
  ): GenerationReservation =>
    retryAfterSeconds === undefined
      ? unavailable('invalid-result')
      : ({ outcome, tier, limit, retryAfterSeconds, clockSkewMs, durationMs } as Limited);

  switch (code) {
    case 1:
      if (value < 1 || value > dailyLimit) return unavailable('invalid-result');
      return {
        outcome: 'reserved',
        tier,
        dailyUsed: value,
        dailyLimit,
        clockSkewMs,
        durationMs,
        reservedCostNanoUsd,
      };
    case 2:
      return limited('visitor-limited', 'minute', minuteRetryAfterSeconds(value, nowMs));
    case 3:
      return limited(
        'visitor-limited',
        'daily',
        value >= dailyLimit ? dailyRetryAfterSeconds(nowMs) : undefined,
      );
    case 4:
      return limited('capacity-limited', 'minute', minuteRetryAfterSeconds(value, nowMs));
    case 5:
      return limited(
        'capacity-limited',
        'daily',
        value >= globalDaily ? dailyRetryAfterSeconds(nowMs) : undefined,
      );
    case 6:
      // The budget resets with the ledger's day key at 00:00 UTC (Redis clock).
      return limited('capacity-limited', 'spend', dailyRetryAfterSeconds(nowMs));
    default:
      return unavailable('invalid-result');
  }
}
