/**
 * Opt-in live check of /api/chat's token-budget path with REAL Gemini (Task 3.4.5). Sends
 * billable Gemini traffic, so it is skipped unless explicitly enabled:
 *
 *   RUN_GEMINI_LIVE_TESTS=1 yarn test:live src/__tests__/live/chatRouteGemini.live.test.ts
 *
 * (The same flag enables the 3.4.3 client suite `tokenCount.live.test.ts`; pass this file's
 * path to run only this one.)
 *
 * Real:      the route handler and its order of checks, on the local node:http adapter
 *            (`helpers/apiServer.ts` — NOT Next.js or a Vercel deployment); `countChatTokens`
 *            → Gemini `countTokens`; `streamText` → Gemini `streamGenerateContent` with the
 *            route's own settings (tier output cap, minimal thinking, `maxRetries: 0`); the IP
 *            limiter, the count admission and the generation reservation scripts on the real
 *            Upstash database.
 * Simulated: the client IP (`x-real-ip` with VERCEL=1/VERCEL_ENV=preview stubbed in-process);
 *            the AUTHENTICATED identity (a sentinel bearer token maps to a random user ID — no
 *            Supabase test account is configured, so genuine Supabase sessions are NOT covered).
 *            Anonymous requests take the real `verifyIdentity` path, which makes no network
 *            call when there is no Authorization header.
 * Pinned:    the Redis key namespace — ONE random scope per suite execution
 *            (`nicode:test:gem<12 hex>`, shared by all its scenarios) — and a random per-run
 *            HMAC secret. The route enforces application-wide counting and generation limits
 *            whose counters live under the namespace, so random identities alone would not keep
 *            two concurrent executions apart; their scopes do.
 *
 * Cost bound, enforced before anything is sent (a refused call is never forwarded):
 *   at most 4 `countTokens` + 2 streaming generations (`GEMINI_BUDGET`) — and 0 non-streaming
 *   generations — and every generation request must carry a valid `maxOutputTokens` of at most
 *   1,000 (`MAX_LIVE_OUTPUT_TOKENS`). Admitted turns ask for a one-word answer; the scenarios
 *   also assert the exact tier cap (500 / 1,000) that was sent. Fixtures are synthetic
 *   (`tokenBudgetFixtures.ts`), never visitor data.
 * Isolation (`liveNetworkGuard.ts`, `geminiLiveFetch.ts`; both tested network-free): every
 *   outgoing request is classified by exact parsed origin, and only URL strings or URL objects
 *   are accepted (never a `Request`). Gemini: exact endpoints of the pinned model, POST only,
 *   budget, output cap. Upstash: the configured database's exact origin and command path (no
 *   /pipeline), POST, allowlisted commands, keys inside this execution's scope (never another
 *   scope's, nor the bare `nicode:test:` namespace). Local: only the test
 *   server's `/api/chat`. Redirects are never followed. Anything else is refused. Cleanup
 *   deletes exactly the keys this suite sent — never a pattern or FLUSH.
 * Emergency switch (Task 3.6.2): the suite enables ONLY its own scope's control key once, in the
 *   setup phase, with a safety expiry (`testControlKey`). The guard refuses any other control
 *   key and any control-key SET without an expiry. The Gemini budget is unchanged.
 * Output: counts, statuses and timings only — never content, keys, IPs, IDs or provider text.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { isDeepStrictEqual } from 'node:util';
import { createGeminiLiveFetch, LiveFetchRefusedError } from '@/__tests__/helpers/geminiLiveFetch';
import {
  classifyLiveDestination,
  createLiveTestScope,
  createUpstashLiveFetch,
  LiveNetworkRefusedError,
  TEST_CONTROL_KEY_TTL_SECONDS,
  testControlKey,
} from '@/__tests__/helpers/liveNetworkGuard';
import {
  activeWindowBounds,
  checkConsumption,
  checkLifecycle,
  dayCounterDelta,
  type Consumption,
  type LifecycleExpectation,
} from '@/__tests__/helpers/liveLifecycle';
import { TOKEN_BUDGET_FIXTURES } from '@/__tests__/helpers/tokenBudgetFixtures';
import type { TokenBudgetFixture } from '@/__tests__/helpers/tokenBudgetFixtures';
import handler from '@/pages/api/chat';
import { CHAT_MODEL_ID } from '@/library/ai/model';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';
import { getGlobalCountKeyBase } from '@/library/rateLimit/chatAdmission';
import { CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';
import {
  dayKey,
  getChatQuotaKeyBase,
  getGlobalGenerationKeyBase,
  minuteKey,
  utcDay,
} from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { toRateLimitSubject } from '@/library/rateLimit/clientIp';
import { getRedisClient } from '@/library/redis/client';

const enabled = process.env.RUN_GEMINI_LIVE_TESTS === '1';
const GEMINI_BUDGET = { countTokens: 4, generate: 0, stream: 2 };
const TEST_NAMESPACE = 'nicode:test';
/** This execution's own key scope: every scenario shares it; no other execution can. */
const SUITE_NAMESPACE = createLiveTestScope('gem');

const shared = vi.hoisted(() => ({
  /** `Authorization: Bearer <prefix><uuid>` → a SIMULATED authenticated user. Test-only. */
  simulatedPrefix: 'live-test-simulated-user.',
}));

// Test-only namespace: the route runs with NODE_ENV=development (its guard is kept), which
// would otherwise put keys under `nicode:development`, where real development counters live.
// Set once below to this execution's scope; reading it earlier is a bug, so it fails loudly.
const suiteScope = vi.hoisted(() => ({ current: '' }));
vi.mock('@/library/rateLimit/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/rateLimit/keys')>();
  return {
    ...actual,
    getKeyNamespace: () => {
      if (!suiteScope.current) throw new Error('live suite scope not set');
      return suiteScope.current;
    },
  };
});
suiteScope.current = SUITE_NAMESPACE;

vi.mock('@/library/auth/verifyIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/auth/verifyIdentity')>();
  return {
    ...actual,
    verifyIdentity: async (headers: Parameters<typeof actual.verifyIdentity>[0]) => {
      const header = headers.authorization;
      const prefix = `Bearer ${shared.simulatedPrefix}`;
      if (typeof header === 'string' && header.startsWith(prefix)) {
        return {
          outcome: 'authenticated' as const,
          userId: header.slice(prefix.length),
          durationMs: 0,
        };
      }
      return actual.verifyIdentity(headers);
    },
  };
});

// --- Network guard and instrumentation --------------------------------------------------------

type NetCall = {
  service: 'gemini' | 'upstash';
  /** Gemini endpoint kind, or the Redis command. */
  name: string;
  /** `admission`: the count admission script; `quota`: the generation reservation script. */
  kind: 'countTokens' | 'stream' | 'ip-limiter' | 'admission' | 'quota' | 'other';
  start: number;
  /** Response headers received (a stream's body continues after this). */
  end: number;
  status?: number;
  /** `generationConfig.maxOutputTokens` sent to Gemini (a number only; never the body). */
  maxOutputTokens?: number;
  phase: 'request' | 'setup';
};

// ZCOUNT (not ZCARD): minute logs are measured by ACTIVE entries, never stored ones.
// SET: only the setup of this scope's own control key (the guard's control-key rule adds the
// exact-scope and expiry checks).
const ALLOWED_REDIS = new Set(['evalsha', 'eval', 'time', 'get', 'set', 'zcount', 'del', 'exists']);
const net = {
  calls: [] as NetCall[],
  phase: 'request' as NetCall['phase'],
  violations: 0,
};
let gemini: ReturnType<typeof createGeminiLiveFetch> | undefined;
let upstash: ReturnType<typeof createUpstashLiveFetch> | undefined;

const redisKind = (keys: string[]): NetCall['kind'] =>
  keys.some((key) => key.includes(':quota:chat:global:count:'))
    ? 'admission'
    : keys.some((key) => key.includes(':quota:chat:'))
      ? 'quota'
      : keys.some((key) => key.includes(':rl:chat:ip'))
        ? 'ip-limiter'
        : 'other';

/** Reads only the numeric output cap from a Gemini request body (the body is never kept). */
function sentOutputCap(init?: RequestInit): number | undefined {
  try {
    const body = JSON.parse(String(init?.body)) as {
      generationConfig?: { maxOutputTokens?: unknown };
    };
    const cap = body.generationConfig?.maxOutputTokens;
    return typeof cap === 'number' ? cap : undefined;
  } catch {
    return undefined;
  }
}

function installNetworkGuard(serverOrigin: () => string) {
  const upstashRestUrl = process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '';
  if (!upstashRestUrl.startsWith('https://')) throw new Error('UPSTASH_REDIS_REST_URL is not set');
  const realFetch = globalThis.fetch;
  gemini = createGeminiLiveFetch(GEMINI_BUDGET, realFetch);
  upstash = createUpstashLiveFetch({
    restUrl: upstashRestUrl,
    namespace: SUITE_NAMESPACE, // this execution's scope only
    allowedCommands: ALLOWED_REDIS,
    controlScope: () => SUITE_NAMESPACE, // control keys: this execution's exact key only
    forward: realFetch,
  });
  const geminiFetch = gemini.fetch;
  const upstashSend = upstash.send;

  async function toGemini(input: string | URL, init?: RequestInit): Promise<Response> {
    const kind = new URL(input).pathname.endsWith(':countTokens') ? 'countTokens' : 'stream';
    const call: NetCall = {
      service: 'gemini',
      name: kind,
      kind,
      start: performance.now(),
      end: 0,
      maxOutputTokens: kind === 'stream' ? sentOutputCap(init) : undefined,
      phase: net.phase,
    };
    try {
      // Destination, method, output cap, redirect and budget are enforced before forwarding.
      const response = await geminiFetch(input, init);
      call.status = response.status;
      return response;
    } finally {
      call.end = performance.now();
      net.calls.push(call);
    }
  }

  async function toUpstash(input: string | URL, init?: RequestInit): Promise<Response> {
    const start = performance.now();
    const phase = net.phase;
    // Origin, path, method, command and namespace are enforced; keys are recorded for cleanup.
    const { command, response } = await upstashSend(input, init);
    net.calls.push({
      service: 'upstash',
      name: command.name,
      kind: redisKind(command.keys),
      start,
      end: performance.now(),
      phase,
    });
    return response;
  }

  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    try {
      // Refuses Request objects, look-alike hosts and anything off the three exact origins.
      const destination = classifyLiveDestination(input, {
        upstashRestUrl,
        localBaseUrl: serverOrigin(),
      });
      const url = input as string | URL; // only strings and URL objects pass classification
      if (destination === 'gemini') return await toGemini(url, init);
      if (destination === 'upstash') return await toUpstash(url, init);
      return await realFetch(url, { ...init, redirect: 'error' }); // the local test server
    } catch (error) {
      if (error instanceof LiveNetworkRefusedError || error instanceof LiveFetchRefusedError) {
        net.violations++;
      }
      throw error;
    }
  });
}

/** Suite-internal Redis work (verification, cleanup), excluded from request-path metrics. */
async function setup<T>(work: () => Promise<T>): Promise<T> {
  net.phase = 'setup';
  try {
    return await work();
  } finally {
    net.phase = 'request';
  }
}

// --- Requests, logs, measurements --------------------------------------------------------------

const TEMP_SECRET = randomBytes(32);
let server: TestApiServer | undefined;
const logs: { label: string; entry: Record<string, unknown> }[] = [];
const rawLogLines: string[] = [];
const sensitive = new Set<string>();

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

const subjectFor = (ip: string, userId?: string): QuotaSubject =>
  userId
    ? { tier: 'authenticated', userId }
    : { tier: 'anonymous', ipSubject: toRateLimitSubject(ip) ?? 'invalid' };
function keyBase(subject: QuotaSubject): string {
  const base = getChatQuotaKeyBase(subject, TEMP_SECRET) ?? 'invalid';
  sensitive.add(base.split(':').at(-1) ?? base); // the HMAC pseudonym
  return base;
}

type Sample = {
  scenario: string;
  status: number;
  /** Response headers as `name: value` lines (privacy check only; never printed). */
  headerText: string;
  body: string;
  totalMs: number;
  headersMs: number;
  firstTextMs?: number;
  calls: NetCall[];
  startedAt: number;
};

async function send(
  scenario: string,
  fixture: TokenBudgetFixture,
  { ip, token }: { ip: string; token?: string },
): Promise<Sample> {
  const callsBefore = net.calls.length;
  const startedAt = performance.now();
  const res = await fetch(`${server?.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': ip,
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(TOKEN_BUDGET_FIXTURES[fixture]),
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
  const sample: Sample = {
    scenario,
    status: res.status,
    headerText: [...res.headers].map(([name, value]) => `${name}: ${value}`).join('\n'),
    body,
    totalMs: performance.now() - startedAt,
    headersMs,
    firstTextMs,
    // Sequential requests only, so attribution by offset is exact.
    calls: net.calls.slice(callsBefore).filter((call) => call.phase === 'request'),
    startedAt,
  };
  samples.push(sample);
  return sample;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const logsSince = (index: number, label: string) =>
  logs.slice(index).filter((log) => log.label === label);
const callsOf = (sample: Sample, kind: NetCall['kind']) =>
  sample.calls.filter((call) => call.kind === kind);
const duration = (calls: NetCall[]) => calls.reduce((ms, c) => ms + (c.end - c.start), 0);
const round = (ms: number | undefined) => (ms === undefined ? '—' : Math.round(ms * 10) / 10);

/** A fixed diagnosis for a Gemini failure: never the provider's text. */
function diagnoseCount(entry: Record<string, unknown> | undefined): string {
  if (!entry) return 'no token-count log entry';
  const kind = String(entry.errorKind);
  const status = typeof entry.httpStatus === 'number' ? ` (HTTP ${entry.httpStatus})` : '';
  const transient = ['timeout', 'network', 'rate-limited', 'provider-error'].includes(kind);
  return `${transient ? 'TRANSIENT? ' : ''}token count unavailable: ${kind}${status}`;
}

const samples: Sample[] = [];
const rows: Record<string, unknown>[] = [];
const comparisons: Record<string, unknown>[] = [];

function measure(sample: Sample, extra: Record<string, unknown>) {
  const stream = callsOf(sample, 'stream')[0];
  rows.push({
    scenario: sample.scenario,
    status: sample.status,
    'preflight tokens': extra.inputTokens,
    'count ms (client)': extra.countMs,
    'count HTTP ms': round(duration(callsOf(sample, 'countTokens'))),
    'IP limiter ms': round(duration(callsOf(sample, 'ip-limiter'))),
    'count admission ms': round(duration(callsOf(sample, 'admission'))),
    'reservation ms': round(duration(callsOf(sample, 'quota'))),
    'until stream ms': round(stream ? stream.start - sample.startedAt : undefined),
    'Gemini stream headers ms': round(stream ? stream.end - stream.start : undefined),
    'first text ms': round(sample.firstTextMs),
    'total ms': round(sample.totalMs),
  });
}

/** Milliseconds on the Redis clock, derived from TIME exactly as the production scripts do. */
async function redisNowMs(): Promise<number> {
  const [seconds, micros] = await getRedisClient().time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

/** Entries of a minute log still inside the rolling window at `nowMs` (not stored entries). */
const activeEntries = (key: string, nowMs: number) =>
  getRedisClient().zcount(key, ...activeWindowBounds(nowMs, CHAT_QUOTA_POLICY.minuteWindowMs));

/**
 * A visitor's active minute-log entries and today's day counter, outside the request path.
 * `minuteEntries` counts active entries at the Redis time read just before.
 */
async function quotaState(subject: QuotaSubject) {
  const base = keyBase(subject);
  const nowMs = await setup(redisNowMs);
  const [minuteEntries, dayCount] = await setup(() =>
    Promise.all([
      activeEntries(minuteKey(base), nowMs),
      getRedisClient().get<number>(dayKey(base, utcDay(nowMs))),
    ]),
  );
  return { minuteEntries, dayCount: Number(dayCount ?? 0) };
}

/**
 * Day counters (cumulative reservations today) and ACTIVE minute-log entries (ZCOUNT inside the
 * rolling window at the snapshot's Redis time — not ZCARD, which also counts expired entries
 * that no script has trimmed yet)
 * for the two global limits and one visitor, read outside the request path with the production
 * key builders. TIME is read before and after the reads; a snapshot that straddles 00:00 UTC is
 * discarded and taken again, so every value belongs to `day`.
 */
type Snapshot = Consumption & {
  day: number;
  redisMs: number;
  countingActive: number;
  generationActive: number;
};

async function snapshot(subject: QuotaSubject): Promise<Snapshot> {
  const redis = getRedisClient();
  const visitor = keyBase(subject);
  const counting = getGlobalCountKeyBase();
  const generation = getGlobalGenerationKeyBase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const taken = await setup(async () => {
      const redisMs = await redisNowMs();
      const day = utcDay(redisMs);
      const [c, g, v, countingActive, generationActive] = await Promise.all([
        redis.get<number>(dayKey(counting, day)),
        redis.get<number>(dayKey(generation, day)),
        redis.get<number>(dayKey(visitor, day)),
        activeEntries(minuteKey(counting), redisMs),
        activeEntries(minuteKey(generation), redisMs),
      ]);
      if (utcDay(await redisNowMs()) !== day) return undefined; // straddled midnight: read again
      return {
        day,
        redisMs,
        counting: Number(c ?? 0),
        generation: Number(g ?? 0),
        visitor: Number(v ?? 0),
        countingActive,
        generationActive,
      };
    });
    if (taken) return taken;
  }
  throw new Error('could not read the counters within one UTC day');
}

/** Per-scenario consumption, measured from the day counters around each request. */
const ledger: (Consumption & { scenario: string; exact: boolean })[] = [];
let firstSnapshotMs: number | undefined;
let lastSnapshot: Snapshot | undefined;
/** Printed in afterAll, once the console spies are restored. */
let activeReport: Record<string, number> | undefined;

/**
 * What one request consumed: day-counter deltas between snapshots taken just before and just
 * after it. Same Redis day → exact; across 00:00 UTC → only an upper bound (`dayCounterDelta`).
 */
function expectConsumed(
  scenario: string,
  before: Snapshot,
  after: Snapshot,
  expected: Consumption,
) {
  const counters = ['counting', 'generation', 'visitor'] as const;
  const deltas = counters.map((counter) =>
    dayCounterDelta(
      { day: before.day, value: before[counter] },
      { day: after.day, value: after[counter] },
    ),
  );
  const exact = deltas.every((delta) => delta.exact);
  const [counting, generation, visitor] = deltas.map((delta) =>
    delta.exact ? delta.delta : delta.afterMidnight,
  );
  const observed = { counting, generation, visitor };
  ledger.push({ scenario, exact, ...observed });
  firstSnapshotMs ??= before.redisMs;
  lastSnapshot = after;
  expect(checkConsumption(observed, expected, exact), `${scenario}: consumption`).toEqual([]);
}

const ADMITTED: LifecycleExpectation = {
  admission: true,
  countTokens: true,
  reservation: true,
  stream: true,
};
const OVER_BUDGET: LifecycleExpectation = {
  admission: true,
  countTokens: true,
  reservation: false,
  stream: false,
};

/** Request order and logical call counts on the wire (`checkLifecycle`). */
function expectLifecycle(sample: Sample, expected: LifecycleExpectation) {
  const wire = sample.calls.map(({ service, kind, name, start, end }) => ({
    service,
    kind,
    name,
    start,
    end,
  }));
  expect(checkLifecycle(wire, expected), `${sample.scenario}: request lifecycle`).toEqual([]);
}

// --- Tests ------------------------------------------------------------------------------------

describe.skipIf(!enabled)('/api/chat live with real Gemini token counting (opt-in)', () => {
  beforeAll(async () => {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
      throw new Error('GOOGLE_GENERATIVE_AI_API_KEY is not set (.env.local)');
    }
    installNetworkGuard(() => server?.baseUrl ?? 'http://unset.invalid');
    server = await startApiServer(handler);
    // A fresh scope has a MISSING switch (503): enable this execution's own key only.
    await setup(() =>
      getRedisClient().set(testControlKey(SUITE_NAMESPACE), 'enabled', {
        ex: TEST_CONTROL_KEY_TTL_SECONDS,
      }),
    );
  });

  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'development'); // the route's own guard is unchanged
    vi.stubEnv('VERCEL', '1'); // simulated deployment: trust `x-real-ip` (in-process only)
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', TEMP_SECRET.toString('base64'));
    for (const level of ['info', 'warn', 'error', 'log'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        rawLogLines.push(JSON.stringify(args));
        if (typeof args[0] === 'string' && typeof args[1] === 'object' && args[1] !== null) {
          logs.push({ label: args[0], entry: args[1] as Record<string, unknown> });
        }
      });
    }
  });

  afterAll(async () => {
    let remaining = Number.NaN;
    const keys = [...(upstash?.keys ?? [])];
    try {
      vi.restoreAllMocks(); // console spies would otherwise swallow the report
      await server?.close();
      console.info('[gemini route live] per request (ms; one sample each — not a benchmark)');
      console.table(rows);
      console.info('[gemini route live] preflight countTokens vs reported input');
      console.table(comparisons);
      console.info('[gemini route live] reservations per scenario (day-counter deltas)');
      console.table(ledger);
      console.info('[gemini route live] active minute-log entries at the end', activeReport);
      const redis = getRedisClient();
      await setup(async () => {
        if (keys.length > 0) await redis.del(...keys);
        remaining = keys.length > 0 ? await redis.exists(...keys) : 0;
      });
      const request = net.calls.filter((c) => c.phase === 'request');
      console.info('[gemini route live] network', {
        geminiForwarded: gemini?.traffic,
        geminiBudget: GEMINI_BUDGET,
        upstashRequestPath: request.filter((c) => c.service === 'upstash').length,
        upstashSetup: net.calls.filter((c) => c.phase === 'setup').length,
        evalFallbacks: request.filter((c) => c.name === 'eval').length,
        keysRecorded: keys.length,
        remainingAfterDelete: remaining,
        isolationViolations: net.violations,
      });
    } finally {
      vi.unstubAllGlobals(); // network instrumentation is removed even if cleanup failed
    }
    expect(remaining, 'test keys remain after cleanup').toBe(0);
    expect(net.violations, 'isolation violations').toBe(0);
    expect(gemini?.traffic.countTokens ?? 0).toBeLessThanOrEqual(GEMINI_BUDGET.countTokens);
    expect(gemini?.traffic.stream ?? 0).toBeLessThanOrEqual(GEMINI_BUDGET.stream);
    expect(gemini?.traffic.generate ?? 0).toBe(0);
  });

  /** One request; returns its sample and the route's token-count log entry. */
  async function run(scenario: string, fixture: TokenBudgetFixture, ip: string, token?: string) {
    const logIndex = logs.length;
    const sample = await send(scenario, fixture, { ip, token });
    const counted = logsSince(logIndex, '[chat] token count')[0]?.entry;
    const exceeded = logsSince(logIndex, '[chat] input budget exceeded')[0]?.entry;
    const unavailable = logsSince(logIndex, '[chat] token count unavailable')[0]?.entry;
    const entry = counted ?? exceeded;
    // A provider/infrastructure failure must fail loudly, never pass as a budget answer.
    expect(entry, unavailable ? diagnoseCount(unavailable) : 'no token-count log').toBeDefined();
    expect(callsOf(sample, 'countTokens').map((c) => c.status)).toEqual([200]);
    return { sample, logIndex, inputTokens: Number(entry?.inputTokens), countEntry: entry };
  }

  async function expectAdmitted(
    sample: Sample,
    logIndex: number,
    inputTokens: number,
    subject: QuotaSubject,
    maxOutputTokens: number,
  ) {
    expect(sample.status).toBe(200);
    expect(sample.body.includes('"type":"text-delta"'), 'stream carried text').toBe(true);
    expect(sample.body.includes('"type":"error"'), 'stream reported an error').toBe(false);
    // IP limiter → count admission → countTokens → generation reservation → Gemini stream,
    // each exactly once logically (a NOSCRIPT fallback EVAL is allowed), nothing else.
    expectLifecycle(sample, ADMITTED);
    const stream = callsOf(sample, 'stream');
    expect(stream[0].status).toBe(200);
    expect(stream[0].maxOutputTokens).toBe(maxOutputTokens); // the tier's cap reached Gemini

    const { minuteEntries } = await quotaState(subject);
    expect(minuteEntries).toBe(1); // exactly one reservation (midnight-independent)

    await vi.waitFor(() => expect(logsSince(logIndex, '[chat] completion')).toHaveLength(1));
    const completion = logsSince(logIndex, '[chat] completion')[0].entry;
    expect(completion.outcome).toBe('completed');
    expect(completion.preflightInputTokens).toBe(inputTokens);
    expect(completion.maxOutputTokens).toBe(maxOutputTokens);
    comparisons.push({
      scenario: sample.scenario,
      'preflight countTokens': inputTokens,
      'reported input': completion.inputTokens,
      difference: Number(completion.inputTokens) - inputTokens,
      'reported output (incl. reasoning)': completion.outputTokens,
      reasoning: completion.reasoningTokens,
      finishReason: completion.finishReason,
    });
    // Sessions 23–24 found these equal for this text-only shape; a difference is a finding to
    // investigate (evidence for this shape only, never a billing guarantee).
    expect(completion.inputTokens).toBe(inputTokens);
    expect(Number(completion.outputTokens)).toBeLessThanOrEqual(maxOutputTokens);
  }

  async function expectRejected(sample: Sample, subject: QuotaSubject, maxInputTokens: number) {
    expect(sample.status).toBe(413);
    // A boolean, so a mismatch never prints the body.
    const expected = {
      error: 'Conversation too long',
      code: 'input_budget_exceeded',
      maxInputTokens,
    };
    expect(isDeepStrictEqual(parseJson(sample.body), expected), 'exact 413 body').toBe(true);
    // Limited, admitted and counted once each — but no reservation attempted and no generation.
    expectLifecycle(sample, OVER_BUDGET);
    const state = await quotaState(subject);
    expect(state).toEqual({ minuteEntries: 0, dayCount: 0 });
  }

  let mediumAnonymousCount = 0;

  it('anonymous, small conversation: counted, admitted and streamed with the 500 cap', async () => {
    const ip = randomIp();
    const { anonymous } = CHAT_TOKEN_POLICY.tiers;
    const before = await snapshot(subjectFor(ip));
    const { sample, logIndex, inputTokens, countEntry } = await run(
      'anonymous · SMALL',
      'SMALL',
      ip,
    );
    const after = await snapshot(subjectFor(ip));
    expect(inputTokens).toBeGreaterThan(0);
    expect(inputTokens).toBeLessThanOrEqual(anonymous.maxInputTokens);
    await expectAdmitted(sample, logIndex, inputTokens, subjectFor(ip), anonymous.maxOutputTokens);
    expectConsumed(sample.scenario, before, after, { counting: 1, generation: 1, visitor: 1 });
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('anonymous, medium conversation: 413 with the anonymous budget, nothing reserved', async () => {
    const ip = randomIp();
    const before = await snapshot(subjectFor(ip));
    const { sample, inputTokens, countEntry } = await run('anonymous · MEDIUM', 'MEDIUM', ip);
    const after = await snapshot(subjectFor(ip));
    expect(inputTokens).toBeGreaterThan(CHAT_TOKEN_POLICY.tiers.anonymous.maxInputTokens);
    expect(inputTokens).toBeLessThanOrEqual(CHAT_TOKEN_POLICY.tiers.authenticated.maxInputTokens);
    await expectRejected(sample, subjectFor(ip), 4_000);
    expectConsumed(sample.scenario, before, after, { counting: 1, generation: 0, visitor: 0 });
    mediumAnonymousCount = inputTokens;
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('authenticated (SIMULATED identity), same medium conversation: admitted with the 1,000 cap', async () => {
    const ip = randomIp();
    const user = simulatedUser();
    const { authenticated } = CHAT_TOKEN_POLICY.tiers;
    const before = await snapshot(subjectFor(ip, user.id));
    const { sample, logIndex, inputTokens, countEntry } = await run(
      'authenticated (simulated) · MEDIUM',
      'MEDIUM',
      ip,
      user.token,
    );
    const after = await snapshot(subjectFor(ip, user.id));
    // Same content, same count; only the server-selected tier differs.
    expect(inputTokens).toBe(mediumAnonymousCount);
    expect(countEntry?.maxInputTokens).toBe(authenticated.maxInputTokens);
    await expectAdmitted(
      sample,
      logIndex,
      inputTokens,
      subjectFor(ip, user.id),
      authenticated.maxOutputTokens,
    );
    expectConsumed(sample.scenario, before, after, { counting: 1, generation: 1, visitor: 1 });
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('authenticated (SIMULATED identity), large conversation: 413 with the 8,000 budget', async () => {
    const ip = randomIp();
    const user = simulatedUser();
    const before = await snapshot(subjectFor(ip, user.id));
    const { sample, inputTokens, countEntry } = await run(
      'authenticated (simulated) · LARGE',
      'LARGE',
      ip,
      user.token,
    );
    const after = await snapshot(subjectFor(ip, user.id));
    expect(inputTokens).toBeGreaterThan(CHAT_TOKEN_POLICY.tiers.authenticated.maxInputTokens);
    await expectRejected(sample, subjectFor(ip, user.id), 8_000);
    expectConsumed(sample.scenario, before, after, { counting: 1, generation: 0, visitor: 0 });
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('consumed 4 counting, 2 generation and 2 visitor reservations in total', () => {
    expect(ledger.map((entry) => entry.scenario)).toHaveLength(4);
    const total = ledger.reduce(
      (sum, entry) => ({
        counting: sum.counting + entry.counting,
        generation: sum.generation + entry.generation,
        visitor: sum.visitor + entry.visitor,
      }),
      { counting: 0, generation: 0, visitor: 0 },
    );
    const exact = ledger.every((entry) => entry.exact);
    // Cumulative: exact unless a scenario straddled 00:00 UTC (then an upper bound).
    expect(
      checkConsumption(total, { counting: 4, generation: 2, visitor: 2 }, exact),
      'suite total',
    ).toEqual([]);
    // Currently active minute-log entries: every reservation while the suite has spanned less
    // than one rolling window, otherwise only those still inside it (never more).
    const spanMs = (lastSnapshot?.redisMs ?? 0) - (firstSnapshotMs ?? 0);
    const active = {
      counting: lastSnapshot?.countingActive ?? -1,
      generation: lastSnapshot?.generationActive ?? -1,
    };
    activeReport = { ...active, spanMs: Math.round(spanMs) };
    if (spanMs < 60_000) {
      expect(active).toEqual({ counting: 4, generation: 2 });
    } else {
      expect(active.counting).toBeGreaterThanOrEqual(0);
      expect(active.counting).toBeLessThanOrEqual(4);
      expect(active.generation).toBeGreaterThanOrEqual(0);
      expect(active.generation).toBeLessThanOrEqual(2);
    }
  });

  it('logged and returned nothing sensitive', () => {
    // Booleans with fixed labels only, so a failure can never print a secret, a log line or a
    // response body.
    const output = rawLogLines.join('\n');
    const responses = samples.map((sample) => `${sample.headerText}\n${sample.body}`).join('\n');
    const fixtureSnippets = Object.values(TOKEN_BUDGET_FIXTURES).flatMap((body) =>
      body.messages.map((message) => message.parts[0].text.slice(0, 40)),
    );
    const secrets = [
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? '\u0000',
      process.env.UPSTASH_REDIS_REST_TOKEN ?? '\u0000',
      TEMP_SECRET.toString('base64'),
      TEMP_SECRET.toString('hex'),
    ];
    const upstashHost = new URL(process.env.UPSTASH_REDIS_REST_URL ?? 'https://unset.invalid').host;
    const redisKeys = [...(upstash?.keys ?? [])];
    const internal = (text: string) => ({
      'credentials (Google key, Upstash token, HMAC secret)': secrets.some((v) => text.includes(v)),
      'IPs, user IDs, bearer tokens or HMAC pseudonyms': [...sensitive].some((v) =>
        text.includes(v),
      ),
      'Redis keys or key namespace':
        redisKeys.some((key) => text.includes(key)) || text.includes(`${TEST_NAMESPACE}:`),
      'Upstash host': text.includes(upstashHost),
    });
    const checks: Record<string, boolean> = {};
    for (const [label, leaked] of Object.entries(internal(output)))
      checks[`logs: ${label}`] = leaked;
    checks['logs: conversation content'] = fixtureSnippets.some((v) => output.includes(v));
    checks['logs: instructions'] = output.includes(CHAT_INSTRUCTIONS.slice(0, 40));
    for (const [label, leaked] of Object.entries(internal(responses))) {
      checks[`responses: ${label}`] = leaked;
    }
    // Internal provider details stripped by the route (never assistant text: the model may
    // legitimately write any word, so content is not checked here).
    checks['responses: provider metadata'] = [
      'providerMetadata',
      'usageMetadata',
      'thoughtSignature',
      'modelVersion',
      'responseId',
      'googleapis',
      'generativelanguage',
      'x-goog',
    ].some((marker) => responses.toLowerCase().includes(marker.toLowerCase()));
    checks['responses: model ID'] = responses.includes(CHAT_MODEL_ID);
    for (const [label, leaked] of Object.entries(checks)) expect(leaked, label).toBe(false);
    expect(rawLogLines.length > 0, 'route logs were captured').toBe(true);
    expect(samples.length, 'responses were captured').toBe(4);
  });
});
