import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_HMAC_SECRET,
  hangUntilAborted,
  installFakeUpstash,
  json,
  noScriptResponse,
} from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { toAdmissionDecision } from '@/library/rateLimit/chatAdmission';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';
import { CHAT_GLOBAL_POLICY, CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';

/**
 * Unit tests of the TypeScript side of the pre-count admission (keys, arguments, reply
 * validation, fail-closed paths) through the real @upstash/redis SDK against a fake Upstash,
 * plus the fake's TypeScript model of the script contract (used by route tests later). The Lua
 * script itself — atomicity, real concurrency, expiry — is verified against real Redis in
 * `__tests__/live/chatAdmission.live.test.ts`.
 */

/**
 * A valid server-side preflight input count for both tiers (≤ every input budget). The
 * reservation's cost is derived from it inside `reserveGeneration()` (Task 3.6.3).
 */
const PREFLIGHT_TOKENS = 1_000;

const IP = '203.0.113.7';
const USER_ID = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';
const SECRET = Buffer.from(FAKE_HMAC_SECRET, 'base64');
const ANON: QuotaSubject = { tier: 'anonymous', ipSubject: IP };
const USER: QuotaSubject = { tier: 'authenticated', userId: USER_ID };
const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const GLOBAL_BASE = 'nicode:test:quota:chat:global:count';

// Module-level script handles cache the SHA-1: load fresh copies per test.
async function load() {
  vi.resetModules();
  const admission = await import('@/library/rateLimit/chatAdmission');
  const quota = await import('@/library/rateLimit/chatQuota');
  return { ...admission, reserveGeneration: quota.reserveGeneration };
}

function parseScriptCall(command: RedisCommand) {
  const numKeys = Number(command[2]);
  return {
    keys: command.slice(3, 3 + numKeys).map(String),
    args: command.slice(3 + numKeys).map(String),
  };
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => Object.assign(state, { settled: true, value }));
  return state;
}

const reply = (result: unknown) => () => json(200, { result });

let fake: FakeUpstash;

beforeEach(() => {
  fake = installFakeUpstash();
  // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
  // for the namespace this code resolves, after the env stubs above.
  fake.setChatSwitch(getKeyNamespace(), 'enabled');
  fake.handler = reply([1, NOW, 1]);
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('admitTokenCount (real SDK, fake Upstash)', () => {
  it('runs one EVALSHA with the visitor keys (read only), the global counting keys and the accounting keys (read only)', async () => {
    const { admitTokenCount } = await load();

    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'admitted',
      tier: 'anonymous',
      globalUsedToday: 1,
      globalDailyLimit: 200,
    });
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha']);
    const visitor = `nicode:test:quota:chat:anon:${pseudonymizeSubject(IP, SECRET)}`;
    expect(parseScriptCall(fake.commands[0]).keys).toEqual([
      `${visitor}:min`,
      `${visitor}:day:2026-11-28`,
      `${visitor}:day:2026-11-29`,
      `${visitor}:day:2026-11-30`,
      `${GLOBAL_BASE}:min`,
      `${GLOBAL_BASE}:day:2026-11-28`,
      `${GLOBAL_BASE}:day:2026-11-29`,
      `${GLOBAL_BASE}:day:2026-11-30`,
      // KEYS[9]: the environment's emergency switch (read only).
      'nicode:test:control:chat',
      // KEYS[10..15] (Task 3.6.3b, read only): the GENERATION day counter and the spending
      // ledger for the same three days — never the counting counter above.
      'nicode:test:quota:chat:global:gen:day:2026-11-28',
      'nicode:test:quota:chat:global:gen:day:2026-11-29',
      'nicode:test:quota:chat:global:gen:day:2026-11-30',
      'nicode:test:quota:chat:global:spend:day:2026-11-28',
      'nicode:test:quota:chat:global:spend:day:2026-11-29',
      'nicode:test:quota:chat:global:spend:day:2026-11-30',
    ]);
    expect(fake.commands[0][2]).toBe(15);
  });

  it('uses exactly the visitor keys that reserveGeneration reserves', async () => {
    const { admitTokenCount, reserveGeneration } = await load();
    await admitTokenCount(USER);
    fake.handler = reply([1, NOW, 1]);
    await reserveGeneration(USER, PREFLIGHT_TOKENS);
    const admission = parseScriptCall(fake.commands[0]).keys.slice(0, 4);
    const reservation = parseScriptCall(fake.commands[1]).keys.slice(0, 4);
    expect(admission).toEqual(reservation);
  });

  it.each([
    ['anonymous', ANON, ['2', '5']],
    ['authenticated', USER, ['5', '30']],
  ] as const)('passes the %s visitor limits and the global counting limits', async (_l, s, v) => {
    const { admitTokenCount } = await load();

    await admitTokenCount(s);

    const { args } = parseScriptCall(fake.commands[0]);
    // vPerMinute, vPerDay, gPerMinute, gPerDay, windowMs, appStartMs, id, timeOverride, maxSkew
    expect(args.slice(0, 6)).toEqual([...v, '20', '200', '60000', String(NOW)]);
    expect(args[7]).toBe(''); // '' = Redis TIME is the clock
    expect(args[8]).toBe('86400000');
  });

  it('shares one global key set across tiers and visitors; it depends only on the environment', async () => {
    const { admitTokenCount } = await load();
    await admitTokenCount(ANON);
    await admitTokenCount(USER);
    await admitTokenCount({ tier: 'anonymous', ipSubject: '198.51.100.9' });
    const globals = fake.commands.map((c) => parseScriptCall(c).keys.slice(4).join());
    expect(new Set(globals).size).toBe(1);

    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_ENV', 'production');
    await admitTokenCount(ANON);
    expect(parseScriptCall(fake.commands[3]).keys[4]).toBe(
      'nicode:production:quota:chat:global:count:min',
    );
  });

  it('never sends raw identifiers', async () => {
    const { admitTokenCount } = await load();
    await admitTokenCount(ANON);
    await admitTokenCount(USER);
    const sent = JSON.stringify(fake.commands);
    expect(sent).toContain(`:user:${pseudonymizeUserId(USER_ID, SECRET)}:`);
    expect(sent).not.toContain(IP);
    expect(sent).not.toContain(USER_ID);
  });

  it('generates a fresh server-side UUID reservation ID for every call', async () => {
    const { admitTokenCount } = await load();
    for (let i = 0; i < 30; i++) await admitTokenCount(ANON);
    const ids = fake.commands.map((c) => parseScriptCall(c).args[6]);
    expect(new Set(ids).size).toBe(30);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('picks the candidate day keys from the app clock at 00:00:00.000 UTC', async () => {
    const midnight = Date.parse('2026-11-30T00:00:00.000Z');
    vi.setSystemTime(midnight);
    fake.handler = reply([1, midnight, 1]);
    const { admitTokenCount } = await load();

    await admitTokenCount(ANON);

    const { keys } = parseScriptCall(fake.commands[0]);
    const days = ['2026-11-29', '2026-11-30', '2026-12-01'];
    expect(keys.slice(1, 4).map((key) => key.slice(-10))).toEqual(days);
    expect(keys.slice(5, 8).map((key) => key.slice(-10))).toEqual(days);
    expect(keys[8]).toBe('nicode:test:control:chat');
  });

  it.each([
    ['an empty IP subject', { tier: 'anonymous', ipSubject: '' }],
    ['a non-UUID user ID', { tier: 'authenticated', userId: 'admin' }],
  ] as const)('rejects %s without calling Redis', async (_l, subject) => {
    const { admitTokenCount } = await load();
    expect(await admitTokenCount(subject)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-subject',
    });
    expect(fake.commands).toHaveLength(0);
  });

  it('falls back from EVALSHA to EVAL on NOSCRIPT (2 HTTP calls), running the script once', async () => {
    const { admitTokenCount } = await load();
    fake.handler = (command) =>
      command[0] === 'evalsha' ? noScriptResponse() : reply([1, NOW, 1])();

    expect((await admitTokenCount(ANON)).outcome).toBe('admitted');
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
    expect(String(fake.commands[1][1])).toContain("redis.call('TIME')");
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['a WRONGTYPE error', () => json(400, { error: 'WRONGTYPE Operation' }), 'response'],
    ['a wrong token', () => json(401, { error: 'WRONGPASS invalid token' }), 'response'],
  ])('fails closed on %s with one HTTP call (no retry)', async (_l, respond, kind) => {
    const { admitTokenCount } = await load();
    fake.handler = respond;
    expect(await admitTokenCount(USER)).toMatchObject({ outcome: 'unavailable', errorKind: kind });
    expect(fake.commands).toHaveLength(1);
  });

  it.each([
    ['a null result', null],
    ['a string result', 'OK'],
    ['an out-of-contract reply', [1, NOW, 201]],
    ['a nested reply', [1, NOW, [1]]],
  ])('fails closed on %s', async (_l, result) => {
    const { admitTokenCount } = await load();
    fake.handler = reply(result);
    expect(await admitTokenCount(ANON)).toMatchObject({ errorKind: 'invalid-result' });
  });

  it('fails closed after the 1 s operation deadline; a late "admitted" is ignored', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const { admitTokenCount } = await load();
    fake.handler = (_command, signal) => hangUntilAborted(signal);

    const state = track(admitTokenCount(ANON));
    await vi.advanceTimersByTimeAsync(CHAT_QUOTA_POLICY.operationTimeoutMs - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
  });

  describe('configuration', () => {
    it('fails closed without calling Redis when the HMAC secret is missing', async () => {
      vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', undefined);
      const { admitTokenCount } = await load();
      expect(await admitTokenCount(ANON)).toMatchObject({ errorKind: 'configuration' });
      expect(fake.commands).toHaveLength(0);
    });

    it('fails closed when Redis is not configured', async () => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', undefined);
      const { admitTokenCount } = await load();
      expect(await admitTokenCount(ANON)).toMatchObject({ errorKind: 'configuration' });
    });

    it('passes the test-only script time in tests, and rejects it in any other environment', async () => {
      const { admitTokenCount } = await load();
      await admitTokenCount(ANON, { scriptTimeMs: NOW + 5 });
      expect(parseScriptCall(fake.commands[0]).args[7]).toBe(String(NOW + 5));

      for (const env of ['development', 'production']) {
        vi.stubEnv('NODE_ENV', env);
        expect(await admitTokenCount(ANON, { scriptTimeMs: NOW })).toMatchObject({
          outcome: 'unavailable',
          errorKind: 'configuration',
        });
      }
      expect(fake.commands).toHaveLength(1); // the rejected calls never reached Redis
    });
  });
});

describe('toAdmissionDecision', () => {
  const context = (tier: QuotaSubject['tier'] = 'anonymous', appNow = NOW) => ({
    tier,
    appStartMs: appNow,
    appMidpointMs: appNow,
    durationMs: 7,
  });

  it('maps an admission, with the approximate clock skew', () => {
    expect(toAdmissionDecision([1, NOW + 25, 3], context())).toEqual({
      outcome: 'admitted',
      tier: 'anonymous',
      globalUsedToday: 3,
      globalDailyLimit: 200,
      clockSkewMs: 25,
      durationMs: 7,
    });
  });

  it.each([
    [2, 'visitor-limited'],
    [4, 'capacity-limited'],
  ] as const)('maps code %i to a %s minute limit (Retry-After: oldest + 60 s)', (code, outcome) => {
    expect(toAdmissionDecision([code, NOW, NOW - 59_000], context())).toMatchObject({
      outcome,
      limit: 'minute',
      retryAfterSeconds: 1,
    });
    expect(toAdmissionDecision([code, NOW, NOW - 1], context())).toMatchObject({
      retryAfterSeconds: 60,
    });
    expect(toAdmissionDecision([code, NOW, NOW - 59_999], context())).toMatchObject({
      retryAfterSeconds: 1, // 1 ms rounds up
    });
    // Already outside the window (contract violation) or implausibly far: fail closed.
    expect(toAdmissionDecision([code, NOW, NOW - 60_000], context()).outcome).toBe('unavailable');
    expect(toAdmissionDecision([code, NOW, NOW + 60_001], context()).outcome).toBe('unavailable');
  });

  it('maps visitor daily (code 3) with the tier limit, and global daily (code 5) with 200', () => {
    expect(toAdmissionDecision([3, NOW, 5], context())).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'daily',
      retryAfterSeconds: 43_200, // 12:00 → 00:00 UTC
    });
    expect(toAdmissionDecision([3, NOW, 4], context()).outcome).toBe('unavailable');
    expect(toAdmissionDecision([3, NOW, 29], context('authenticated')).outcome).toBe('unavailable');
    expect(toAdmissionDecision([3, NOW, 30], context('authenticated')).outcome).toBe(
      'visitor-limited',
    );
    expect(toAdmissionDecision([5, NOW, 200], context())).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'daily',
      retryAfterSeconds: 43_200,
    });
    expect(toAdmissionDecision([5, NOW, 199], context()).outcome).toBe('unavailable');
  });

  it('counts daily Retry-After down to 00:00 UTC on the Redis clock (1 s … 86,400 s)', () => {
    const midnight = Date.parse('2026-11-30T00:00:00.000Z');
    expect(
      toAdmissionDecision([5, midnight - 1, 200], context('anonymous', midnight - 1)),
    ).toMatchObject({ retryAfterSeconds: 1 });
    expect(toAdmissionDecision([5, midnight, 200], context('anonymous', midnight))).toMatchObject({
      retryAfterSeconds: 86_400,
    });
  });

  it.each([
    ['admitted count 0', [1, NOW, 0]],
    ['admitted count above the global daily limit', [1, NOW, 201]],
    ['an unknown code', [6, NOW, 1]],
    ['a missing value', [1, NOW]],
    ['an extra element', [1, NOW, 1, 1]],
    ['a fractional value', [1, NOW, 1.5]],
    ['a non-positive time', [1, 0, 1]],
    ['an empty array', []],
  ])('fails closed on %s', (_l, result) => {
    expect(toAdmissionDecision(result, context())).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-result',
    });
  });

  it.each([
    [10, 'invalid-arguments'],
    [11, 'invalid-state'],
    [12, 'clock-skew'],
    [13, 'duplicate-reservation'],
  ] as const)('maps script error %i to %s', (code, kind) => {
    expect(toAdmissionDecision([code, NOW], context())).toMatchObject({
      outcome: 'unavailable',
      errorKind: kind,
    });
  });

  it('re-checks the 24 h skew cutoff on the reply (inclusive)', () => {
    expect(toAdmissionDecision([1, NOW + DAY_MS, 1], context()).outcome).toBe('admitted');
    expect(toAdmissionDecision([1, NOW + DAY_MS + 1, 1], context()).outcome).toBe('unavailable');
    expect(toAdmissionDecision([1, NOW - DAY_MS - 1, 1], context()).outcome).toBe('unavailable');
  });
});

/**
 * The fake's TypeScript model of the script contract (route tests will rely on it). Same
 * scenarios run against the real Lua script in the live suite.
 */
describe('fake Upstash admission model (contract)', () => {
  let clock = NOW;

  beforeEach(() => {
    fake = installFakeUpstash(); // default handler: routes to the models
    // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
    // for the namespace this code resolves, after the env stubs above.
    fake.setChatSwitch(getKeyNamespace(), 'enabled');
    clock = NOW;
    fake.quota.nowMs = () => clock;
  });

  it('reports the visitor’s own limits without writing, and reserves nothing for them', async () => {
    const { admitTokenCount, reserveGeneration } = await load();
    for (let i = 0; i < 2; i++)
      expect((await reserveGeneration(ANON, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
    const before = structuredClone([...fake.quota.minutes]);

    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'minute',
      retryAfterSeconds: 60,
    });
    expect([...fake.quota.minutes]).toEqual(before);
    expect(fake.quota.days.get(`${GLOBAL_BASE}:day:2026-11-29`)).toBeUndefined();
  });

  it('reports the entry that frees a slot when the log exceeds the limit (limit lowered)', async () => {
    const { admitTokenCount } = await load();
    const log = new Map(
      Array.from({ length: 25 }, (_, i) => [`seed-${i}`, NOW - 25_000 + i * 1_000]),
    );
    fake.quota.minutes.set(`${GLOBAL_BASE}:min`, log);
    // 6 of 25 must expire before the 21st fits: the 6th oldest (NOW − 20 s) → 40 s.
    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'minute',
      retryAfterSeconds: 40,
    });
  });

  it('admits exactly 20 per rolling minute and 200 per UTC day, shared by all visitors', async () => {
    const { admitTokenCount } = await load();
    const visitor = (i: number): QuotaSubject => ({ tier: 'anonymous', ipSubject: `10.0.0.${i}` });
    const outcomes = [];
    for (let i = 0; i < 21; i++) outcomes.push((await admitTokenCount(visitor(i))).outcome);
    expect(outcomes.filter((o) => o === 'admitted')).toHaveLength(20);
    expect(outcomes[20]).toBe('capacity-limited');

    fake.quota.days.set(
      `${GLOBAL_BASE}:day:2026-11-29`,
      CHAT_GLOBAL_POLICY.counting.requestsPerDay,
    );
    clock += 61_000;
    expect(await admitTokenCount(visitor(99))).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'daily',
    });
  });
});
