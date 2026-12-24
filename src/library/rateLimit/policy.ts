/**
 * The single source of truth for the chat's request and spending limits (server-only): the
 * per-IP limiter (`CHAT_RATE_LIMIT_POLICY`), the per-visitor tier quotas (`CHAT_QUOTA_POLICY`),
 * the application-wide counting and generation limits (`CHAT_GLOBAL_POLICY`) and the daily
 * estimated-cost budget (`CHAT_SPEND_POLICY`). Token-size limits live in `tokenPolicy.ts`.
 *
 * `CHAT_RATE_LIMIT_POLICY` algorithm: Upstash's sliding window, which is an APPROXIMATION of a rolling window. Time is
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

export type ChatGlobalLimits = {
  readonly requestsPerMinute: number;
  readonly requestsPerDay: number;
};

/**
 * Application-wide ceilings shared by every visitor and every runtime instance of one
 * environment (Task 3.5). They sit ON TOP of the per-IP limit and the per-visitor quotas, which
 * are unchanged, and bound what distributed traffic (many IPs or accounts) can make the app send
 * to Gemini: Google applies its rate limits per project, so one abuser could otherwise exhaust
 * the provider for everyone.
 *
 * - `counting`: `countTokens` calls. Reserved before counting (`chatAdmission.ts`, Task 3.5.2),
 *   together with a read-only check of the visitor's own quota.
 * - `generation`: generation attempts. Reserved atomically with the visitor quota by
 *   `reserveGeneration()` (`chatQuota.ts`), after the token count and input budget.
 *
 * Same semantics as the visitor quotas: an exact rolling window of `CHAT_QUOTA_POLICY
 * .minuteWindowMs` (60 s) on the Redis clock, a UTC-day count reset at 00:00 UTC, and no refunds.
 *
 * These are conservative application defaults, NOT verified provider quotas (Google publishes
 * per-project limits only in AI Studio). Before launch, check them against the project's actual
 * RPM / TPM / RPD. Google's RPD resets at midnight Pacific, ours at 00:00 UTC, so one Google day
 * overlaps two of ours: a daily value here must be at most half the provider's RPD to stay
 * under it. Worst-case generation cost at the standard Flash-Lite price ($0.30 / 1M input,
 * $2.50 / 1M output incl. thinking): an authenticated attempt is at most 8,000 input + 1,000
 * output tokens ≈ $0.0049, so 100 per day ≈ $0.49 per day.
 */
export const CHAT_GLOBAL_POLICY = {
  counting: { requestsPerMinute: 20, requestsPerDay: 200 },
  generation: { requestsPerMinute: 10, requestsPerDay: 100 },
} as const satisfies Record<'counting' | 'generation', ChatGlobalLimits>;

/**
 * The application-wide daily budget for ESTIMATED generation cost (Task 3.6.3), per environment
 * (the ledger key is under the environment namespace) and per UTC day (Redis clock, reset at
 * 00:00 UTC). Integer nano-USD: 250,000,000 = $0.25.
 *
 * Every generation reservation reserves, atomically with the visitor and global request limits
 * (`reserveGeneration()`), its estimated cost: the provider's preflight input count at the
 * standard input rate plus the tier's full output cap (thinking included) at the output rate
 * (`estimateReservedCostNanoUsd`). A reservation that would take the day's total above the
 * budget is refused (503 `capacity_exhausted`). Never refunded or reconciled with reported usage.
 *
 * This is an internal limit on ESTIMATED cost, not a provider billing cap: Google bills by how a
 * request ends and the app never sees the actual charge (ARCHITECTURE.md, "Cost and billing").
 * `countTokens` calls are outside it (bounded by `CHAT_GLOBAL_POLICY.counting`). Count admission
 * (Task 3.6.3b, ADR-21) reads the same ledger and refuses earlier, without counting, when not even
 * the tier's smallest reservation still fits; it reserves nothing.
 *
 * At this budget: at most 51 maximum-size authenticated generations (4,900,000 each) or 102
 * maximum-size anonymous ones (2,450,000 each) per day, so with `generation.requestsPerDay`
 * = 100 the budget binds first for large authenticated requests. One authenticated visitor's
 * full daily quota (30 × 4,900,000) reserves at most 59 % of it. A changed budget applies from
 * the next reservation (the ledger records money spent, not money left). Changing PRICES or token
 * caps mid-day is different: they also set the ledger's plausibility bounds, so today's existing
 * ledger CAN fall outside the new bounds and fail the rest of the day closed (whether it does
 * depends on what was reserved so far) — deploy those at the start of a UTC day (ARCHITECTURE.md,
 * spending rollout).
 */
export const CHAT_SPEND_POLICY = {
  dailyBudgetNanoUsd: 250_000_000,
} as const satisfies { dailyBudgetNanoUsd: number };
