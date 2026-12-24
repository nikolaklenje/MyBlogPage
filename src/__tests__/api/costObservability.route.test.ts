/**
 * /api/chat cost observability (Task 3.6.4b): the reserved estimate, the request's correlation
 * ID and the single completion event, through the real handler, the real @upstash/redis client
 * and quota code against `fakeUpstash`'s script models, real supabase-js against a fake Auth
 * server, simulated token counting (100 input tokens) and mock models. No network beyond
 * localhost; no Gemini.
 *
 * Reserved estimates at 100 preflight tokens: anonymous 100×300 + 500×2,500 = 1,280,000;
 * authenticated 100×300 + 1,000×2,500 = 2,530,000 nano-USD.
 */
import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiHandler } from 'next';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { installFakeUpstash, pinClockToWindowMiddle } from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import { installFakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import type { FakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import { resetFakeTokenCount, fakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';
import { utcDay, utcDayLabel } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace } from '@/library/rateLimit/keys';

vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

// Failure injection for the SDK calls around generation (off unless a test sets it).
const aiHooks = vi.hoisted(() => ({
  streamTextThrows: false,
  pipeThrows: false,
  pipeThrowsAfterStream: false,
}));
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    streamText: (...args: Parameters<typeof actual.streamText>) => {
      if (aiHooks.streamTextThrows) throw new Error('SECRET-SYNC-FAILURE');
      return actual.streamText(...args);
    },
    pipeUIMessageStreamToResponse: async (
      ...args: Parameters<typeof actual.pipeUIMessageStreamToResponse>
    ) => {
      if (aiHooks.pipeThrows) throw new Error('SECRET-PIPE-FAILURE');
      const result = await actual.pipeUIMessageStreamToResponse(...args);
      if (aiHooks.pipeThrowsAfterStream) {
        // Let the stream finish (and its onEnd run) before failing.
        await new Promise((resolve) => args[0].response.once('finish', resolve));
        throw new Error('SECRET-LATE-PIPE-FAILURE');
      }
      return result;
    },
  };
});

// The real cost observer unless a test makes it throw.
const observerHooks = vi.hoisted(() => ({ throws: false }));
vi.mock('@/library/ai/costObservation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/costObservation')>();
  return {
    ...actual,
    observeGenerationCost: (...args: Parameters<typeof actual.observeGenerationCost>) => {
      if (observerHooks.throws) throw new Error('SECRET-OBSERVER-FAILURE');
      return actual.observeGenerationCost(...args);
    },
  };
});

const PRODUCTION_TIMEOUT = { totalMs: 60_000, firstChunkMs: 15_000, chunkMs: 15_000 };
const testTimeout = vi.hoisted(() => ({ totalMs: 60_000, firstChunkMs: 15_000, chunkMs: 15_000 }));
vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, CHAT_TIMEOUT: testTimeout, getChatModel: vi.fn() };
});

const DAY_MS = 86_400_000;
const NOON = utcDay(Date.now()) * DAY_MS + DAY_MS / 2;
const ANON_RESERVED = 1_280_000;
const USER_RESERVED = 2_530_000;
const SENTINEL = 'SENTINEL-SECRET-7f3a';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// --- Models ----------------------------------------------------------------------------------

type Usage = {
  inputTokens: { total?: number; noCache?: number; cacheRead?: number; cacheWrite?: number };
  outputTokens: { total?: number; text?: number; reasoning?: number };
  raw?: Record<string, unknown>;
};

/** Normalized usage as @ai-sdk/google builds it from a raw usageMetadata. */
function geminiUsage(raw: Record<string, number>, extra: Record<string, unknown> = {}): Usage {
  const n = (key: string) => raw[key] ?? 0;
  const input = n('promptTokenCount') + n('toolUsePromptTokenCount');
  return {
    inputTokens: {
      total: input,
      noCache: input - n('cachedContentTokenCount'),
      cacheRead: n('cachedContentTokenCount'),
    },
    outputTokens: {
      total: n('candidatesTokenCount') + n('thoughtsTokenCount'),
      text: n('candidatesTokenCount'),
      reasoning: n('thoughtsTokenCount'),
    },
    raw: { ...raw, ...extra },
  };
}

let providerCalls = 0;

function modelWith(chunks: unknown[]) {
  return new MockLanguageModelV4({
    doStream: async () => {
      providerCalls++;
      return { stream: simulateReadableStream({ chunks }) as ReadableStream<never> };
    },
  });
}

function finishing(usage: Usage, unified = 'stop', raw = 'STOP', warnings: unknown[] = []) {
  return modelWith([
    { type: 'stream-start', warnings },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'Hello' },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: { unified, raw }, usage },
  ]);
}

/** Sends `chunks`, then nothing more and never closes: only a disconnect or timeout ends it. */
function stalling(chunks: unknown[]) {
  return new MockLanguageModelV4({
    doStream: async () => {
      providerCalls++;
      return {
        stream: new ReadableStream<never>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk as never);
          },
        }),
      };
    },
  });
}

// --- Server and helpers ----------------------------------------------------------------------

type RequestObserver = { closed: Promise<void>; handled: Promise<void> };
let observeRequest: ((observer: RequestObserver) => void) | undefined;
let upstash: FakeUpstash;
let auth: FakeSupabaseAuth;
let server: TestApiServer;
let getChatModel: ReturnType<typeof vi.fn>;
let spies: Record<'info' | 'warn' | 'error' | 'log', ReturnType<typeof vi.spyOn>>;

beforeEach(async () => {
  Object.assign(testTimeout, PRODUCTION_TIMEOUT);
  Object.assign(aiHooks, {
    streamTextThrows: false,
    pipeThrows: false,
    pipeThrowsAfterStream: false,
  });
  observerHooks.throws = false;
  resetFakeTokenCount();
  pinClockToWindowMiddle();
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  observeRequest = undefined;
  providerCalls = 0;
  upstash = installFakeUpstash();
  upstash.setChatSwitch(getKeyNamespace(), 'enabled');
  upstash.quota.nowMs = () => NOON;
  auth = installFakeSupabaseAuth();
  spies = {
    info: vi.spyOn(console, 'info').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
  };
  vi.resetModules();
  const model = await import('@/library/ai/model');
  getChatModel = vi.mocked(model.getChatModel);
  getChatModel.mockImplementation(() =>
    finishing(
      geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }),
    ),
  );
  const { default: handler } = (await import('@/pages/api/chat')) as { default: NextApiHandler };
  server = await startApiServer(async (req, res) => {
    const closed = new Promise<void>((resolve) => res.once('close', () => resolve()));
    const handled = Promise.resolve(handler(req, res)).then(() => undefined);
    observeRequest?.({ closed, handled });
    await handled;
  });
});

afterEach(async () => {
  await server.close();
});

const body = { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] };

function postChat(options: { token?: string; signal?: AbortSignal; ip?: string } = {}) {
  return fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': options.ip ?? '203.0.113.10',
      ...(options.token !== undefined && { authorization: `Bearer ${options.token}` }),
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });
}

async function send(options?: Parameters<typeof postChat>[0]) {
  const res = await postChat(options);
  const text = await res.text();
  return { status: res.status, text, headers: [...res.headers.entries()] };
}

type Level = keyof typeof spies;
const calls = (level?: Level) =>
  (level ? [spies[level]] : Object.values(spies)).flatMap((spy) => spy.mock.calls);
const entries = (label: string, level?: Level) =>
  calls(level)
    .filter(([first]) => first === label)
    .map(([, entry]) => entry as Record<string, unknown>);
const completions = (level?: Level) => entries('[chat] completion', level);
const allLogs = () => JSON.stringify(calls());
const genDay = () =>
  `${getKeyNamespace()}:quota:chat:global:spend:day:${utcDayLabel(utcDay(NOON))}`;

/** Waits until the request's single terminal event has been attempted. */
async function waitForCompletion() {
  await vi.waitFor(
    () =>
      expect(
        completions().length + entries('[chat] observability log failed').length,
      ).toBeGreaterThan(0),
    { timeout: 2_000 },
  );
}

const REPORTED_KEYS = [
  'requestId',
  'outcome',
  'identity',
  'model',
  'pricingVerifiedOn',
  'finishReason',
  'durationMs',
  'preflightInputTokens',
  'maxOutputTokens',
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'reasoningTokens',
  'usageStatus',
  'reservedCostNanoUsd',
  'usageCostNanoUsd',
  'usageMinusReservedNanoUsd',
  'exceedsReservation',
].sort();

// --- Reserved cost propagation ---------------------------------------------------------------

describe('reserved cost propagation', () => {
  it('anonymous: the logged reservation equals the cost argument sent to the script', async () => {
    expect((await send()).status).toBe(200);
    const [call] = upstash.quotaCalls();
    expect(call.args[9]).toBe(String(ANON_RESERVED));
    const [reservation] = entries('[chat] generation reservation');
    expect(reservation).toEqual({
      requestId: expect.stringMatching(UUID),
      outcome: 'reserved',
      tier: 'anonymous',
      reservedCostNanoUsd: ANON_RESERVED,
      clockSkewMs: expect.any(Number),
      durationMs: expect.any(Number),
    });
    expect(completions()[0]).toMatchObject({ reservedCostNanoUsd: Number(call.args[9]) });
    // The ledger holds exactly that amount (enforcement unchanged).
    expect(upstash.quota.spend.get(genDay())).toBe(`${ANON_RESERVED}:1`);
  });

  it('authenticated: cached input and reasoning are each priced once', async () => {
    getChatModel.mockImplementation(() =>
      finishing(
        geminiUsage({
          promptTokenCount: 100,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 50,
          totalTokenCount: 300,
        }),
      ),
    );
    const { token } = auth.issue();
    expect((await send({ token })).status).toBe(200);
    expect(upstash.quotaCalls()[0].args[9]).toBe(String(USER_RESERVED));
    const [entry] = completions('info');
    expect(Object.keys(entry).sort()).toEqual(REPORTED_KEYS);
    expect(entry).toEqual({
      requestId: expect.stringMatching(UUID),
      outcome: 'completed',
      identity: 'authenticated',
      model: 'gemini-3.5-flash-lite',
      pricingVerifiedOn: '2026-12-23',
      finishReason: 'stop',
      durationMs: expect.any(Number),
      preflightInputTokens: 100,
      maxOutputTokens: 1_000,
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 200,
      reasoningTokens: 50,
      usageStatus: 'reported',
      reservedCostNanoUsd: USER_RESERVED,
      usageCostNanoUsd: 519_200, // 60×300 + 40×30 + 200×2,500
      usageMinusReservedNanoUsd: 519_200 - USER_RESERVED,
      exceedsReservation: false,
    });
  });

  it.each([
    ['below', 20, 80_000, false, 'info'],
    ['equal to', 500, ANON_RESERVED, false, 'info'],
    ['above', 501, ANON_RESERVED + 2_500, true, 'warn'],
  ] as const)(
    'usage %s the reservation: signed difference, never clamped (%s candidates)',
    async (_label, candidates, cost, exceeds, level) => {
      getChatModel.mockImplementation(() =>
        finishing(
          geminiUsage({
            promptTokenCount: 100,
            candidatesTokenCount: candidates,
            totalTokenCount: 100 + candidates,
          }),
        ),
      );
      const res = await send();
      expect(res.status).toBe(200); // an overrun changes nothing about the request
      expect(completions(level)).toEqual([
        expect.objectContaining({
          outcome: 'completed',
          usageStatus: 'reported',
          usageCostNanoUsd: cost,
          usageMinusReservedNanoUsd: cost - ANON_RESERVED,
          exceedsReservation: exceeds,
        }),
      ]);
      expect(completions()).toHaveLength(1);
    },
  );

  it.each([
    ['missing', { inputTokens: {}, outputTokens: {} }],
    ['partial', geminiUsage({ promptTokenCount: 100 })], // no candidates count: not "0 output"
    [
      'invalid',
      geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 7 }),
    ],
  ] as const)('%s usage: no token counts and no usage cost are logged', async (status, usage) => {
    getChatModel.mockImplementation(() => finishing(usage as Usage));
    await send();
    const [entry] = completions();
    expect(entry).toMatchObject({ usageStatus: status, reservedCostNanoUsd: ANON_RESERVED });
    for (const key of [
      'inputTokens',
      'cachedInputTokens',
      'outputTokens',
      'reasoningTokens',
      'usageCostNanoUsd',
      'usageMinusReservedNanoUsd',
      'exceedsReservation',
    ]) {
      expect(entry).not.toHaveProperty(key);
    }
  });

  it('unpriced usage (a cache write): valid counts, but no usage cost', async () => {
    const usage = geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 20 });
    usage.inputTokens.cacheWrite = 5;
    getChatModel.mockImplementation(() => finishing(usage));
    await send();
    const [entry] = completions();
    expect(entry).toMatchObject({ usageStatus: 'unpriced', inputTokens: 100, outputTokens: 20 });
    expect(entry).not.toHaveProperty('usageCostNanoUsd');
  });
});

// --- Lifecycle -------------------------------------------------------------------------------

describe('lifecycle: exactly one terminal event per confirmed reservation', () => {
  it('content-filtered finish → completed, finishReason content-filter, usage reported', async () => {
    getChatModel.mockImplementation(() =>
      finishing(
        geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 0, totalTokenCount: 100 }),
        'content-filter',
        'SAFETY',
      ),
    );
    await send();
    expect(completions()).toEqual([
      expect.objectContaining({
        outcome: 'completed',
        finishReason: 'content-filter',
        usageStatus: 'reported',
        usageCostNanoUsd: 30_000,
      }),
    ]);
  });

  it('provider failure before streaming → failed, usage missing', async () => {
    getChatModel.mockImplementation(
      () =>
        new MockLanguageModelV4({
          doStream: async () => {
            providerCalls++;
            throw new APICallError({
              message: SENTINEL,
              url: 'https://example.invalid',
              requestBodyValues: {},
              statusCode: 503,
              responseBody: SENTINEL,
            });
          },
        }),
    );
    await send();
    expect(completions('warn')).toEqual([
      expect.objectContaining({ outcome: 'failed', usageStatus: 'missing' }),
    ]);
    expect(completions()).toHaveLength(1);
    expect(completions()[0]).toHaveProperty('reservedCostNanoUsd', ANON_RESERVED);
  });

  it('provider failure during streaming → failed', async () => {
    getChatModel.mockImplementation(() =>
      modelWith([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Partial' },
        { type: 'error', error: new Error(SENTINEL) },
      ]),
    );
    await send();
    expect(completions()).toEqual([expect.objectContaining({ outcome: 'failed' })]);
  });

  it('a synchronous streamText failure → one failed event; the safe 500 is unchanged', async () => {
    aiHooks.streamTextThrows = true;
    const res = await send();
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text)).toEqual({ error: 'Internal server error' });
    expect(completions()).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        errorKind: 'unexpected',
        usageStatus: 'missing',
      }),
    ]);
  });

  it('a piping failure before streaming → one failed event; the safe 500 is unchanged', async () => {
    aiHooks.pipeThrows = true;
    const res = await send();
    expect(res.status).toBe(500);
    expect(completions()).toEqual([expect.objectContaining({ outcome: 'failed' })]);
  });

  it('onEnd followed by a catch: still exactly one event (the first one)', async () => {
    aiHooks.pipeThrowsAfterStream = true;
    const res = await send();
    expect(res.status).toBe(200);
    await waitForCompletion();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(completions()).toEqual([expect.objectContaining({ outcome: 'completed' })]);
  });

  it('disconnect while the reservation is pending → reserved, then one not-started event', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    upstash.quotaScript = async (command, signal) => {
      await gate;
      return upstash.quotaModel(command, signal);
    };
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();
    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(upstash.quotaCalls()).toHaveLength(1));
    client.abort();
    await observer.closed;
    release();
    await observer.handled;
    await request;

    expect(providerCalls).toBe(0); // streamText never called
    expect(upstash.quota.spend.get(genDay())).toBe(`${ANON_RESERVED}:1`); // kept: no refund
    const [reservation] = entries('[chat] generation reservation');
    const disconnect = calls().find(
      ([label]) => label === '[chat] client disconnected after generation reservation',
    );
    expect(disconnect?.[1]).toEqual({ requestId: reservation.requestId });
    expect(completions()).toEqual([
      {
        requestId: reservation.requestId,
        outcome: 'not-started',
        identity: 'anonymous',
        model: 'gemini-3.5-flash-lite',
        pricingVerifiedOn: '2026-12-23',
        durationMs: expect.any(Number),
        preflightInputTokens: 100,
        maxOutputTokens: 500,
        usageStatus: 'missing',
        reservedCostNanoUsd: ANON_RESERVED,
      },
    ]);
  });

  it('disconnect before the first chunk → aborted, usage missing', async () => {
    getChatModel.mockImplementation(() => stalling([]));
    const client = new AbortController();
    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(providerCalls).toBe(1));
    client.abort();
    await request;
    await waitForCompletion();
    expect(completions()).toEqual([
      expect.objectContaining({ outcome: 'aborted', usageStatus: 'missing' }),
    ]);
  });

  it('disconnect after streaming starts → aborted, usage missing (never fabricated)', async () => {
    getChatModel.mockImplementation(() =>
      stalling([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Partial' },
      ]),
    );
    const client = new AbortController();
    const res = await postChat({ signal: client.signal });
    const reader = res.body!.getReader();
    await reader.read();
    client.abort();
    await reader.cancel().catch(() => {});
    await waitForCompletion();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(completions()).toEqual([
      expect.objectContaining({ outcome: 'aborted', usageStatus: 'missing' }),
    ]);
  });

  it('server timeout → timed-out at warn, usage missing', async () => {
    Object.assign(testTimeout, { totalMs: 60_000, firstChunkMs: 60_000, chunkMs: 50 });
    getChatModel.mockImplementation(() =>
      stalling([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Partial' },
      ]),
    );
    await send();
    await waitForCompletion();
    expect(completions('warn')).toEqual([
      expect.objectContaining({ outcome: 'timed-out', usageStatus: 'missing' }),
    ]);
    expect(completions()).toHaveLength(1);
  });

  it('rejected admission or reservation → no completion event', async () => {
    upstash.setChatSwitch(getKeyNamespace(), 'disabled'); // refused at count admission
    expect((await send()).status).toBe(503);
    upstash.setChatSwitch(getKeyNamespace(), 'enabled');
    upstash.quotaScript = async () =>
      new Response(JSON.stringify({ result: [7] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }); // refused at the reservation
    expect((await send()).status).toBe(503);
    expect(entries('[chat] generation reservation')).toEqual([
      expect.objectContaining({ outcome: 'disabled' }),
    ]);
    expect(completions()).toEqual([]);
    expect(providerCalls).toBe(0);
  });
});

// --- Correlation -----------------------------------------------------------------------------

describe('correlation ID', () => {
  it('the same ID on every stage of one request; never in the response', async () => {
    const res = await send();
    const id = entries('[chat] count admission')[0].requestId as string;
    expect(id).toMatch(UUID);
    expect(entries('[chat] token count')[0].requestId).toBe(id);
    expect(entries('[chat] generation reservation')[0].requestId).toBe(id);
    expect(completions()[0].requestId).toBe(id);
    expect(res.text).not.toContain(id);
    expect(JSON.stringify(res.headers)).not.toContain(id);
  });

  it('concurrent requests get distinct IDs, each consistent across its own stages', async () => {
    await Promise.all(['198.51.100.1', '198.51.100.2', '198.51.100.3'].map((ip) => send({ ip })));
    const ids = (label: string) =>
      entries(label)
        .map((entry) => entry.requestId)
        .sort();
    const admission = ids('[chat] count admission');
    expect(new Set(admission).size).toBe(3);
    expect(ids('[chat] token count')).toEqual(admission);
    expect(ids('[chat] generation reservation')).toEqual(admission);
    expect(ids('[chat] completion')).toEqual(admission);
  });

  it('an ID generation failure is isolated: the chat works and no ID is logged', async () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('no entropy');
    });
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.text).toContain('Hello');
    for (const label of ['[chat] count admission', '[chat] generation reservation']) {
      expect(entries(label)[0]).not.toHaveProperty('requestId');
    }
    expect(completions()[0]).not.toHaveProperty('requestId');
    expect(completions()[0]).toMatchObject({ outcome: 'completed', usageStatus: 'reported' });
  });
});

// --- Failure isolation -----------------------------------------------------------------------

describe('failure isolation', () => {
  const throwFor =
    (labels: string[]) =>
    (label?: unknown): void => {
      if (typeof label === 'string' && labels.includes(label)) throw new Error('logger down');
    };

  async function expectNormalStream() {
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.text).toContain('Hello');
    expect(res.text).toContain('"type":"finish"');
    expect(upstash.quota.spend.get(genDay())).toBe(`${ANON_RESERVED}:1`);
    return res;
  }

  it('a throwing cost observer: the stream completes; one fixed fallback line', async () => {
    observerHooks.throws = true;
    await expectNormalStream();
    await waitForCompletion();
    expect(completions()).toEqual([]);
    expect(entries('[chat] observability log failed', 'error')).toEqual([
      { step: 'completion', requestId: expect.stringMatching(UUID) },
    ]);
    expect(allLogs()).not.toContain('SECRET-OBSERVER-FAILURE');
  });

  it('a throwing reservation logger: the request still streams and completes', async () => {
    spies.info.mockImplementation(throwFor(['[chat] generation reservation']));
    await expectNormalStream();
    await waitForCompletion();
    expect(entries('[chat] observability log failed', 'error')).toEqual([
      { step: 'quota', requestId: expect.stringMatching(UUID) },
    ]);
    // The completion line itself still goes out (the logger throws only for the reservation).
    expect(calls('info').filter((call) => call[0] === '[chat] completion')).toHaveLength(1);
  });

  it('a throwing completion logger: the stream is unaffected', async () => {
    spies.info.mockImplementation(throwFor(['[chat] completion']));
    spies.warn.mockImplementation(throwFor(['[chat] completion']));
    await expectNormalStream();
    await waitForCompletion();
    expect(entries('[chat] observability log failed', 'error')).toEqual([
      { step: 'completion', requestId: expect.stringMatching(UUID) },
    ]);
  });

  it('the fallback logger throwing too: nothing escapes, the stream completes', async () => {
    spies.info.mockImplementation(throwFor(['[chat] completion', '[chat] generation reservation']));
    spies.error.mockImplementation(throwFor(['[chat] observability log failed']));
    await expectNormalStream();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(providerCalls).toBe(1); // never retried
    expect(upstash.quotaCalls()).toHaveLength(1);
  });

  it('a throwing token-count logger does not stop the request', async () => {
    spies.info.mockImplementation(throwFor(['[chat] token count']));
    await expectNormalStream();
  });
});

// --- Privacy ---------------------------------------------------------------------------------

describe('privacy', () => {
  it('sentinels in provider metadata, warnings, raw usage and errors never reach the logs', async () => {
    getChatModel.mockImplementation(() =>
      modelWith([
        {
          type: 'stream-start',
          warnings: [
            { type: 'other', message: SENTINEL },
            { type: SENTINEL, message: SENTINEL },
          ],
        },
        {
          type: 'text-start',
          id: 't1',
          providerMetadata: { google: { thoughtSignature: SENTINEL } },
        },
        { type: 'text-delta', id: 't1', delta: 'Hello' },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: SENTINEL },
          providerMetadata: { google: { note: SENTINEL } },
          usage: geminiUsage(
            { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
            { promptTokensDetails: [{ modality: SENTINEL, tokenCount: 100 }], note: SENTINEL },
          ),
        },
      ]),
    );
    const res = await send();
    expect(res.status).toBe(200);
    expect(allLogs()).not.toContain(SENTINEL);
    expect(completions()[0]).toMatchObject({
      usageStatus: 'reported',
      warnings: ['other', 'unrecognized'],
    });
    for (const value of Object.values(completions()[0])) {
      expect(['string', 'number', 'boolean', 'object']).toContain(typeof value);
      if (typeof value === 'object') expect(value).toEqual(['other', 'unrecognized']);
    }
  });

  it('no model ID, cost, budget or request ID ever reaches the browser', async () => {
    const res = await send();
    const id = completions()[0].requestId as string;
    for (const leak of ['gemini', 'NanoUsd', String(ANON_RESERVED), 'requestId', id, '250000000']) {
      expect(res.text).not.toContain(leak);
      expect(JSON.stringify(res.headers)).not.toContain(leak);
    }
  });

  it('logs never contain the budget, the ledger value, keys, IPs or the user ID', async () => {
    const user = auth.issue();
    await send({ token: user.token });
    const logs = allLogs();
    for (const leak of ['250000000', `${USER_RESERVED}:1`, 'quota:chat', '203.0.113.10', user.id]) {
      expect(logs).not.toContain(leak);
    }
  });
});

// --- Regression ------------------------------------------------------------------------------

describe('regression: no extra Redis or Gemini work', () => {
  it('one limiter call, one admission, one reservation, one count, one provider call', async () => {
    await send();
    expect(upstash.commands).toHaveLength(3);
    expect(upstash.admissionCalls()).toHaveLength(1);
    expect(upstash.quotaCalls()).toHaveLength(1);
    expect(fakeTokenCount.calls).toHaveLength(1);
    expect(providerCalls).toBe(1);
  });
});
