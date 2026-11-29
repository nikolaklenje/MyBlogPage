import type { Duration } from '@upstash/ratelimit';

/**
 * The single source of truth for the chat rate-limit policy (server-only).
 * Today: one tier, per client IP. Anonymous/authenticated tiers come later in Phase 3.
 */
export const CHAT_RATE_LIMIT_POLICY = {
  /** Sliding window: at most `requests` POSTs to /api/chat per `window` per IP. */
  requests: 10,
  window: '1 m',
  /**
   * Budget for the whole limiter operation (EVALSHA, plus EVAL after a NOSCRIPT miss).
   * When it elapses the request is rejected with 503 — never allowed.
   */
  operationTimeoutMs: 1_000,
  /**
   * Upper bound on the in-memory block cache (identifiers currently over their limit).
   * Evicting an entry early is safe: the next request is simply checked against Redis.
   */
  maxBlockCacheEntries: 1_000,
} as const satisfies {
  requests: number;
  window: Duration;
  operationTimeoutMs: number;
  maxBlockCacheEntries: number;
};
