import { describe, expect, it, vi } from 'vitest';
import {
  createGeminiLiveFetch,
  LiveFetchRefusedError,
  MAX_LIVE_OUTPUT_TOKENS,
  type LiveFetchRefusal,
} from '@/__tests__/helpers/geminiLiveFetch';

// Network-free: `forward` is a fake, so nothing here can reach a real host.
const KEY = 'SENTINEL-API-KEY-31c9';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite';
const COUNT_URL = `${BASE}:countTokens`;
const GENERATE_URL = `${BASE}:generateContent`;
const STREAM_URL = `${BASE}:streamGenerateContent?alt=sse`;
const post = (extra: RequestInit = {}): RequestInit => ({
  method: 'POST',
  headers: { 'x-goog-api-key': KEY },
  body: '{"contents":[]}',
  ...extra,
});
/** A generation request with a valid output cap (required for generate and stream). */
const gen = (extra: RequestInit = {}, maxOutputTokens: unknown = 16): RequestInit =>
  post({ body: JSON.stringify({ contents: [], generationConfig: { maxOutputTokens } }), ...extra });

function setup(budget = { countTokens: 4, generate: 2, stream: 0 }) {
  const forward = vi.fn<typeof fetch>(async () => new Response('{}'));
  return { forward, ...createGeminiLiveFetch(budget, forward) };
}

async function expectRefused(promise: Promise<unknown>, refusal: LiveFetchRefusal) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(LiveFetchRefusedError);
  expect((error as LiveFetchRefusedError).refusal).toBe(refusal);
  const message = (error as Error).message;
  expect(message.includes(KEY), 'refusal must not contain the key').toBe(false);
  expect(message.includes('http'), 'refusal must not contain a URL').toBe(false);
}

describe('createGeminiLiveFetch', () => {
  it('forwards allowed calls unchanged, but never follows redirects', async () => {
    const { fetch, forward, traffic } = setup();
    await fetch(COUNT_URL, post());
    await fetch(GENERATE_URL, gen({ redirect: 'follow' }));
    await fetch(new URL(COUNT_URL), post({ redirect: 'manual' }));

    expect(forward).toHaveBeenCalledTimes(3);
    const [first, second, third] = forward.mock.calls;
    expect(first[0]).toBe(COUNT_URL);
    expect(first[1]).toEqual({ ...post(), redirect: 'error' });
    expect(second[0]).toBe(GENERATE_URL);
    expect(second[1]?.redirect).toBe('error'); // 'follow' is replaced
    expect(third[1]?.redirect).toBe('manual'); // the production client's own setting is kept
    expect(traffic).toEqual({ countTokens: 2, generate: 1, stream: 0 });
  });

  it.each([
    [
      'plain HTTP',
      'http://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    ['another host', 'https://attacker.example/v1beta/models/gemini-3.5-flash-lite:countTokens'],
    [
      'a look-alike host',
      'https://generativelanguage.googleapis.com.attacker.example/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    [
      'a subdomain',
      'https://x.generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    [
      'a non-default port',
      'https://generativelanguage.googleapis.com:8443/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    [
      'a user name only',
      'https://user@generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    [
      'user info',
      'https://user:pass@generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens',
    ],
    ['a query (e.g. ?key=)', `${COUNT_URL}?key=${KEY}`],
    ['a fragment', `${COUNT_URL}#x`],
    ['streaming without ?alt=sse', `${BASE}:streamGenerateContent`],
    ['streaming with another alt', `${BASE}:streamGenerateContent?alt=json`],
    ['streaming with an extra parameter', `${STREAM_URL}&key=${KEY}`],
    ['streaming with the parameter repeated', `${STREAM_URL}&alt=sse`],
    ['?alt=sse on countTokens', `${COUNT_URL}?alt=sse`],
    ['?alt=sse on generateContent', `${GENERATE_URL}?alt=sse`],
  ])('refuses %s', async (_, url) => {
    const { fetch, forward, traffic } = setup({ countTokens: 4, generate: 2, stream: 2 });
    await expectRefused(fetch(url, post()), 'unexpected-destination');
    expect(forward).not.toHaveBeenCalled();
    expect(traffic).toEqual({ countTokens: 0, generate: 0, stream: 0 });
  });

  it.each([
    [
      'another model',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:countTokens',
    ],
    [
      'a -latest alias',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
    ],
    [
      'streaming on another model',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    ],
    ['another method of the model', `${BASE}:embedContent`],
    [
      'another API version',
      'https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:countTokens',
    ],
    [
      'a path traversal',
      'https://generativelanguage.googleapis.com/v1beta/models/x/../gemini-2.5-pro:countTokens',
    ],
    ['the model listing', 'https://generativelanguage.googleapis.com/v1beta/models'],
  ])('refuses %s', async (_, url) => {
    const { fetch, forward } = setup();
    await expectRefused(fetch(url, post()), 'unexpected-endpoint');
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses non-POST methods, Request objects and invalid URLs', async () => {
    const { fetch, forward } = setup();
    await expectRefused(fetch(COUNT_URL, post({ method: 'GET' })), 'unexpected-method');
    await expectRefused(fetch(COUNT_URL), 'unexpected-method');
    await expectRefused(fetch(new Request(COUNT_URL, post()), post()), 'unsupported-input');
    await expectRefused(fetch('not a url', post()), 'invalid-url');
    expect(forward).not.toHaveBeenCalled();
  });

  it('enforces each endpoint budget separately; refusals use no budget', async () => {
    const { fetch, forward, traffic } = setup({ countTokens: 2, generate: 1, stream: 0 });
    await expectRefused(fetch(`${BASE}:embedContent`, post()), 'unexpected-endpoint');
    await fetch(COUNT_URL, post());
    await fetch(COUNT_URL, post());
    await expectRefused(fetch(COUNT_URL, post()), 'budget-exceeded');
    await fetch(GENERATE_URL, gen());
    await expectRefused(fetch(GENERATE_URL, gen()), 'budget-exceeded');

    expect(forward).toHaveBeenCalledTimes(3);
    expect(traffic).toEqual({ countTokens: 2, generate: 1, stream: 0 });
  });

  it('forwards streaming generation only with exactly ?alt=sse, within its own budget', async () => {
    const { fetch, forward, traffic } = setup({ countTokens: 1, generate: 0, stream: 1 });
    await fetch(STREAM_URL, gen());
    await expectRefused(fetch(STREAM_URL, gen()), 'budget-exceeded');
    await expectRefused(fetch(GENERATE_URL, gen()), 'budget-exceeded');
    await expectRefused(fetch(STREAM_URL, gen({ method: 'GET' })), 'unexpected-method');

    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward.mock.calls[0][0]).toBe(STREAM_URL);
    expect(forward.mock.calls[0][1]?.redirect).toBe('error');
    expect(traffic).toEqual({ countTokens: 0, generate: 0, stream: 1 });
  });

  it.each([
    ['no body', undefined],
    ['a non-string body', new Uint8Array([123, 125])],
    ['invalid JSON', '{"generationConfig":'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['no generationConfig', '{"contents":[]}'],
    ['generationConfig null', '{"generationConfig":null}'],
    ['generationConfig an array', '{"generationConfig":[]}'],
    ['no maxOutputTokens', '{"generationConfig":{}}'],
    ['maxOutputTokens null', '{"generationConfig":{"maxOutputTokens":null}}'],
    ['maxOutputTokens a string', '{"generationConfig":{"maxOutputTokens":"500"}}'],
    ['maxOutputTokens 0', '{"generationConfig":{"maxOutputTokens":0}}'],
    ['maxOutputTokens negative', '{"generationConfig":{"maxOutputTokens":-1}}'],
    ['maxOutputTokens fractional', '{"generationConfig":{"maxOutputTokens":16.5}}'],
    ['maxOutputTokens Infinity (1e400)', '{"generationConfig":{"maxOutputTokens":1e400}}'],
    ['maxOutputTokens unsafe', `{"generationConfig":{"maxOutputTokens":${2 ** 53}}}`],
    ['maxOutputTokens above 1,000', '{"generationConfig":{"maxOutputTokens":1001}}'],
    ['maxOutputTokens far above', '{"generationConfig":{"maxOutputTokens":65536}}'],
  ])('refuses generation with %s before sending it', async (_, body) => {
    const { fetch, forward, traffic } = setup({ countTokens: 1, generate: 1, stream: 1 });
    await expectRefused(fetch(STREAM_URL, post({ body })), 'invalid-output-limit');
    await expectRefused(fetch(GENERATE_URL, post({ body })), 'invalid-output-limit');
    expect(forward).not.toHaveBeenCalled();
    expect(traffic).toEqual({ countTokens: 0, generate: 0, stream: 0 }); // no budget used
  });

  it('forwards generation with caps from 1 to 1,000 (both tier caps included)', async () => {
    expect(MAX_LIVE_OUTPUT_TOKENS).toBe(1_000);
    const { fetch, forward, traffic } = setup({ countTokens: 0, generate: 2, stream: 2 });
    await fetch(GENERATE_URL, gen({}, 1));
    await fetch(GENERATE_URL, gen({}, 16));
    await fetch(STREAM_URL, gen({}, 500));
    await fetch(STREAM_URL, gen({}, 1_000));
    expect(forward).toHaveBeenCalledTimes(4);
    expect(traffic).toEqual({ countTokens: 0, generate: 2, stream: 2 });
  });

  it('does not require an output cap for countTokens', async () => {
    const { fetch, forward } = setup();
    await fetch(COUNT_URL, post({ body: '{"contents":[]}' }));
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('refuses streaming when its budget is zero (the default for the 3.4.3 suite)', async () => {
    const { fetch, forward } = setup();
    await expectRefused(fetch(STREAM_URL, gen()), 'budget-exceeded');
    expect(forward).not.toHaveBeenCalled();
  });
});
