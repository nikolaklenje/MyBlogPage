/**
 * Opt-in live check of the Gemini token-counting client (Task 3.4.3). Sends real Gemini
 * traffic, so it is skipped unless explicitly enabled:
 *
 *   RUN_GEMINI_LIVE_TESTS=1 yarn test:live src/__tests__/live/tokenCount.live.test.ts
 *
 * Bounded: at most 4 `countTokens` calls and 2 generations (16 output tokens, minimal
 * thinking, no retries). Synthetic content only. Prints counts, HTTP statuses and timings —
 * never provider error text, content or the key.
 *
 * Answers the two open questions from Task 3.4.2 (Session 22):
 *  A. Does omitting `generationConfig` (as `buildGeminiCountRequest` does) change the count?
 *  B. Does Gemini accept a turn with `parts: []` — for counting, and for generation?
 * Matching counts here are evidence for this text-only shape, not a billing guarantee.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGoogle } from '@ai-sdk/google';
import { APICallError, generateText, type ModelMessage } from 'ai';
import { buildGeminiCountRequest } from '@/library/ai/geminiRequest';
import { CHAT_MODEL_ID, getGoogleApiKey } from '@/library/ai/model';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import { countChatTokens, type TokenCountResult } from '@/library/ai/tokenCount';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';

const enabled = process.env.RUN_GEMINI_LIVE_TESTS === '1';
const BUDGET = { countTokens: 4, generate: 2 };

const text = (value: string) => ({ type: 'text' as const, text: value });

/** A: representative synthetic multi-turn conversation (mixed scripts, code, multipart). */
const CONVERSATION: ModelMessage[] = [
  {
    role: 'user',
    content: [
      text('What does this TypeScript do? '),
      text('`const x = [1, 2].map((n) => n * 2);`'),
    ],
  },
  { role: 'assistant', content: [text('It doubles each number, so x is [2, 4].')] },
  { role: 'user', content: [text('Објасни укратко на српском. Gracias 🙏 — 谢谢')] },
];

/** B: an earlier assistant reply whose only text is empty → a `model` turn with no parts. */
const EMPTY_TURN: ModelMessage[] = [
  { role: 'user', content: [text('Hello')] },
  { role: 'assistant', content: [text('')] },
  { role: 'user', content: [text('What is 2 + 2?')] },
];

const traffic = { countTokens: 0, generate: 0 };
const timings: Record<string, number> = {};
let realFetch: typeof fetch;

/** Forwards unchanged; counts Gemini calls and refuses to exceed the budget. */
const countingFetch: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const kind = url.includes(':countTokens') ? 'countTokens' : 'generate';
  if (++traffic[kind] > BUDGET[kind]) throw new Error(`live budget exceeded: ${kind}`);
  return realFetch(input, init);
};

/** A reference count of the same body plus the route's generation settings. */
async function referenceCount(maxOutputTokens: number) {
  const { generateContentRequest } = buildGeminiCountRequest(CONVERSATION);
  const startedAt = performance.now();
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${CHAT_MODEL_ID}:countTokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': getGoogleApiKey() },
      body: JSON.stringify({
        generateContentRequest: {
          ...generateContentRequest,
          generationConfig: { maxOutputTokens, thinkingConfig: { thinkingLevel: 'minimal' } },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  timings[`reference count (maxOutputTokens ${maxOutputTokens})`] = Math.round(
    performance.now() - startedAt,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`reference countTokens HTTP ${response.status}`);
  }
  const { totalTokens } = (await response.json()) as { totalTokens?: unknown };
  expect(Number.isSafeInteger(totalTokens)).toBe(true);
  return totalTokens as number;
}

/** One capped generation; returns the raw reported `promptTokenCount` or the HTTP status. */
async function generate(messages: ModelMessage[], label: string) {
  let sentBody: { contents?: unknown } | undefined;
  let promptTokenCount: unknown;
  const google = createGoogle({
    apiKey: getGoogleApiKey(),
    fetch: async (input, init) => {
      sentBody = JSON.parse(String(init?.body));
      const response = await fetch(input, init);
      if (response.ok) {
        const json = (await response.clone().json()) as { usageMetadata?: Record<string, unknown> };
        promptTokenCount = json.usageMetadata?.promptTokenCount;
      }
      return response;
    },
  });
  const startedAt = performance.now();
  try {
    await generateText({
      model: google(CHAT_MODEL_ID),
      instructions: CHAT_INSTRUCTIONS,
      messages,
      reasoning: 'minimal',
      maxOutputTokens: 16,
      maxRetries: 0,
      timeout: { totalMs: 30_000 },
    });
    return { accepted: true as const, promptTokenCount, sentBody };
  } catch (error) {
    // Status only: the provider's message and body are never printed.
    const status = APICallError.isInstance(error) ? error.statusCode : undefined;
    return { accepted: false as const, status, errorName: (error as Error).name, sentBody };
  } finally {
    timings[label] = Math.round(performance.now() - startedAt);
  }
}

/** Transient infrastructure trouble is reported as such, not as an implementation defect. */
function requireCounted(result: TokenCountResult, label: string): number {
  if (result.outcome === 'counted') return result.inputTokens;
  const detail =
    result.outcome === 'unavailable'
      ? `${result.errorKind}${result.httpStatus ? ` ${result.httpStatus}` : ''}`
      : 'aborted';
  const transient = ['timeout', 'network', 'rate-limited'].includes(detail.split(' ')[0]);
  throw new Error(
    `${label}: ${transient ? 'TRANSIENT provider/infrastructure failure' : 'count failed'} (${detail})`,
  );
}

describe.skipIf(!enabled)('Gemini countTokens client (live, opt-in)', () => {
  beforeAll(() => {
    realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', countingFetch);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    console.log('[live] Gemini requests', traffic, '| timings (ms)', timings);
  });

  it('A: omitting generationConfig does not change the count, which equals reported usage', async () => {
    const production = await countChatTokens(CONVERSATION);
    timings['production countChatTokens'] = production.durationMs;
    const counted = requireCounted(production, 'production count');

    const withAnonymousSettings = await referenceCount(
      CHAT_TOKEN_POLICY.tiers.anonymous.maxOutputTokens,
    );
    const withAuthenticatedSettings = await referenceCount(
      CHAT_TOKEN_POLICY.tiers.authenticated.maxOutputTokens,
    );
    const generation = await generate(CONVERSATION, 'generation A (16 tokens)');

    console.log('[live] A counts', {
      production: counted,
      withGenerationConfig500: withAnonymousSettings,
      withGenerationConfig1000: withAuthenticatedSettings,
      reportedPromptTokens: generation.accepted
        ? generation.promptTokenCount
        : `HTTP ${generation.status}`,
    });
    expect(withAnonymousSettings).toBe(counted);
    expect(withAuthenticatedSettings).toBe(counted);
    expect(generation.accepted, 'generation A must succeed').toBe(true);
    expect(generation.promptTokenCount).toBe(counted);
  });

  it('B: a turn with parts: [] is treated the same by countTokens and by generation', async () => {
    expect(buildGeminiCountRequest(EMPTY_TURN).generateContentRequest.contents[1]).toEqual({
      role: 'model',
      parts: [],
    });

    const counting = await countChatTokens(EMPTY_TURN);
    timings['empty-turn countChatTokens'] = counting.durationMs;
    const generation = await generate(EMPTY_TURN, 'generation B (16 tokens)');

    // The generation really sent the empty turn (same transformation as the builder).
    expect((generation.sentBody?.contents as unknown[])[1]).toEqual({ role: 'model', parts: [] });

    const countAccepted = counting.outcome === 'counted';
    console.log('[live] B empty turn', {
      countTokens: countAccepted
        ? `accepted (${counting.inputTokens} tokens)`
        : counting.outcome === 'unavailable'
          ? `rejected (${counting.errorKind} ${counting.httpStatus ?? ''})`
          : 'aborted',
      generation: generation.accepted
        ? `accepted (prompt ${String(generation.promptTokenCount)})`
        : `rejected (${generation.errorName} ${generation.status ?? ''})`,
    });
    if (counting.outcome === 'unavailable') {
      expect(['provider-error'], 'only a provider rejection is a meaningful answer').toContain(
        counting.errorKind,
      );
    }
    // The property the route needs: counting and generation agree.
    expect(countAccepted).toBe(generation.accepted);
    if (countAccepted && generation.accepted) {
      expect(generation.promptTokenCount).toBe(counting.inputTokens);
    }
  });
});
