import type { ModelMessage } from 'ai';
import type { CountChatTokensOptions, TokenCountResult } from '@/library/ai/tokenCount';

/**
 * Test-only stand-in for `countChatTokens` (SIMULATED counting: never calls Gemini). Install it
 * in a suite that runs `/api/chat` with
 *
 *   vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
 *     ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
 *     countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
 *   }));
 *
 * and call `resetFakeTokenCount()` in `beforeEach`. By default every request counts as
 * `DEFAULT_FAKE_INPUT_TOKENS` (within both tier budgets); `fakeTokenCount.handler` overrides it.
 */

export const DEFAULT_FAKE_INPUT_TOKENS = 100;

export type FakeTokenCountCall = { messages: readonly ModelMessage[]; signal?: AbortSignal };

type FakeTokenCountState = {
  calls: FakeTokenCountCall[];
  handler?: (call: FakeTokenCountCall) => TokenCountResult | Promise<TokenCountResult>;
};

// On `globalThis`: suites that call `vi.resetModules()` get a fresh copy of this module in the
// route, and both copies must share one state with the test.
const STATE = Symbol.for('test.fakeTokenCount');
const holder = globalThis as typeof globalThis & { [STATE]?: FakeTokenCountState };
export const fakeTokenCount: FakeTokenCountState = (holder[STATE] ??= { calls: [] });

export function resetFakeTokenCount() {
  fakeTokenCount.calls = [];
  fakeTokenCount.handler = undefined;
}

export async function fakeCountChatTokens(
  messages: readonly ModelMessage[],
  options: CountChatTokensOptions = {},
): Promise<TokenCountResult> {
  const call = { messages, signal: options.signal };
  fakeTokenCount.calls.push(call);
  if (fakeTokenCount.handler) return fakeTokenCount.handler(call);
  return { outcome: 'counted', inputTokens: DEFAULT_FAKE_INPUT_TOKENS, durationMs: 0 };
}
