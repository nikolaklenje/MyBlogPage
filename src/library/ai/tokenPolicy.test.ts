import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '@/library/ai/model';
import { CHAT_TOKEN_POLICY, type ChatTokenLimits } from '@/library/ai/tokenPolicy';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';

describe('CHAT_TOKEN_POLICY', () => {
  it('has the approved limits for exactly the two quota tiers', () => {
    expect(CHAT_TOKEN_POLICY).toEqual({
      tiers: {
        anonymous: { maxInputTokens: 4_000, maxOutputTokens: 500 },
        authenticated: { maxInputTokens: 8_000, maxOutputTokens: 1_000 },
      },
    });
  });

  it('matches the current default output cap for anonymous visitors (no behaviour change)', () => {
    expect(CHAT_TOKEN_POLICY.tiers.anonymous.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  it('uses positive safe integers everywhere', () => {
    for (const limits of Object.values(CHAT_TOKEN_POLICY.tiers)) {
      for (const value of Object.values(limits)) {
        expect(Number.isSafeInteger(value) && value > 0).toBe(true);
      }
    }
  });

  it('requires every tier at compile time (checked by tsc)', () => {
    // @ts-expect-error — a policy without the authenticated tier must not type-check
    const missing: Record<ChatQuotaTier, ChatTokenLimits> = {
      anonymous: { maxInputTokens: 1, maxOutputTokens: 1 },
    };
    expect(missing).toBeDefined();
  });
});
