import type { ChatQuotaTier } from '@/library/rateLimit/policy';

/**
 * Server-only token limits per tier (Task 3.4.2), enforced by `/api/chat` since Task 3.4.4.
 *
 * The tier must come from server-side identity verification (`verifyIdentity`), never from the
 * request. Token limits are separate from the request-frequency quotas in `CHAT_QUOTA_POLICY`:
 * those count generation attempts, these bound the size of one attempt.
 *
 * - `maxInputTokens`: everything sent as model input — the server's system instructions plus
 *   the complete conversation. It is a **provider preflight limit**: the route measures the
 *   request with Gemini's `countTokens` before generation. Google does not document that count
 *   as equal to billed usage, so it is not a guaranteed billing cap (Sessions 20–21).
 * - `maxOutputTokens`: passed to the model as its output cap; on Gemini it covers reasoning
 *   (thinking) tokens and answer tokens together, and is enforced by the provider.
 *
 * No local estimates or safety margins: input size is the provider-calculated preflight count
 * (`countChatTokens`), and when that count is unavailable the request fails closed.
 */
export type ChatTokenLimits = {
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
};

export const CHAT_TOKEN_POLICY = {
  tiers: {
    anonymous: { maxInputTokens: 4_000, maxOutputTokens: 500 },
    authenticated: { maxInputTokens: 8_000, maxOutputTokens: 1_000 },
  },
} as const satisfies { tiers: Record<ChatQuotaTier, ChatTokenLimits> };
