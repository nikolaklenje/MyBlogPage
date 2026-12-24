import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_HMAC_SECRET,
  hangUntilAborted,
  installFakeUpstash,
  json,
  noScriptResponse,
} from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { toGenerationReservation, utcDay, utcDayLabel } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';
import { CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';

/**
 * Unit tests of the TypeScript side (keys, arguments, reply validation, fail-closed paths)
 * through the real @upstash/redis SDK against a fake Upstash. The Lua script itself is
 * verified against real Redis in `__tests__/live/chatQuota.live.test.ts`.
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
const TODAY = utcDay(NOW);

// The script handle is module-level (it caches the SHA-1): load a fresh copy per test.
async function loadQuota() {
  vi.resetModules();
  return import('@/library/rateLimit/chatQuota');
}

/** ["evalsha", sha, numKeys, ...keys, ...args] → its parts. */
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

describe('reserveGeneration (real SDK, fake Upstash)', () => {
  it('runs one EVALSHA with the visitor and global generation minute and candidate day keys', async () => {
    const { reserveGeneration } = await loadQuota();

    const decision = await reserveGeneration(ANON, PREFLIGHT_TOKENS);

    expect(decision).toMatchObject({ outcome: 'reserved', tier: 'anonymous', dailyUsed: 1 });
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha']);
    const base = `nicode:test:quota:chat:anon:${pseudonymizeSubject(IP, SECRET)}`;
    expect(parseScriptCall(fake.commands[0]).keys).toEqual([
      `${base}:min`,
      `${base}:day:2026-11-28`,
      `${base}:day:2026-11-29`,
      `${base}:day:2026-11-30`,
      'nicode:test:quota:chat:global:gen:min',
      'nicode:test:quota:chat:global:gen:day:2026-11-28',
      'nicode:test:quota:chat:global:gen:day:2026-11-29',
      'nicode:test:quota:chat:global:gen:day:2026-11-30',
      // KEYS[9]: the environment's emergency switch (read only).
      'nicode:test:control:chat',
      // KEYS[10..12]: the spending ledger for the same three days (Task 3.6.3).
      'nicode:test:quota:chat:global:spend:day:2026-11-28',
      'nicode:test:quota:chat:global:spend:day:2026-11-29',
      'nicode:test:quota:chat:global:spend:day:2026-11-30',
    ]);
    expect(fake.commands[0][2]).toBe(12);
  });

  it.each([
    // 1,000 input × 300 + the tier's output cap (500 / 1,000) × 2,500 nano-USD.
    ['anonymous', ANON, ['2', '5'], '1550000'],
    ['authenticated', USER, ['5', '30'], '2800000'],
  ] as const)(
    'passes the %s tier limits, the window, the app day and the reservation cost',
    async (_l, subject, limits, cost) => {
      const { reserveGeneration } = await loadQuota();
      fake.handler = reply([1, NOW, 1]);

      await reserveGeneration(subject, PREFLIGHT_TOKENS);

      const { args } = parseScriptCall(fake.commands[0]);
      // perMinute, perDay, windowMs, appStartMs, reservationId, timeOverride, maxClockSkewMs
      expect(args.slice(0, 4)).toEqual([...limits, '60000', String(NOW)]);
      expect(args[5]).toBe(''); // '' = Redis TIME is the clock
      expect(args[6]).toBe('86400000');
      // global limits, then cost, budget and the reservation bounds (1 input token at the
      // smallest output cap; the largest full-tier reservation). Exactly 13 arguments.
      expect(args.slice(7)).toEqual(['10', '100', cost, '250000000', '1250300', '4900000']);
    },
  );

  it('uses the same IP pseudonym as the IP limiter, and never sends raw identifiers', async () => {
    const { reserveGeneration } = await loadQuota();

    await reserveGeneration(ANON, PREFLIGHT_TOKENS);
    await reserveGeneration(USER, PREFLIGHT_TOKENS);

    const sent = JSON.stringify(fake.commands);
    expect(sent).toContain(`:anon:${pseudonymizeSubject(IP, SECRET)}:`);
    expect(sent).toContain(`:user:${pseudonymizeUserId(USER_ID, SECRET)}:`);
    expect(sent).not.toContain(IP);
    expect(sent).not.toContain(USER_ID);
  });

  it('keys an authenticated user by user ID only: case-insensitive, separate from anonymous', async () => {
    const { reserveGeneration } = await loadQuota();

    await reserveGeneration(USER, PREFLIGHT_TOKENS);
    await reserveGeneration(
      { tier: 'authenticated', userId: USER_ID.toUpperCase() },
      PREFLIGHT_TOKENS,
    );
    await reserveGeneration(
      {
        tier: 'authenticated',
        userId: '00000000-0000-4000-8000-000000000000',
      },
      PREFLIGHT_TOKENS,
    );
    await reserveGeneration({ tier: 'anonymous', ipSubject: USER_ID }, PREFLIGHT_TOKENS); // same string, other tier

    const minuteKeys = fake.commands.map((c) => parseScriptCall(c).keys[0]);
    expect(minuteKeys[0]).toBe(minuteKeys[1]);
    expect(new Set(minuteKeys).size).toBe(3);
    expect(minuteKeys[3]).toContain(':anon:');
  });

  it('generates a fresh server-side UUID reservation ID for every call', async () => {
    const { reserveGeneration } = await loadQuota();

    for (let i = 0; i < 50; i++) await reserveGeneration(ANON, PREFLIGHT_TOKENS);

    const ids = fake.commands.map((c) => parseScriptCall(c).args[4]);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it.each([
    [
      '23:59:59.999',
      Date.parse('2026-11-29T23:59:59.999Z'),
      ['2026-11-28', '2026-11-29', '2026-11-30'],
    ],
    [
      '00:00:00.000',
      Date.parse('2026-11-30T00:00:00.000Z'),
      ['2026-11-29', '2026-11-30', '2026-12-01'],
    ],
  ])('picks the candidate day keys from the app clock at %s UTC', async (_l, now, days) => {
    vi.setSystemTime(now);
    fake.handler = reply([1, now, 1]);
    const { reserveGeneration } = await loadQuota();

    await reserveGeneration(ANON, PREFLIGHT_TOKENS);

    const { keys, args } = parseScriptCall(fake.commands[0]);
    expect(keys.slice(1, 4).map((key) => key.slice(-10))).toEqual(days);
    expect(keys.slice(5, 8).map((key) => key.slice(-10))).toEqual(days);
    expect(keys[8]).toBe('nicode:test:control:chat');
    expect(args[3]).toBe(String(now)); // the app start time, in ms
  });

  it.each([
    ['an empty IP subject', { tier: 'anonymous', ipSubject: '' }],
    ['a non-UUID user ID', { tier: 'authenticated', userId: 'admin' }],
    ['an empty user ID', { tier: 'authenticated', userId: '' }],
  ] as const)('rejects %s without calling Redis', async (_l, subject) => {
    const { reserveGeneration } = await loadQuota();

    expect(await reserveGeneration(subject, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-subject',
    });
    expect(fake.commands).toHaveLength(0);
  });

  it('falls back from EVALSHA to EVAL on NOSCRIPT (2 HTTP calls), running the script once', async () => {
    const { reserveGeneration } = await loadQuota();
    fake.handler = (command) =>
      command[0] === 'evalsha' ? noScriptResponse() : reply([1, NOW, 1])();

    expect((await reserveGeneration(ANON, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
    expect(String(fake.commands[1][1])).toContain("redis.call('TIME')");
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    [
      'a WRONGTYPE script error',
      () => json(400, { error: 'WRONGTYPE Operation against a key' }),
      'response',
    ],
    ['a wrong token', () => json(401, { error: 'WRONGPASS invalid token' }), 'response'],
  ])('fails closed on %s with one HTTP call (no retry)', async (_l, respond, kind) => {
    const { reserveGeneration } = await loadQuota();
    fake.handler = respond;

    expect(await reserveGeneration(USER, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'unavailable',
      tier: 'authenticated',
      errorKind: kind,
    });
    expect(fake.commands).toHaveLength(1);
  });

  it.each([
    ['a null result', null],
    ['a string result', 'OK'],
    ['an out-of-contract reply', [1, NOW, 99]],
  ])('fails closed on %s', async (_l, result) => {
    const { reserveGeneration } = await loadQuota();
    fake.handler = reply(result);

    expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
      errorKind: 'invalid-result',
    });
  });

  describe('operation deadline (1 s)', () => {
    it('fails closed when Redis does not answer', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
      const { reserveGeneration } = await loadQuota();
      fake.handler = (_command, signal) => hangUntilAborted(signal);

      const state = track(reserveGeneration(ANON, PREFLIGHT_TOKENS));
      await vi.advanceTimersByTimeAsync(CHAT_QUOTA_POLICY.operationTimeoutMs - 1);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
    });

    it('covers EVALSHA (600 ms) + NOSCRIPT EVAL (600 ms); the late "reserved" is ignored', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
      const { reserveGeneration } = await loadQuota();
      const delayed = (ms: number, response: () => Response) =>
        new Promise<Response>((resolve) => setTimeout(() => resolve(response()), ms));
      fake.handler = (command) =>
        command[0] === 'evalsha'
          ? delayed(600, noScriptResponse)
          : delayed(600, reply([1, NOW, 1]));

      const state = track(reserveGeneration(ANON, PREFLIGHT_TOKENS));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });

      await vi.advanceTimersByTimeAsync(500);
      expect(state.value).toMatchObject({ outcome: 'unavailable' });
    });
  });

  describe('configuration', () => {
    it.each([
      ['missing', undefined],
      ['shorter than 32 bytes', Buffer.alloc(16, 1).toString('base64')],
    ])('fails closed without calling Redis when the secret is %s', async (_l, value) => {
      vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', value);
      const { reserveGeneration } = await loadQuota();

      expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
        errorKind: 'configuration',
      });
      expect(fake.commands).toHaveLength(0);
    });

    it('fails closed when Redis is not configured', async () => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', undefined);
      const { reserveGeneration } = await loadQuota();

      expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
        errorKind: 'configuration',
      });
    });

    it('passes the test-only script time in tests, and rejects it in any other environment', async () => {
      const { reserveGeneration } = await loadQuota();
      await reserveGeneration(ANON, PREFLIGHT_TOKENS, { scriptTimeMs: NOW + 5 });
      expect(parseScriptCall(fake.commands[0]).args[5]).toBe(String(NOW + 5));

      for (const env of ['development', 'production']) {
        vi.stubEnv('NODE_ENV', env);
        expect(
          await reserveGeneration(ANON, PREFLIGHT_TOKENS, { scriptTimeMs: NOW }),
        ).toMatchObject({
          errorKind: 'configuration',
        });
      }
      expect(fake.commands).toHaveLength(1);
    });
  });
});

describe('toGenerationReservation', () => {
  const MIDNIGHT = Date.parse('2026-11-30T00:00:00.000Z');
  const context = (tier: QuotaSubject['tier'] = 'anonymous', appNow = NOW) => ({
    tier,
    appStartMs: appNow,
    appMidpointMs: appNow,
    durationMs: 7,
    reservedCostNanoUsd: 1_280_000,
  });

  it('maps a reservation, with the approximate clock skew', () => {
    expect(toGenerationReservation([1, NOW + 25, 3], context())).toEqual({
      outcome: 'reserved',
      tier: 'anonymous',
      dailyUsed: 3,
      dailyLimit: 5,
      clockSkewMs: 25,
      durationMs: 7,
      reservedCostNanoUsd: 1_280_000, // exactly the cost the reservation was sent with
    });
    expect(toGenerationReservation([1, NOW, 30], context('authenticated'))).toMatchObject({
      dailyUsed: 30,
      dailyLimit: 30,
    });
  });

  it.each([
    ['oldest entry just admitted', NOW, 60],
    ['oldest entry 30 s old', NOW - 30_000, 30],
    ['oldest entry 59.001 s old', NOW - 59_001, 1],
    ['oldest entry 59.999 s old', NOW - 59_999, 1],
    ['Redis clock stepped back 10 s (capped at one window)', NOW + 10_000, 60],
  ])('minute limit: Retry-After is exact (%s)', (_l, oldest, seconds) => {
    expect(toGenerationReservation([2, NOW, oldest], context())).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'minute',
      retryAfterSeconds: seconds,
    });
  });

  it.each([
    ['23:59:59.999', MIDNIGHT - 1, 1],
    ['23:59:59.000', MIDNIGHT - 1_000, 1],
    ['23:59:58.999', MIDNIGHT - 1_001, 2],
    ['12:00:00.000', MIDNIGHT - DAY_MS / 2, 43_200],
    ['00:00:00.000', MIDNIGHT, 86_400],
  ])('daily limit: Retry-After counts down to 00:00 UTC (at %s)', (_l, redisNow, seconds) => {
    expect(toGenerationReservation([3, redisNow, 5], context('anonymous', redisNow))).toMatchObject(
      {
        outcome: 'visitor-limited',
        limit: 'daily',
        retryAfterSeconds: seconds,
      },
    );
  });

  it('accepts a Redis clock one day either side of the app clock, using the Redis time', () => {
    const appJustBefore = context('anonymous', MIDNIGHT - 1_000);
    expect(toGenerationReservation([3, MIDNIGHT + 500, 5], appJustBefore)).toMatchObject({
      retryAfterSeconds: 86_400, // Redis's day, not the app's (which would say 1 s)
    });
    expect(
      toGenerationReservation([1, MIDNIGHT - 500, 1], context('anonymous', MIDNIGHT + 1_000)),
    ).toMatchObject({ outcome: 'reserved', clockSkewMs: -1_500 });
  });

  describe('24 h skew cutoff (Redis − app start, ms, inclusive)', () => {
    const NOON = Date.parse('2026-11-29T12:00:00.000Z');
    const DAY_START = Date.parse('2026-11-29T00:00:00.000Z');
    const DAY_END = Date.parse('2026-11-29T23:59:59.999Z');

    it.each([
      ['Redis 24 h ahead (next date)', NOON, NOON + DAY_MS],
      ['Redis 24 h behind (previous date)', NOON, NOON - DAY_MS],
      ['app 23:59:59.999, Redis +24 h (next date, same time)', DAY_END, DAY_END + DAY_MS],
      ['app 00:00:00.000, Redis −24 h (previous date)', DAY_START, DAY_START - DAY_MS],
    ])('accepts %s', (_l, app, redis) => {
      expect(toGenerationReservation([1, redis, 1], context('anonymous', app))).toMatchObject({
        outcome: 'reserved',
        clockSkewMs: redis - app,
      });
    });

    it.each([
      ['Redis 24 h + 1 ms ahead', NOON, NOON + DAY_MS + 1],
      ['Redis 24 h + 1 ms behind', NOON, NOON - DAY_MS - 1],
      ['app 00:00:00.000, Redis 23:59:59.999 next date (≈ 48 h)', DAY_START, DAY_END + DAY_MS],
      ['app 23:59:59.999, Redis 00:00:00.000 previous date (≈ 48 h)', DAY_END, DAY_START - DAY_MS],
    ])('rejects a reply with %s, though the dates are adjacent', (_l, app, redis) => {
      expect(toGenerationReservation([1, redis, 1], context('anonymous', app))).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-result',
      });
    });
  });

  it.each([
    [[10], 'invalid-arguments'],
    [[11, NOW], 'invalid-state'],
    [[12, NOW], 'clock-skew'],
    [[13, NOW], 'duplicate-reservation'],
  ])('maps script error %j', (result, kind) => {
    expect(toGenerationReservation(result, context())).toMatchObject({
      outcome: 'unavailable',
      errorKind: kind,
    });
  });

  it.each([
    ['not an array', { code: 1 }],
    ['an empty array', []],
    ['string numbers', ['1', String(NOW), '1']],
    ['a float', [1, NOW + 0.5, 1]],
    ['a short reply', [1, NOW]],
    ['a long reply', [1, NOW, 1, 1]],
    ['an unknown code', [4, NOW, 1]],
    ['a zero time', [1, 0, 1]],
    ['a reply two days off', [1, NOW + 2 * DAY_MS, 1]],
    ['a reservation of 0', [1, NOW, 0]],
    ['a reservation above the limit', [1, NOW, 6]],
    ['daily-limited below the limit', [3, NOW, 4]],
    ['a minute entry that already left the window', [2, NOW, NOW - 60_000]],
    ['a minute entry far in the future', [2, NOW, NOW + 60_001]],
  ])('fails closed on %s', (_l, result) => {
    expect(toGenerationReservation(result, context())).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-result',
    });
  });
});

describe('utcDayLabel', () => {
  it('labels UTC days around midnight', () => {
    expect(utcDayLabel(utcDay(Date.parse('2026-11-29T23:59:59.999Z')))).toBe('2026-11-29');
    expect(utcDayLabel(utcDay(Date.parse('2026-11-30T00:00:00.000Z')))).toBe('2026-11-30');
    expect(utcDayLabel(utcDay(Date.parse('2028-02-29T12:00:00.000Z')))).toBe('2028-02-29');
  });
});
