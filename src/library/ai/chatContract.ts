/**
 * The contract between `/api/chat` and its browser client: request limits and the
 * client-visible error texts the server may send.
 *
 * BROWSER-SAFE: no server imports, secrets, or heavy dependencies. Both the API route and
 * the chat UI import this module, so it must stay that way.
 */

/**
 * Request-size limits: infrastructure safeguards that bound payload and work per request.
 * They are NOT token bounds. Characters per token varies widely: 24k characters measured from
 * about 4.4k tokens (English) to 18.5k tokens (random ASCII). Token limits are separate
 * (`tokenPolicy.ts`, measured with Gemini's `countTokens`; see Sessions 20–22 in
 * docs/ai-chat/archive/phase-3.md). The 64 KB body limit in `/api/chat` stays the outer cap.
 */
export const CHAT_LIMITS = {
  maxMessages: 40,
  maxUserMessageChars: 4_000,
  maxAssistantMessageChars: 8_000,
  maxTotalChars: 24_000,
  maxPartsPerMessage: 20,
  maxIdLength: 128,
} as const;

/** Sent in an `error` chunk when the stream fails after headers are sent. */
export const CHAT_STREAM_ERROR_MESSAGE = 'The assistant could not complete the response.';

/** Sent in an `error` chunk (instead of the SDK's `abort` chunk) when a timeout fires. */
export const CHAT_TIMEOUT_MESSAGE = 'The assistant took too long to respond.';

/**
 * Machine-readable reason for a 429 ONLY (present on every 429, absent otherwise). The
 * browser's rate-limit parser allowlists exactly these; other codes (e.g. the 413 below) are
 * deliberately not part of this list.
 * - `rate_limited`: too many requests in a short window — the outer per-IP limiter or the
 *   visitor's per-minute tier limit.
 * - `daily_quota_exceeded`: the visitor's daily message quota is used up (resets 00:00 UTC).
 * The browser must treat the body as untrusted and accept only these values.
 */
export const CHAT_ERROR_CODES = ['rate_limited', 'daily_quota_exceeded'] as const;
export type ChatErrorCode = (typeof CHAT_ERROR_CODES)[number];

/**
 * JSON body of every non-streaming error response. On 429, `code` and `retryAfterSeconds`
 * are always present; `retryAfterSeconds` mirrors the `Retry-After` header (which the AI
 * SDK's chat transport does not expose). Its precision depends on which limit rejected:
 * - Per-IP limiter (`rate_limited`): an ESTIMATE — the end of the limiter's current fixed
 *   window. Its sliding-window weighting can still reject a request sent at that time.
 * - Per-visitor quota (`rate_limited` or `daily_quota_exceeded`): exact on the Redis clock —
 *   when the blocking entry leaves the rolling minute (the oldest admitted request, unless
 *   the log holds more entries than the limit, e.g. after a lowered limit), or 00:00 UTC. A
 *   retry at that time can still be rejected by the other limit or lose to a concurrent
 *   request.
 */
export type ChatErrorResponse =
  | { error: string; code?: ChatErrorCode; retryAfterSeconds?: number }
  | InputBudgetExceededResponse
  | CapacityExhaustedResponse;

/**
 * 413 body when the provider-calculated preflight input count (server instructions + whole
 * conversation) exceeds the visitor's tier budget. `maxInputTokens` is that server-selected
 * budget; the actual count is never returned. No Retry-After: waiting doesn't help, a shorter
 * message or a cleared chat does. The browser treats any 413 as "too long" (message restored
 * to the composer, no Retry) and needs no field from this body.
 */
export const INPUT_BUDGET_EXCEEDED_CODE = 'input_budget_exceeded' as const;
export type InputBudgetExceededResponse = {
  error: 'Conversation too long';
  code: typeof INPUT_BUDGET_EXCEEDED_CODE;
  maxInputTokens: number;
};

/**
 * 503 body when application-wide capacity is used up (shared by every visitor; not the
 * visitor's own quota). Deliberately NOT a `ChatErrorCode`: it is not a 429, and the browser's
 * 429 allowlist stays limited to the visitor's own limits. Every capacity rejection has this
 * one schema and message whichever global limit (token counting or generation, minute or
 * day) ran out, and never a counter or limit; two bodies are identical when their
 * `retryAfterSeconds` match. Only the retry timing differs by window, so a client could infer
 * at most minute vs day from its size. `retryAfterSeconds` mirrors the `Retry-After` header:
 * exact on the Redis clock — when the blocking entry leaves the rolling minute, or 00:00 UTC
 * — but other visitors may take that slot first.
 */
export const CAPACITY_EXHAUSTED_CODE = 'capacity_exhausted' as const;
export const CAPACITY_EXHAUSTED_MESSAGE = 'The assistant is temporarily unavailable';
export type CapacityExhaustedResponse = {
  error: typeof CAPACITY_EXHAUSTED_MESSAGE;
  code: typeof CAPACITY_EXHAUSTED_CODE;
  retryAfterSeconds: number;
};
