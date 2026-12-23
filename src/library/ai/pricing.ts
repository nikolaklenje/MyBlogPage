import type { LanguageModelUsage } from 'ai';
import type { CHAT_MODEL_ID } from '@/library/ai/model';
import type { ChatTokenLimits } from '@/library/ai/tokenPolicy';

/**
 * Server-only, pure cost ESTIMATES for the chat model (Task 3.6.1). No I/O, no logging.
 *
 * Unit: nano-USD (1 nano-USD = $0.000000001), per token, as integers, so every calculation is
 * exact integer arithmetic. $0.30 per 1M tokens = 300 nano-USD per token.
 *
 * These are estimates, not provider billing. Google bills according to how a request ends
 * (errors and blocked prompts are not billed; a stream cancelled after its first chunk may be
 * billed up to the last delivered chunk), reported usage can include unbilled prompt tokens,
 * and the app never sees the actual charge (ARCHITECTURE.md, "Cost and billing").
 *
 * Every function returns `undefined` for invalid or unavailable input — never 0 — so "no
 * estimate" can never be mistaken for "free".
 */

/**
 * Standard (paid tier) text prices for the pinned model, from Google's pricing page, verified
 * 2026-12-23: input $0.30 / 1M (text, image, video, audio), cached input $0.03 / 1M, output
 * $2.50 / 1M "including thinking tokens". No context-length tiers for this model.
 *
 * `model` must equal `CHAT_MODEL_ID` (checked by `satisfies`): changing the pinned model fails
 * type checking here until its prices are reviewed and this entry is updated.
 */
export const CHAT_MODEL_PRICING = {
  model: 'gemini-3.5-flash-lite',
  verifiedOn: '2026-12-23',
  source: 'https://aistudio.google.com/docs/pricing',
  inputNanoUsdPerToken: 300,
  cachedInputNanoUsdPerToken: 30,
  /** Covers reasoning (thinking) tokens: Gemini bills them as output. */
  outputNanoUsdPerToken: 2_500,
} as const satisfies {
  model: typeof CHAT_MODEL_ID;
  verifiedOn: string;
  source: string;
  inputNanoUsdPerToken: number;
  cachedInputNanoUsdPerToken: number;
  outputNanoUsdPerToken: number;
};

/**
 * Largest monetary value any function here returns: 10^13 nano-USD ($10,000). Kept below
 * 10^14 so a value stays exact when Redis Lua later converts it to a string (`%.14g`, 14
 * significant digits), and far below Number.MAX_SAFE_INTEGER.
 */
export const MAX_COST_NANO_USD = 10_000_000_000_000;

/**
 * The reservation for one generation, made before it starts: the provider's preflight input
 * count at the standard input rate (no cache discount assumed) plus the tier's output cap at
 * the output rate. Both counts must be positive safe integers, as the token-count client
 * returns them (`countChatTokens`) and as tier caps are configured. Otherwise `undefined`.
 */
export function estimateReservedCostNanoUsd(
  inputTokens: number,
  maxOutputTokens: number,
): number | undefined {
  if (!isTokenCount(inputTokens) || inputTokens < 1) return undefined;
  if (!isTokenCount(maxOutputTokens) || maxOutputTokens < 1) return undefined;
  return sumCosts(
    costOf(inputTokens, CHAT_MODEL_PRICING.inputNanoUsdPerToken),
    costOf(maxOutputTokens, CHAT_MODEL_PRICING.outputNanoUsdPerToken),
  );
}

/** The largest reservation a tier can make: its full input budget plus its output cap. */
export function maxReservedCostNanoUsd(limits: ChatTokenLimits): number | undefined {
  return estimateReservedCostNanoUsd(limits.maxInputTokens, limits.maxOutputTokens);
}

/**
 * An estimate from provider-REPORTED usage, for observability. Not the billed amount.
 *
 * - `inputTokens` is total input, cached included: uncached = inputTokens − cacheReadTokens,
 *   so cached tokens are priced once, at the cached rate.
 * - `outputTokens` already includes reasoning tokens (the Gemini provider maps it to
 *   candidates + thoughts); `reasoningTokens` is a breakdown and is never added.
 * - Missing usage, or a missing input or output total → `undefined`. Reported zeros are a
 *   valid usage of 0 tokens.
 * - Missing `cacheReadTokens` with a known total → all input at the standard rate (the
 *   higher rate, so the estimate can only be too high).
 * - `cacheWriteTokens` > 0 → `undefined`: there is no cache-write price for this model and
 *   the Gemini provider never reports writes (it leaves the field undefined), so an estimate
 *   would silently omit an unknown charge. Absent or 0 is accepted.
 * - Negative, fractional, non-finite or unsafe counts, cached > total, or a result above
 *   `MAX_COST_NANO_USD` → `undefined`.
 */
export function estimateUsageCostNanoUsd(
  usage: LanguageModelUsage | undefined,
): number | undefined {
  if (usage === undefined) return undefined;
  const { inputTokens, outputTokens } = usage;
  const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;

  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) return undefined;
  if (!isTokenCount(cacheReadTokens) || cacheReadTokens > inputTokens) return undefined;
  if (cacheWriteTokens !== 0) return undefined;

  return sumCosts(
    costOf(inputTokens - cacheReadTokens, CHAT_MODEL_PRICING.inputNanoUsdPerToken),
    costOf(cacheReadTokens, CHAT_MODEL_PRICING.cachedInputNanoUsdPerToken),
    costOf(outputTokens, CHAT_MODEL_PRICING.outputNanoUsdPerToken),
  );
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * tokens × price, or `undefined` above the ceiling. Checked BEFORE multiplying, so the product
 * is always ≤ MAX_COST_NANO_USD and therefore exact.
 */
function costOf(tokens: number, nanoUsdPerToken: number): number | undefined {
  if (tokens > Math.floor(MAX_COST_NANO_USD / nanoUsdPerToken)) return undefined;
  return tokens * nanoUsdPerToken;
}

/** Each term is ≤ the ceiling, so the sum of a few is exact; the total must be too. */
function sumCosts(...costs: (number | undefined)[]): number | undefined {
  let total = 0;
  for (const cost of costs) {
    if (cost === undefined) return undefined;
    total += cost;
  }
  return total <= MAX_COST_NANO_USD ? total : undefined;
}
