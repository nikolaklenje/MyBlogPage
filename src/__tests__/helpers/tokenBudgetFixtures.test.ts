import { describe, expect, it } from 'vitest';
import { CHAT_LIMITS } from '@/library/ai/chatContract';
import { parseChatRequest } from '@/library/ai/validation';
import { syntheticAscii, TOKEN_BUDGET_FIXTURES } from '@/__tests__/helpers/tokenBudgetFixtures';

// Network-free: the live token-budget suite must never spend Gemini calls on a body the route
// would reject with 400 before counting.
const BODY_LIMIT_BYTES = 64 * 1024;

describe('token-budget live fixtures', () => {
  it('generates the same printable ASCII for the same seed, and different text per seed', () => {
    const text = syntheticAscii(2_000, 7);
    expect(syntheticAscii(2_000, 7)).toBe(text);
    expect(syntheticAscii(2_000, 8)).not.toBe(text);
    expect(/^[!-~]+$/.test(text)).toBe(true);
    expect(text).toHaveLength(2_000);
  });

  it.each(Object.entries(TOKEN_BUDGET_FIXTURES))(
    '%s passes request validation and the body limit',
    (_, body) => {
      const parsed = parseChatRequest(body);
      expect(parsed.success).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(body), 'utf8')).toBeLessThan(BODY_LIMIT_BYTES);
      const chars = body.messages.reduce(
        (total, message) => total + message.parts.reduce((n, part) => n + part.text.length, 0),
        0,
      );
      expect(chars).toBeLessThanOrEqual(CHAT_LIMITS.maxTotalChars);
      expect(body.messages.at(-1)?.role).toBe('user');
    },
  );

  it('sizes MEDIUM and LARGE far enough apart for the two budgets', () => {
    const chars = (name: keyof typeof TOKEN_BUDGET_FIXTURES) =>
      TOKEN_BUDGET_FIXTURES[name].messages
        .flatMap((message) => message.parts)
        .reduce((total, part) => total + part.text.length, 0);
    // At the measured ~0.71 tokens/char: MEDIUM ≈ 6k (between 4k and 8k), LARGE ≈ 11.5k (> 8k).
    expect(chars('MEDIUM')).toBeGreaterThan(7_000);
    expect(chars('MEDIUM')).toBeLessThan(10_000);
    expect(chars('LARGE')).toBeGreaterThan(14_000);
  });
});
