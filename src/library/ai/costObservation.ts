import type { LanguageModelUsage } from 'ai';
import { MAX_COST_NANO_USD, estimateUsageCostNanoUsd } from '@/library/ai/pricing';

/**
 * Server-only, pure cost OBSERVATION for one generation (Task 3.6.4a). No I/O, logging,
 * environment, clock, randomness or shared state: the same input always gives the same output.
 *
 * It compares the estimated cost the generation RESERVED (input count + the tier's full output
 * cap, ADR-20) with an estimate from the usage the provider REPORTED. Neither is Google's bill:
 * reported usage can include unbilled tokens, cancelled and blocked requests are billed by other
 * rules, and the app never sees the charge (ARCHITECTURE.md, "Cost and billing"). Observability
 * only: nothing here feeds back into spending enforcement.
 *
 * Usage arrives as the AI SDK's `LanguageModelUsage`, normalized by `@ai-sdk/google`
 * (`convertGoogleUsage`, verified in @ai-sdk/google@4.0.125 / ai@7.0.181), which keeps Gemini's
 * raw `usageMetadata` in `usage.raw` and maps it as:
 *
 *   inputTokens      = promptTokenCount + (toolUsePromptTokenCount ?? 0)
 *   cacheReadTokens  = cachedContentTokenCount ?? 0      noCacheTokens = input − cacheRead
 *   outputTokens     = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0)
 *   textTokens       = candidatesTokenCount ?? 0         reasoningTokens = thoughtsTokenCount ?? 0
 *   cacheWriteTokens = undefined (never reported)        totalTokens = input + output (by the SDK)
 *
 * The `?? 0` means a normalized 0 is not evidence that Gemini reported 0, so the required counts
 * are checked in `raw`: only a present `promptTokenCount` and `candidatesTokenCount` make usage
 * complete. Thinking, cache and tool-use counts are optional — Gemini omits them when there are
 * none, and the provider maps absence to 0 — but when supplied they must be valid and agree.
 * For our single-step request the SDK keeps the step's `raw` in the end usage.
 *
 * Gemini's `UsageMetadata` reference (https://ai.google.dev/api/generate-content, now served at
 * aistudio.google.com/api-reference/generate-content; read 2026-12-24) documents
 * `promptTokenCount` as including cached content (`cachedContentTokenCount` is the cached part
 * of the prompt; tool-use prompt tokens are separate) and `totalTokenCount` as "prompt + tool-use
 * prompt + thoughts + response candidates". The consistency checks below follow that.
 */

export type UsageStatus = 'reported' | 'missing' | 'partial' | 'invalid' | 'unpriced';

/** Only these primitive fields, built fresh: never the usage or raw provider object. */
export type CostObservation =
  | {
      usageStatus: 'reported';
      /** The estimate reserved before generation (nano-USD), as given. */
      reservedCostNanoUsd: number;
      /** Estimate from reported usage (nano-USD); not the billed amount. */
      usageCostNanoUsd: number;
      /** usage − reserved, signed and never clamped. Not "savings" and not billing. */
      usageMinusReservedNanoUsd: number;
      exceedsReservation: boolean;
    }
  | { usageStatus: Exclude<UsageStatus, 'reported'>; reservedCostNanoUsd: number }
  /** The reserved value itself was invalid (a defect): no cost of any kind is returned. */
  | { usageStatus: 'invalid' };

/**
 * Classifies the reported usage and, only when it is complete and consistent, estimates its cost
 * with the existing pricing (`estimateUsageCostNanoUsd`). Never throws: usage that cannot be read
 * (a throwing getter or proxy trap) is classified `invalid`. Every read happens inside one small
 * try/catch boundary; route-level failure isolation (Task 3.6.4b) is still required around it.
 *
 * Precedence — the first matching rule decides:
 *  1. `reservedCostNanoUsd` not a safe integer in [1, MAX_COST_NANO_USD] → `{ usageStatus:
 *     'invalid' }` with no reserved field (nothing is fabricated; the reservation validated it,
 *     so this is a defect, and usage is not examined).
 *  2. usage `undefined`/`null` → `missing`; any other non-object → `invalid`.
 *  3. A supplied value that is malformed — a count that is not a non-negative safe integer
 *     (wrong type, negative, fractional, NaN, ±Infinity, unsafe), a usage, details or `raw` value
 *     that is not a plain object (prototype `Object.prototype` or `null`: not a Date, Map, array
 *     or class instance), or a value that cannot be read → `invalid`. `null` in `raw` means omitted (the provider's schema
 *     allows it); in the normalized usage it is malformed. Malformed beats missing: something
 *     was supplied.
 *  4. Nothing supplied at all (no normalized count, no raw count) → `missing`.
 *  5. Supplied values contradict each other → `invalid` (see `contradicts`). Checked before
 *     completeness, so a contradiction is reported even when other counts are absent.
 *  6. Incomplete → `partial`: normalized input or output total absent; `raw` absent; or raw
 *     `promptTokenCount` or `candidatesTokenCount` absent (for every finish reason).
 *  7. Positive cache writes (no price for this model) → `unpriced`.
 *  8. The estimate is unavailable (above MAX_COST_NANO_USD) → `invalid`.
 *  9. Otherwise `reported`.
 */
export function observeGenerationCost(
  reservedCostNanoUsd: number,
  usage: LanguageModelUsage | undefined,
): CostObservation {
  if (!isCost(reservedCostNanoUsd)) return { usageStatus: 'invalid' };
  try {
    return classify(reservedCostNanoUsd, usage);
  } catch {
    // Only reachable for unreadable input (getters, proxies): nothing about it is reported.
    return { usageStatus: 'invalid', reservedCostNanoUsd };
  }
}

/** Rules 2–9 of `observeGenerationCost`, for a valid reserved value. May throw on unreadable usage. */
function classify(
  reservedCostNanoUsd: number,
  usage: LanguageModelUsage | undefined,
): CostObservation {
  const other = (usageStatus: Exclude<UsageStatus, 'reported'>): CostObservation => ({
    usageStatus,
    reservedCostNanoUsd,
  });

  if (usage === undefined || usage === null) return other('missing');
  if (!isPlainObject(usage)) return other('invalid');

  const counts = readCounts(usage);
  if (counts === 'malformed') return other('invalid');
  const { n, raw } = counts;

  const anyNormalized = Object.values(n).some((value) => value !== undefined);
  const anyRaw = raw !== undefined && Object.values(raw).some((value) => value !== undefined);
  if (!anyNormalized && !anyRaw) return other('missing');

  if (contradicts(n, raw)) return other('invalid');

  if (
    n.input === undefined ||
    n.output === undefined ||
    raw === undefined ||
    raw.prompt === undefined ||
    raw.candidates === undefined
  ) {
    return other('partial');
  }

  if (n.cacheWrite !== undefined && n.cacheWrite > 0) return other('unpriced');

  const usageCostNanoUsd = estimateUsageCostNanoUsd(usage);
  if (usageCostNanoUsd === undefined) return other('invalid');

  return {
    usageStatus: 'reported',
    reservedCostNanoUsd,
    usageCostNanoUsd,
    // Both ≤ 10^13, so the difference is exact.
    usageMinusReservedNanoUsd: usageCostNanoUsd - reservedCostNanoUsd,
    exceedsReservation: usageCostNanoUsd > reservedCostNanoUsd,
  };
}

type Count = number | undefined;
type NormalizedCounts = {
  input: Count;
  noCache: Count;
  cacheRead: Count;
  cacheWrite: Count;
  output: Count;
  text: Count;
  reasoning: Count;
  total: Count;
};
type RawCounts = {
  prompt: Count;
  candidates: Count;
  thoughts: Count;
  cached: Count;
  toolUsePrompt: Count;
  total: Count;
};

/** Reads every count this module uses, or 'malformed' if a supplied one is not valid. */
function readCounts(
  usage: object,
): { n: NormalizedCounts; raw: RawCounts | undefined } | 'malformed' {
  const u = usage as Record<string, unknown>;
  const inputDetails = u.inputTokenDetails;
  const outputDetails = u.outputTokenDetails;
  if (inputDetails !== undefined && !isPlainObject(inputDetails)) return 'malformed';
  if (outputDetails !== undefined && !isPlainObject(outputDetails)) return 'malformed';
  const inD = (inputDetails ?? {}) as Record<string, unknown>;
  const outD = (outputDetails ?? {}) as Record<string, unknown>;

  const normalized = [
    u.inputTokens,
    inD.noCacheTokens,
    inD.cacheReadTokens,
    inD.cacheWriteTokens,
    u.outputTokens,
    outD.textTokens,
    outD.reasoningTokens,
    u.totalTokens,
  ];
  if (!normalized.every((value) => value === undefined || isCount(value))) return 'malformed';
  const [input, noCache, cacheRead, cacheWrite, output, text, reasoning, total] =
    normalized as Count[];
  const n = { input, noCache, cacheRead, cacheWrite, output, text, reasoning, total };

  if (u.raw === undefined || u.raw === null) return { n, raw: undefined };
  if (!isPlainObject(u.raw)) return 'malformed';
  const r = u.raw as Record<string, unknown>;
  const rawValues = [
    r.promptTokenCount,
    r.candidatesTokenCount,
    r.thoughtsTokenCount,
    r.cachedContentTokenCount,
    r.toolUsePromptTokenCount,
    r.totalTokenCount,
  ].map((value) => (value === null ? undefined : value));
  if (!rawValues.every((value) => value === undefined || isCount(value))) return 'malformed';
  const [prompt, candidates, thoughts, cached, toolUsePrompt, rawTotal] = rawValues as Count[];
  return { n, raw: { prompt, candidates, thoughts, cached, toolUsePrompt, total: rawTotal } };
}

/**
 * True if supplied values cannot all be right. Each check runs only when its values are present
 * (an omitted optional value is not a contradiction; an absent count is never taken as 0 except
 * where the provider mapping itself does so). Normalized usage on its own:
 *  - each component ≤ its total, on its own: noCache, cacheRead ≤ input; text, reasoning ≤
 *    output;
 *  - exact sums when both components are present: noCache + cacheRead = input, text +
 *    reasoning = output;
 *  - total ≥ the known totals (input, output), and = input + output when both are present.
 * Against `raw`, per the provider mapping above (optional raw counts count as 0, as it does):
 *  - cached ≤ prompt (cached content is part of the prompt; tool-use tokens are separate);
 *  - input = prompt + toolUse; noCache = prompt + toolUse − cached; cacheRead = cached; text =
 *    candidates; reasoning = thoughts; output = candidates + thoughts — each when the raw side
 *    it needs is present;
 *  - a raw count present but the normalized value it maps to absent (the provider always fills
 *    it from raw);
 *  - raw `totalTokenCount` ≥ the sum of the known parts among prompt, candidates, thoughts and
 *    toolUse (cached never added: it is inside prompt), and = their sum once prompt and
 *    candidates are both known.
 */
function contradicts(n: NormalizedCounts, raw: RawCounts | undefined): boolean {
  const differs = (a: Count, b: number) => a !== undefined && a !== b;
  const exceeds = (part: Count, whole: number) => part !== undefined && part > whole;
  if (n.input !== undefined) {
    if (exceeds(n.noCache, n.input) || exceeds(n.cacheRead, n.input)) return true;
    if (n.noCache !== undefined && n.cacheRead !== undefined && n.noCache + n.cacheRead !== n.input)
      return true;
  }
  if (n.output !== undefined) {
    if (exceeds(n.text, n.output) || exceeds(n.reasoning, n.output)) return true;
    if (n.text !== undefined && n.reasoning !== undefined && n.text + n.reasoning !== n.output)
      return true;
  }
  if (n.total !== undefined) {
    if (n.total < (n.input ?? 0) + (n.output ?? 0)) return true;
    if (n.input !== undefined && n.output !== undefined && n.total !== n.input + n.output)
      return true;
  }

  if (raw === undefined) return false;
  const toolUse = raw.toolUsePrompt ?? 0;
  const thoughts = raw.thoughts ?? 0;
  const cached = raw.cached ?? 0;

  if (raw.prompt !== undefined) {
    if (cached > raw.prompt) return true;
    const rawInput = raw.prompt + toolUse;
    if (n.input === undefined || differs(n.input, rawInput)) return true;
    if (differs(n.noCache, rawInput - cached)) return true;
  }
  if (raw.cached !== undefined && n.cacheRead === undefined) return true;
  if (differs(n.cacheRead, cached)) return true;

  if (raw.candidates !== undefined || raw.thoughts !== undefined) {
    if (n.output === undefined) return true;
  }
  if (raw.thoughts !== undefined && n.reasoning === undefined) return true;
  if (differs(n.reasoning, thoughts)) return true;
  if (raw.candidates !== undefined) {
    if (differs(n.text, raw.candidates)) return true;
    if (differs(n.output, raw.candidates + thoughts)) return true;
  }

  if (raw.total !== undefined) {
    const knownParts = (raw.prompt ?? 0) + (raw.candidates ?? 0) + thoughts + toolUse;
    if (raw.total < knownParts) return true;
    if (raw.prompt !== undefined && raw.candidates !== undefined && raw.total !== knownParts)
      return true;
  }
  return false;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number {
  return isCount(value) && value >= 1 && value <= MAX_COST_NANO_USD;
}

/** A plain data object: prototype `Object.prototype` or `null` (rejects arrays, Date, Map, …). */
function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
