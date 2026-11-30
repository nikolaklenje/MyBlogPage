/**
 * The single source of truth for the chat rate-limit policy (server-only).
 * Today: one tier, per client IP. Anonymous/authenticated tiers come later in Phase 3.
 *
 * Algorithm: Upstash's sliding window, which is an APPROXIMATION of a rolling window. Time is
 * split into fixed 60 s windows; a request is allowed while
 *   floor(previousWindowCount × (1 − elapsedFractionOfCurrentWindow)) + currentWindowCount < 10.
 * The previous window's weight assumes its requests were spread evenly, so this is NOT a hard
 * cap per rolling 60 s: a burst of 10 at the very end of one window followed by steady
 * requests lets up to 20 (2×) through within one rolling 60 s interval (reproduced by
 * simulating the script). Steady traffic stays at 10 per rolling 60 s, the long-run average is
 * at most 10/min, and within one fixed window it is exact: never more than 10 (atomic script).
 */
export const CHAT_RATE_LIMIT_POLICY = {
  /** Requests allowed per window per IP (approximately per rolling window; see above). */
  requests: 10,
  windowSeconds: 60,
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
  windowSeconds: number;
  operationTimeoutMs: number;
  maxBlockCacheEntries: number;
};

export type ChatQuotaTier = 'anonymous' | 'authenticated';

/**
 * Per-visitor limits, enforced AFTER identity is verified and in ADDITION to the per-IP limit
 * above (which stays the outer, infrastructure-level guard). Both limits of a tier are checked
 * and reserved together by one atomic Redis script (`chatQuota.ts`).
 *
 * - Minute limit: an exact sliding log — never more than `requestsPerMinute` admitted in any
 *   rolling `minuteWindowMs`.
 * - Daily quota: admitted generation attempts per UTC day (Redis server clock), reset at
 *   00:00 UTC. A reservation is never refunded — not for cancellation, provider failures,
 *   timeouts or stopped generations: no visible text does not mean no billable usage.
 */
export const CHAT_QUOTA_POLICY = {
  tiers: {
    anonymous: { requestsPerMinute: 2, messagesPerDay: 5 },
    authenticated: { requestsPerMinute: 5, messagesPerDay: 30 },
  },
  minuteWindowMs: 60_000,
  /** Budget for the whole reservation (EVALSHA, plus EVAL after NOSCRIPT). Then 503. */
  operationTimeoutMs: 1_000,
  /**
   * Largest accepted |Redis time − app start time|, in ms, inclusive (exactly 24 h is allowed,
   * 24 h + 1 ms is not). Beyond it the script writes nothing and the request fails closed.
   * Must not exceed one day: the app passes day keys for only its own day ± 1.
   */
  maxClockSkewMs: 86_400_000,
} as const satisfies {
  tiers: Record<ChatQuotaTier, { requestsPerMinute: number; messagesPerDay: number }>;
  minuteWindowMs: number;
  operationTimeoutMs: number;
  maxClockSkewMs: number;
};
