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
 *            limiter and the quota script on the real Upstash database.
 * Simulated: the client IP (`x-real-ip` with VERCEL=1/VERCEL_ENV=preview stubbed in-process);
 *            the AUTHENTICATED identity (a sentinel bearer token maps to a random user ID — no
 *            Supabase test account is configured, so genuine Supabase sessions are NOT covered).
 *            Anonymous requests take the real `verifyIdentity` path, which makes no network
 *            call when there is no Authorization header.
 * Pinned:    the Redis key namespace (`nicode:test`) and a random per-run HMAC secret.
 *
 * Cost bound, enforced before anything is sent (a refused call is never forwarded):
 *   at most 4 `countTokens` + 2 streaming generations (`GEMINI_BUDGET`) — and 0 non-streaming
 *   generations. Admitted turns ask for a one-word answer; output stays under the tier cap
 *   (500 / 1,000). Fixtures are synthetic (`tokenBudgetFixtures.ts`), never visitor data.
 * Isolation: every outgoing request is classified; Gemini goes through `createGeminiLiveFetch`
 *   (exact endpoints of the pinned model, POST only, no redirects, budget); Upstash commands
 *   must stay inside `nicode:test:`; any other destination except the local test server is
 *   refused. Cleanup deletes exactly the keys this suite sent — never a pattern or FLUSH.
 * Output: counts, statuses and timings only — never content, keys, IPs, IDs or provider text.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import { createGeminiLiveFetch } from '@/__tests__/helpers/geminiLiveFetch';
import { TOKEN_BUDGET_FIXTURES } from '@/__tests__/helpers/tokenBudgetFixtures';
import type { TokenBudgetFixture } from '@/__tests__/helpers/tokenBudgetFixtures';
import handler from '@/pages/api/chat';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';
import { dayKey, getChatQuotaKeyBase, minuteKey, utcDay } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { toRateLimitSubject } from '@/library/rateLimit/clientIp';
import { getRedisClient } from '@/library/redis/client';

const enabled = process.env.RUN_GEMINI_LIVE_TESTS === '1';
const GEMINI_BUDGET = { countTokens: 4, generate: 0, stream: 2 };
const TEST_NAMESPACE = 'nicode:test';

const shared = vi.hoisted(() => ({
  /** `Authorization: Bearer <prefix><uuid>` → a SIMULATED authenticated user. Test-only. */
  simulatedPrefix: 'live-test-simulated-user.',
}));

// Test-only namespace: the route runs with NODE_ENV=development (its guard is kept), which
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
  kind: 'countTokens' | 'stream' | 'ip-limiter' | 'quota' | 'other';
  start: number;
  /** Response headers received (a stream's body continues after this). */
  end: number;
  status?: number;
  /** `generationConfig.maxOutputTokens` sent to Gemini (a number only; never the body). */
  maxOutputTokens?: number;
  phase: 'request' | 'setup';
};

const ALLOWED_REDIS = new Set(['evalsha', 'eval', 'time', 'get', 'zcard', 'del', 'exists']);
const net = {
  calls: [] as NetCall[],
  phase: 'request' as NetCall['phase'],
  violations: 0,
  keys: new Set<string>(),
};
let gemini: ReturnType<typeof createGeminiLiveFetch> | undefined;

class IsolationViolation extends Error {}

function redisKeys(command: unknown[]): string[] {
  const name = String(command[0]).toLowerCase();
  if (name === 'evalsha' || name === 'eval') {
    return command
      .slice(3, 3 + Number(command[2]))
      .map(String)
      .filter((key) => key !== '');
  }
  if (name === 'time') return [];
  return (name === 'del' || name === 'exists' ? command.slice(1) : command.slice(1, 2)).map(String);
}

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
  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL ?? '';
  if (!upstashUrl.startsWith('https://')) throw new Error('UPSTASH_REDIS_REST_URL is not set');
  const realFetch = globalThis.fetch;
  gemini = createGeminiLiveFetch(GEMINI_BUDGET, realFetch);
  const geminiFetch = gemini.fetch;

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const kind = url.includes(':countTokens') ? 'countTokens' : 'stream';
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
        // Destination, method, redirect and budget are enforced here; refusals throw.
        const response = await geminiFetch(input instanceof Request ? url : input, init);
        call.status = response.status;
        return response;
      } finally {
        call.end = performance.now();
        net.calls.push(call);
      }
    }

    if (url.startsWith(upstashUrl)) {
      const command = JSON.parse(String(init?.body)) as unknown[];
      const name = String(command[0]).toLowerCase();
      const keys = redisKeys(command);
      const isolated =
        ALLOWED_REDIS.has(name) &&
        (name === 'time' || keys.length > 0) &&
        keys.every((key) => key.startsWith(`${TEST_NAMESPACE}:`));
      if (!isolated) {
        net.violations++;
        throw new IsolationViolation('Refused a Redis command outside the test namespace');
      }
      for (const key of keys) net.keys.add(key);
      const call: NetCall = {
        service: 'upstash',
        name,
        kind: keys.some((key) => key.includes(':quota:chat:'))
          ? 'quota'
          : keys.some((key) => key.includes(':rl:chat:ip'))
            ? 'ip-limiter'
            : 'other',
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

    if (url.startsWith(`${serverOrigin()}/`)) return realFetch(input, init); // local test server

    net.violations++;
    throw new IsolationViolation('Refused a request to an unexpected destination');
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
const keyBase = (subject: QuotaSubject) => getChatQuotaKeyBase(subject, TEMP_SECRET) ?? 'invalid';

type Sample = {
  scenario: string;
  status: number;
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
  return {
    scenario,
    status: res.status,
    body,
    totalMs: performance.now() - startedAt,
    headersMs,
    firstTextMs,
    // Sequential requests only, so attribution by offset is exact.
    calls: net.calls.slice(callsBefore).filter((call) => call.phase === 'request'),
    startedAt,
  };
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
    'quota ms': round(duration(callsOf(sample, 'quota'))),
    'admission ms': round(stream ? stream.start - sample.startedAt : undefined),
    'Gemini stream headers ms': round(stream ? stream.end - stream.start : undefined),
    'first text ms': round(sample.firstTextMs),
    'total ms': round(sample.totalMs),
  });
}

/** Reads the minute log and today's day counter for a subject, outside the request path. */
async function quotaState(subject: QuotaSubject) {
  const base = keyBase(subject);
  const [seconds] = await setup(() => getRedisClient().time());
  const day = utcDay(Number(seconds) * 1000);
  const [minuteEntries, dayCount] = await setup(() =>
    Promise.all([
      getRedisClient().zcard(minuteKey(base)),
      getRedisClient().get<number>(dayKey(base, day)),
    ]),
  );
  return { minuteEntries, dayCount: Number(dayCount ?? 0) };
}

// --- Tests ------------------------------------------------------------------------------------

describe.skipIf(!enabled)('/api/chat live with real Gemini token counting (opt-in)', () => {
  beforeAll(async () => {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
      throw new Error('GOOGLE_GENERATIVE_AI_API_KEY is not set (.env.local)');
    }
    installNetworkGuard(() => server?.baseUrl ?? 'http://unset.invalid');
    server = await startApiServer(handler);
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
    const keys = [...net.keys];
    try {
      vi.restoreAllMocks(); // console spies would otherwise swallow the report
      await server?.close();
      console.info('[gemini route live] per request (ms; one sample each — not a benchmark)');
      console.table(rows);
      console.info('[gemini route live] preflight countTokens vs reported input');
      console.table(comparisons);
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
    expect(sample.body).toContain('"type":"text-delta"');
    expect(sample.body.includes('"type":"error"'), 'stream reported an error').toBe(false);
    // Order on the wire: IP limiter → countTokens → one quota reservation → Gemini stream.
    const [limiter] = callsOf(sample, 'ip-limiter');
    const [count] = callsOf(sample, 'countTokens');
    const quota = callsOf(sample, 'quota');
    const stream = callsOf(sample, 'stream');
    expect(quota.filter((c) => c.name === 'evalsha')).toHaveLength(1);
    expect(stream).toHaveLength(1);
    expect(limiter.end).toBeLessThanOrEqual(count.start);
    expect(count.end).toBeLessThanOrEqual(quota[0].start);
    expect(quota.at(-1)?.end ?? Infinity).toBeLessThanOrEqual(stream[0].start);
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
    expect(JSON.parse(sample.body)).toEqual({
      error: 'Conversation too long',
      code: 'input_budget_exceeded',
      maxInputTokens,
    });
    expect(callsOf(sample, 'quota')).toHaveLength(0); // no reservation attempted
    expect(callsOf(sample, 'stream')).toHaveLength(0); // no generation
    const state = await quotaState(subject);
    expect(state).toEqual({ minuteEntries: 0, dayCount: 0 });
  }

  let mediumAnonymousCount = 0;

  it('anonymous, small conversation: counted, admitted and streamed with the 500 cap', async () => {
    const ip = randomIp();
    const { anonymous } = CHAT_TOKEN_POLICY.tiers;
    const { sample, logIndex, inputTokens, countEntry } = await run(
      'anonymous · SMALL',
      'SMALL',
      ip,
    );
    expect(inputTokens).toBeGreaterThan(0);
    expect(inputTokens).toBeLessThanOrEqual(anonymous.maxInputTokens);
    await expectAdmitted(sample, logIndex, inputTokens, subjectFor(ip), anonymous.maxOutputTokens);
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('anonymous, medium conversation: 413 with the anonymous budget, nothing reserved', async () => {
    const ip = randomIp();
    const { sample, inputTokens, countEntry } = await run('anonymous · MEDIUM', 'MEDIUM', ip);
    expect(inputTokens).toBeGreaterThan(CHAT_TOKEN_POLICY.tiers.anonymous.maxInputTokens);
    expect(inputTokens).toBeLessThanOrEqual(CHAT_TOKEN_POLICY.tiers.authenticated.maxInputTokens);
    await expectRejected(sample, subjectFor(ip), 4_000);
    mediumAnonymousCount = inputTokens;
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('authenticated (SIMULATED identity), same medium conversation: admitted with the 1,000 cap', async () => {
    const ip = randomIp();
    const user = simulatedUser();
    const { authenticated } = CHAT_TOKEN_POLICY.tiers;
    const { sample, logIndex, inputTokens, countEntry } = await run(
      'authenticated (simulated) · MEDIUM',
      'MEDIUM',
      ip,
      user.token,
    );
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
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('authenticated (SIMULATED identity), large conversation: 413 with the 8,000 budget', async () => {
    const ip = randomIp();
    const user = simulatedUser();
    const { sample, inputTokens, countEntry } = await run(
      'authenticated (simulated) · LARGE',
      'LARGE',
      ip,
      user.token,
    );
    expect(inputTokens).toBeGreaterThan(CHAT_TOKEN_POLICY.tiers.authenticated.maxInputTokens);
    await expectRejected(sample, subjectFor(ip, user.id), 8_000);
    measure(sample, { inputTokens, countMs: countEntry?.durationMs });
  });

  it('logged and returned nothing sensitive', () => {
    // Booleans with fixed labels only, so a failure can never print a secret or the logs.
    const output = rawLogLines.join('\n');
    const fixtureSnippets = Object.values(TOKEN_BUDGET_FIXTURES).flatMap((body) =>
      body.messages.map((message) => message.parts[0].text.slice(0, 40)),
    );
    const checks: Record<string, boolean> = {
      'IPs or user IDs or tokens': [...sensitive].some((value) => output.includes(value)),
      'Google API key': output.includes(process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? '\u0000'),
      'Upstash token': output.includes(process.env.UPSTASH_REDIS_REST_TOKEN ?? '\u0000'),
      'HMAC secret': output.includes(TEMP_SECRET.toString('base64')),
      'conversation content': fixtureSnippets.some((snippet) => output.includes(snippet)),
      instructions: output.includes(CHAT_INSTRUCTIONS.slice(0, 40)),
      'key namespace': output.includes(`${TEST_NAMESPACE}:`),
    };
    for (const [label, leaked] of Object.entries(checks)) expect(leaked, label).toBe(false);
    expect(rawLogLines.length > 0, 'route logs were captured').toBe(true);
  });
});
