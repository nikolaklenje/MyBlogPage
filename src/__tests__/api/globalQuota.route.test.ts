/**
 * /api/chat application-wide capacity end to end (Task 3.5.4): the count admission before
 * `countTokens` (global counting limits + a read-only visitor pre-check) and the generation
 * reservation after the input budget (visitor + global generation limits), through the real
 * handler, the real @upstash/redis client and quota code against `fakeUpstash`'s models of
 * both scripts, real supabase-js against a fake Auth server, simulated token counting and a
 * mock model that counts provider calls. No network beyond localhost; no Gemini.
 *
 * Shared limits (CHAT_GLOBAL_POLICY): counting 20 / rolling minute, 200 / UTC day;
 * generation 10 / rolling minute, 100 / UTC day. Exhausted → 503 `capacity_exhausted`.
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
import { dayKey, getChatQuotaKeyBase, utcDay, utcDayLabel } from '@/library/rateLimit/chatQuota';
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

// Mutable stand-in for CHAT_TIMEOUT (production values, restored before each test) so the
// timeout scenario can use a millisecond budget instead of waiting 15 s.
const PRODUCTION_TIMEOUT = { totalMs: 60_000, firstChunkMs: 15_000, chunkMs: 15_000 };
const testTimeout = vi.hoisted(() => ({ totalMs: 60_000, firstChunkMs: 15_000, chunkMs: 15_000 }));

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, CHAT_TIMEOUT: testTimeout, getChatModel: vi.fn() };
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

/**
 * A provider that sends `chunks` and then never sends another byte or closes, so only a client
 * disconnect or a configured timeout can end the request (deterministic: no race on timing).
 * Records the provider abort signal.
 */
function stallingModel(chunks: unknown[], onSignal: (signal: AbortSignal | undefined) => void) {
  return new MockLanguageModelV4({
    doStream: async (options) => {
      providerCalls++;
      onSignal(options.abortSignal);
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
  Object.assign(testTimeout, PRODUCTION_TIMEOUT);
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
const completionLogs = () => logEntries('[chat] completion');

const keyBase = (subject: QuotaSubject) => getChatQuotaKeyBase(subject, SECRET) ?? 'missing';
const todayKey = (subject: QuotaSubject) => dayKey(keyBase(subject), utcDay(redisNow));
const dailyCount = (subject: QuotaSubject) => upstash.quota.days.get(todayKey(subject)) ?? 0;
const ANON_A: QuotaSubject = { tier: 'anonymous', ipSubject: IP_A };
const userSubject = (userId: string): QuotaSubject => ({ tier: 'authenticated', userId });

const secondsUntilMidnight = (ms: number) => Math.ceil(((utcDay(ms) + 1) * DAY_MS - ms) / 1000);

const NS = 'nicode:preview:quota:chat:global';
const COUNT_MIN = `${NS}:count:min`;
const GEN_MIN = `${NS}:gen:min`;
const countDay = () => `${NS}:count:day:${utcDayLabel(utcDay(redisNow))}`;
const genDay = () => `${NS}:gen:day:${utcDayLabel(utcDay(redisNow))}`;
const day = (key: string) => upstash.quota.days.get(key) ?? 0;
const minuteSize = (key: string) => upstash.quota.minutes.get(key)?.size ?? 0;
/** `n` entries in a minute log, the oldest at `oldestMs`, 1 ms apart. */
const seedMinute = (key: string, n: number, oldestMs: number) =>
  upstash.quota.minutes.set(
    key,
    new Map(Array.from({ length: n }, (_, i) => [`seed-${i}`, oldestMs + i])),
  );
const visitorMinuteKey = (subject: QuotaSubject) => `${keyBase(subject)}:min`;

const CAPACITY_MESSAGE = 'The assistant is temporarily unavailable';

function expect503Capacity(outcome: Outcome, retryAfterSeconds: number) {
  expect(outcome.status).toBe(503);
  expect(outcome.retryAfter).toBe(String(retryAfterSeconds));
  expect(JSON.parse(outcome.body)).toEqual({
    error: CAPACITY_MESSAGE,
    code: 'capacity_exhausted',
    retryAfterSeconds,
  });
}

/** The visitor's own quota was not touched (nothing reserved for them). */
function expectVisitorUntouched(subject: QuotaSubject = ANON_A) {
  expect(dailyCount(subject)).toBe(0);
  expect(minuteSize(visitorMinuteKey(subject))).toBe(0);
}

describe('/api/chat global capacity: request lifecycle', () => {
  it('runs the IP limiter, count admission, provider count, reservation and generation once each', async () => {
    const outcome = await send();

    expect(outcome.status).toBe(200);
    const kinds = upstash.commands.map((c) =>
      String(c[7]).includes(':global:count:')
        ? 'admission'
        : String(c[7]).includes(':global:gen:')
          ? 'reservation'
          : String(c[0]),
    );
    expect(kinds).toEqual(['evalsha', 'admission', 'reservation']); // evalsha: the IP limiter
    expect(fakeTokenCount.calls).toHaveLength(1);
    expect(providerCalls).toBe(1);
    expect([day(countDay()), minuteSize(COUNT_MIN)]).toEqual([1, 1]);
    expect([day(genDay()), minuteSize(GEN_MIN)]).toEqual([1, 1]);
    expect(dailyCount(ANON_A)).toBe(1);
  });
});

describe('/api/chat global capacity: counting limits (before countTokens)', () => {
  it('exhausted counting minute → 503 with the exact Retry-After; nothing counted or reserved', async () => {
    seedMinute(COUNT_MIN, 20, NOON - 30_000); // the oldest leaves at NOON + 30 s

    expect503Capacity(await send(), 30);
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(day(countDay())).toBe(0); // a rejection writes nothing
    expectVisitorUntouched();
    expect(admissionLogs()).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'capacity-limited',
        tier: 'anonymous',
        limit: 'minute',
        retryAfterSeconds: 30,
        clockSkewMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
    ]);
  });

  it('exhausted counting day → 503 until 00:00 UTC, then admitted again', async () => {
    upstash.quota.days.set(countDay(), 200);

    expect503Capacity(await send(), secondsUntilMidnight(NOON));
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(providerCalls).toBe(0);

    redisNow = (utcDay(NOON) + 1) * DAY_MS; // a new UTC day, a new counter
    expect((await send()).status).toBe(200);
    expect(day(countDay())).toBe(1);
  });

  it('a visitor at their own limit gets 429 even when capacity is also exhausted', async () => {
    upstash.quota.days.set(todayKey(ANON_A), 5);
    upstash.quota.days.set(countDay(), 200);

    expect429(await send(), 'daily_quota_exceeded', 43_200); // visitor reasons come first
    expect(fakeTokenCount.calls).toHaveLength(0);
  });
});

describe('/api/chat global capacity: generation limits (after the input budget)', () => {
  it('exhausted generation minute → 503; the count is used, the visitor quota is not', async () => {
    seedMinute(GEN_MIN, 10, NOON - 20_000); // the oldest leaves at NOON + 40 s

    expect503Capacity(await send(), 40);
    expect(fakeTokenCount.calls).toHaveLength(1); // counted (and never refunded)…
    expect(day(countDay())).toBe(1);
    expect(upstash.quotaCalls()).toHaveLength(1); // …refused at the reservation…
    expect(providerCalls).toBe(0);
    expectVisitorUntouched(); // …which wrote nothing: the visitor's message quota is intact
    expect(day(genDay())).toBe(0);
    expect(reservationLogs()).toEqual([
      expect.objectContaining({ outcome: 'capacity-limited', limit: 'minute' }),
    ]);
  });

  it('exhausted generation day → 503 until 00:00 UTC', async () => {
    // 100 generations with the consistent ledger the script requires (100 × the minimum cost).
    upstash.seedGenerationAccounting(genDay(), 100, 125_030_000);

    expect503Capacity(await send(), secondsUntilMidnight(NOON));
    expect(day(countDay())).toBe(1);
    expectVisitorUntouched();
    expect(providerCalls).toBe(0);
  });

  it('an input over budget (413) uses one counting attempt and nothing else', async () => {
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_001, durationMs: 1 });

    const outcome = await send();

    expect(outcome.status).toBe(413);
    expect(day(countDay())).toBe(1);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(day(genDay())).toBe(0);
    expectVisitorUntouched();
  });

  it('a counting failure uses one counting attempt and reserves nothing', async () => {
    fakeTokenCount.handler = () => ({
      outcome: 'unavailable',
      errorKind: 'timeout',
      durationMs: 1,
    });

    expect((await send()).status).toBe(503);
    expect(day(countDay())).toBe(1);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expectVisitorUntouched();
  });

  it('a provider failure after the reservation keeps every attempt used (no refunds)', async () => {
    providerFails = true;

    const outcome = await send();

    expect(outcome.body).toContain('"type":"error"');
    expect([day(countDay()), day(genDay()), dailyCount(ANON_A)]).toEqual([1, 1, 1]);
  });
});

describe('/api/chat global capacity: store failures fail closed', () => {
  it.each<[string, (command: RedisCommand) => Response | Promise<Response>, string]>([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['an Upstash 500', () => json(500, { error: 'ERR internal admission detail' }), 'response'],
    [
      'a reply outside the contract',
      () => json(200, { result: [7, Date.now(), 1] }),
      'invalid-result',
    ],
  ])('admission: %s → 503 Service unavailable, never counted', async (_l, respond, errorKind) => {
    upstash.admissionScript = respond;

    const outcome = await send();

    expect(outcome.status).toBe(503);
    expect(JSON.parse(outcome.body)).toEqual({ error: 'Service unavailable' });
    expect(outcome.retryAfter).toBeNull();
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(admissionLogs()).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'unavailable',
        tier: 'anonymous',
        errorKind,
        durationMs: expect.any(Number),
      },
    ]);
    expect(allLogs()).not.toContain('ERR internal admission detail');
  });

  it('admission: a hanging store → 503 within ~1 s, never counted', async () => {
    upstash.admissionScript = (_command, signal) => hangUntilAborted(signal);
    const startedAt = performance.now();

    const outcome = await send();

    expect(outcome.status).toBe(503);
    expect(performance.now() - startedAt).toBeLessThan(1_500);
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(admissionLogs()).toEqual([expect.objectContaining({ errorKind: 'timeout' })]);
  });
});

describe('/api/chat global capacity: client disconnects', () => {
  it('a disconnect during the admission: the attempt stays used, nothing is counted', async () => {
    let release!: () => void;
    upstash.admissionScript = (command, signal) =>
      new Promise<Response>((resolve) => {
        release = () => resolve(upstash.admissionModel(command, signal));
      });
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(upstash.admissionCalls()).toHaveLength(1));
    client.abort();
    await observer.closed; // the server has seen the disconnect…
    release(); // …before Redis admits the request
    await observer.handled;
    await request;

    expect(day(countDay())).toBe(1); // no refund
    expect(fakeTokenCount.calls).toHaveLength(0); // no provider count for a client that left
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(allLogs()).toContain('[chat] client disconnected after count admission');
  });

  it('a disconnect during a rejected admission sends nothing and counts nothing', async () => {
    upstash.quota.days.set(countDay(), 200);
    let release!: () => void;
    upstash.admissionScript = (command, signal) =>
      new Promise<Response>((resolve) => {
        release = () => resolve(upstash.admissionModel(command, signal));
      });
    let observer!: RequestObserver;
    observeRequest = (o) => (observer = o);
    const client = new AbortController();

    const request = postChat({ signal: client.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(upstash.admissionCalls()).toHaveLength(1));
    client.abort();
    await observer.closed;
    release();
    await observer.handled;
    await request;

    expect(admissionLogs('capacity-limited')).toHaveLength(1);
    expect(allLogs()).toContain('[chat] client disconnected after count admission');
    expect(fakeTokenCount.calls).toHaveLength(0);
  });
});

describe('/api/chat global capacity: concurrency', () => {
  const ips = (n: number) => Array.from({ length: n }, (_, i) => `198.51.100.${i + 1}`);

  it('30 distinct anonymous visitors at once: 20 counted, exactly 10 generated, 20 × 503', async () => {
    const outcomes = await Promise.all(ips(30).map((ip) => send({ ip })));

    const ok = outcomes.filter((o) => o.status === 200);
    const capacity = outcomes.filter((o) => o.status === 503);
    expect(ok).toHaveLength(10);
    expect(capacity).toHaveLength(20);
    for (const o of capacity) {
      expect(JSON.parse(o.body)).toMatchObject({ code: 'capacity_exhausted' });
      expect(Number(o.retryAfter)).toBe(JSON.parse(o.body).retryAfterSeconds);
    }
    expect(fakeTokenCount.calls).toHaveLength(20); // the counting minute admitted 20
    expect(day(countDay())).toBe(20);
    expect(day(genDay())).toBe(10);
    expect(providerCalls).toBe(10);
    expect(admissionLogs('capacity-limited')).toHaveLength(10);
    expect(reservationLogs('capacity-limited')).toHaveLength(10);
  });

  it('anonymous and signed-in visitors share the same limits', async () => {
    const users = Array.from({ length: 6 }, () => auth.issue());
    const requests = [
      ...ips(6).map((ip) => send({ ip })),
      ...users.map((user, i) => send({ token: user.token, ip: `192.0.2.${i + 1}` })),
    ];

    const statuses = (await Promise.all(requests)).map((o) => o.status);

    expect(statuses.filter((s) => s === 200)).toHaveLength(10); // one pool of 10 per minute
    expect(statuses.filter((s) => s === 503)).toHaveLength(2);
    expect(day(genDay())).toBe(10);
    const userReservations = users.reduce((sum, u) => sum + dailyCount(userSubject(u.id)), 0);
    const anonReservations = ips(6).reduce(
      (sum, ip) => sum + dailyCount({ tier: 'anonymous', ipSubject: ip }),
      0,
    );
    expect(userReservations + anonReservations).toBe(10); // each counted once, in one pool
  });
});

describe('/api/chat spending budget (3.6.3a reservation; 3.6.3b advisory admission check)', () => {
  const BUDGET = 250_000_000;
  const spendDay = () => `${NS}:spend:day:${utcDayLabel(utcDay(redisNow))}`;
  const ledger = () => upstash.quota.spend.get(spendDay());
  // The default fake count is 100 tokens: 100 × 300 + 500 × 2,500 (anonymous output cap).
  const DEFAULT_ANON_COST = 1_280_000;

  it('a reservation adds the cost derived from the provider count and the tier', async () => {
    expect((await send()).status).toBe(200);
    expect(ledger()).toBe(`${DEFAULT_ANON_COST}:1`);

    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_000, durationMs: 1 });
    expect((await send({ ip: IP_B })).status).toBe(200);
    expect(ledger()).toBe(`${DEFAULT_ANON_COST + 2_450_000}:2`);
  });

  it('an exhausted budget → 503 capacity_exhausted at admission: nothing counted or reserved (3.6.3b)', async () => {
    upstash.seedGenerationAccounting(genDay(), 52, BUDGET);

    expect503Capacity(await send(), secondsUntilMidnight(NOON));
    expect(fakeTokenCount.calls).toHaveLength(0); // no countTokens call
    expect(day(countDay())).toBe(0); // no counting attempt consumed
    expect(minuteSize(COUNT_MIN)).toBe(0);
    expect(upstash.admissionCalls()).toHaveLength(1);
    expect(upstash.quotaCalls()).toHaveLength(0); // the reservation is never reached
    expect(providerCalls).toBe(0);
    expectVisitorUntouched();
    expect([day(genDay()), ledger()]).toEqual([52, `${BUDGET}:52`]); // nothing written
    expect(admissionLogs()).toEqual([
      {
        requestId: REQUEST_ID,
        outcome: 'capacity-limited',
        tier: 'anonymous',
        limit: 'spend',
        retryAfterSeconds: secondsUntilMidnight(NOON),
        clockSkewMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
    ]);
    expect(reservationLogs()).toEqual([]);
  });

  it('an early spending refusal precedes the input budget: an over-budget input gets the 503, not 413', async () => {
    upstash.seedGenerationAccounting(genDay(), 52, BUDGET);
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_001, durationMs: 1 });
    expect503Capacity(await send(), secondsUntilMidnight(NOON));
    expect(fakeTokenCount.calls).toHaveLength(0);
  });

  it('the same remaining budget admits an anonymous visitor and refuses an authenticated one', async () => {
    // 2,000,000 left: ≥ the anonymous minimum (1,250,300), < the authenticated one (2,500,300).
    upstash.seedGenerationAccounting(genDay(), 52, BUDGET - 2_000_000);
    const user = auth.issue();

    expect503Capacity(await send({ token: user.token }), secondsUntilMidnight(NOON));
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect((await send()).status).toBe(200);
    expect(fakeTokenCount.calls).toHaveLength(1);
    expect(ledger()).toBe(`${BUDGET - 2_000_000 + DEFAULT_ANON_COST}:53`);
  });

  describe('the reservation stays authoritative (admission passed; counting attempt kept)', () => {
    /** Refused at the reservation for spending, after one count; nothing reserved. */
    function expectReservationSpendRefusal(outcome: Outcome) {
      expect503Capacity(outcome, secondsUntilMidnight(NOON));
      expect(admissionLogs()).toEqual([expect.objectContaining({ outcome: 'admitted' })]);
      expect(fakeTokenCount.calls).toHaveLength(1);
      expect(day(countDay())).toBe(1); // the counting attempt stays used (no refunds)
      expect(upstash.quotaCalls()).toHaveLength(1);
      expect(reservationLogs()).toEqual([
        expect.objectContaining({ outcome: 'capacity-limited', limit: 'spend' }),
      ]);
      expect(providerCalls).toBe(0);
      expectVisitorUntouched();
    }

    it('remaining = the theoretical minimum exactly, but the real input costs more', async () => {
      upstash.seedGenerationAccounting(genDay(), 52, BUDGET - 1_250_300); // exact fit at admission
      expectReservationSpendRefusal(await send()); // the 100-token request reserves 1,280,000
      expect(ledger()).toBe(`${BUDGET - 1_250_300}:52`); // unchanged
    });

    it('another request consumes the remaining budget during counting', async () => {
      upstash.seedGenerationAccounting(genDay(), 52, BUDGET - 2_000_000);
      fakeTokenCount.handler = () => {
        upstash.seedGenerationAccounting(genDay(), 53, BUDGET - 100_000); // someone else's reservation
        return { outcome: 'counted', inputTokens: 100, durationMs: 1 };
      };
      expectReservationSpendRefusal(await send());
      expect([day(genDay()), ledger()]).toEqual([53, `${BUDGET - 100_000}:53`]);
    });

    it('accounting becomes inconsistent during counting → the generic 503 at the reservation', async () => {
      upstash.seedGenerationAccounting(genDay(), 3, 3 * 1_280_000);
      fakeTokenCount.handler = () => {
        upstash.quota.spend.delete(`${NS}:spend:day:${utcDayLabel(utcDay(redisNow))}`);
        return { outcome: 'counted', inputTokens: 100, durationMs: 1 };
      };

      const outcome = await send();

      expect(outcome.status).toBe(503);
      expect(outcome.retryAfter).toBeNull();
      expect(JSON.parse(outcome.body)).toEqual({ error: 'Service unavailable' });
      expect(day(countDay())).toBe(1); // counted, never refunded
      expect(fakeTokenCount.calls).toHaveLength(1);
      expect(reservationLogs()).toEqual([
        expect.objectContaining({ outcome: 'unavailable', errorKind: 'invalid-accounting' }),
      ]);
      expect([day(genDay()), ledger()]).toEqual([3, undefined]); // never repaired
      expect(providerCalls).toBe(0);
    });
  });

  it('a larger request can be refused while a smaller one still fits', async () => {
    upstash.seedGenerationAccounting(genDay(), 52, BUDGET - 2_000_000);

    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_000, durationMs: 1 });
    expect((await send()).status).toBe(503); // 2,450,000 does not fit
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 100, durationMs: 1 });
    expect((await send()).status).toBe(200); // 1,280,000 does
    expect(ledger()).toBe(`${BUDGET - 2_000_000 + DEFAULT_ANON_COST}:53`);
  });

  it('inconsistent accounting → the generic 503 at admission (no code, no Retry-After); nothing counted', async () => {
    upstash.quota.days.set(genDay(), 3); // a counter without its ledger

    const outcome = await send();

    expect(outcome.status).toBe(503);
    expect(outcome.retryAfter).toBeNull();
    expect(JSON.parse(outcome.body)).toEqual({ error: 'Service unavailable' });
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(day(countDay())).toBe(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect([day(genDay()), ledger()]).toEqual([3, undefined]); // never repaired
    expect(admissionLogs()).toEqual([
      expect.objectContaining({ outcome: 'unavailable', errorKind: 'invalid-accounting' }),
    ]);
    expect(reservationLogs()).toEqual([]);
  });

  it('no refund: a provider failure keeps the reserved cost', async () => {
    providerFails = true;
    const outcome = await send();
    expect(outcome.body).toContain('"type":"error"');
    expect(ledger()).toBe(`${DEFAULT_ANON_COST}:1`);
  });

  it('no refund: a client disconnect after the reservation keeps the reserved cost', async () => {
    let modelSignal: AbortSignal | undefined;
    getChatModel.mockImplementation(() =>
      stallingModel(
        [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hel' },
        ],
        (signal) => (modelSignal = signal),
      ),
    );
    const client = new AbortController();

    const res = await postChat({ signal: client.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read(); // streaming: the reservation has succeeded and the provider is running
    expect(reservationLogs()).toEqual([expect.objectContaining({ outcome: 'reserved' })]);
    expect(ledger()).toBe(`${DEFAULT_ANON_COST}:1`);

    client.abort();
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(completionLogs()).toHaveLength(1));

    expect(completionLogs()[0]).toMatchObject({ outcome: 'aborted' }); // existing behaviour
    await vi.waitFor(() => expect(modelSignal?.aborted).toBe(true)); // provider request cancelled
    expect(providerCalls).toBe(1);
    expect(upstash.quotaCalls()).toHaveLength(1); // one reservation, never a second
    expect([day(genDay()), ledger(), dailyCount(ANON_A)]).toEqual([
      1,
      `${DEFAULT_ANON_COST}:1`, // the exact reserved amount, not refunded or reconciled
      1,
    ]);
  });

  it('no refund: a provider timeout after the reservation keeps the reserved cost', async () => {
    Object.assign(testTimeout, { totalMs: 10_000, firstChunkMs: 50, chunkMs: 10_000 });
    let modelSignal: AbortSignal | undefined;
    getChatModel.mockImplementation(() => stallingModel([], (signal) => (modelSignal = signal)));
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_000, durationMs: 1 });

    const outcome = await send(); // resolves only because the first-chunk timeout ends the stream

    expect(outcome.status).toBe(200);
    expect(outcome.body).toContain('"type":"error"'); // the generic timeout chunk (existing)
    expect(completionLogs()).toEqual([expect.objectContaining({ outcome: 'timed-out' })]);
    expect((modelSignal?.reason as Error | undefined)?.name).toBe('TimeoutError');
    expect(reservationLogs()).toEqual([expect.objectContaining({ outcome: 'reserved' })]);
    expect(providerCalls).toBe(1);
    expect(upstash.quotaCalls()).toHaveLength(1);
    expect([day(genDay()), ledger(), dailyCount(ANON_A)]).toEqual([1, '2450000:1', 1]);
  });

  it('a 413 (over the input budget) never reaches the ledger', async () => {
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_001, durationMs: 1 });
    expect((await send()).status).toBe(413);
    expect(ledger()).toBeUndefined();
  });

  it('never exposes money, the budget, the ledger or its key — in bodies or logs', async () => {
    upstash.seedGenerationAccounting(genDay(), 52, BUDGET);
    const spendRefusal = await send();
    upstash.quota.spend.clear();
    upstash.quota.days.clear();
    seedMinute(GEN_MIN, 10, NOON - 30_000);
    redisNow = NOON + 1; // a different Retry-After is fine; the body shape must be the same
    const minuteRefusal = await send({ ip: IP_B });

    expect(Object.keys(JSON.parse(spendRefusal.body))).toEqual(
      Object.keys(JSON.parse(minuteRefusal.body)),
    );
    expect(JSON.parse(spendRefusal.body).error).toBe(JSON.parse(minuteRefusal.body).error);
    const exposed = `${allLogs()}\n${responseBodies.join('\n')}`;
    for (const secret of [String(BUDGET), ':spend', 'spend:day', `${BUDGET}:52`]) {
      expect(exposed).not.toContain(secret);
    }
    expect(spendRefusal.body).not.toMatch(/spend|budget|cost|usd|\$|nano/i);
  });
});

describe('/api/chat global capacity: privacy and deployment guard', () => {
  it('never says which capacity ran out, nor any counter, limit, key or identity', async () => {
    seedMinute(COUNT_MIN, 20, NOON - 30_000);
    const atCounting = await send();
    upstash.quota.minutes.delete(COUNT_MIN);
    seedMinute(GEN_MIN, 10, NOON - 30_000);
    const atGeneration = await send({ ip: IP_B });

    // Identical bodies at both stages (same Retry-After here): nothing tells them apart.
    expect(atCounting.body).toBe(atGeneration.body);
    const exposed = `${allLogs()}\n${responseBodies.join('\n')}`;
    for (const secret of [
      IP_A,
      IP_B,
      pseudonymizeSubject(IP_A, SECRET),
      pseudonymizeSubject(IP_B, SECRET),
      'nicode:',
      'quota:chat',
      'global:',
      FAKE_HMAC_SECRET,
      FAKE_UPSTASH_TOKEN,
    ]) {
      expect(exposed).not.toContain(secret);
    }
    for (const body of [atCounting.body, atGeneration.body]) {
      expect(body).not.toMatch(/count|generat|minute|daily|200|100|20\b|10\b/i);
    }
  });

  it.each([
    ['production', 'production'],
    ['production', 'preview'],
    ['test', 'preview'],
  ])(
    'is disabled with NODE_ENV=%s (VERCEL_ENV=%s): 404, no quota or provider calls',
    async (nodeEnv, vercelEnv) => {
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('VERCEL_ENV', vercelEnv);

      const outcome = await send();

      expect(outcome.status).toBe(404);
      expect(upstash.commands).toHaveLength(0);
      expect(fakeTokenCount.calls).toHaveLength(0);
      expect(providerCalls).toBe(0);
    },
  );
});
