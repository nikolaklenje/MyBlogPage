/**
 * /api/chat rate limiting end to end: the real handler on a local HTTP server, the real
 * @upstash/ratelimit + @upstash/redis code, and a fake Upstash at the fetch boundary.
 * The model is mocked, so tests can assert that no billable call happens when limited.
 */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiHandler } from 'next';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import {
  FAKE_HMAC_SECRET,
  FAKE_UPSTASH_TOKEN,
  hangUntilAborted,
  installFakeUpstash,
  json,
} from '@/__tests__/helpers/fakeUpstash';
import { getKeyNamespace } from '@/library/rateLimit/keys';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import { resetFakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';
import { pinClockToWindowMiddle } from '@/__tests__/helpers/fakeUpstash';

// SIMULATED token counting (no Gemini traffic): every request counts as a fixed in-budget
// number unless a test overrides `fakeTokenCount.handler`.
vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, getChatModel: vi.fn() };
});

const LIMIT = 10;

function replyModel() {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hi!' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'STOP' },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: undefined },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          },
        ],
      }) as ReadableStream<never>,
    }),
  });
}

let fake: FakeUpstash;
let server: TestApiServer;
let getChatModel: ReturnType<typeof vi.fn>;
let consoleSpies: ReturnType<typeof vi.spyOn>[];

/** Fresh modules per test: the limiter and its block cache are per-instance singletons. */
/** Observes the server side of each request (registered before the handler runs). */
type RequestObserver = { closed: Promise<void>; handled: Promise<void> };
let observeRequest: ((observer: RequestObserver) => void) | undefined;

async function startServer() {
  vi.resetModules();
  const model = await import('@/library/ai/model');
  getChatModel = vi.mocked(model.getChatModel);
  getChatModel.mockImplementation(() => replyModel());
  const { default: handler } = (await import('@/pages/api/chat')) as { default: NextApiHandler };
  server = await startApiServer(async (req, res) => {
    const closed = new Promise<void>((resolve) => res.once('close', () => resolve()));
    const handled = Promise.resolve(handler(req, res)).then(() => undefined);
    observeRequest?.({ closed, handled });
    await handled;
  });
}

beforeEach(async () => {
  resetFakeTokenCount();
  pinClockToWindowMiddle(); // sequential limiter counts must not cross a minute boundary
  vi.stubEnv('NODE_ENV', 'development');
  observeRequest = undefined;
  fake = installFakeUpstash();
  // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
  // for the namespace this code resolves, after the env stubs above.
  fake.setChatSwitch(getKeyNamespace(), 'enabled');
  // These tests are about the outer IP limiter (10/min). The anonymous tier quota (2/min,
  // 5/day) would reject first, so here every quota reservation succeeds; the tier limits and
  // their interplay with this limiter are tested in quota.route.test.ts.
  fake.quotaScript = () => json(200, { result: [1, Date.now(), 1] });
  consoleSpies = (['info', 'warn', 'error', 'log'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  await startServer();
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const validBody = { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] };

function postChat(
  body: unknown = validBody,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  return fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

async function drain(res: Response) {
  await res.text();
  return res.status;
}

describe('/api/chat rate limiting', () => {
  it('allows a request and streams the reply after the IP limiter and both quota scripts, in order', async () => {
    const res = await postChat();

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Hi!');
    expect(getChatModel).toHaveBeenCalledTimes(1);
    // Three HTTP round trips, one script each: IP limiter → count admission → reservation.
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'evalsha', 'evalsha']);
    const kind = (c: (typeof fake.commands)[number]) =>
      String(c[7]).includes(':global:count:')
        ? 'admission'
        : String(c[7]).includes(':global:gen:')
          ? 'reservation'
          : 'ip-limiter';
    expect(fake.commands.map(kind)).toEqual(['ip-limiter', 'admission', 'reservation']);
    expect(fake.scriptKeys()).toHaveLength(1);
    expect(fake.admissionCalls()).toHaveLength(1);
    expect(fake.quotaCalls()).toHaveLength(1);
  });

  it('returns 429 with Retry-After after 10 requests, without calling the model', async () => {
    for (let i = 0; i < LIMIT; i++) expect(await drain(await postChat())).toBe(200);

    const res = await postChat();
    const body = (await res.json()) as { error: string; code: string; retryAfterSeconds: number };
    const retryAfter = Number(res.headers.get('retry-after'));

    expect(res.status).toBe(429);
    expect(body.error).toBe('Too many requests');
    expect(body.code).toBe('rate_limited');
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(body.retryAfterSeconds).toBe(retryAfter);
    expect(getChatModel).toHaveBeenCalledTimes(LIMIT);
    expect(fake.quotaCalls()).toHaveLength(LIMIT); // the rejected request reserved nothing
  });

  it('serves repeated rejections from the block cache with no Redis command', async () => {
    for (let i = 0; i <= LIMIT; i++) await drain(await postChat());
    const commandsAfterFirstRejection = fake.commands.length;

    for (let i = 0; i < 5; i++) expect(await drain(await postChat())).toBe(429);

    expect(fake.commands.length).toBe(commandsAfterFirstRejection);
  });

  it('limits before validation: invalid requests consume tokens too', async () => {
    for (let i = 0; i < LIMIT; i++)
      expect(await drain(await postChat({ messages: 'nope' }))).toBe(400);

    expect(await drain(await postChat())).toBe(429);
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('admits exactly 10 of 15 concurrent requests within one window', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 15 }, async () => drain(await postChat())),
    );

    expect(statuses.filter((s) => s === 200)).toHaveLength(LIMIT);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(getChatModel).toHaveBeenCalledTimes(LIMIT);
    expect(fake.quotaCalls()).toHaveLength(LIMIT);
  });

  it('ignores spoofed forwarding headers: every request counts against the same key', async () => {
    for (let i = 0; i < LIMIT; i++) {
      const ip = `203.0.113.${i}`;
      await drain(await postChat(validBody, { 'x-forwarded-for': ip, 'x-real-ip': ip }));
    }
    const res = await postChat(validBody, { 'x-forwarded-for': '198.51.100.99' });

    expect(res.status).toBe(429);
    expect(
      new Set(fake.scriptKeys().map((key) => key.split(':').slice(0, -1).join(':'))).size,
    ).toBe(1);
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['an Upstash 500', () => json(500, { error: 'ERR internal' })],
    ['an invalid result', () => json(200, { result: [3, 999] })],
  ])('returns 503 on %s, without calling the model', async (_label, respond) => {
    fake.handler = respond;

    const res = await postChat();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Service unavailable' });
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('returns 503 within ~1 s when Redis hangs', async () => {
    fake.handler = (_command, signal) => hangUntilAborted(signal);
    const startedAt = performance.now();

    const res = await postChat();
    const elapsedMs = performance.now() - startedAt;

    expect(res.status).toBe(503);
    expect(elapsedMs).toBeGreaterThanOrEqual(990);
    expect(elapsedMs).toBeLessThan(1_500);
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('returns 500 (not a bypass) when the HMAC secret is missing', async () => {
    vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', undefined);

    const res = await postChat();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Server configuration error' });
    expect(getChatModel).not.toHaveBeenCalled();
    expect(fake.commands).toHaveLength(0);
  });

  it('does not rate-limit non-POST requests or the production 404', async () => {
    expect((await fetch(`${server.baseUrl}/api/chat`)).status).toBe(405);
    vi.stubEnv('NODE_ENV', 'production');
    expect(await drain(await postChat())).toBe(404);
    expect(fake.commands).toHaveLength(0);
  });

  it('never logs IPs, HMAC identifiers, keys, or credentials', async () => {
    for (let i = 0; i <= LIMIT + 1; i++) {
      await drain(await postChat(validBody, { 'x-forwarded-for': '203.0.113.50' }));
    }
    // Fresh instance (empty block cache), so the next request reaches the failing Redis.
    await server.close();
    await startServer();
    fake.handler = () => json(500, { error: 'ERR boom' });
    expect(await drain(await postChat())).toBe(503);

    const logs = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));
    const [key] = fake.scriptKeys();
    const hmacId = key.split(':').at(-2) ?? 'missing';
    for (const secret of [
      '127.0.0.1',
      '203.0.113.50',
      hmacId,
      'nicode:',
      FAKE_UPSTASH_TOKEN,
      FAKE_HMAC_SECRET,
      'ERR boom',
    ]) {
      expect(logs).not.toContain(secret);
    }
    expect(logs).toContain('[chat] rate limited');
    expect(logs).toContain('[chat] rate limit unavailable');
  });
  it('does not start generation if the client disconnects while the limiter is pending', async () => {
    // Redis answers "allowed" only after the client has gone.
    let releaseRedis!: (response: Response) => void;
    fake.handler = () => new Promise<Response>((resolve) => (releaseRedis = resolve));
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat(validBody, {}, client.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fake.commands).toHaveLength(1)); // limiter in flight
    client.abort();
    await observer.closed; // the server has seen the disconnect...
    releaseRedis(json(200, { result: [9, 10] })); // ...before the limiter allows the request
    await observer.handled;
    await request;

    expect(getChatModel).not.toHaveBeenCalled();
    const logs = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));
    expect(logs).not.toContain('[chat] completion');
    expect(logs).toContain('[chat] client disconnected before generation');
  });
});
