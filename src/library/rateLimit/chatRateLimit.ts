import { createHmac } from 'node:crypto';
import { Ratelimit } from '@upstash/ratelimit';
import { getRedisClient } from '@/library/redis/client';
import { classifyRedisError } from '@/library/redis/errors';
import type { RedisErrorKind } from '@/library/redis/errors';
import { isTrustedVercelDeployment } from '@/library/rateLimit/clientIp';
import { CHAT_RATE_LIMIT_POLICY } from '@/library/rateLimit/policy';

/**
 * Server-only: the distributed rate limit for /api/chat (sliding window in Upstash Redis).
 *
 * Fail-closed by construction — every path that is not a validated "allowed" result from Redis
 * is `limited` or `unavailable`:
 * - The SDK's own `timeout` (default 5 s) resolves `success: true` when it fires, i.e. fails
 *   open. It is disabled (`timeout: 0`); our deadline below *rejects* instead.
 * - The result is validated, and any `reason` other than our cache block is rejected.
 */

/** Base64 (standard alphabet) of at least 32 random bytes, e.g. `openssl rand -base64 32`. */
export const RATE_LIMIT_SECRET_ENV_VAR = 'RATE_LIMIT_IP_HMAC_SECRET';
const MIN_SECRET_BYTES = 32;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export class RateLimitConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitConfigurationError';
  }
}

export type RateLimitErrorKind = RedisErrorKind | 'invalid-result';

export type RateLimitDecision =
  | { outcome: 'allowed'; durationMs: number }
  | {
      outcome: 'limited';
      /** `cache`: rejected from the in-memory block cache, with no Redis command at all. */
      source: 'redis' | 'cache';
      /** An estimate (end of the current fixed window), not a guarantee; see `toDecision`. */
      retryAfterSeconds: number;
      durationMs: number;
    }
  | { outcome: 'unavailable'; errorKind: RateLimitErrorKind; durationMs: number };

/**
 * A Map with a size bound for the SDK's `ephemeralCache` (identifier → blocked-until ms).
 * The SDK deletes an expired entry only when that same identifier is checked again, so
 * identifiers that never return would accumulate for the life of the instance. On insert at
 * capacity, expired entries are pruned; if none are, the oldest entry is dropped. Dropping is
 * always safe: that identifier is just checked against Redis on its next request.
 */
export class BoundedBlockCache extends Map<string, number> {
  constructor(private readonly maxEntries: number) {
    super();
  }

  override set(identifier: string, blockedUntil: number): this {
    if (!this.has(identifier) && this.size >= this.maxEntries) {
      const now = Date.now();
      for (const [key, until] of this) if (until < now) this.delete(key);
      if (this.size >= this.maxEntries) {
        const oldest = this.keys().next();
        if (!oldest.done) this.delete(oldest.value);
      }
    }
    return super.set(identifier, blockedUntil);
  }
}

/**
 * `{project}:{environment}:rl:chat:ip` — environments sharing one database never share
 * counters. The SDK appends `:{identifier}:{window number}`.
 */
export function getChatRateLimitPrefix(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const environment = isTrustedVercelDeployment(env) ? env.VERCEL_ENV : env.NODE_ENV;
  const safe = environment && /^[a-z]+$/.test(environment) ? environment : 'unknown';
  return `nicode:${safe}:rl:chat:ip`;
}

/**
 * HMAC-SHA256 pseudonym of the canonical IP subject. A plain hash of an IPv4 address is
 * reversible by brute force (2^32 candidates); a keyed HMAC is not without the secret.
 */
export function pseudonymizeSubject(subject: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(subject).digest('base64url');
}

function readSecret(): Buffer {
  const value = process.env[RATE_LIMIT_SECRET_ENV_VAR]?.trim();
  if (!value)
    throw new RateLimitConfigurationError(`${RATE_LIMIT_SECRET_ENV_VAR} is not configured`);
  const bytes = BASE64_PATTERN.test(value) ? Buffer.from(value, 'base64') : Buffer.alloc(0);
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new RateLimitConfigurationError(
      `${RATE_LIMIT_SECRET_ENV_VAR} must be base64 of at least ${MIN_SECRET_BYTES} bytes`,
    );
  }
  return bytes;
}

type Limiter = { ratelimit: Ratelimit; secret: Buffer };

// Module scope: one limiter (and block cache) per warm runtime instance. Lazy, so missing
// configuration fails the request instead of module load. A failed attempt is not cached.
let limiter: Limiter | undefined;

function getLimiter(): Limiter {
  limiter ??= {
    secret: readSecret(),
    ratelimit: new Ratelimit({
      redis: getRedisClient(),
      limiter: Ratelimit.slidingWindow(
        CHAT_RATE_LIMIT_POLICY.requests,
        `${CHAT_RATE_LIMIT_POLICY.windowSeconds} s`,
      ),
      prefix: getChatRateLimitPrefix(),
      timeout: 0, // the SDK's timeout fails OPEN; ours (below) fails closed
      analytics: false, // would add Redis commands to every call
      enableProtection: false, // deny lists would add an extra EVAL per call
      ephemeralCache: new BoundedBlockCache(CHAT_RATE_LIMIT_POLICY.maxBlockCacheEntries),
    }),
  };
  return limiter;
}

/**
 * Checks (and consumes one token of) the limit for a canonical IP subject.
 * Never throws: configuration and Redis problems come back as `unavailable`.
 */
export async function checkChatRateLimit(subject: string): Promise<RateLimitDecision> {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);

  try {
    const { ratelimit, secret } = getLimiter();
    const result = await withDeadline(
      ratelimit.limit(pseudonymizeSubject(subject, secret)),
      CHAT_RATE_LIMIT_POLICY.operationTimeoutMs,
    );
    return toDecision(result, Date.now(), elapsed());
  } catch (error) {
    const errorKind =
      error instanceof RateLimitConfigurationError ? 'configuration' : classifyRedisError(error);
    return { outcome: 'unavailable', errorKind, durationMs: elapsed() };
  }
}

/**
 * Bounds the complete operation: the SDK may issue EVALSHA and then EVAL (NOSCRIPT), each with
 * its own per-command HTTP timeout, so the per-command bound alone does not cap the total.
 * Rejects with a `TimeoutError`. The losing promise keeps running (fetch can't be cancelled
 * from here) and may still consume a token — over-counting, never under-counting.
 */
async function withDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DOMException('Rate-limit check timed out', 'TimeoutError')),
      timeoutMs,
    );
  });
  operation.catch(() => {}); // a late failure after the deadline must not be unhandled
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type LimitResult = Awaited<ReturnType<Ratelimit['limit']>>;

const WINDOW_MS = CHAT_RATE_LIMIT_POLICY.windowSeconds * 1000;

/**
 * Exported for tests. Anything outside the SDK's result contract is `unavailable`, never
 * `allowed`. Contract of the single-region sliding window (verified in ratelimit@2.2.3):
 * - `limit` is the configured limit (dynamic limits are off).
 * - allowed: `remaining = limit − (current + weighted previous)` after this request's
 *   increment, so an integer in [0, limit − 1];
 * - limited (Redis or cache): `remaining` is exactly 0 (the SDK clamps the script's −1);
 * - `reset` = end of the current FIXED window: an integer multiple of the window length,
 *   at most one window ahead of `now`. It may be just behind `now` if the window rolled over
 *   while the call was in flight, so up to one window behind is accepted.
 * - `reason`: undefined, or 'cacheBlock' when limited from the in-memory cache. 'timeout' is
 *   the SDK's fail-open result and 'denyList' can't occur with protection off.
 */
export function toDecision(
  result: LimitResult,
  now: number,
  durationMs: number,
): RateLimitDecision {
  const invalid = { outcome: 'unavailable', errorKind: 'invalid-result', durationMs } as const;
  if (typeof result !== 'object' || result === null) return invalid;

  const { success, limit, remaining, reset, reason } = result;
  const validShape =
    typeof success === 'boolean' &&
    limit === CHAT_RATE_LIMIT_POLICY.requests &&
    Number.isSafeInteger(remaining) &&
    Number.isSafeInteger(reset) &&
    reset % WINDOW_MS === 0 &&
    reset > now - WINDOW_MS &&
    reset <= now + WINDOW_MS;
  if (!validShape) return invalid;

  if (success) {
    const validAllowed = reason === undefined && remaining >= 0 && remaining < limit;
    return validAllowed ? { outcome: 'allowed', durationMs } : invalid;
  }

  if (remaining !== 0 || (reason !== undefined && reason !== 'cacheBlock')) return invalid;
  return {
    outcome: 'limited',
    source: reason === 'cacheBlock' ? 'cache' : 'redis',
    // An ESTIMATE: the end of the current fixed window. The previous window's weight can still
    // reject a request sent right then (another cheap 429); it is never a promise of capacity.
    retryAfterSeconds: Math.max(1, Math.ceil((reset - now) / 1000)),
    durationMs,
  };
}
