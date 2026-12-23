/**
 * /api/chat identity verification end to end: the real handler on a local HTTP server, the
 * real rate limiter (fake Upstash), and real supabase-js against a fake Supabase Auth server.
 * The model is mocked, so tests can assert that rejected requests never reach generation.
 */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiHandler } from 'next';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { FAKE_UPSTASH_TOKEN, installFakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import { getKeyNamespace } from '@/library/rateLimit/keys';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import {
  FAKE_SUPABASE_ANON_KEY,
  gotrueError,
  installFakeSupabaseAuth,
  makeToken,
} from '@/__tests__/helpers/fakeSupabaseAuth';
import type { FakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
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

type RequestObserver = { closed: Promise<void>; handled: Promise<void> };
let observeRequest: ((observer: RequestObserver) => void) | undefined;
let upstash: FakeUpstash;
let auth: FakeSupabaseAuth;
let server: TestApiServer;
let getChatModel: ReturnType<typeof vi.fn>;
let consoleSpies: ReturnType<typeof vi.spyOn>[];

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
  upstash = installFakeUpstash();
  // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
  // for the namespace this code resolves, after the env stubs above.
  upstash.setChatSwitch(getKeyNamespace(), 'enabled');
  auth = installFakeSupabaseAuth(); // delegates non-Auth URLs to the Upstash fake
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

function postChat(token?: string, body: unknown = validBody, signal?: AbortSignal) {
  return fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
    signal,
  });
}

const logs = () => JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));
/** The `identity` field of each completion log, in order. */
const completionIdentities = () =>
  consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .filter(([label]) => label === '[chat] completion')
    .map(([, entry]) => (entry as { identity: string }).identity);

describe('/api/chat identity', () => {
  it('serves a request without credentials as anonymous, with no Auth call', async () => {
    const res = await postChat();

    expect(res.status).toBe(200);
    await res.text();
    expect(auth.calls).toHaveLength(0);
    expect(completionIdentities()).toEqual(['anonymous']);
  });

  it('serves a valid token as authenticated', async () => {
    const { token } = auth.issue();

    const res = await postChat(token);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Hi!');
    expect(completionIdentities()).toEqual(['authenticated']);
  });

  it('returns 401 for an invalid token (never silently anonymous), without generation', async () => {
    const res = await postChat(makeToken());

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('returns 401 for an expired token without calling Auth', async () => {
    const res = await postChat(makeToken({ exp: Math.floor(Date.now() / 1000) - 60 }));

    expect(res.status).toBe(401);
    expect(auth.calls).toHaveLength(0);
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('ignores identity claims in the request body', async () => {
    const victim = auth.issue();
    const forgedBody = {
      userId: victim.id,
      user: { id: victim.id, role: 'authenticated' },
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hi' }],
          metadata: { userId: victim.id },
        },
      ],
    };

    const res = await postChat(undefined, forgedBody);

    expect(res.status).toBe(200);
    await res.text();
    expect(completionIdentities()).toEqual(['anonymous']);
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['an Auth 500', () => gotrueError(500, 'unexpected_failure')],
    ['Auth rate limiting', () => gotrueError(429, 'over_request_rate_limit')],
  ])('returns 503 on %s, without generation', async (_label, respond) => {
    auth.handler = respond;

    const res = await postChat(makeToken());

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Service unavailable' });
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('returns 503 within ~1.5 s when Auth hangs', async () => {
    auth.handler = (_token, signal) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    const startedAt = performance.now();

    const res = await postChat(makeToken());

    expect(res.status).toBe(503);
    expect(performance.now() - startedAt).toBeLessThan(1_700);
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('checks the rate limit first and validation second: neither costs an Auth call', async () => {
    expect((await postChat(makeToken(), { messages: 'nope' })).status).toBe(400);
    expect(auth.calls).toHaveLength(0);

    for (let i = 0; i < 9; i++) await (await postChat()).text();
    const limited = await postChat(makeToken());

    expect(limited.status).toBe(429);
    expect(auth.calls).toHaveLength(0);
    expect(upstash.commands.length).toBeGreaterThan(0);
  });

  it('does not start generation if the client disconnects while Auth is pending', async () => {
    const { id, token } = auth.issue();
    let releaseAuth!: () => void;
    auth.handler = (t, signal) =>
      new Promise<Response>((resolve) => {
        releaseAuth = () => resolve(auth.byRegistry(t, signal));
      });
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat(token, validBody, client.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(auth.calls).toHaveLength(1)); // verification in flight
    client.abort();
    await observer.closed;
    releaseAuth(); // Auth now says "valid user" — but the client is gone
    await observer.handled;
    await request;

    expect(getChatModel).not.toHaveBeenCalled();
    expect(logs()).toContain('[chat] client disconnected before generation');
    expect(logs()).not.toContain(id);
  });

  it('serves concurrent requests from different users, each with its own identity', async () => {
    const users = Array.from({ length: 8 }, () => auth.issue());
    auth.handler = async (token, signal) => {
      await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 30)));
      return auth.byRegistry(token, signal);
    };

    const statuses = await Promise.all(
      users.map(async (u) => {
        const res = await postChat(u.token);
        await res.text();
        return res.status;
      }),
    );

    expect(statuses).toEqual(Array(8).fill(200));
    expect(auth.calls.map((c) => c.token).sort()).toEqual(users.map((u) => u.token).sort());
    expect(completionIdentities()).toEqual(Array(8).fill('authenticated'));
  });

  it('never logs tokens, user IDs, emails, keys, or Auth error messages', async () => {
    const valid = auth.issue();
    await (await postChat(valid.token)).text();
    const rejected = makeToken();
    await (await postChat(rejected)).text();
    auth.handler = () => gotrueError(500, 'unexpected_failure');
    await (await postChat(makeToken())).text();

    const output = logs();
    for (const secret of [
      valid.token,
      valid.id,
      `${valid.id}@example.test`,
      rejected,
      FAKE_SUPABASE_ANON_KEY,
      FAKE_UPSTASH_TOKEN,
      'fake bad_jwt detail',
      'fake unexpected_failure detail',
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('[chat] auth rejected');
    expect(output).toContain('"reason":"bad_jwt"');
    expect(output).toContain('[chat] auth unavailable');
  });
});
