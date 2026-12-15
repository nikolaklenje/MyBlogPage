/**
 * Opt-in live check of the Gemini token-counting client (Task 3.4.3). Sends real Gemini
 * traffic, so it is skipped unless explicitly enabled:
 *
 *   RUN_GEMINI_LIVE_TESTS=1 yarn test:live src/__tests__/live/tokenCount.live.test.ts
 *
 * Bounded: at most 4 `countTokens` calls and 2 generations (16 output tokens, minimal
 * thinking, no retries), enforced by `createGeminiLiveFetch`, which also allows only POSTs to
 * the pinned model's endpoints on the Gemini host and never follows redirects. Synthetic
 * content only. Prints counts, HTTP statuses and timings — never provider error text, content
 * or the key. Every call must succeed: a provider, auth or network failure fails the test
 * with a sanitized diagnosis and is never read as an answer.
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
import { createGeminiLiveFetch } from '@/__tests__/helpers/geminiLiveFetch';

const enabled = process.env.RUN_GEMINI_LIVE_TESTS === '1';
const BUDGET = { countTokens: 4, generate: 2, stream: 0 };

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

const timings: Record<string, number> = {};
let live: ReturnType<typeof createGeminiLiveFetch> | undefined;

/** A fixed diagnosis for an HTTP status: never the provider's text. */
function diagnose(status: number | undefined): string {
  if (status === undefined) return 'no HTTP response (network, timeout or refused request)';
  if (status === 401 || status === 403)
    return `authentication/authorization failure (HTTP ${status})`;
  if (status === 429) return 'TRANSIENT: rate limited (HTTP 429)';
  if (status >= 500) return `TRANSIENT: provider infrastructure failure (HTTP ${status})`;
  if (status === 400) return 'request rejected (HTTP 400: e.g. invalid key or invalid request)';
  return `unexpected HTTP ${status}`;
}

/** Only known error names are printed; anything else is reported as a plain `Error`. */
const SAFE_ERROR_NAMES = new Set([
  'TimeoutError',
  'AbortError',
  'AI_APICallError',
  'AI_RetryError',
  'LiveFetchRefusedError',
]);
const safeErrorName = (error: unknown) =>
  error instanceof Error && SAFE_ERROR_NAMES.has(error.name) ? error.name : 'Error';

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
    throw new Error(`reference count failed: ${diagnose(response.status)}`);
  }
  const { totalTokens } = (await response.json()) as { totalTokens?: unknown };
  if (typeof totalTokens !== 'number' || !Number.isSafeInteger(totalTokens) || totalTokens <= 0) {
    throw new Error('reference count failed: invalid totalTokens');
  }
  return totalTokens;
}

/**
 * One capped generation. Returns the request body actually sent and the raw reported
 * `promptTokenCount`; any failure throws a sanitized diagnosis.
 */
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
  } catch (error) {
    // Status and an allowlisted name only: the provider's message and body are never printed.
    const status = APICallError.isInstance(error) ? error.statusCode : undefined;
    throw new Error(`${label} failed: ${diagnose(status)} [${safeErrorName(error)}]`);
  } finally {
    timings[label] = Math.round(performance.now() - startedAt);
  }
  if (typeof promptTokenCount !== 'number' || !Number.isSafeInteger(promptTokenCount)) {
    throw new Error(`${label} failed: no valid usageMetadata.promptTokenCount`);
  }
  return { promptTokenCount, sentBody };
}

/** The client's result must be a count; anything else fails with its fixed kind and status. */
function requireCounted(result: TokenCountResult, label: string): number {
  if (result.outcome === 'counted') return result.inputTokens;
  if (result.outcome === 'aborted') throw new Error(`${label} failed: aborted`);
  const detail =
    result.errorKind === 'rate-limited' || result.errorKind === 'provider-error'
      ? diagnose(result.httpStatus)
      : result.errorKind === 'timeout' || result.errorKind === 'network'
        ? `TRANSIENT: ${result.errorKind}`
        : result.errorKind;
  throw new Error(`${label} failed: ${detail}`);
}

describe.skipIf(!enabled)('Gemini countTokens client (live, opt-in)', () => {
  beforeAll(() => {
    live = createGeminiLiveFetch(BUDGET, globalThis.fetch);
    vi.stubGlobal('fetch', live.fetch);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    console.log('[live] Gemini requests', live?.traffic, '| timings (ms)', timings);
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
      reportedPromptTokens: generation.promptTokenCount,
    });
    expect(withAnonymousSettings).toBe(counted);
    expect(withAuthenticatedSettings).toBe(counted);
    expect(generation.promptTokenCount).toBe(counted);
  });

  it('B: Gemini counts and generates a turn with parts: [], with matching input tokens', async () => {
    expect(buildGeminiCountRequest(EMPTY_TURN).generateContentRequest.contents[1]).toEqual({
      role: 'model',
      parts: [],
    });

    // Both must succeed: an unrelated failure (auth, rate limit, outage) fails the test with
    // its diagnosis; it is never evidence about empty turns.
    const counting = await countChatTokens(EMPTY_TURN);
    timings['empty-turn countChatTokens'] = counting.durationMs;
    const counted = requireCounted(counting, 'empty-turn count');
    const generation = await generate(EMPTY_TURN, 'generation B (16 tokens)');

    // The generation really sent the empty turn (same transformation as the builder).
    expect((generation.sentBody?.contents as unknown[])[1]).toEqual({ role: 'model', parts: [] });
    console.log('[live] B empty turn', {
      countTokens: counted,
      reportedPromptTokens: generation.promptTokenCount,
    });
    expect(generation.promptTokenCount).toBe(counted);
  });
});
