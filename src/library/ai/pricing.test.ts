import { describe, expect, it } from 'vitest';
import type { LanguageModelUsage } from 'ai';
import { CHAT_MODEL_ID } from '@/library/ai/model';
import {
  CHAT_MODEL_PRICING,
  MAX_COST_NANO_USD,
  estimateReservedCostNanoUsd,
  estimateUsageCostNanoUsd,
  maxReservedCostNanoUsd,
} from '@/library/ai/pricing';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';

// Expected values are worked out by hand from the per-token prices (input 300, cached input
// 30, output 2,500 nano-USD), not computed with the module under test.

/** A usage object of the installed AI SDK shape; details default to "not reported". */
function usage(fields: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}): LanguageModelUsage {
  const { input, output, cacheRead, cacheWrite, reasoning } = fields;
  return {
    inputTokens: input,
    inputTokenDetails: {
      noCacheTokens: input !== undefined && cacheRead !== undefined ? input - cacheRead : undefined,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    },
    outputTokens: output,
    outputTokenDetails: {
      textTokens: output !== undefined && reasoning !== undefined ? output - reasoning : undefined,
      reasoningTokens: reasoning,
    },
    totalTokens: input !== undefined && output !== undefined ? input + output : undefined,
  };
}

const INVALID_COUNTS = [
  -1,
  0.5,
  1.000001,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
];

describe('CHAT_MODEL_PRICING', () => {
  it('has the verified standard prices in nano-USD per token, for the pinned model', () => {
    expect(CHAT_MODEL_PRICING).toEqual({
      model: 'gemini-3.5-flash-lite',
      verifiedOn: '2026-12-23',
      source: 'https://aistudio.google.com/docs/pricing',
      inputNanoUsdPerToken: 300, // $0.30 / 1M
      cachedInputNanoUsdPerToken: 30, // $0.03 / 1M
      outputNanoUsdPerToken: 2_500, // $2.50 / 1M, thinking included
    });
    expect(CHAT_MODEL_PRICING.model).toBe(CHAT_MODEL_ID);
  });

  it('rejects pricing for any other model at compile time (checked by tsc)', () => {
    const other = {
      ...CHAT_MODEL_PRICING,
      // @ts-expect-error — prices must name exactly the pinned CHAT_MODEL_ID
      model: 'gemini-9-pro',
    } as const satisfies { model: typeof CHAT_MODEL_ID };
    expect(other.model).not.toBe(CHAT_MODEL_ID);
  });

  it('uses integer prices and an exact ceiling below 10^14 and MAX_SAFE_INTEGER', () => {
    for (const price of [
      CHAT_MODEL_PRICING.inputNanoUsdPerToken,
      CHAT_MODEL_PRICING.cachedInputNanoUsdPerToken,
      CHAT_MODEL_PRICING.outputNanoUsdPerToken,
    ]) {
      expect(Number.isSafeInteger(price) && price > 0).toBe(true);
    }
    expect(MAX_COST_NANO_USD).toBe(10_000_000_000_000);
    expect(MAX_COST_NANO_USD).toBeLessThan(1e14);
    expect(MAX_COST_NANO_USD).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });
});

describe('estimateReservedCostNanoUsd', () => {
  it.each([
    [1_000, 500, 1_550_000],
    [1_000, 1_000, 2_800_000],
    [2_000, 1_000, 3_100_000],
    [1, 1, 2_800],
  ])('%i input + %i max output = %i nano-USD', (input, output, expected) => {
    expect(estimateReservedCostNanoUsd(input, output)).toBe(expected);
  });

  it('always uses the standard input rate (no cache discount is assumed)', () => {
    expect(estimateReservedCostNanoUsd(1_000, 1)).toBe(300_000 + 2_500);
  });

  it('rejects zero counts: a preflight count and an output cap are positive', () => {
    expect(estimateReservedCostNanoUsd(0, 500)).toBeUndefined();
    expect(estimateReservedCostNanoUsd(1_000, 0)).toBeUndefined();
  });

  it.each(INVALID_COUNTS)('rejects the invalid count %s in either position', (value) => {
    expect(estimateReservedCostNanoUsd(value, 500)).toBeUndefined();
    expect(estimateReservedCostNanoUsd(1_000, value)).toBeUndefined();
  });

  it('rejects non-number values that bypass the type system', () => {
    expect(estimateReservedCostNanoUsd('1000' as unknown as number, 500)).toBeUndefined();
    expect(estimateReservedCostNanoUsd(1_000, null as unknown as number)).toBeUndefined();
  });

  it('accepts exactly the ceiling and rejects one input token above it', () => {
    // 25 × 300 = 7,500 and 3,999,999,997 × 2,500 = 9,999,999,992,500: exactly 10^13.
    expect(estimateReservedCostNanoUsd(25, 3_999_999_997)).toBe(MAX_COST_NANO_USD);
    expect(estimateReservedCostNanoUsd(26, 3_999_999_997)).toBeUndefined();
  });

  it('rejects a single term above the ceiling before multiplying (no overflow)', () => {
    // 4,000,000,001 × 2,500 alone exceeds 10^13.
    expect(estimateReservedCostNanoUsd(1, 4_000_000_001)).toBeUndefined();
    // 33,333,333,334 × 300 alone exceeds 10^13.
    expect(estimateReservedCostNanoUsd(33_333_333_334, 1)).toBeUndefined();
    // Safe integers whose product would not be.
    expect(estimateReservedCostNanoUsd(Number.MAX_SAFE_INTEGER, 1)).toBeUndefined();
    expect(estimateReservedCostNanoUsd(1, Number.MAX_SAFE_INTEGER)).toBeUndefined();
  });

  it('rejects a sum above the ceiling when each term is within it', () => {
    // 33,333,333,333 × 300 = 9,999,999,999,900; + 2,500 exceeds 10^13.
    expect(estimateReservedCostNanoUsd(33_333_333_333, 1)).toBeUndefined();
  });
});

describe('maxReservedCostNanoUsd', () => {
  it('anonymous: 4,000 input + 500 output = 2,450,000 nano-USD ($0.00245)', () => {
    expect(maxReservedCostNanoUsd(CHAT_TOKEN_POLICY.tiers.anonymous)).toBe(2_450_000);
  });

  it('authenticated: 8,000 input + 1,000 output = 4,900,000 nano-USD ($0.0049)', () => {
    expect(maxReservedCostNanoUsd(CHAT_TOKEN_POLICY.tiers.authenticated)).toBe(4_900_000);
  });

  it('equals the reservation for the same counts', () => {
    expect(maxReservedCostNanoUsd({ maxInputTokens: 2_000, maxOutputTokens: 1_000 })).toBe(
      3_100_000,
    );
  });

  it('rejects invalid limits', () => {
    expect(maxReservedCostNanoUsd({ maxInputTokens: 0, maxOutputTokens: 500 })).toBeUndefined();
    expect(maxReservedCostNanoUsd({ maxInputTokens: 4_000, maxOutputTokens: 0.5 })).toBeUndefined();
  });
});

describe('estimateUsageCostNanoUsd', () => {
  it('1,000 input + 200 output = 800,000 nano-USD', () => {
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: 0 }))).toBe(
      800_000,
    );
  });

  it('prices cached input once, at the cached rate: 1,000 input (400 cached) + 200 output', () => {
    // 600 × 300 + 400 × 30 + 200 × 2,500 = 180,000 + 12,000 + 500,000
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: 400 }))).toBe(
      692_000,
    );
  });

  it('all input cached', () => {
    // 1,000 × 30 + 200 × 2,500
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: 1_000 }))).toBe(
      530_000,
    );
  });

  it('missing cache-read metadata: all input at the standard rate', () => {
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200 }))).toBe(800_000);
  });

  it('a missing inputTokenDetails object is treated like missing cache metadata', () => {
    const { inputTokenDetails: _omitted, ...rest } = usage({ input: 1_000, output: 200 });
    expect(estimateUsageCostNanoUsd(rest as unknown as LanguageModelUsage)).toBe(800_000);
  });

  it('counts reasoning tokens once: they are already part of outputTokens', () => {
    // 200 output, of which 150 reasoning: 1,000 × 300 + 200 × 2,500 (not 350 × 2,500).
    expect(
      estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: 0, reasoning: 150 })),
    ).toBe(800_000);
  });

  it('missing usage → undefined (never 0)', () => {
    expect(estimateUsageCostNanoUsd(undefined)).toBeUndefined();
    expect(estimateUsageCostNanoUsd(usage({}))).toBeUndefined();
  });

  it('a missing input or output total → undefined', () => {
    expect(estimateUsageCostNanoUsd(usage({ output: 200 }))).toBeUndefined();
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000 }))).toBeUndefined();
    expect(estimateUsageCostNanoUsd(usage({ output: 200, cacheRead: 0 }))).toBeUndefined();
  });

  it('explicitly reported zero usage is 0, distinct from missing usage', () => {
    expect(estimateUsageCostNanoUsd(usage({ input: 0, output: 0, cacheRead: 0 }))).toBe(0);
    expect(estimateUsageCostNanoUsd(usage({ input: 0, output: 0 }))).toBe(0);
  });

  it('rejects cached input greater than total input', () => {
    expect(
      estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: 1_001 })),
    ).toBeUndefined();
  });

  it('rejects nonzero cache-write usage (no price for it); accepts 0 or absent', () => {
    expect(
      estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheWrite: 1 })),
    ).toBeUndefined();
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheWrite: 0 }))).toBe(
      800_000,
    );
  });

  it.each(INVALID_COUNTS)('rejects the invalid count %s in any field', (value) => {
    expect(estimateUsageCostNanoUsd(usage({ input: value, output: 200 }))).toBeUndefined();
    expect(estimateUsageCostNanoUsd(usage({ input: 1_000, output: value }))).toBeUndefined();
    expect(
      estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheRead: value })),
    ).toBeUndefined();
    expect(
      estimateUsageCostNanoUsd(usage({ input: 1_000, output: 200, cacheWrite: value })),
    ).toBeUndefined();
  });

  it('accepts exactly the ceiling and rejects one output token above it', () => {
    // 4,000,000,000 × 2,500 = 10^13.
    expect(estimateUsageCostNanoUsd(usage({ input: 0, output: 4_000_000_000 }))).toBe(
      MAX_COST_NANO_USD,
    );
    expect(estimateUsageCostNanoUsd(usage({ input: 0, output: 4_000_000_001 }))).toBeUndefined();
  });

  it('rejects a sum above the ceiling when each term is within it', () => {
    // 33,333,333,333 × 300 = 9,999,999,999,900; + 1 × 2,500 exceeds 10^13.
    expect(estimateUsageCostNanoUsd(usage({ input: 33_333_333_333, output: 1 }))).toBeUndefined();
  });

  it('rejects counts whose product would not be a safe integer', () => {
    expect(
      estimateUsageCostNanoUsd(usage({ input: Number.MAX_SAFE_INTEGER, output: 0 })),
    ).toBeUndefined();
  });
});

describe('invariant: estimated usage cost never exceeds the reservation', () => {
  // Holds when reported input equals the preflight count, reported output is within the
  // reserved cap, cached input is valid, and prices are unchanged: cached input only lowers
  // the input price, and output is priced at the same rate on both sides.
  for (const [tier, limits] of Object.entries(CHAT_TOKEN_POLICY.tiers)) {
    it(`${tier}: every combination on a fixed grid`, () => {
      const { maxInputTokens, maxOutputTokens } = limits;
      const inputs = [1, 7, 999, Math.floor(maxInputTokens / 2), maxInputTokens];
      const outputs = [0, 1, Math.floor(maxOutputTokens / 2), maxOutputTokens - 1, maxOutputTokens];
      let checked = 0;
      for (const input of inputs) {
        const reserved = estimateReservedCostNanoUsd(input, maxOutputTokens);
        expect(reserved).toBeDefined();
        for (const output of outputs) {
          for (const cacheRead of [0, 1, Math.floor(input / 2), input]) {
            const estimated = estimateUsageCostNanoUsd(usage({ input, output, cacheRead }));
            expect(estimated).toBeDefined();
            expect(estimated!).toBeLessThanOrEqual(reserved!);
            checked += 1;
          }
        }
      }
      expect(checked).toBe(5 * 5 * 4);
    });
  }

  it('the bound is tight: full output, no cache equals the reservation', () => {
    expect(estimateUsageCostNanoUsd(usage({ input: 8_000, output: 1_000, cacheRead: 0 }))).toBe(
      estimateReservedCostNanoUsd(8_000, 1_000),
    );
    expect(estimateReservedCostNanoUsd(8_000, 1_000)).toBe(4_900_000);
  });
});
