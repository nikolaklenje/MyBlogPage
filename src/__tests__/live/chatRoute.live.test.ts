/**
 * Live end-to-end checks of /api/chat's admission path (`yarn test:live`): the real route
 * handler, run on the local node:http adapter (`helpers/apiServer.ts` — NOT Next.js or a
 * Vercel deployment), against the real Upstash database.
 *
 * Real:      route handler and its order of checks; IP limiter (@upstash/ratelimit) and its
 *            in-memory block cache; quota store and its Lua script; @upstash/redis over HTTPS;
 *            Redis time; `verifyIdentity` → real Supabase Auth for every request that is not
 *            a simulated user (anonymous requests and forged tokens).
 * Mocked:    the model (a deterministic AI SDK mock — no Gemini call, no cost; any request to
 *            Google is blocked); the key namespace (pinned to `nicode:test`).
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
 * Output: counts and timings only — never IPs, user IDs, tokens, keys or credentials.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { makeToken } from '@/__tests__/helpers/fakeSupabaseAuth';
import handler from '@/pages/api/chat';
import { getChatModel } from '@/library/ai/model';
import { dayKey, getChatQuotaKeyBase, minuteKey, utcDay } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { toRateLimitSubject } from '@/library/rateLimit/clientIp';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';
import { getRedisClient } from '@/library/redis/client';

const TEST_NAMESPACE = 'nicode:test';
const shared = vi.hoisted(() => ({
  /** `Authorization: Bearer <prefix><uuid>` → a simulated authenticated user. Test-only. */
  simulatedPrefix: 'live-test-simulated-user.',
  simulatedVerifications: 0,
  realVerifications: 0,
}));

// Test-only namespace: the route must run with NODE_ENV=development (its guard is kept), which
// would otherwise put keys under `nicode:development`, where real development counters live.
vi.mock('@/library/rateLimit/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/rateLimit/keys')>();
  return { ...actual, getKeyNamespace: () => 'nicode:test' };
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

type Kind = 'ip-limiter' | 'quota' | 'other';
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

function keysOf(command: unknown[]): string[] {
  const name = String(command[0]).toLowerCase();
  if (name === 'evalsha' || name === 'eval') {
    return command
      .slice(3, 3 + Number(command[2]))
      .map(String)
      .filter((key) => key !== ''); // the SDK passes '' for an unused optional key
  }
  if (name === 'time') return [];
  return (name === 'del' || name === 'exists' ? command.slice(1) : command.slice(1, 2)).map(String);
}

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
      const command = JSON.parse(String(init?.body)) as unknown[];
      const name = String(command[0]).toLowerCase();
      const keys = keysOf(command);
      const isolated =
        ALLOWED_COMMANDS.has(name) &&
        (name === 'time' || keys.length > 0) &&
        keys.every((key) => key.startsWith(`${TEST_NAMESPACE}:`));
      if (!isolated) {
        net.violations++;
        throw new IsolationViolation('Refused a Redis command outside the test namespace');
      }
      for (const key of keys) net.keys.add(key);
      const kind: Kind = keys.some((key) => key.includes(':quota:chat:'))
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

/** Sends one request, reads the whole response, and attributes the network calls made meanwhile. */
async function send({ ip, token }: { ip: string; token?: string }): Promise<Sample> {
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
    calls: net.calls.slice(callsBefore).filter((c) => c.phase === 'request'),
    providerStartedAt: providerStarts[providersBefore],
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
  | 'first request in process (anonymous)'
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
      'quota ms': stats(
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

beforeEach(() => {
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
});

afterAll(async () => {
  vi.restoreAllMocks(); // the last test's console spies would otherwise swallow the report
  await server?.close();
  report();
  // Exact cleanup of the keys this suite sent; never a pattern, SCAN or FLUSH.
  const redis = getRedisClient();
  const keys = [...net.keys];
  let remaining = 0;
  await setup(async () => {
    for (let i = 0; i < keys.length; i += 50) await redis.del(...keys.slice(i, i + 50));
    for (let i = 0; i < keys.length; i += 50)
      remaining += await redis.exists(...keys.slice(i, i + 50));
  });
  console.info('[chat route live] cleanup', {
    keysRecorded: keys.length,
    remainingAfterDelete: remaining,
    isolationViolations: net.violations,
    setupCommands: net.calls.filter((c) => c.phase === 'setup').length,
  });
  vi.unstubAllGlobals();
  expect(remaining).toBe(0);
  expect(net.violations).toBe(0);
});

// --- Tests ------------------------------------------------------------------------------------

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
  // One IP-limiter check, then exactly one quota reservation (EVALSHA, plus EVAL on NOSCRIPT).
  const limiter = upstashCalls(sample, 'ip-limiter');
  const quota = upstashCalls(sample, 'quota');
  expect(limiter.filter((c) => c.command === 'evalsha')).toHaveLength(1);
  expect(quota.filter((c) => c.command === 'evalsha')).toHaveLength(1);
  // Both Redis checks completed before the provider started.
  expect(sample.providerStartedAt).toBeDefined();
  expect(Math.max(...limiter.map((c) => c.end))).toBeLessThanOrEqual(
    Math.min(...quota.map((c) => c.start)),
  );
  expect(Math.max(...quota.map((c) => c.end))).toBeLessThanOrEqual(sample.providerStartedAt ?? 0);
}

function expectRejectedBeforeProvider(sample: Sample) {
  expect(sample.providerStartedAt).toBeUndefined();
}

describe('/api/chat live: isolation', () => {
  it('pins every key to the test namespace and refuses anything else before sending it', async () => {
    expect(getKeyNamespace()).toBe(TEST_NAMESPACE);
    expect(keyBase(anonSubject(randomIp()))).toMatch(/^nicode:test:quota:chat:anon:/);
    expect(process.env.RATE_LIMIT_IP_HMAC_SECRET).toBe(TEMP_SECRET.toString('base64'));
    expect(process.env.RATE_LIMIT_IP_HMAC_SECRET).not.toBe(CONFIGURED_SECRET);

    const callsBefore = net.calls.length;
    await expect(
      setup(() => getRedisClient().get('nicode:development:isolation-probe')),
    ).rejects.toThrow(/outside the test namespace/);
    expect(net.calls.length).toBe(callsBefore); // refused before any request was sent
    net.violations = 0; // the probe was deliberate
  });
});

describe('/api/chat live: admitted requests', () => {
  it('streams for anonymous visitors: limiter, then one reservation, then the provider', async () => {
    for (let i = 0; i < 7; i++) {
      const ip = randomIp();
      const before = await redisNowMs();
      const sample = await send({ ip });
      const after = await redisNowMs();
      expectAdmitted(sample);
      record(i === 0 ? 'first request in process (anonymous)' : 'anonymous admitted', sample);
      // Exactly one reservation, on Redis's day (both days if a real midnight fell in between).
      const days = [...new Set([utcDay(before), utcDay(after)])];
      const counts = await setup(() =>
        Promise.all(
          days.map((day) => getRedisClient().get<number>(dayKey(keyBase(anonSubject(ip)), day))),
        ),
      );
      expect(counts.reduce<number>((total, c) => total + Number(c ?? 0), 0)).toBe(1);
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
      expect(upstashCalls(sample, 'quota').length).toBeGreaterThanOrEqual(1); // the quota decided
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
      // Seed Redis's current day and the next one (a real midnight during the test then still
      // finds an exhausted counter). Short TTLs; both keys are recorded for cleanup.
      const now = await redisNowMs();
      const days = [utcDay(now), utcDay(now) + 1].map((day) => dayKey(keyBase(subject), day));
      await setup(async () => {
        for (const key of days) await getRedisClient().set(key, limit, { px: 300_000 });
      });

      for (let i = 0; i < 3; i++) {
        const sample = await send({ ip, token });
        const retry = expect429(sample, 'daily_quota_exceeded');
        const untilMidnight = Math.ceil(((utcDay(now) + 1) * 86_400_000 - now) / 1000);
        expect(retry).toBeGreaterThan(0);
        expect(retry).toBeLessThanOrEqual(86_400);
        expect(Math.abs(retry - untilMidnight)).toBeLessThanOrEqual(5); // Redis's midnight
        expectRejectedBeforeProvider(sample);
        record('daily-limited (seeded)', sample);
      }
      const [counter, minuteEntries] = await setup(() =>
        Promise.all([
          getRedisClient().get<number>(days[0]),
          getRedisClient().zcard(minuteKey(keyBase(subject))),
        ]),
      );
      expect(Number(counter)).toBe(limit); // rejections consumed nothing
      expect(minuteEntries).toBe(0);
    },
  );

  it('keeps the outer IP limiter effective on its own: 10 fresh users, one IP', async () => {
    await awayFromWindowBoundary(15_000);
    const ip = randomIp();
    for (let i = 0; i < 10; i++) expectAdmitted(await send({ ip, token: simulatedUser().token }));

    const limited = await send({ ip, token: simulatedUser().token });
    expect429(limited, 'rate_limited');
    expect(upstashCalls(limited, 'ip-limiter')).toHaveLength(1);
    expect(upstashCalls(limited, 'quota')).toHaveLength(0); // never reached the quota store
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
      Array.from({ length: parallel }, () => send({ ip, token: user?.token })),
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
      expect(upstashCalls(sample, 'quota')).toHaveLength(0);
      expect(sample.calls.filter((c) => c.service === 'supabase')).toHaveLength(1);
      expectRejectedBeforeProvider(sample);
      record('forged token → 401 (real Supabase)', sample);
    }
  });
});

describe('/api/chat live: privacy', () => {
  it('logged nothing identifying: no IPs, user IDs, tokens, pseudonyms or keys', () => {
    const output = logLines.join('\n');
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of sensitive) {
      expect(output).not.toContain(value);
      if (/^[0-9a-f-]{36}$/.test(value)) {
        expect(output).not.toContain(pseudonymizeUserId(value, TEMP_SECRET) ?? 'invalid');
      }
    }
    for (const ip of [...sensitive].filter((v) => v.startsWith('2001:db8:'))) {
      expect(output).not.toContain(pseudonymizeSubject(toRateLimitSubject(ip) ?? '', TEMP_SECRET));
      expect(output).not.toContain(toRateLimitSubject(ip) ?? 'invalid');
    }
    expect(output).not.toContain(`${TEST_NAMESPACE}:`);
    expect(output).not.toContain(TEMP_SECRET.toString('base64'));
    expect(output).not.toContain(process.env.UPSTASH_REDIS_REST_TOKEN ?? 'missing-token');
  });
});
