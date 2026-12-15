import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from 'ai';
import { buildGeminiCountRequest } from '@/library/ai/geminiRequest';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import {
  countChatTokens,
  TOKEN_COUNT_TIMEOUT_MS,
  type TokenCountResult,
} from '@/library/ai/tokenCount';

// --- Fixtures -------------------------------------------------------------------------------

// Synthetic sentinels: if one ever appears in a result, a privacy assertion fails. Assertions
// compare booleans with fixed labels, so a failure never prints the values themselves.
const KEY = 'SENTINEL-API-KEY-7f3a9c';
const VISITOR = 'SENTINEL-VISITOR-TEXT-b81e';
const PROVIDER_BODY = 'SENTINEL-PROVIDER-BODY-c42d';
const EXCEPTION = 'SENTINEL-EXCEPTION-9d0f';
const REASON = 'SENTINEL-ABORT-REASON-e5a1';
const SENTINELS = { KEY, VISITOR, PROVIDER_BODY, EXCEPTION, REASON, CHAT_INSTRUCTIONS };

const URL_ =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens';

const MESSAGES: ModelMessage[] = [
  { role: 'user', content: [{ type: 'text', text: `First: ${VISITOR}` }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Reply.' }] },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Second' },
      { type: 'text', text: 'part' },
    ],
  },
];

const fetchMock = vi.fn<typeof fetch>();

const json = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A 200 whose body starts arriving and then never finishes. */
function stalledBody() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode('{"totalTo')),
    }),
    { status: 200 },
  );
}

const lastInit = () => fetchMock.mock.calls.at(-1)?.[1] ?? {};
const sentSignal = () => lastInit().signal as AbortSignal;

function expectNoSentinels(result: TokenCountResult) {
  const serialized = JSON.stringify(result);
  for (const [label, value] of Object.entries(SENTINELS)) {
    expect(serialized.includes(value), `result must not contain ${label}`).toBe(false);
  }
}

beforeEach(() => {
  vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', KEY);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// --- Success --------------------------------------------------------------------------------

describe('countChatTokens — success', () => {
  it('POSTs the builder output once to the pinned model, with the key only in a header', async () => {
    fetchMock.mockResolvedValueOnce(json({ totalTokens: 321, promptTokensDetails: [] }));

    const result = await countChatTokens(MESSAGES);

    expect(result).toEqual({
      outcome: 'counted',
      inputTokens: 321,
      durationMs: expect.any(Number),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(init?.body).toBe(JSON.stringify(buildGeminiCountRequest(MESSAGES)));
    const headers = init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-goog-api-key'] === KEY, 'key header is the configured key').toBe(true);
    expect(String(url).includes(KEY), 'key must not be in the URL').toBe(false);
    expect(String(init?.body).includes(KEY), 'key must not be in the body').toBe(false);
  });

  it('sends the system instructions and the complete conversation', async () => {
    fetchMock.mockResolvedValueOnce(json({ totalTokens: 1 }));
    await countChatTokens(MESSAGES);

    const sent = JSON.parse(String(lastInit().body));
    expect(sent.generateContentRequest.systemInstruction).toEqual({
      parts: [{ text: CHAT_INSTRUCTIONS }],
    });
    expect(sent.generateContentRequest.contents).toEqual([
      { role: 'user', parts: [{ text: `First: ${VISITOR}` }] },
      { role: 'model', parts: [{ text: 'Reply.' }] },
      { role: 'user', parts: [{ text: 'Second' }, { text: 'part' }] },
    ]);
    expect('generationConfig' in sent.generateContentRequest).toBe(false);
  });

  it.each([1, 118, 8_000, Number.MAX_SAFE_INTEGER])('returns %d unchanged', async (count) => {
    fetchMock.mockResolvedValueOnce(json({ totalTokens: count }));
    expect(await countChatTokens(MESSAGES)).toMatchObject({
      outcome: 'counted',
      inputTokens: count,
    });
  });

  it('reads the API key at call time', async () => {
    fetchMock.mockImplementation(async () => json({ totalTokens: 5 }));
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'SENTINEL-KEY-ONE');
    await countChatTokens(MESSAGES);
    const first = (lastInit().headers as Record<string, string>)['x-goog-api-key'];
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '  SENTINEL-KEY-TWO  ');
    await countChatTokens(MESSAGES);
    const second = (lastInit().headers as Record<string, string>)['x-goog-api-key'];
    expect(first === 'SENTINEL-KEY-ONE', 'first key').toBe(true);
    expect(second === 'SENTINEL-KEY-TWO', 'second key, trimmed').toBe(true);
  });
});

// --- Local failures (no request) ------------------------------------------------------------

describe('countChatTokens — rejected before any request', () => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', ' \t\n '],
  ])('%s API key → configuration', async (_, value) => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', value);
    const result = await countChatTokens(MESSAGES);
    expect(result).toEqual({
      outcome: 'unavailable',
      errorKind: 'configuration',
      durationMs: expect.any(Number),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['system message', [{ role: 'system', content: CHAT_INSTRUCTIONS }]],
    ['image part', [{ role: 'user', content: [{ type: 'image', image: new Uint8Array([1]) }] }]],
    ['empty conversation', []],
  ])('%s → unsupported-request', async (_, messages) => {
    const result = await countChatTokens(messages as ModelMessage[]);
    expect(result).toMatchObject({ outcome: 'unavailable', errorKind: 'unsupported-request' });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoSentinels(result);
  });

  it('a caller signal that is already aborted → aborted, no request', async () => {
    const controller = new AbortController();
    controller.abort(new Error(REASON));
    const result = await countChatTokens(MESSAGES, { signal: controller.signal });
    expect(result).toEqual({ outcome: 'aborted', durationMs: expect.any(Number) });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoSentinels(result);
  });
});

// --- Provider and network failures ----------------------------------------------------------

describe('countChatTokens — provider and network failures (one request, never retried)', () => {
  it.each([
    [400, 'provider-error'],
    [401, 'provider-error'],
    [403, 'provider-error'],
    [404, 'provider-error'],
    [429, 'rate-limited'],
    [500, 'provider-error'],
    [503, 'provider-error'],
  ])('HTTP %d → %s, body never read, even if it looks like a count', async (status, errorKind) => {
    const response = json({ totalTokens: 42, error: { message: PROVIDER_BODY } }, status);
    const text = vi.spyOn(response, 'text');
    const jsonRead = vi.spyOn(response, 'json');
    fetchMock.mockResolvedValueOnce(response);

    const result = await countChatTokens(MESSAGES);

    expect(result).toEqual({
      outcome: 'unavailable',
      errorKind,
      httpStatus: status,
      durationMs: expect.any(Number),
    });
    expect(text).not.toHaveBeenCalled();
    expect(jsonRead).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoSentinels(result);
  });

  it.each([301, 302, 307, 308])('HTTP %d redirect → redirect, not followed', async (status) => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status, headers: { location: 'https://attacker.example/' } }),
    );
    const result = await countChatTokens(MESSAGES);
    expect(result).toEqual({
      outcome: 'unavailable',
      errorKind: 'redirect',
      durationMs: expect.any(Number),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an opaque redirect response → redirect', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 0,
      type: 'opaqueredirect',
      body: null,
    } as Response);
    expect(await countChatTokens(MESSAGES)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'redirect',
    });
  });

  it('a fetch exception → network, without its message', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError(`${EXCEPTION} ${KEY}`));
    const result = await countChatTokens(MESSAGES);
    expect(result).toEqual({
      outcome: 'unavailable',
      errorKind: 'network',
      durationMs: expect.any(Number),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoSentinels(result);
  });

  it('a body that fails while streaming → network', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({ start: (controller) => controller.error(new Error(EXCEPTION)) }),
        { status: 200 },
      ),
    );
    const result = await countChatTokens(MESSAGES);
    expect(result).toMatchObject({ outcome: 'unavailable', errorKind: 'network' });
    expectNoSentinels(result);
  });

  it('a bug while handling the response → unexpected, without its message', async () => {
    fetchMock.mockResolvedValueOnce({
      get ok(): boolean {
        throw new Error(EXCEPTION);
      },
    } as Response);
    const result = await countChatTokens(MESSAGES);
    expect(result).toMatchObject({ outcome: 'unavailable', errorKind: 'unexpected' });
    expectNoSentinels(result);
  });
});

// --- Response validation --------------------------------------------------------------------

describe('countChatTokens — strict response validation', () => {
  it.each([
    ['missing totalTokens', '{"cachedContentTokenCount":3}'],
    ['numeric string', '{"totalTokens":"120"}'],
    ['negative', '{"totalTokens":-1}'],
    ['zero', '{"totalTokens":0}'],
    ['fractional', '{"totalTokens":12.5}'],
    ['Infinity (1e400)', '{"totalTokens":1e400}'],
    ['unsafe integer', '{"totalTokens":9007199254740993}'],
    ['null totalTokens', '{"totalTokens":null}'],
    ['boolean totalTokens', '{"totalTokens":true}'],
    ['nested object', '{"totalTokens":{"value":5}}'],
    ['NaN literal', '{"totalTokens":NaN}'],
    ['null', 'null'],
    ['array', '[{"totalTokens":5}]'],
    ['number', '5'],
    ['string', '"5"'],
    ['boolean', 'true'],
    ['invalid JSON', `{${PROVIDER_BODY}`],
    ['truncated', '{"totalTokens": 12'],
    ['empty body', ''],
  ])('%s → invalid-response', async (_, body) => {
    fetchMock.mockResolvedValueOnce(json(body));
    const result = await countChatTokens(MESSAGES);
    expect(result).toEqual({
      outcome: 'unavailable',
      errorKind: 'invalid-response',
      durationMs: expect.any(Number),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoSentinels(result);
  });
});

// --- Deadline and cancellation --------------------------------------------------------------

describe('countChatTokens — deadline and cancellation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it('times out before the response headers and cancels the request', async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);

    const counting = countChatTokens(MESSAGES);
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS - 1);
    expect(sentSignal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await counting).toEqual({
      outcome: 'unavailable',
      errorKind: 'timeout',
      durationMs: expect.any(Number),
    });
    expect(sentSignal().aborted).toBe(true);
    pending.resolve(json({ totalTokens: 99 })); // late success changes nothing
    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out while reading the body (the deadline covers the whole operation)', async () => {
    fetchMock.mockResolvedValueOnce(stalledBody());
    const counting = countChatTokens(MESSAGES);
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS);
    expect(await counting).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
    expect(sentSignal().aborted).toBe(true);
  });

  it('a late failure after the timeout is not an unhandled rejection', async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const counting = countChatTokens(MESSAGES);
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS);
    expect(await counting).toMatchObject({ errorKind: 'timeout' });
    pending.reject(new Error(EXCEPTION)); // Vitest fails the run on unhandled rejections
    await Promise.resolve();
  });

  it('caller aborts during fetch → aborted (not timeout), request cancelled', async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const controller = new AbortController();

    const counting = countChatTokens(MESSAGES, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error(REASON));

    const result = await counting;
    expect(result).toEqual({ outcome: 'aborted', durationMs: expect.any(Number) });
    expect(sentSignal().aborted).toBe(true);
    expectNoSentinels(result);
    pending.resolve(json({ totalTokens: 99 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('caller aborts while the body is being read → aborted', async () => {
    fetchMock.mockResolvedValueOnce(stalledBody());
    const controller = new AbortController();
    const counting = countChatTokens(MESSAGES, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort('SENTINEL-ABORT-REASON-e5a1');
    expect(await counting).toMatchObject({ outcome: 'aborted' });
  });

  it('a caller abort after the timeout does not change the result', async () => {
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const controller = new AbortController();
    const counting = countChatTokens(MESSAGES, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS);
    controller.abort();
    expect(await counting).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
  });

  it('removes its caller listener and timer on every path', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');

    fetchMock.mockResolvedValueOnce(json({ totalTokens: 7 }));
    await countChatTokens(MESSAGES, { signal: controller.signal });
    fetchMock.mockResolvedValueOnce(json('oops', 500));
    await countChatTokens(MESSAGES, { signal: controller.signal });
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const timingOut = countChatTokens(MESSAGES, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS);
    await timingOut;

    expect(add).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledTimes(3);
    for (const [index, call] of add.mock.calls.entries()) {
      expect(remove.mock.calls[index][1]).toBe(call[1]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('concurrent counts are independent', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const abortFirst = new AbortController();

    const a = countChatTokens(MESSAGES, { signal: abortFirst.signal });
    const b = countChatTokens(MESSAGES);
    const [signalA, signalB] = fetchMock.mock.calls.map(([, init]) => init?.signal as AbortSignal);

    abortFirst.abort();
    expect(await a).toMatchObject({ outcome: 'aborted' });
    expect(signalA.aborted).toBe(true);
    expect(signalB.aborted).toBe(false);

    second.resolve(json({ totalTokens: 55 }));
    expect(await b).toMatchObject({ outcome: 'counted', inputTokens: 55 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('each call gets its own full deadline', async () => {
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const early = countChatTokens(MESSAGES);
    await vi.advanceTimersByTimeAsync(1_000);
    const late = deferred<Response>();
    fetchMock.mockReturnValueOnce(late.promise);
    const later = countChatTokens(MESSAGES);
    await vi.advanceTimersByTimeAsync(TOKEN_COUNT_TIMEOUT_MS - 1_000);
    expect(await early).toMatchObject({ errorKind: 'timeout' });
    late.resolve(json({ totalTokens: 8 }));
    expect(await later).toMatchObject({ outcome: 'counted', inputTokens: 8 });
  });
});
