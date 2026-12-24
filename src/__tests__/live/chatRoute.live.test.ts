/**
 * Live end-to-end checks of /api/chat's admission path (`yarn test:live`): the real route
 * handler, run on the local node:http adapter (`helpers/apiServer.ts` — NOT Next.js or a
 * Vercel deployment), against the real Upstash database.
 *
 * Real:      route handler and its order of checks; IP limiter (@upstash/ratelimit) and its
 *            in-memory block cache; the count admission and generation reservation scripts
 *            (visitor + application-wide limits); @upstash/redis over HTTPS;
 *            Redis time; `verifyIdentity` → real Supabase Auth for every request that is not
 *            a simulated user (anonymous requests and forged tokens).
 * Mocked:    the model (a deterministic AI SDK mock — no Gemini call, no cost; any request to
 *            Google is blocked); the key namespace (a random scope per test inside
 *            `nicode:test:`, so the application-wide counters start fresh in every test and
 *            never couple tests or parallel suites); token counting
 *            (SIMULATED by `fakeTokenCount`: a fixed in-budget count in ~0 ms, so the
 *            timings here exclude real `countTokens` latency — measured live in Task 3.4.5).
 * Simulated: the client IP (`x-real-ip` with VERCEL=1/VERCEL_ENV=preview stubbed in-process,
 *            restored after each test); authenticated identities (a sentinel bearer token maps
 *            to a random user ID — no Supabase test account is configured, so the
 *            authenticated TIER is exercised against real Redis, while real Supabase coverage
 *            is the rejection of forged tokens).
 *
 * Isolation (asserted before any route traffic): every Upstash command passes a fetch guard
 * that refuses — throws, never forwards — any key outside `nicode:test:`. The HMAC secret is
 * random for this run, so no pseudonym can match a real visitor's. Only keys this suite sent
 * are recorded, and exactly those are deleted in `afterAll` (also when a test failed).
 * Emergency switch (Task 3.6.2): each test enables ONLY its own scope's control key (setup
 * phase, with a safety expiry). Upstash commands pass the shared `validateUpstashCommand`
 * rules before sending, which refuse any other control key (the bare `nicode:test`, a real
 * environment, an earlier test's scope) and any SET without an expiry. Those refusals are
 * proven OFFLINE (`liveNetworkGuard.test.ts`, mocked transport): this suite never sends a
 * probe that would write an out-of-scope key if the guard regressed.
 * Output: counts and timings only — never IPs, user IDs, tokens, keys or credentials.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { makeToken } from '@/__tests__/helpers/fakeSupabaseAuth';
import { checkLifecycle, type WireCall } from '@/__tests__/helpers/liveLifecycle';
import {
  isControlKey,
  LiveNetworkRefusedError,
  TEST_CONTROL_KEY_TTL_SECONDS,
  testControlKey,
  validateUpstashCommand,
} from '@/__tests__/helpers/liveNetworkGuard';
import handler from '@/pages/api/chat';
import { getChatModel } from '@/library/ai/model';
import {
  dayKey,
  getChatQuotaKeyBase,
  minuteKey,
  reservationCostBounds,
  utcDay,
} from '@/library/rateLimit/chatQuota';
import { CHAT_SPEND_POLICY } from '@/library/rateLimit/policy';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { toRateLimitSubject } from '@/library/rateLimit/clientIp';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';
import { getRedisClient } from '@/library/redis/client';
import { resetFakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';

// SIMULATED token counting (no Gemini traffic): every request counts as a fixed in-budget
// number unless a test overrides `fakeTokenCount.handler`.
vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

const TEST_NAMESPACE = 'nicode:test';
const shared = vi.hoisted(() => ({
  /** `Authorization: Bearer <prefix><uuid>` → a simulated authenticated user. Test-only. */
  simulatedPrefix: 'live-test-simulated-user.',
  simulatedVerifications: 0,
  realVerifications: 0,
}));

// Test-only namespace: the route must run with NODE_ENV=development (its guard is kept), which
// would otherwise put keys under `nicode:development`, where real development counters live.
// A fresh random scope per test (set in beforeEach): the global capacity counters are shared by
// every request in a scope, so tests must not share one.
const scope = vi.hoisted(() => ({ current: 'nicode:test:unset' }));
vi.mock('@/library/rateLimit/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/rateLimit/keys')>();
  return { ...actual, getKeyNamespace: () => scope.current };
});

vi.mock('@/library/auth/verifyIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/auth/verifyIdentity')>();
  return {
    ...actual,
    verifyIdentity: async (headers: Parameters<typeof actual.verifyIdentity>[0]) => {
      const header = headers.authorization;
      const prefix = `Bearer ${shared.simulatedPrefix}`;
      if (typeof header === 'string' && header.startsWith(prefix)) {
        shared.simulatedVerifications++;
        return {
          outcome: 'authenticated' as const,
          userId: header.slice(prefix.length),
          durationMs: 0,
        };
      }
      shared.realVerifications++;
      return actual.verifyIdentity(headers);
    },
  };
});

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, getChatModel: vi.fn() };
});

// --- Network instrumentation: guard + measurement at the fetch boundary ----------------------

/** `admission`: the count admission script; `quota`: the generation reservation script. */
type Kind = 'ip-limiter' | 'admission' | 'quota' | 'other';
type NetCall = {
  service: 'upstash' | 'supabase';
  command: string;
  kind: Kind;
  start: number;
  end: number;
  /** Request-path traffic vs. this suite's own setup/verification/cleanup commands. */
  phase: 'request' | 'setup';
};

const ALLOWED_COMMANDS = new Set([
  'evalsha',
  'eval',
  'time',
  'get',
  'set',
  'zcard',
  'del',
  'exists',
]);
const net = {
  calls: [] as NetCall[],
  phase: 'request' as NetCall['phase'],
  violations: 0,
  /** Every key this suite sent to Redis (route traffic and seeding). Cleanup deletes these. */
  keys: new Set<string>(),
};

class IsolationViolation extends Error {}

function installNetworkGuard() {
  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL ?? '';
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  if (!upstashUrl.startsWith('https://')) throw new Error('UPSTASH_REDIS_REST_URL is not set');
  const realFetch = globalThis.fetch;

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('generativelanguage.googleapis.com')) {
      net.violations++;
      throw new IsolationViolation('Gemini must not be called by the live route suite');
    }
    if (url.startsWith(upstashUrl)) {
      // The shared, offline-tested command rules (`validateUpstashCommand`): every key of
      // DEL/EXISTS and the declared EVAL keys inside `nicode:test:`, allowlisted commands,
      // control keys only for this test's exact scope (SET with a bounded expiry).
      let name: string;
      let keys: string[];
      try {
        ({ name, keys } = validateUpstashCommand(init?.body, {
          namespace: TEST_NAMESPACE,
          allowedCommands: ALLOWED_COMMANDS,
          controlScope: () => scope.current,
        }));
      } catch (error) {
        net.violations++;
        const refusal =
          error instanceof LiveNetworkRefusedError ? error.refusal : 'invalid-command';
        throw new IsolationViolation(
          `Refused a Redis command outside the test namespace (${refusal})`,
        );
      }
      for (const key of keys) net.keys.add(key); // only after validation
      const kind: Kind = keys.some((key) => key.includes(':quota:chat:global:count:'))
        ? 'admission'
        : keys.some((key) => key.includes(':quota:chat:'))
          ? 'quota'
          : keys.some((key) => key.includes(':rl:chat:ip'))
            ? 'ip-limiter'
            : 'other';
      const call: NetCall = {
        service: 'upstash',
        command: name,
        kind,
        start: performance.now(),
        end: 0,
        phase: net.phase,
      };
      try {
        return await realFetch(input, init);
      } finally {
        call.end = performance.now();
        net.calls.push(call);
      }
    }
    if (supabaseUrl && url.startsWith(supabaseUrl)) {
      const call: NetCall = {
        service: 'supabase',
        command: 'GET /auth/v1/user',
        kind: 'other',
        start: performance.now(),
        end: 0,
        phase: net.phase,
      };
      try {
        return await realFetch(input, init);
      } finally {
        call.end = performance.now();
        net.calls.push(call);
      }
    }
    return realFetch(input, init); // the local test server
  });
}

/** Runs suite-internal Redis work (seeding, verification) outside the measured request path. */
async function setup<T>(work: () => Promise<T>): Promise<T> {
  net.phase = 'setup';
  try {
    return await work();
  } finally {
    net.phase = 'request';
  }
}

// --- Model, server, requests ---------------------------------------------------------------

const providerStarts: number[] = [];

function countingModel() {
  return new MockLanguageModelV4({
    doStream: async () => {
      providerStarts.push(performance.now());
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

/** Random for this run (32 bytes): no pseudonym can match a real visitor's counters. */
const TEMP_SECRET = randomBytes(32);
const CONFIGURED_SECRET = process.env.RATE_LIMIT_IP_HMAC_SECRET; // from .env.local (loadEnv)
let server: TestApiServer;
const logLines: string[] = [];
const sensitive = new Set<string>();

/** A random address in the IPv6 documentation range (2001:db8::/32); one /64 subject each. */
function randomIp(): string {
  const ip = `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::1`;
  sensitive.add(ip);
  return ip;
}

function simulatedUser() {
  const id = randomUUID();
  const token = `${shared.simulatedPrefix}${id}`;
  sensitive.add(id);
  sensitive.add(token);
  return { id, token };
}

const anonSubject = (ip: string): QuotaSubject => ({
  tier: 'anonymous',
  ipSubject: toRateLimitSubject(ip) ?? 'invalid',
});
const userSubject = (userId: string): QuotaSubject => ({ tier: 'authenticated', userId });
const keyBase = (subject: QuotaSubject) => getChatQuotaKeyBase(subject, TEMP_SECRET) ?? 'invalid';

const validBody = { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] };

type Sample = {
  status: number;
  body: string;
  retryAfter: string | null;
  totalMs: number;
  headersMs: number;
  firstTextMs?: number;
  calls: NetCall[];
  providerStartedAt?: number;
};

/**
 * Sends one request and reads the whole response. For SEQUENTIAL requests it also attributes
 * the network calls and the provider start made meanwhile (by array offset). With overlapping
 * requests that attribution would be wrong, so `concurrent: true` leaves `calls` empty and
 * `providerStartedAt` unset; concurrent tests use aggregate counts only.
 */
async function send(
  { ip, token }: { ip: string; token?: string },
  { concurrent = false }: { concurrent?: boolean } = {},
): Promise<Sample> {
  const callsBefore = net.calls.length;
  const providersBefore = providerStarts.length;
  const startedAt = performance.now();
  const res = await fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': ip,
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(validBody),
  });
  const headersMs = performance.now() - startedAt;
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let firstTextMs: number | undefined;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    body += decoder.decode(value, { stream: true });
    if (firstTextMs === undefined && body.includes('"type":"text-delta"')) {
      firstTextMs = performance.now() - startedAt;
    }
  }
  return {
    status: res.status,
    body,
    retryAfter: res.headers.get('retry-after'),
    totalMs: performance.now() - startedAt,
    headersMs,
    firstTextMs,
    calls: concurrent ? [] : net.calls.slice(callsBefore).filter((c) => c.phase === 'request'),
    providerStartedAt: concurrent ? undefined : providerStarts[providersBefore],
  };
}

const sum = (calls: NetCall[], kind: Kind | 'supabase') =>
  calls
    .filter((c) =>
      kind === 'supabase' ? c.service === 'supabase' : c.kind === kind && c.service === 'upstash',
    )
    .reduce((total, c) => total + (c.end - c.start), 0);
const upstashCalls = (s: Sample, kind?: Kind) =>
  s.calls.filter((c) => c.service === 'upstash' && (kind === undefined || c.kind === kind));

// --- Measurements -----------------------------------------------------------------------------

type Category =
  | 'first measured chat request (anonymous)'
  | 'anonymous admitted'
  | 'authenticated admitted (simulated identity)'
  | 'minute-limited (anonymous + authenticated)'
  | 'daily-limited (seeded)'
  | 'IP-limited by Redis'
  | 'IP-limited from block cache'
  | 'forged token → 401 (real Supabase)';

const samples = new Map<Category, Sample[]>();
const batches: Record<string, unknown>[] = [];
function record(category: Category, sample: Sample) {
  samples.set(category, [...(samples.get(category) ?? []), sample]);
}

const round = (ms: number) => Math.round(ms * 10) / 10;
function stats(values: number[]) {
  if (values.length === 0) return '—';
  const sorted = [...values].sort((a, b) => a - b);
  const median =
    sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return `${round(median)} [${round(sorted[0])}–${round(sorted.at(-1) ?? 0)}]`;
}

function report() {
  const rows = [...samples].map(([category, list]) => {
    const commands = list.flatMap((s) => upstashCalls(s).map((c) => c.command));
    return {
      category,
      n: list.length,
      'total ms': stats(list.map((s) => s.totalMs)),
      'headers ms': stats(list.map((s) => s.headersMs)),
      'first text ms': stats(
        list.flatMap((s) => (s.firstTextMs === undefined ? [] : [s.firstTextMs])),
      ),
      'IP limiter ms': stats(
        list.flatMap((s) =>
          upstashCalls(s, 'ip-limiter').length ? [sum(s.calls, 'ip-limiter')] : [],
        ),
      ),
      'admission ms': stats(
        list.flatMap((s) =>
          upstashCalls(s, 'admission').length ? [sum(s.calls, 'admission')] : [],
        ),
      ),
      'reservation ms': stats(
        list.flatMap((s) => (upstashCalls(s, 'quota').length ? [sum(s.calls, 'quota')] : [])),
      ),
      'Supabase ms': stats(
        list.flatMap((s) =>
          s.calls.some((c) => c.service === 'supabase') ? [sum(s.calls, 'supabase')] : [],
        ),
      ),
      'Upstash HTTP / request': round(commands.length / list.length),
      'EVAL fallbacks': commands.filter((c) => c === 'eval').length,
    };
  });
  console.info('[chat route live] median [min–max] per category (ms)');
  console.table(rows);
  console.info('[chat route live] concurrent batches');
  console.table(batches);
}

// --- Lifecycle --------------------------------------------------------------------------------

beforeAll(async () => {
  installNetworkGuard();
  server = await startApiServer(handler);
});

beforeEach(async () => {
  scope.current = `${TEST_NAMESPACE}:r${randomBytes(6).toString('hex')}`;
  resetFakeTokenCount();
  // Restored after every test (`unstubEnvs`). The production guard in the route is unchanged:
  // NODE_ENV must be `development` for it to answer at all.
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('VERCEL', '1'); // simulated deployment: trust `x-real-ip` (in-process only)
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', TEMP_SECRET.toString('base64'));
  vi.mocked(getChatModel).mockImplementation(() => countingModel());
  for (const level of ['info', 'warn', 'error', 'log'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logLines.push(JSON.stringify(args));
    });
  }
  // A fresh scope has a MISSING switch (503): enable this scope's own key (setup phase, so it
  // is never attributed to a measured request), with the test safety expiry.
  await setup(() =>
    getRedisClient().set(testControlKey(scope.current), 'enabled', {
      ex: TEST_CONTROL_KEY_TTL_SECONDS,
    }),
  );
});

let controlKeysRemaining = 0;

// This test's control key, deleted while its scope is still current (the control-key rule
// refuses it afterwards, so the end-of-suite cleanup leaves control keys out). It also expires.
afterEach(async () => {
  const key = testControlKey(scope.current);
  controlKeysRemaining += await setup(async () => {
    await getRedisClient().del(key);
    return getRedisClient().exists(key);
  });
});

afterAll(async () => {
  let remaining = Number.NaN;
  const keys = [...net.keys].filter((key) => !isControlKey(key)); // see afterEach
  try {
    vi.restoreAllMocks(); // the last test's console spies would otherwise swallow the report
    await server?.close();
    report();
    // Exact cleanup of the keys this suite sent; never a pattern, SCAN or FLUSH.
    const redis = getRedisClient();
    await setup(async () => {
      for (let i = 0; i < keys.length; i += 50) await redis.del(...keys.slice(i, i + 50));
      remaining = 0;
      for (let i = 0; i < keys.length; i += 50)
        remaining += await redis.exists(...keys.slice(i, i + 50));
    });
    console.info('[chat route live] cleanup', {
      keysRecorded: keys.length,
      remainingAfterDelete: remaining,
      isolationViolations: net.violations,
      setupCommands: net.calls.filter((c) => c.phase === 'setup').length,
    });
  } finally {
    vi.unstubAllGlobals(); // network instrumentation is removed even if cleanup failed
  }
  expect(remaining, 'test keys remain after cleanup').toBe(0);
  expect(controlKeysRemaining, 'test control keys remain after cleanup').toBe(0);
  expect(net.violations, 'isolation violations').toBe(0);
});

// --- Tests ------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/**
 * The Retry-After values (s) a daily-limited reply may carry when Redis evaluated the request
 * at some instant in [beforeMs, afterMs] (Redis TIME read just before and after the request).
 * The script answers ceil((next 00:00 UTC − now) / 1000). Same day → one interval; across a
 * midnight → one interval per side (≈ 1 s just before it, ≈ 86,400 s just after).
 */
function dailyRetryRanges(beforeMs: number, afterMs: number): [number, number][] {
  if (afterMs < beforeMs || afterMs - beforeMs >= DAY_MS) throw new Error('invalid interval');
  const secondsAt = (t: number) => Math.ceil(((utcDay(t) + 1) * DAY_MS - t) / 1000);
  if (utcDay(beforeMs) === utcDay(afterMs)) return [[secondsAt(afterMs), secondsAt(beforeMs)]];
  const midnight = (utcDay(beforeMs) + 1) * DAY_MS;
  return [
    [secondsAt(midnight - 1), secondsAt(beforeMs)],
    [secondsAt(afterMs), secondsAt(midnight)],
  ];
}

const inRanges = (value: number, ranges: [number, number][]) =>
  ranges.some(([low, high]) => value >= low && value <= high);

/** Redis's clock (ms) — the authority for the quota's UTC day. */
async function redisNowMs(): Promise<number> {
  const [seconds, micros] = await setup(() => getRedisClient().time());
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

/** The IP limiter's fixed 60 s windows use the app clock; avoid straddling a boundary. */
async function awayFromWindowBoundary(marginMs: number) {
  const intoWindow = Date.now() % 60_000;
  if (60_000 - intoWindow < marginMs) {
    await new Promise((resolve) => setTimeout(resolve, 60_000 - intoWindow + 250));
  }
}

function expect429(sample: Sample, code: string) {
  expect(sample.status).toBe(429);
  const body = JSON.parse(sample.body) as { code: string; retryAfterSeconds: number };
  expect(body.code).toBe(code);
  expect(sample.retryAfter).toBe(String(body.retryAfterSeconds)); // header and body agree
  return body.retryAfterSeconds;
}

function expectAdmitted(sample: Sample) {
  expect(sample.status).toBe(200);
  expect(sample.body).toContain('"delta":"Hi!"');
  // One IP-limiter check, one count admission, then exactly one generation reservation
  // (EVALSHA each, plus EVAL on NOSCRIPT), strictly in that order, all before the provider.
  const limiter = upstashCalls(sample, 'ip-limiter');
  const admission = upstashCalls(sample, 'admission');
  const quota = upstashCalls(sample, 'quota');
  expect(limiter.filter((c) => c.command === 'evalsha')).toHaveLength(1);
  expect(admission.filter((c) => c.command === 'evalsha')).toHaveLength(1);
  expect(quota.filter((c) => c.command === 'evalsha')).toHaveLength(1);
  expect(sample.providerStartedAt).toBeDefined();
  const lastEnd = (calls: NetCall[]) => Math.max(...calls.map((c) => c.end));
  const firstStart = (calls: NetCall[]) => Math.min(...calls.map((c) => c.start));
  expect(lastEnd(limiter)).toBeLessThanOrEqual(firstStart(admission));
  expect(lastEnd(admission)).toBeLessThanOrEqual(firstStart(quota));
  expect(lastEnd(quota)).toBeLessThanOrEqual(sample.providerStartedAt ?? 0);
}

/**
 * The Redis stages a sequential request reached, as seen on the wire (`checkLifecycle`): the
 * IP limiter always, then each reached quota stage exactly once logically (one EVALSHA, plus
 * at most one EVAL after NOSCRIPT), unreached stages not at all, nothing else, in order
 * limiter → admission → reservation. Token counting is simulated in this suite (never on the
 * wire), so no Gemini call may appear.
 */
function expectQuotaStages(sample: Sample, reached: { admission: boolean; reservation: boolean }) {
  const wire: WireCall[] = sample.calls
    .filter((c) => c.service === 'upstash')
    .map((c) => ({
      service: 'upstash',
      kind: c.kind,
      name: c.command,
      start: c.start,
      end: c.end,
    }));
  const problems = checkLifecycle(wire, { ...reached, countTokens: false, stream: false });
  expect(problems, 'request-path Redis stages').toEqual([]);
}

function expectRejectedBeforeProvider(sample: Sample) {
  expect(sample.providerStartedAt).toBeUndefined();
}

describe('midnight bounds used by the live assertions (deterministic, no network)', () => {
  const MIDNIGHT = 20_000 * DAY_MS;

  it('same UTC day: a single interval from the Redis times around the request', () => {
    const noon = MIDNIGHT + DAY_MS / 2;
    expect(dailyRetryRanges(noon, noon + 40)).toEqual([[43_200, 43_200]]);
    expect(dailyRetryRanges(noon, noon + 2_500)).toEqual([[43_198, 43_200]]);
    expect(dailyRetryRanges(MIDNIGHT, MIDNIGHT + 30)).toEqual([[86_400, 86_400]]);
    expect(dailyRetryRanges(MIDNIGHT - 1_000, MIDNIGHT - 1)).toEqual([[1, 1]]);
  });

  it('across 00:00 UTC: either side of midnight is accepted, nothing in between', () => {
    const ranges = dailyRetryRanges(MIDNIGHT - 30, MIDNIGHT + 20);
    expect(ranges).toEqual([
      [1, 1],
      [86_400, 86_400],
    ]);
    expect(inRanges(1, ranges)).toBe(true);
    expect(inRanges(86_400, ranges)).toBe(true);
    for (const wrong of [0, 2, 43_200, 86_399, 86_401]) expect(inRanges(wrong, ranges)).toBe(false);

    const wider = dailyRetryRanges(MIDNIGHT - 2_500, MIDNIGHT + 1_500);
    expect(wider).toEqual([
      [1, 3],
      [86_399, 86_400],
    ]);
  });

  it('the old fixed tolerance would have failed a correct reply across midnight', () => {
    const seededAt = MIDNIGHT - 2_000; // the pre-fix test computed its expectation from this
    const untilMidnight = Math.ceil((MIDNIGHT - seededAt) / 1000); // 2
    const replyAfterMidnight = 86_400; // correct: Redis evaluated just after 00:00
    expect(Math.abs(replyAfterMidnight - untilMidnight) <= 5).toBe(false);
    expect(inRanges(replyAfterMidnight, dailyRetryRanges(seededAt, MIDNIGHT + 100))).toBe(true);
  });

  it('rejects an interval it cannot reason about', () => {
    expect(() => dailyRetryRanges(MIDNIGHT, MIDNIGHT - 1)).toThrow();
    expect(() => dailyRetryRanges(MIDNIGHT, MIDNIGHT + DAY_MS)).toThrow();
  });
});

describe('/api/chat live: isolation', () => {
  it('pins every key to the test namespace and refuses anything else before sending it', async () => {
    // Boolean checks with fixed messages: a failure must never print keys or secrets.
    expect(getKeyNamespace().startsWith(`${TEST_NAMESPACE}:`), 'a test-only scope').toBe(true);
    expect(
      keyBase(anonSubject(randomIp())).startsWith(`${getKeyNamespace()}:quota:chat:anon:`),
      'quota keys are in the test namespace',
    ).toBe(true);
    const activeSecret = process.env.RATE_LIMIT_IP_HMAC_SECRET;
    expect(activeSecret === TEMP_SECRET.toString('base64'), 'the temporary secret is active').toBe(
      true,
    );
    expect(activeSecret === CONFIGURED_SECRET, 'the configured secret is not used').toBe(false);

    const callsBefore = net.calls.length;
    await expect(
      setup(() => getRedisClient().get('nicode:development:isolation-probe')),
    ).rejects.toThrow(/outside the test namespace/);
    expect(net.calls.length).toBe(callsBefore); // refused before any request was sent
    net.violations = 0; // the probe was deliberate
  });
});

describe('/api/chat live: emergency switch (Task 3.6.2)', () => {
  const GENERIC_503 = JSON.stringify({ error: 'Service unavailable' });
  const setSwitch = (value: string | null) =>
    setup(async () => {
      const key = testControlKey(scope.current);
      if (value === null) await getRedisClient().del(key);
      else await getRedisClient().set(key, value, { ex: TEST_CONTROL_KEY_TTL_SECONDS });
    });

  it.each([
    ['disabled', 'disabled'],
    ['missing', null],
    ['invalid', 'Enabled'],
  ] as const)(
    '%s: generic 503 from count admission; no count, no reservation, no provider',
    async (_l, value) => {
      await setSwitch(value);
      for (const token of [undefined, simulatedUser().token]) {
        const sample = await send({ ip: randomIp(), token });
        expect(sample.status).toBe(503);
        expect(sample.body).toBe(GENERIC_503);
        expect(sample.retryAfter).toBeNull();
        expectRejectedBeforeProvider(sample);
        expectQuotaStages(sample, { admission: true, reservation: false });
      }
      // The route never writes the switch. (These values are not JSON, so the deserializing
      // GET returns them unchanged; JSON-like values are covered in the script suites.)
      expect(await setup(() => getRedisClient().get(testControlKey(scope.current)))).toBe(value);
    },
  );

  it('re-enabled: the next request is admitted normally', async () => {
    await setSwitch('disabled');
    const ip = randomIp();
    expect((await send({ ip })).status).toBe(503);
    await setSwitch('enabled');
    expectAdmitted(await send({ ip }));
  });
});

describe('/api/chat live: admitted requests', () => {
  it('streams for anonymous visitors: limiter, then one reservation, then the provider', async () => {
    for (let i = 0; i < 7; i++) {
      const ip = randomIp();
      const base = keyBase(anonSubject(ip));
      const before = await redisNowMs();
      const sample = await send({ ip });
      // Read the counters BEFORE the closing TIME: if before and after share a UTC day, the
      // reads happened on that day too, so the day key cannot have expired at midnight.
      const [count, minuteEntries] = await setup(() =>
        Promise.all([
          getRedisClient().get<number>(dayKey(base, utcDay(before))),
          getRedisClient().zcard(minuteKey(base)),
        ]),
      );
      const after = await redisNowMs();
      expectAdmitted(sample);
      record(i === 0 ? 'first measured chat request (anonymous)' : 'anonymous admitted', sample);
      expect(minuteEntries).toBe(1); // exactly one admitted reservation (midnight-independent)
      if (utcDay(before) === utcDay(after)) {
        expect(Number(count)).toBe(1); // exactly one reservation on Redis's day
      } else {
        // Rollover: a reservation just before 00:00 sat on a key that expired at midnight
        // (EXAT), and one just after lives on the new day's key. Only the bound holds.
        const next = await setup(() => getRedisClient().get<number>(dayKey(base, utcDay(after))));
        expect(Number(count ?? 0) + Number(next ?? 0)).toBeLessThanOrEqual(1);
        console.warn('[chat route live] UTC midnight passed during an admission check');
      }
    }
    expect(shared.realVerifications).toBeGreaterThanOrEqual(7); // real path: no credentials
  });

  it('streams for authenticated users (simulated identity) with one reservation each', async () => {
    for (let i = 0; i < 6; i++) {
      const user = simulatedUser();
      const sample = await send({ ip: randomIp(), token: user.token });
      expectAdmitted(sample);
      record('authenticated admitted (simulated identity)', sample);
    }
  });
});

describe('/api/chat live: limits', () => {
  it('admits exactly 2 anonymous requests per rolling minute, then rate_limited', async () => {
    const ip = randomIp();
    for (let i = 0; i < 2; i++) expectAdmitted(await send({ ip }));
    for (let i = 0; i < 3; i++) {
      const sample = await send({ ip });
      const retry = expect429(sample, 'rate_limited');
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(60);
      expectRejectedBeforeProvider(sample);
      // Refused by the count admission's visitor pre-check: no count, no reservation.
      expect(upstashCalls(sample, 'admission').length).toBeGreaterThanOrEqual(1);
      expect(upstashCalls(sample, 'quota')).toHaveLength(0);
      record('minute-limited (anonymous + authenticated)', sample);
    }
    const minuteEntries = await setup(() =>
      getRedisClient().zcard(minuteKey(keyBase(anonSubject(ip)))),
    );
    expect(minuteEntries).toBe(2);
  });

  it('admits exactly 5 authenticated requests per rolling minute, then rate_limited', async () => {
    const user = simulatedUser();
    const ip = randomIp();
    for (let i = 0; i < 5; i++) expectAdmitted(await send({ ip, token: user.token }));
    for (let i = 0; i < 2; i++) {
      const sample = await send({ ip, token: user.token });
      expect429(sample, 'rate_limited');
      expectRejectedBeforeProvider(sample);
      record('minute-limited (anonymous + authenticated)', sample);
    }
    expect(
      await setup(() => getRedisClient().zcard(minuteKey(keyBase(userSubject(user.id))))),
    ).toBe(5);
  });

  it.each<[string, () => { subject: QuotaSubject; ip: string; token?: string }, number]>([
    [
      'anonymous (5/day)',
      () => {
        const ip = randomIp();
        return { subject: anonSubject(ip), ip };
      },
      5,
    ],
    [
      'authenticated (30/day)',
      () => {
        const user = simulatedUser();
        return { subject: userSubject(user.id), ip: randomIp(), token: user.token };
      },
      30,
    ],
  ])(
    'returns daily_quota_exceeded once the %s quota is used, writing nothing',
    async (_label, make, limit) => {
      const { subject, ip, token } = make();
      // Seed Redis's current day and the next one, so a real midnight during the test still
      // finds an exhausted counter. A plain 300 s TTL (not EXAT): seeded keys survive 00:00.
      const seededAt = await redisNowMs();
      const days = [utcDay(seededAt), utcDay(seededAt) + 1].map((day) =>
        dayKey(keyBase(subject), day),
      );
      await setup(async () => {
        for (const key of days) await getRedisClient().set(key, limit, { px: 300_000 });
      });

      for (let i = 0; i < 3; i++) {
        const before = await redisNowMs();
        const sample = await send({ ip, token });
        const after = await redisNowMs();
        const retry = expect429(sample, 'daily_quota_exceeded');
        // Exact window from Redis's own clock around this request; a midnight is explicit.
        expect(inRanges(retry, dailyRetryRanges(before, after))).toBe(true);
        if (utcDay(before) !== utcDay(after)) {
          console.warn('[chat route live] UTC midnight passed during a daily-limit check');
        }
        expectRejectedBeforeProvider(sample);
        record('daily-limited (seeded)', sample);
      }
      const [today, tomorrow, minuteEntries] = await setup(() =>
        Promise.all([
          getRedisClient().get<number>(days[0]),
          getRedisClient().get<number>(days[1]),
          getRedisClient().zcard(minuteKey(keyBase(subject))),
        ]),
      );
      expect([Number(today), Number(tomorrow)]).toEqual([limit, limit]); // nothing consumed
      expect(minuteEntries).toBe(0); // nothing admitted
    },
  );

  it('keeps the outer IP limiter effective on its own: 10 fresh users, one IP', async () => {
    await awayFromWindowBoundary(15_000);
    const ip = randomIp();
    for (let i = 0; i < 10; i++) expectAdmitted(await send({ ip, token: simulatedUser().token }));

    const limited = await send({ ip, token: simulatedUser().token });
    expect429(limited, 'rate_limited');
    expect(upstashCalls(limited, 'ip-limiter')).toHaveLength(1);
    expect(upstashCalls(limited, 'admission')).toHaveLength(0); // never reached the quota stores
    expect(upstashCalls(limited, 'quota')).toHaveLength(0);
    expectRejectedBeforeProvider(limited);
    record('IP-limited by Redis', limited);

    for (let i = 0; i < 3; i++) {
      const cached = await send({ ip, token: simulatedUser().token });
      expect429(cached, 'rate_limited');
      expect(upstashCalls(cached)).toHaveLength(0); // served from the in-memory block cache
      record('IP-limited from block cache', cached);
    }
  }, 90_000);
});

describe('/api/chat live: application-wide capacity (seeded counters)', () => {
  const minReservation = reservationCostBounds()?.min ?? Number.NaN;
  it.each([
    // [label, counter segment, seeded counter, reaches the reservation, seeded ledger spend,
    //  counting attempts afterwards (today's counting counter; undefined = not asserted)]
    ['counting', 'count', 200, false, undefined, 200],
    // A generation counter needs its consistent ledger (Task 3.6.3), or the day fails closed.
    // Generation exhaustion is decided at the reservation: one counting attempt, never refunded.
    ['generation', 'gen', 100, true, 100 * minReservation, 1],
    // Task 3.6.3b: a spent budget is refused by the advisory check at count admission, before
    // counting: no counting attempt, no countTokens call, no reservation.
    ['spending budget', 'gen', 52, false, CHAT_SPEND_POLICY.dailyBudgetNanoUsd, 0],
  ] as const)(
    'exhausted %s capacity → 503 capacity_exhausted with an exact Retry-After',
    async (_label, segment, limit, reachesReservation, spent, counted) => {
      // Seed today and tomorrow (plain TTL, so a real midnight still finds them exhausted).
      const seededAt = await redisNowMs();
      const base = `${getKeyNamespace()}:quota:chat:global`;
      const days = [utcDay(seededAt), utcDay(seededAt) + 1];
      await setup(async () => {
        for (const day of days) {
          await getRedisClient().set(dayKey(`${base}:${segment}`, day), limit, { px: 300_000 });
          if (spent !== undefined) {
            await getRedisClient().set(dayKey(`${base}:spend`, day), `${spent}:${limit}`, {
              px: 300_000,
            });
          }
        }
      });
      const ip = randomIp();

      const before = await redisNowMs();
      const sample = await send({ ip });
      const after = await redisNowMs();

      expect(sample.status).toBe(503);
      const body = JSON.parse(sample.body) as { retryAfterSeconds: number };
      expect(body).toEqual({
        error: 'The assistant is temporarily unavailable',
        code: 'capacity_exhausted',
        retryAfterSeconds: body.retryAfterSeconds,
      });
      expect(sample.retryAfter).toBe(String(body.retryAfterSeconds));
      expect(inRanges(body.retryAfterSeconds, dailyRetryRanges(before, after))).toBe(true);
      expectRejectedBeforeProvider(sample);
      // One logical operation per reached stage (EVALSHA, plus EVAL only after NOSCRIPT).
      expectQuotaStages(sample, { admission: true, reservation: reachesReservation });
      const [visitorDay, countingDay] = await setup(() =>
        Promise.all([
          getRedisClient().get<number>(dayKey(keyBase(anonSubject(ip)), utcDay(after))),
          getRedisClient().get<number>(dayKey(`${base}:count`, utcDay(after))),
        ]),
      );
      expect(visitorDay).toBeNull(); // the visitor's message quota was never used
      if (utcDay(before) === utcDay(after)) {
        // generation: counted once, never refunded; spending: never counted (null = 0).
        expect(Number(countingDay ?? 0)).toBe(counted);
      }
    },
  );
});

describe('/api/chat live: concurrency', () => {
  it.each<[QuotaSubject['tier'], number, number]>([
    ['anonymous', 6, 2],
    ['authenticated', 8, 5],
  ])('%s: %i parallel requests admit exactly %i', async (tier, parallel, limit) => {
    const ip = randomIp();
    const user = tier === 'authenticated' ? simulatedUser() : undefined;
    const subject = user ? userSubject(user.id) : anonSubject(ip);
    const startedAt = performance.now();
    const callsBefore = net.calls.length;
    const providersBefore = providerStarts.length;
    const results = await Promise.all(
      Array.from({ length: parallel }, () =>
        send({ ip, token: user?.token }, { concurrent: true }),
      ),
    );
    const wallMs = performance.now() - startedAt;

    const admitted = results.filter((r) => r.status === 200);
    expect(admitted).toHaveLength(limit);
    for (const r of results.filter((s) => s.status !== 200)) expect429(r, 'rate_limited');
    expect(providerStarts.length - providersBefore).toBe(limit); // rejected: no provider call
    const [minuteEntries] = await setup(() =>
      Promise.all([getRedisClient().zcard(minuteKey(keyBase(subject)))]),
    );
    expect(minuteEntries).toBe(limit);
    // Aggregate only: per-request attribution is not reliable for overlapping requests.
    const http = net.calls
      .slice(callsBefore)
      .filter((c) => c.phase === 'request' && c.service === 'upstash');
    batches.push({
      batch: `${tier} ×${parallel}`,
      admitted: admitted.length,
      wallMs: round(wallMs),
      'per-request total ms': stats(results.map((r) => r.totalMs)),
      'Upstash HTTP': http.length,
      'EVAL fallbacks': http.filter((c) => c.command === 'eval').length,
    });
  });
});

describe('/api/chat live: real Supabase Auth', () => {
  it('rejects a well-formed forged token with 401 before any reservation', async () => {
    for (let i = 0; i < 3; i++) {
      const token = makeToken();
      sensitive.add(token);
      const sample = await send({ ip: randomIp(), token });
      expect(sample.status).toBe(401);
      expect(upstashCalls(sample, 'admission')).toHaveLength(0);
      expect(upstashCalls(sample, 'quota')).toHaveLength(0);
      expect(sample.calls.filter((c) => c.service === 'supabase')).toHaveLength(1);
      expectRejectedBeforeProvider(sample);
      record('forged token → 401 (real Supabase)', sample);
    }
  });
});

describe('/api/chat live: privacy', () => {
  it('logged nothing identifying: no IPs, user IDs, tokens, pseudonyms, keys or secrets', () => {
    // Every check compares booleans and reports only fixed labels, so a failure can never
    // print a credential, an identifier or the captured logs.
    const output = logLines.join('\n');
    const checks: [label: string, value: string][] = [];
    let n = 0;
    for (const value of sensitive) {
      n++;
      if (value.startsWith('2001:db8:')) {
        const subject = toRateLimitSubject(value) ?? 'invalid';
        checks.push([`IP #${n}`, value], [`/64 subject #${n}`, subject]);
        checks.push([`IP pseudonym #${n}`, pseudonymizeSubject(subject, TEMP_SECRET)]);
      } else if (/^[0-9a-f-]{36}$/.test(value)) {
        checks.push([`user ID #${n}`, value]);
        checks.push([`user pseudonym #${n}`, pseudonymizeUserId(value, TEMP_SECRET) ?? 'invalid']);
      } else {
        checks.push([`token #${n}`, value]);
      }
    }
    checks.push(
      ['test key prefix', `${TEST_NAMESPACE}:`],
      ['temporary HMAC secret', TEMP_SECRET.toString('base64')],
      ['configured HMAC secret', CONFIGURED_SECRET ?? 'unset-secret-placeholder'],
      ['Upstash token', process.env.UPSTASH_REDIS_REST_TOKEN ?? 'unset-token-placeholder'],
      ['Upstash URL', process.env.UPSTASH_REDIS_REST_URL ?? 'unset-url-placeholder'],
    );
    const leaked = checks.filter(([, value]) => output.includes(value)).map(([label]) => label);

    expect(logLines.length > 0, 'route logs were captured').toBe(true);
    expect(checks.length > 50, 'sensitive values were collected').toBe(true);
    expect(leaked, 'sensitive values found in route logs (labels only)').toEqual([]);
  });
});
