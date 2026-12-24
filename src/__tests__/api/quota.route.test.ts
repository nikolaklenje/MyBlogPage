/**
 * /api/chat tier (visitor) quotas end to end: the real handler on a local HTTP server, the real
 * @upstash/redis client and quota code against `fakeUpstash`'s TypeScript models of the count
 * admission and generation reservation scripts, real supabase-js against a fake Supabase Auth
 * server, and a mock model that counts provider calls. The Lua scripts themselves are covered
 * by the live suites; application-wide capacity is in `globalQuota.route.test.ts`.
 *
 * A visitor already at a limit is now refused by the count admission's read-only pre-check
 * (before `countTokens`), with the same 429 contract as a refusal by the reservation.
 *
 * The client IP comes from `x-real-ip` here (a simulated Vercel deployment), so tests can
 * change it; Redis's clock is the fake's `quota.nowMs`, fixed at 12:00 UTC today unless a
 * test moves it, so every Retry-After is exact.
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
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { installFakeSupabaseAuth, makeToken } from '@/__tests__/helpers/fakeSupabaseAuth';
import type { FakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import { dayKey, getChatQuotaKeyBase, utcDay } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';
import { fakeTokenCount, resetFakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';
import { pinClockToWindowMiddle } from '@/__tests__/helpers/fakeUpstash';

// SIMULATED token counting (no Gemini traffic): every request counts as a fixed in-budget
// number unless a test overrides `fakeTokenCount.handler`.
vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

// The real conversion, optionally held open by a test (`conversion.gate`) so a disconnect can
// be placed deterministically between conversion and reservation.
const conversion = vi.hoisted(() => ({
  gate: undefined as Promise<void> | undefined,
  calls: 0,
}));
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    convertToModelMessages: async (...args: Parameters<typeof actual.convertToModelMessages>) => {
      conversion.calls++;
      const result = await actual.convertToModelMessages(...args);
      await conversion.gate;
      return result;
    },
  };
});

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, getChatModel: vi.fn() };
});

const DAY_MS = 86_400_000;
const SECRET = Buffer.from(FAKE_HMAC_SECRET, 'base64');

// Every log from count admission on carries the request's random correlation ID (Task 3.6.4).
const REQUEST_ID = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
);
const IP_A = '203.0.113.10';
const IP_B = '198.51.100.20';

/** 12:00 UTC on the real current day: always within the 24 h skew cutoff of the app clock. */
const NOON = utcDay(Date.now()) * DAY_MS + DAY_MS / 2;

let providerCalls = 0;
let providerFails = false;

function countingModel() {
  return new MockLanguageModelV4({
    doStream: async () => {
      providerCalls++;
      if (providerFails) throw new Error('provider exploded');
      return {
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
      };
    },
  });
}

type RequestObserver = { closed: Promise<void>; handled: Promise<void> };
let observeRequest: ((observer: RequestObserver) => void) | undefined;
let upstash: FakeUpstash;
let auth: FakeSupabaseAuth;
let server: TestApiServer;
let getChatModel: ReturnType<typeof vi.fn>;
let consoleSpies: ReturnType<typeof vi.spyOn>[];
let redisNow: number;
const responseBodies: string[] = [];

async function startServer() {
  vi.resetModules();
  const model = await import('@/library/ai/model');
  getChatModel = vi.mocked(model.getChatModel);
  getChatModel.mockImplementation(() => countingModel());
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
  // A simulated Vercel deployment: `x-real-ip` is the trusted client IP, so tests can vary it.
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  observeRequest = undefined;
  conversion.gate = undefined;
  conversion.calls = 0;
  providerCalls = 0;
  providerFails = false;
  responseBodies.length = 0;
  upstash = installFakeUpstash();
  // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
  // for the namespace this code resolves, after the env stubs above.
  upstash.setChatSwitch(getKeyNamespace(), 'enabled');
  redisNow = NOON;
  upstash.quota.nowMs = () => redisNow;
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

type PostOptions = { ip?: string; token?: string; body?: unknown; signal?: AbortSignal };

function postChat({ ip = IP_A, token, body = validBody, signal }: PostOptions = {}) {
  return fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': ip,
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
    signal,
  });
}

type Outcome = { status: number; body: string; retryAfter: string | null };

/** Sends a request and reads the whole response (kept for the leak check). */
async function send(options?: PostOptions): Promise<Outcome> {
  const res = await postChat(options);
  const body = await res.text();
  responseBodies.push(body);
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
}

async function sendMany(count: number, options?: PostOptions): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < count; i++) statuses.push((await send(options)).status);
  return statuses;
}

function expect429(outcome: Outcome, code: string, retryAfterSeconds: number) {
  expect(outcome.status).toBe(429);
  expect(outcome.retryAfter).toBe(String(retryAfterSeconds));
  expect(JSON.parse(outcome.body)).toEqual({
    error: code === 'daily_quota_exceeded' ? 'Daily message limit reached' : 'Too many requests',
    code,
    retryAfterSeconds,
  });
}

const allLogs = () => JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));

/** The metadata objects of every log entry with this label, in order. */
const logEntries = (label: string) =>
  consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .filter(([first]) => first === label)
    .map(([, entry]) => entry as Record<string, unknown>);

/** One log label per quota stage; `outcome` tells the cases apart. */
const admissionLogs = (outcome?: string) =>
  logEntries('[chat] count admission').filter((e) => !outcome || e.outcome === outcome);
const reservationLogs = (outcome?: string) =>
  logEntries('[chat] generation reservation').filter((e) => !outcome || e.outcome === outcome);

const keyBase = (subject: QuotaSubject) => getChatQuotaKeyBase(subject, SECRET) ?? 'missing';
const todayKey = (subject: QuotaSubject) => dayKey(keyBase(subject), utcDay(redisNow));
const dailyCount = (subject: QuotaSubject) => upstash.quota.days.get(todayKey(subject)) ?? 0;
const ANON_A: QuotaSubject = { tier: 'anonymous', ipSubject: IP_A };
const userSubject = (userId: string): QuotaSubject => ({ tier: 'authenticated', userId });

const secondsUntilMidnight = (ms: number) => Math.ceil(((utcDay(ms) + 1) * DAY_MS - ms) / 1000);

describe('/api/chat tier quotas: identity and reservation', () => {
  it('reserves once for an anonymous visitor, keyed by the IP pseudonym, with anonymous limits', async () => {
    const outcome = await send();

    expect(outcome.status).toBe(200);
    expect(outcome.body).toContain('Hi!');
    expect(providerCalls).toBe(1);
    const calls = upstash.quotaCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].keys[0]).toBe(
      `nicode:preview:quota:chat:anon:${pseudonymizeSubject(IP_A, SECRET)}:min`,
    );
    expect(calls[0].args.slice(0, 3)).toEqual(['2', '5', '60000']);
    expect(calls[0].args[9]).toBe('1280000'); // 100 × 300 + 500 × 2,500
    expect(dailyCount(ANON_A)).toBe(1);
    // The admission read the same visitor keys, with the same tier limits.
    expect(upstash.admissionCalls()).toHaveLength(1);
    expect(upstash.admissionCalls()[0].keys.slice(0, 4)).toEqual(calls[0].keys.slice(0, 4));
    expect(upstash.admissionCalls()[0].args.slice(0, 2)).toEqual(['2', '5']);
    expect(admissionLogs()).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'admitted',
        tier: 'anonymous',
        globalUsedToday: 1,
        clockSkewMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
    ]);
    expect(reservationLogs()).toEqual([
      {
        requestId: admissionLogs()[0].requestId, // the same request, the same ID
        outcome: 'reserved',
        tier: 'anonymous',
        reservedCostNanoUsd: Number(calls[0].args[9]), // exactly the script's cost argument
        clockSkewMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
    ]);
  });

  it('reserves once for a signed-in user, keyed only by the verified user ID, with authenticated limits', async () => {
    const user = auth.issue();

    const outcome = await send({ token: user.token });

    expect(outcome.status).toBe(200);
    expect(providerCalls).toBe(1);
    const calls = upstash.quotaCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].keys[0]).toBe(
      `nicode:preview:quota:chat:user:${pseudonymizeUserId(user.id, SECRET)}:min`,
    );
    expect(calls[0].args.slice(0, 3)).toEqual(['5', '30', '60000']);
    expect(dailyCount(userSubject(user.id))).toBe(1);
    expect(upstash.admissionCalls()[0].keys[0]).toBe(calls[0].keys[0]);
    expect(upstash.admissionCalls()[0].args.slice(0, 2)).toEqual(['5', '30']);
    expect(reservationLogs()).toEqual([
      expect.objectContaining({ outcome: 'reserved', tier: 'authenticated' }),
    ]);
  });

  it('ignores client-supplied identity, tier and quota settings', async () => {
    const victim = auth.issue();
    const forged = {
      ...validBody,
      userId: victim.id,
      tier: 'authenticated',
      quota: { requestsPerMinute: 1000, messagesPerDay: 1000 },
    };

    const outcome = await send({ body: forged });

    expect(outcome.status).toBe(200);
    expect(upstash.quotaCalls()[0].keys[0]).toContain(':quota:chat:anon:');
    expect(upstash.quotaCalls()[0].args.slice(0, 2)).toEqual(['2', '5']);
    expect(dailyCount(userSubject(victim.id))).toBe(0);
    expect(dailyCount(ANON_A)).toBe(1);
  });

  it("keeps a signed-in user's quota across IP changes, separate from the anonymous quota", async () => {
    const user = auth.issue();

    expect(await sendMany(5, { token: user.token, ip: IP_A })).toEqual(Array(5).fill(200));
    // A new IP does not reset the user's per-minute limit…
    expect429(await send({ token: user.token, ip: IP_B }), 'rate_limited', 60);
    // …and the user's usage never touches either IP's anonymous quota.
    expect(await sendMany(2, { ip: IP_A })).toEqual([200, 200]);
    expect(await sendMany(2, { ip: IP_B })).toEqual([200, 200]);

    expect(dailyCount(userSubject(user.id))).toBe(5);
    expect(new Set(upstash.quotaCalls().map((c) => c.keys[0])).size).toBe(3); // user, IP A, IP B
    expect(providerCalls).toBe(9);
  });

  it('gives a visitor who signs in their own count, not the anonymous one', async () => {
    expect(await sendMany(2)).toEqual([200, 200]);
    expect((await send()).status).toBe(429); // anonymous minute limit reached on this IP

    const user = auth.issue();
    expect((await send({ token: user.token })).status).toBe(200);
    expect(dailyCount(userSubject(user.id))).toBe(1);
    expect(dailyCount(ANON_A)).toBe(2);
  });
});

describe('/api/chat tier quotas: limits and 429 responses', () => {
  it('limits an anonymous visitor to 2 per rolling minute, with an exact Retry-After', async () => {
    expect(await sendMany(2)).toEqual([200, 200]);
    redisNow = NOON + 15_000;

    expect429(await send(), 'rate_limited', 45); // the first entry leaves at NOON + 60 s
    expect(providerCalls).toBe(2);
    expect(dailyCount(ANON_A)).toBe(2); // the rejection consumed nothing
    // Refused by the pre-check: no provider count, no shared counting capacity used.
    expect(fakeTokenCount.calls).toHaveLength(2);
    expect(upstash.quotaCalls()).toHaveLength(2);
    expect(admissionLogs('visitor-limited')).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'visitor-limited',
        tier: 'anonymous',
        limit: 'minute',
        retryAfterSeconds: 45,
        clockSkewMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
    ]);

    redisNow = NOON + 60_001;
    expect((await send()).status).toBe(200);
    expect(providerCalls).toBe(3);
  });

  it('limits a signed-in user to 5 per rolling minute', async () => {
    const user = auth.issue();

    expect(await sendMany(5, { token: user.token })).toEqual(Array(5).fill(200));
    expect429(await send({ token: user.token }), 'rate_limited', 60);
    expect(providerCalls).toBe(5);
  });

  it('limits an anonymous visitor to 5 per UTC day, resetting at midnight', async () => {
    for (const [i, minute] of [0, 1, 2].entries()) {
      redisNow = NOON + minute * 61_000;
      expect(await sendMany(i < 2 ? 2 : 1)).toEqual(i < 2 ? [200, 200] : [200]);
    }
    redisNow = NOON + 3 * 61_000;

    expect429(await send(), 'daily_quota_exceeded', secondsUntilMidnight(redisNow));
    expect(providerCalls).toBe(5);
    expect(dailyCount(ANON_A)).toBe(5);
    expect(fakeTokenCount.calls).toHaveLength(5); // the refused request was never counted
    expect(admissionLogs('visitor-limited')).toEqual([
      expect.objectContaining({ tier: 'anonymous', limit: 'daily' }),
    ]);

    redisNow = (utcDay(NOON) + 1) * DAY_MS; // 00:00:00.000 UTC: a new day, a new counter
    expect((await send()).status).toBe(200);
    expect(providerCalls).toBe(6);
  });

  it('limits a signed-in user to 30 per UTC day', async () => {
    const user = auth.issue();
    upstash.quota.days.set(todayKey(userSubject(user.id)), 29);

    expect((await send({ token: user.token })).status).toBe(200);
    expect429(
      await send({ token: user.token }),
      'daily_quota_exceeded',
      secondsUntilMidnight(NOON),
    );
    expect(providerCalls).toBe(1);
    expect(dailyCount(userSubject(user.id))).toBe(30);
  });

  it('reports the daily quota (not the minute limit) when both are exhausted', async () => {
    expect(await sendMany(2)).toEqual([200, 200]); // the minute is now full
    upstash.quota.days.set(todayKey(ANON_A), 5);

    expect429(await send(), 'daily_quota_exceeded', 43_200);
    expect(providerCalls).toBe(2);
  });
});

describe('/api/chat tier quotas: concurrency', () => {
  it('admits exactly 2 of 10 concurrent anonymous requests from one IP', async () => {
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => send()));

    expect(outcomes.filter((o) => o.status === 200)).toHaveLength(2);
    for (const o of outcomes.filter((o) => o.status !== 200)) expect429(o, 'rate_limited', 60);
    expect(providerCalls).toBe(2);
    expect(dailyCount(ANON_A)).toBe(2);
    // Every request was admitted or refused by the pre-check; whoever passed it raced at the
    // reservation, which alone decides. The pre-check is advisory, so how many pass varies.
    expect(upstash.admissionCalls()).toHaveLength(10);
    expect(upstash.quotaCalls().length + admissionLogs('visitor-limited').length).toBe(10);
    expect(fakeTokenCount.calls).toHaveLength(upstash.quotaCalls().length);
  });

  it('admits exactly 5 of 10 concurrent requests from one signed-in user', async () => {
    const user = auth.issue();

    const statuses = await Promise.all(
      Array.from({ length: 10 }, async () => (await send({ token: user.token })).status),
    );

    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(providerCalls).toBe(5);
    expect(dailyCount(userSubject(user.id))).toBe(5);
  });

  it('never exceeds the daily quota under concurrency (one slot left → one admitted)', async () => {
    upstash.quota.days.set(todayKey(ANON_A), 4);

    const outcomes = await Promise.all(Array.from({ length: 5 }, () => send()));

    expect(outcomes.filter((o) => o.status === 200)).toHaveLength(1);
    for (const o of outcomes.filter((o) => o.status !== 200)) {
      expect429(o, 'daily_quota_exceeded', 43_200);
    }
    expect(dailyCount(ANON_A)).toBe(5);
    expect(providerCalls).toBe(1);
  });

  it('still enforces the per-IP limiter independently: 10 users with fresh quotas, one IP', async () => {
    const users = Array.from({ length: 11 }, () => auth.issue());

    const outcomes: Outcome[] = [];
    for (const user of users) outcomes.push(await send({ token: user.token }));

    expect(outcomes.slice(0, 10).map((o) => o.status)).toEqual(Array(10).fill(200));
    const limited = outcomes[10];
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toMatchObject({ code: 'rate_limited' });
    expect(Number(limited.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(upstash.quotaCalls()).toHaveLength(10); // the IP-limited request never reserved
    expect(upstash.admissionCalls()).toHaveLength(10); // …nor was admitted to counting
    expect(auth.calls).toHaveLength(10); // …nor reached identity verification
    expect(providerCalls).toBe(10);
  });
});

describe('/api/chat tier quotas: failures fail closed', () => {
  const unavailable = { error: 'Service unavailable' };

  it.each<[string, (command: RedisCommand) => Response | Promise<Response>, string]>([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['an Upstash 500', () => json(500, { error: 'ERR internal quota detail' }), 'response'],
    ['a reply outside the contract', () => json(200, { result: [1, 5] }), 'invalid-result'],
    ['a corrupt counter', () => json(200, { result: [11, Date.now()] }), 'invalid-state'],
    ['a clock-skew rejection', () => json(200, { result: [12, Date.now()] }), 'clock-skew'],
  ])('returns 503 on %s, without a provider call', async (_label, respond, errorKind) => {
    upstash.quotaScript = respond;

    const outcome = await send();

    expect(outcome.status).toBe(503);
    expect(JSON.parse(outcome.body)).toEqual(unavailable);
    expect(providerCalls).toBe(0);
    expect(reservationLogs()).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'unavailable',
        tier: 'anonymous',
        errorKind,
        durationMs: expect.any(Number),
      },
    ]);
    expect(allLogs()).not.toContain('ERR internal quota detail');
    expect(logEntries('[chat] completion')).toEqual([]); // no confirmed reservation
  });

  it('returns 503 within ~1 s when the quota store hangs', async () => {
    upstash.quotaScript = (_command, signal) => hangUntilAborted(signal);
    const startedAt = performance.now();

    const outcome = await send();
    const elapsedMs = performance.now() - startedAt;

    expect(outcome.status).toBe(503);
    expect(elapsedMs).toBeGreaterThanOrEqual(990);
    expect(elapsedMs).toBeLessThan(1_500);
    expect(providerCalls).toBe(0);
    expect(reservationLogs()).toEqual([
      expect.objectContaining({ outcome: 'unavailable', errorKind: 'timeout' }),
    ]);
  });

  it('consumes the attempt when the provider fails after the reservation (no refund)', async () => {
    providerFails = true;

    const failed = await send();
    expect(failed.status).toBe(200); // headers were sent; the stream carries a generic error
    expect(failed.body).toContain('"type":"error"');
    expect(providerCalls).toBeGreaterThanOrEqual(1);
    expect(dailyCount(ANON_A)).toBe(1);

    providerFails = false;
    expect((await send()).status).toBe(200);
    expect429(await send(), 'rate_limited', 60); // the failed attempt still counts
    expect(dailyCount(ANON_A)).toBe(2);
  });
});

describe('/api/chat tier quotas: no reservation for requests that fail earlier', () => {
  it('does not reserve for an invalid body', async () => {
    expect((await send({ body: { messages: 'nope' } })).status).toBe(400);
    expect(upstash.admissionCalls()).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
  });

  it('does not reserve for invalid credentials (never silently anonymous)', async () => {
    expect((await send({ token: makeToken() })).status).toBe(401);
    expect(upstash.admissionCalls()).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(dailyCount(ANON_A)).toBe(0);
  });

  it('does not reserve when the model is not configured', async () => {
    const { ModelConfigurationError } = await import('@/library/ai/model');
    getChatModel.mockImplementation(() => {
      throw new ModelConfigurationError('GOOGLE_GENERATIVE_AI_API_KEY is not configured');
    });

    const outcome = await send();

    expect(outcome.status).toBe(500);
    expect(JSON.parse(outcome.body)).toEqual({ error: 'Server configuration error' });
    expect(upstash.admissionCalls()).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
  });
});

describe('/api/chat tier quotas: client disconnects', () => {
  it('does not reserve if the client disconnects before the reservation', async () => {
    const user = auth.issue();
    let releaseAuth!: () => void;
    auth.handler = (token, signal) =>
      new Promise<Response>((resolve) => {
        releaseAuth = () => resolve(auth.byRegistry(token, signal));
      });
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat({ token: user.token, signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(auth.calls).toHaveLength(1));
    client.abort();
    await observer.closed;
    releaseAuth();
    await observer.handled;
    await request;

    expect(upstash.admissionCalls()).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(allLogs()).toContain('[chat] client disconnected before generation');
  });

  it('does not reserve if the client disconnects during message conversion', async () => {
    let releaseConversion!: () => void;
    conversion.gate = new Promise<void>((resolve) => (releaseConversion = resolve));
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(conversion.calls).toBe(1)); // conversion in flight
    client.abort();
    await observer.closed; // the server has seen the disconnect…
    releaseConversion(); // …before conversion completes
    await observer.handled;
    await request;

    expect(getChatModel).toHaveBeenCalledTimes(1);
    expect(upstash.admissionCalls()).toHaveLength(0); // no counting capacity used either
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(dailyCount(ANON_A)).toBe(0);
    expect(providerCalls).toBe(0);
    expect(allLogs()).toContain('[chat] client disconnected before count admission');
  });

  it('does not start generation if the client disconnects during the reservation (still consumed)', async () => {
    let releaseQuota!: () => void;
    upstash.quotaScript = (command, signal) =>
      new Promise<Response>((resolve) => {
        releaseQuota = () => resolve(upstash.quotaModel(command, signal));
      });
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(upstash.quotaCalls()).toHaveLength(1)); // reservation in flight
    client.abort();
    await observer.closed; // the server has seen the disconnect…
    releaseQuota(); // …before Redis reserves the attempt
    await observer.handled;
    await request;

    expect(providerCalls).toBe(0);
    expect(getChatModel).toHaveBeenCalledTimes(1); // resolved before reserving, never streamed
    expect(dailyCount(ANON_A)).toBe(1); // no refund
    expect(allLogs()).toContain('[chat] client disconnected after generation reservation');
    // The reservation stands, so it gets exactly one terminal event: not-started, with the
    // reserved estimate and no usage (Task 3.6.4).
    expect(logEntries('[chat] completion')).toEqual([
      expect.objectContaining({
        requestId: REQUEST_ID,
        outcome: 'not-started',
        usageStatus: 'missing',
        reservedCostNanoUsd: 1_280_000,
      }),
    ]);
    expect(logEntries('[chat] completion')[0]).not.toHaveProperty('usageCostNanoUsd');
  });
});

describe('/api/chat tier quotas: privacy', () => {
  it('never exposes IPs, user IDs, tokens, pseudonyms, keys or secrets in responses or logs', async () => {
    const user = auth.issue();
    await sendMany(6, { token: user.token, ip: IP_B }); // 5 reserved, 1 minute-limited
    await sendMany(3); // anonymous: 2 reserved, 1 minute-limited
    upstash.quota.days.set(todayKey(userSubject(user.id)), 30);
    redisNow = NOON + 61_000;
    await send({ token: user.token, ip: IP_B }); // daily-limited
    upstash.quotaScript = () => json(500, { error: 'ERR boom with details' });
    redisNow = NOON + 122_000;
    await send({ ip: IP_B }); // unavailable

    const exposed = `${allLogs()}\n${responseBodies.join('\n')}`;
    for (const secret of [
      IP_A,
      IP_B,
      user.id,
      user.token,
      pseudonymizeSubject(IP_A, SECRET),
      pseudonymizeSubject(IP_B, SECRET),
      pseudonymizeUserId(user.id, SECRET) ?? 'missing',
      'nicode:',
      'quota:chat',
      FAKE_HMAC_SECRET,
      FAKE_UPSTASH_TOKEN,
      'ERR boom',
    ]) {
      expect(exposed).not.toContain(secret);
    }
    expect(reservationLogs('reserved')).toHaveLength(7);
    expect(admissionLogs('visitor-limited')).toHaveLength(3); // all three refused before counting
    expect(reservationLogs('unavailable')).toHaveLength(1);
    expect(admissionLogs('admitted')).toHaveLength(8);
  });
});
