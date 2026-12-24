import { describe, expect, it } from 'vitest';
import { createGoogle } from '@ai-sdk/google';
import { streamText } from 'ai';
import type { LanguageModelUsage } from 'ai';
import { observeGenerationCost } from '@/library/ai/costObservation';
import type { CostObservation } from '@/library/ai/costObservation';
import { CHAT_MODEL_ID } from '@/library/ai/model';
import { MAX_COST_NANO_USD } from '@/library/ai/pricing';

// Expected costs are worked out by hand from the per-token prices (input 300, cached input 30,
// output 2,500 nano-USD), never computed with the pricing module.

// --- Fixtures --------------------------------------------------------------------------------

type RawUsage = Record<string, unknown>;

/**
 * The END usage the installed SDK gives `streamText`'s onEnd for one Gemini stream whose final
 * chunk carries `usageMetadata` (omitted: no usage at all). The real `@ai-sdk/google` provider
 * parses a fake SSE response — a fake `fetch`, nothing is sent — so these fixtures follow the
 * actual conversion (`?? 0` defaults, `raw` passthrough), not our reading of it.
 */
async function geminiEndUsage(
  usageMetadata?: RawUsage,
  finishReason = 'STOP',
): Promise<LanguageModelUsage> {
  const chunk = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason, index: 0 }],
    ...(usageMetadata && { usageMetadata }),
  };
  const google = createGoogle({
    apiKey: 'test-key-not-real',
    fetch: async () =>
      new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  });
  let end: LanguageModelUsage | undefined;
  const result = streamText({
    model: google(CHAT_MODEL_ID),
    prompt: 'fixture',
    maxRetries: 0,
    onError: () => undefined,
    onEnd: ({ usage }) => {
      end = usage;
    },
  });
  await result.consumeStream({ onError: () => undefined });
  if (end === undefined) throw new Error('onEnd did not run');
  return end;
}

/** A hand-built usage in the installed shape, for values the provider would never produce. */
function usage(
  fields: Partial<{
    input: unknown;
    noCache: unknown;
    cacheRead: unknown;
    cacheWrite: unknown;
    output: unknown;
    text: unknown;
    reasoning: unknown;
    total: unknown;
    raw: unknown;
  }>,
): LanguageModelUsage {
  return {
    inputTokens: fields.input,
    inputTokenDetails: {
      noCacheTokens: fields.noCache,
      cacheReadTokens: fields.cacheRead,
      cacheWriteTokens: fields.cacheWrite,
    },
    outputTokens: fields.output,
    outputTokenDetails: { textTokens: fields.text, reasoningTokens: fields.reasoning },
    totalTokens: fields.total,
    ...('raw' in fields && { raw: fields.raw }),
  } as LanguageModelUsage;
}

/** The provider's normalized fields for a raw usage, as `convertGoogleUsage` maps them. */
function mapped(raw: RawUsage, overrides: Parameters<typeof usage>[0] = {}) {
  const n = (key: string) => (typeof raw[key] === 'number' ? (raw[key] as number) : 0);
  const input = n('promptTokenCount') + n('toolUsePromptTokenCount');
  const output = n('candidatesTokenCount') + n('thoughtsTokenCount');
  return usage({
    input,
    noCache: input - n('cachedContentTokenCount'),
    cacheRead: n('cachedContentTokenCount'),
    output,
    text: n('candidatesTokenCount'),
    reasoning: n('thoughtsTokenCount'),
    total: input + output,
    raw,
    ...overrides,
  });
}

const RESERVED = 2_743_600; // authenticated, 812 preflight input tokens: 812×300 + 1,000×2,500
const observe = (u: LanguageModelUsage | undefined, reserved = RESERVED) =>
  observeGenerationCost(reserved, u);
const status = (u: LanguageModelUsage | undefined) => observe(u).usageStatus;

// --- The installed provider's conversion -----------------------------------------------------

describe('fixtures follow the installed @ai-sdk/google conversion', () => {
  it('maps a full usageMetadata as documented and keeps it in `raw`', async () => {
    const raw = {
      promptTokenCount: 1_000,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 150,
      thoughtsTokenCount: 50,
      totalTokenCount: 1_200,
    };
    const u = await geminiEndUsage(raw);
    expect(u).toMatchObject({
      inputTokens: 1_000,
      inputTokenDetails: { noCacheTokens: 600, cacheReadTokens: 400, cacheWriteTokens: undefined },
      outputTokens: 200, // candidates + thoughts: reasoning is INSIDE the output total
      outputTokenDetails: { textTokens: 150, reasoningTokens: 50 },
      totalTokens: 1_200,
    });
    expect(u.raw).toMatchObject(raw);
    expect(u).toEqual(mapped(raw)); // the hand-built twin used below agrees exactly
  });

  it('defaults missing raw counts to 0 — a normalized 0 is not a reported 0', async () => {
    const u = await geminiEndUsage({ promptTokenCount: 812 }); // no candidates count
    expect(u.outputTokens).toBe(0);
    expect(u.outputTokenDetails.textTokens).toBe(0);
    expect(u.raw).not.toHaveProperty('candidatesTokenCount');
  });

  it('no usageMetadata at all → every normalized field undefined, no raw', async () => {
    const u = await geminiEndUsage(undefined);
    expect(u.inputTokens).toBeUndefined();
    expect(u.outputTokens).toBeUndefined();
    expect(u.raw).toBeUndefined();
  });
});

// --- Statuses on real provider output --------------------------------------------------------

describe('statuses for real provider end usage', () => {
  it('Example A: 812 in / 143 out, no cache → 601,100; −2,142,500; not exceeding', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 812,
      candidatesTokenCount: 143,
      totalTokenCount: 955,
    });
    expect(observe(u)).toEqual({
      usageStatus: 'reported',
      reservedCostNanoUsd: 2_743_600,
      usageCostNanoUsd: 601_100, // 812×300 + 143×2,500
      usageMinusReservedNanoUsd: -2_142_500,
      exceedsReservation: false,
    });
  });

  it('Example B: 1,000 in (400 cached) / 200 out incl. reasoning → 692,000', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 1_000,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 150,
      thoughtsTokenCount: 50,
      totalTokenCount: 1_200,
    });
    // 600×300 + 400×30 + 200×2,500 = 180,000 + 12,000 + 500,000. Reasoning is not added again
    // (that would be 817,000) and cached tokens are not also priced at the full rate (812,000).
    expect(observe(u)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 692_000 });
  });

  it('no usageMetadata (e.g. a stream that ended without it) → missing', async () => {
    expect(observe(await geminiEndUsage(undefined))).toEqual({
      usageStatus: 'missing',
      reservedCostNanoUsd: RESERVED,
    });
  });

  it.each(['STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'OTHER'])(
    'candidatesTokenCount absent → partial, never priced as 0 output (finish %s)',
    async (finishReason) => {
      const u = await geminiEndUsage({ promptTokenCount: 812, totalTokenCount: 812 }, finishReason);
      expect(observe(u)).toEqual({ usageStatus: 'partial', reservedCostNanoUsd: RESERVED });
    },
  );

  it('promptTokenCount absent → partial (the provider reports input 0)', async () => {
    const u = await geminiEndUsage({ candidatesTokenCount: 10 });
    expect(u.inputTokens).toBe(0);
    expect(status(u)).toBe('partial');
  });

  it('explicitly reported zeros are valid usage', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    });
    expect(observe(u)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 0 });
  });

  it('optional thinking, cache and tool-use counts may be omitted', async () => {
    const u = await geminiEndUsage({ promptTokenCount: 10, candidatesTokenCount: 4 });
    expect(observe(u)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 13_000 });
  });

  it('tool-use prompt tokens are input (priced at the input rate) and in the total', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 10,
      toolUsePromptTokenCount: 5,
      candidatesTokenCount: 4,
      totalTokenCount: 19,
    });
    expect(observe(u)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 14_500 });
  });

  it('a raw totalTokenCount that disagrees with its parts → invalid', async () => {
    const base = { promptTokenCount: 812, candidatesTokenCount: 143, thoughtsTokenCount: 7 };
    expect(status(await geminiEndUsage({ ...base, totalTokenCount: 962 }))).toBe('reported');
    expect(status(await geminiEndUsage({ ...base, totalTokenCount: 955 }))).toBe('invalid');
    // Cached tokens are part of the prompt: adding them to the total is a contradiction.
    const cached = { ...base, cachedContentTokenCount: 100 };
    expect(status(await geminiEndUsage({ ...cached, totalTokenCount: 962 }))).toBe('reported');
    expect(status(await geminiEndUsage({ ...cached, totalTokenCount: 1_062 }))).toBe('invalid');
  });

  it('cached > prompt → invalid', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 10,
      cachedContentTokenCount: 11,
      candidatesTokenCount: 1,
    });
    expect(status(u)).toBe('invalid');
  });
});

// --- Comparison with the reservation ---------------------------------------------------------

describe('comparison with the reservation (signed, never clamped)', () => {
  const raw = { promptTokenCount: 812, candidatesTokenCount: 143, totalTokenCount: 955 };

  it('exact match: difference 0, not exceeding', () => {
    expect(observe(mapped(raw), 601_100)).toMatchObject({
      usageMinusReservedNanoUsd: 0,
      exceedsReservation: false,
    });
  });

  it('usage above the reservation is reported as is', () => {
    expect(observe(mapped(raw), 601_099)).toEqual({
      usageStatus: 'reported',
      reservedCostNanoUsd: 601_099,
      usageCostNanoUsd: 601_100,
      usageMinusReservedNanoUsd: 1,
      exceedsReservation: true,
    });
    expect(observe(mapped(raw), 1)).toMatchObject({
      usageCostNanoUsd: 601_100,
      usageMinusReservedNanoUsd: 601_099,
      exceedsReservation: true,
    });
  });

  it('exact at the extremes: usage 10^13 against a reservation of 1, and the reverse', () => {
    const max = mapped({ promptTokenCount: 0, candidatesTokenCount: 4_000_000_000 });
    expect(observe(max, 1)).toMatchObject({
      usageCostNanoUsd: MAX_COST_NANO_USD,
      usageMinusReservedNanoUsd: MAX_COST_NANO_USD - 1,
    });
    const zero = mapped({ promptTokenCount: 0, candidatesTokenCount: 0 });
    expect(observe(zero, MAX_COST_NANO_USD)).toMatchObject({
      usageMinusReservedNanoUsd: -MAX_COST_NANO_USD,
      exceedsReservation: false,
    });
  });
});

// --- Monetary ceiling ------------------------------------------------------------------------

describe('monetary ceiling', () => {
  it('an estimate of exactly MAX_COST_NANO_USD is reported; one input token more is invalid', () => {
    const at = mapped({ promptTokenCount: 0, candidatesTokenCount: 4_000_000_000 });
    expect(observe(at)).toMatchObject({ usageCostNanoUsd: MAX_COST_NANO_USD });
    const over = mapped({ promptTokenCount: 1, candidatesTokenCount: 4_000_000_000 });
    expect(observe(over)).toEqual({ usageStatus: 'invalid', reservedCostNanoUsd: RESERVED });
  });

  it.each([
    ['0', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
    ['above the ceiling', MAX_COST_NANO_USD + 1],
    ['a string', '2743600'],
  ])('an invalid reserved value (%s) → { invalid } only, no cost fabricated', (_label, value) => {
    const full = mapped({ promptTokenCount: 812, candidatesTokenCount: 143 });
    expect(observeGenerationCost(value as number, full)).toEqual({ usageStatus: 'invalid' });
    expect(observeGenerationCost(value as number, undefined)).toEqual({ usageStatus: 'invalid' });
  });

  it('reserved bounds 1 and MAX_COST_NANO_USD are valid', () => {
    expect(observeGenerationCost(1, undefined)).toEqual({
      usageStatus: 'missing',
      reservedCostNanoUsd: 1,
    });
    expect(observeGenerationCost(MAX_COST_NANO_USD, undefined)).toMatchObject({
      reservedCostNanoUsd: MAX_COST_NANO_USD,
    });
  });
});

// --- Malformed and inconsistent values -------------------------------------------------------

describe('invalid: malformed values', () => {
  const full = { promptTokenCount: 812, candidatesTokenCount: 143 };
  const bad: [string, unknown][] = [
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
    ['a string', '5'],
    ['a boolean', true],
    ['an object', {}],
  ];

  it.each(bad)('a normalized count that is %s', (_label, value) => {
    for (const field of [
      'input',
      'noCache',
      'cacheRead',
      'cacheWrite',
      'output',
      'text',
      'reasoning',
      'total',
    ]) {
      expect(status(mapped(full, { [field]: value }))).toBe('invalid');
    }
  });

  it.each(bad)('a raw count that is %s', (_label, value) => {
    for (const key of [
      'promptTokenCount',
      'candidatesTokenCount',
      'thoughtsTokenCount',
      'cachedContentTokenCount',
      'toolUsePromptTokenCount',
      'totalTokenCount',
    ]) {
      expect(status(mapped(full, { raw: { ...full, [key]: value } }))).toBe('invalid');
    }
  });

  it('null: omitted in raw (the provider schema allows it), malformed in normalized usage', () => {
    const raw = { ...full, thoughtsTokenCount: null, cachedContentTokenCount: null };
    expect(status(mapped(full, { raw }))).toBe('reported');
    expect(status(mapped({ promptTokenCount: 812, candidatesTokenCount: null }))).toBe('partial');
    expect(status(mapped(full, { input: null }))).toBe('invalid');
  });

  it.each([
    ['raw an array', { raw: [] }],
    ['raw a string', { raw: 'usage' }],
    ['raw a number', { raw: 5 }],
  ])('%s → invalid', (_label, override) => {
    expect(status(mapped(full, override))).toBe('invalid');
  });

  it('details objects that are not objects → invalid', () => {
    const u = { ...mapped(full), inputTokenDetails: 'x' } as unknown as LanguageModelUsage;
    expect(status(u)).toBe('invalid');
    const v = { ...mapped(full), outputTokenDetails: [] } as unknown as LanguageModelUsage;
    expect(status(v)).toBe('invalid');
  });

  it('usage that is not an object → invalid; undefined or null → missing', () => {
    expect(status('usage' as unknown as LanguageModelUsage)).toBe('invalid');
    expect(status(undefined)).toBe('missing');
    expect(status(null as unknown as LanguageModelUsage)).toBe('missing');
  });
});

describe('invalid: contradictions', () => {
  const raw = {
    promptTokenCount: 1_000,
    cachedContentTokenCount: 400,
    candidatesTokenCount: 150,
    thoughtsTokenCount: 50,
    totalTokenCount: 1_200,
  };

  it('the consistent baseline is reported', () => {
    expect(status(mapped(raw))).toBe('reported');
  });

  it.each([
    ['cached > input (normalized)', { cacheRead: 1_001, noCache: -1 }],
    ['noCache + cacheRead ≠ input', { noCache: 601 }],
    ['reasoning > output', { reasoning: 201, text: 0 }],
    ['text + reasoning ≠ output', { text: 151 }],
    ['total ≠ input + output', { total: 1_201 }],
    ['input ≠ prompt + tool use', { input: 1_001, noCache: 601, total: 1_201 }],
    ['cacheRead ≠ cached', { cacheRead: 300, noCache: 700 }],
    ['text ≠ candidates', { text: 149, output: 199, total: 1_199 }],
    ['reasoning ≠ thoughts', { reasoning: 49, output: 199, total: 1_199 }],
    ['output ≠ candidates + thoughts', { output: 201, total: 1_201 }],
    ['input absent while raw has a prompt count', { input: undefined }],
    ['output absent while raw has candidates', { output: undefined }],
    ['cacheRead absent while raw has a cached count', { cacheRead: undefined }],
    ['reasoning absent while raw has thoughts', { reasoning: undefined }],
  ])('%s', (_label, override) => {
    expect(observe(mapped(raw, override))).toEqual({
      usageStatus: 'invalid',
      reservedCostNanoUsd: RESERVED,
    });
  });

  it('cached reported in normalized usage but absent from raw → invalid (raw implies 0)', () => {
    const noCache = { promptTokenCount: 1_000, candidatesTokenCount: 200 };
    expect(status(mapped(noCache, { cacheRead: 400, noCache: 600 }))).toBe('invalid');
  });

  it('a contradiction is invalid even when required counts are missing (invalid > partial)', () => {
    const partialRaw = { promptTokenCount: 10, totalTokenCount: 10 };
    expect(status(mapped(partialRaw))).toBe('partial');
    expect(status(mapped(partialRaw, { input: 11, noCache: 11, total: 11 }))).toBe('invalid');
  });
});

// --- Missing and partial ---------------------------------------------------------------------

describe('missing versus partial', () => {
  it('no values at all → missing (also with an empty or count-less raw)', () => {
    expect(status(usage({}))).toBe('missing');
    expect(status(usage({ raw: {} }))).toBe('missing');
    expect(status(usage({ raw: { serviceTier: 'standard', trafficType: 'ON_DEMAND' } }))).toBe(
      'missing',
    );
    expect(status(usage({ raw: null }))).toBe('missing');
  });

  it('normalized totals without raw evidence → partial, however complete they look', () => {
    expect(status(usage({ input: 812, output: 143, cacheRead: 0, reasoning: 0 }))).toBe('partial');
  });

  it('a missing normalized total → partial', () => {
    expect(status(usage({ input: 812 }))).toBe('partial');
    expect(status(usage({ output: 143 }))).toBe('partial');
  });

  it('missing and partial carry no monetary fields other than the reservation', () => {
    for (const u of [undefined, usage({ input: 812, output: 143 })]) {
      expect(Object.keys(observe(u)).sort()).toEqual(['reservedCostNanoUsd', 'usageStatus']);
    }
  });
});

// --- Unpriced --------------------------------------------------------------------------------

describe('unpriced', () => {
  const raw = { promptTokenCount: 812, candidatesTokenCount: 143 };

  it('positive cache writes → unpriced; absent or 0 is accepted', () => {
    expect(status(mapped(raw, { cacheWrite: 5 }))).toBe('unpriced');
    expect(status(mapped(raw, { cacheWrite: 0 }))).toBe('reported');
    expect(status(mapped(raw))).toBe('reported');
  });

  it('precedence: invalid > partial > unpriced', () => {
    expect(status(mapped(raw, { cacheWrite: 5, total: 1 }))).toBe('invalid');
    expect(status(mapped({ promptTokenCount: 812 }, { cacheWrite: 5 }))).toBe('partial');
    expect(status(usage({ cacheWrite: 5 }))).toBe('partial'); // something supplied, so not missing
  });
});

// --- Precedence ------------------------------------------------------------------------------

describe('deterministic precedence', () => {
  it('invalid reserved > every usage status', () => {
    expect(observeGenerationCost(0, usage({ input: -1 }))).toEqual({ usageStatus: 'invalid' });
  });

  it('malformed > missing: one malformed value among absent ones is invalid', () => {
    expect(status(usage({ input: Number.NaN }))).toBe('invalid');
    expect(status(usage({ raw: { promptTokenCount: -1 } }))).toBe('invalid');
  });

  it('the same input always gives the same, freshly built observation', () => {
    const u = mapped({ promptTokenCount: 812, candidatesTokenCount: 143 });
    const a = observe(u);
    const b = observe(u);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });
});

// --- Privacy ---------------------------------------------------------------------------------

describe('privacy: only the approved primitive fields', () => {
  it('extra provider fields never leak, and nothing references the input objects', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 812,
      candidatesTokenCount: 143,
      totalTokenCount: 955,
      serviceTier: 'standard',
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: 812 }],
      secretLookingField: 'must-not-leak',
    });
    const o = observe(u);
    expect(Object.keys(o).sort()).toEqual([
      'exceedsReservation',
      'reservedCostNanoUsd',
      'usageCostNanoUsd',
      'usageMinusReservedNanoUsd',
      'usageStatus',
    ]);
    for (const value of Object.values(o)) expect(typeof value).toMatch(/^(string|number|boolean)$/);
    expect(JSON.stringify(o)).not.toMatch(/must-not-leak|standard|TEXT|raw/);
  });

  it('every status returns exactly its field set', () => {
    const expectKeys = (o: CostObservation, keys: string[]) =>
      expect(Object.keys(o).sort()).toEqual(keys.sort());
    const two = ['reservedCostNanoUsd', 'usageStatus'];
    expectKeys(observe(undefined), two);
    expectKeys(observe(usage({ input: 1, output: 1 })), two);
    expectKeys(observe(usage({ input: -1 })), two);
    expectKeys(
      observe(mapped({ promptTokenCount: 1, candidatesTokenCount: 1 }, { cacheWrite: 1 })),
      two,
    );
    expectKeys(observeGenerationCost(0, undefined), ['usageStatus']);
  });
});

// --- Review findings (PR #84): each case was reported before the fix -------------------------

describe('finding 1: cached tokens are part of the prompt count, not of tool-use tokens', () => {
  it('the reproduced case: prompt 10, tool use 5, cached 11 → invalid, no estimate', async () => {
    const u = await geminiEndUsage({
      promptTokenCount: 10,
      toolUsePromptTokenCount: 5,
      cachedContentTokenCount: 11,
      candidatesTokenCount: 4,
      totalTokenCount: 19,
    });
    expect(observe(u)).toEqual({ usageStatus: 'invalid', reservedCostNanoUsd: RESERVED });
  });

  it('cached = prompt is valid, with and without tool use; tool-use input stays priced', async () => {
    // 10 cached × 30 + 0 uncached prompt + 5 tool use × 300 + 4 × 2,500 = 300 + 1,500 + 10,000
    const withTool = await geminiEndUsage({
      promptTokenCount: 10,
      toolUsePromptTokenCount: 5,
      cachedContentTokenCount: 10,
      candidatesTokenCount: 4,
      totalTokenCount: 19,
    });
    expect(observe(withTool)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 11_800 });
    const without = await geminiEndUsage({
      promptTokenCount: 10,
      cachedContentTokenCount: 10,
      candidatesTokenCount: 4,
      totalTokenCount: 14,
    });
    expect(observe(without)).toMatchObject({ usageStatus: 'reported', usageCostNanoUsd: 10_300 });
  });

  it('cached > prompt without tool use → invalid', () => {
    const raw = { promptTokenCount: 10, cachedContentTokenCount: 11, candidatesTokenCount: 4 };
    expect(status(mapped(raw))).toBe('invalid');
  });
});

describe('finding 2: each normalized component is bounded by its total on its own', () => {
  const raw = { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 };

  it('the reproduced case: noCache 11 > input 10, cache read absent → invalid', () => {
    const u = usage({ input: 10, noCache: 11, cacheRead: undefined, output: 4, raw });
    expect(observe(u)).toEqual({ usageStatus: 'invalid', reservedCostNanoUsd: RESERVED });
  });

  it.each([
    ['noCache > input, cacheRead absent', { input: 10, noCache: 11, output: 4 }],
    ['cacheRead > input, noCache absent', { input: 10, cacheRead: 11, output: 4 }],
    ['text > output, reasoning absent', { input: 10, output: 4, text: 5 }],
    ['reasoning > output, text absent', { input: 10, output: 4, reasoning: 5 }],
  ])('%s → invalid (with or without raw evidence)', (_label, fields) => {
    expect(status(usage(fields))).toBe('invalid');
    expect(status(usage({ ...fields, raw }))).toBe('invalid');
  });

  it('components equal to their totals are valid; absent optional components are fine', () => {
    expect(status(usage({ input: 10, noCache: 10, output: 4, text: 4, raw }))).toBe('reported');
    expect(status(usage({ input: 10, output: 4, raw }))).toBe('reported');
  });

  it('noCache must equal prompt + tool use − cached when raw establishes it', () => {
    const r = {
      promptTokenCount: 10,
      toolUsePromptTokenCount: 5,
      cachedContentTokenCount: 4,
      candidatesTokenCount: 4,
    };
    expect(status(mapped(r))).toBe('reported'); // noCache 11
    expect(status(mapped(r, { noCache: 10 }))).toBe('invalid'); // within input, but not 11
    expect(status(mapped(r, { noCache: 15, cacheRead: undefined }))).toBe('invalid');
    // Only the mapping rule can see this: within input, no cache read to sum with, and raw
    // reports no cached count — so noCache must be the whole input (15), not 11.
    const noCached = { promptTokenCount: 10, toolUsePromptTokenCount: 5, candidatesTokenCount: 4 };
    expect(status(mapped(noCached))).toBe('reported');
    expect(status(mapped(noCached, { noCache: 11, cacheRead: undefined }))).toBe('invalid');
  });
});

describe('finding 3: a total below the sum of known parts contradicts, even when partial', () => {
  it.each([
    ['prompt 10, total 9', { promptTokenCount: 10, totalTokenCount: 9 }, 'invalid'],
    [
      'prompt 10, total 10, candidates missing',
      { promptTokenCount: 10, totalTokenCount: 10 },
      'partial',
    ],
    [
      'prompt 10, total 15, candidates missing',
      { promptTokenCount: 10, totalTokenCount: 15 },
      'partial',
    ],
    [
      'candidates 10, thoughts 5, total 12, prompt missing',
      { candidatesTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 12 },
      'invalid',
    ],
    [
      'candidates 10, thoughts 5, total 15, prompt missing',
      { candidatesTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 15 },
      'partial',
    ],
    [
      'tool use counts toward the lower bound',
      { promptTokenCount: 10, toolUsePromptTokenCount: 5, totalTokenCount: 14 },
      'invalid',
    ],
    [
      'cached is never added to the lower bound',
      { promptTokenCount: 10, cachedContentTokenCount: 10, totalTokenCount: 10 },
      'partial',
    ],
  ])('%s → %s', (_label, raw, expected) => {
    expect(status(mapped(raw))).toBe(expected);
  });

  it('normalized: total below input + output → invalid; with one side absent → partial', () => {
    expect(status(usage({ input: 10, output: 4, total: 13 }))).toBe('invalid');
    expect(status(usage({ input: 10, total: 9 }))).toBe('invalid');
    expect(status(usage({ output: 4, total: 3 }))).toBe('invalid');
    expect(status(usage({ input: 10, total: 14 }))).toBe('partial');
  });
});

describe('defensive hardening', () => {
  const raw = { promptTokenCount: 10, candidatesTokenCount: 4 };

  it.each([
    ['a Date', new Date(0)],
    ['a Map', new Map([['promptTokenCount', 10]])],
    ['a class instance', new (class Usage {})()],
  ])('raw that is %s → invalid', (_label, value) => {
    expect(status(mapped(raw, { raw: value }))).toBe('invalid');
  });

  it('usage or details that are not plain objects → invalid', () => {
    expect(status(new Map() as unknown as LanguageModelUsage)).toBe('invalid');
    const u = { ...mapped(raw), inputTokenDetails: new Date(0) } as unknown as LanguageModelUsage;
    expect(status(u)).toBe('invalid');
  });

  it('a null-prototype raw object (plain data) is accepted', () => {
    const r = Object.assign(Object.create(null) as RawUsage, raw);
    expect(status(mapped(raw, { raw: r }))).toBe('reported');
  });

  it('a throwing getter → invalid, never an exception', () => {
    const u = mapped(raw);
    Object.defineProperty(u, 'outputTokens', {
      get() {
        throw new Error('unreadable');
      },
    });
    expect(() => observe(u)).not.toThrow();
    expect(observe(u)).toEqual({ usageStatus: 'invalid', reservedCostNanoUsd: RESERVED });
    const r = Object.defineProperty({ ...raw }, 'totalTokenCount', {
      enumerable: true,
      get() {
        throw new Error('unreadable');
      },
    });
    expect(observe(mapped(raw, { raw: r }))).toEqual({
      usageStatus: 'invalid',
      reservedCostNanoUsd: RESERVED,
    });
  });
});
