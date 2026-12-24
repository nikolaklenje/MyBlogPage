import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hangUntilAborted,
  installFakeUpstash,
  json,
  noScriptResponse,
} from '@/__tests__/helpers/fakeUpstash';
import { getKeyNamespace } from '@/library/rateLimit/keys';
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { toGenerationReservation } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { CHAT_QUOTA_POLICY } from '@/library/rateLimit/policy';

/**
 * Unit tests of `reserveGeneration()` (Tasks 3.5.3–3.5.4: visitor + global generation limits
 * in one script, the only reservation `/api/chat` makes). TypeScript side through the real @upstash/redis SDK against a fake
 * Upstash, plus the fake's model of the script contract (route tests rely on it). The Lua
 * script itself is verified on real Redis in `__tests__/live/reserveGeneration.live.test.ts`.
 */

/**
 * A valid server-side preflight input count for both tiers (≤ every input budget). The
 * reservation's cost is derived from it inside `reserveGeneration()` (Task 3.6.3).
 */
const PREFLIGHT_TOKENS = 1_000;

const IP = '203.0.113.7';
const USER_ID = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';
const ANON: QuotaSubject = { tier: 'anonymous', ipSubject: IP };
const USER: QuotaSubject = { tier: 'authenticated', userId: USER_ID };
const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const GEN = 'nicode:test:quota:chat:global:gen';
const COUNT = 'nicode:test:quota:chat:global:count';
const SPEND = 'nicode:test:quota:chat:global:spend';
const TODAY = '2026-11-29';

async function load() {
  vi.resetModules();
  const quota = await import('@/library/rateLimit/chatQuota');
  const admission = await import('@/library/rateLimit/chatAdmission');
  return { ...quota, admitTokenCount: admission.admitTokenCount };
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
const visitor = (i: number): QuotaSubject => ({ tier: 'anonymous', ipSubject: `10.0.1.${i}` });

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
  it('sends one EVALSHA with the visitor and global generation keys, enforcing the global limits', async () => {
    const { reserveGeneration } = await load();

    expect(await reserveGeneration(USER, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'reserved',
      tier: 'authenticated',
      dailyUsed: 1,
      dailyLimit: 30,
    });
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha']);
    const { keys, args } = parseScriptCall(fake.commands[0]);
    expect(keys.slice(4)).toEqual([
      `${GEN}:min`,
      `${GEN}:day:2026-11-28`,
      `${GEN}:day:${TODAY}`,
      `${GEN}:day:2026-11-30`,
      // KEYS[9]: the environment's emergency switch (read only).
      'nicode:test:control:chat',
      // KEYS[10..12]: the spending ledger, same three days.
      `${SPEND}:day:2026-11-28`,
      `${SPEND}:day:${TODAY}`,
      `${SPEND}:day:2026-11-30`,
    ]);
    expect(keys).toHaveLength(12);
    // perMinute, perDay, window, appStart, id, timeOverride, maxSkew, gPerMinute, gPerDay,
    // cost, budget, minReservation, maxReservation
    expect([...args.slice(0, 4), ...args.slice(5)]).toEqual([
      '5',
      '30',
      '60000',
      String(NOW),
      '',
      '86400000',
      '10',
      '100',
      '2800000',
      '250000000',
      '1250300',
      '4900000',
    ]);
    // No enforcement flag or optional cost: every limit, the budget included, always applies.
    expect(args).toHaveLength(13);
  });

  it('shares one global generation key set across tiers, separate from the counting keys', async () => {
    const { reserveGeneration, admitTokenCount } = await load();
    await reserveGeneration(ANON, PREFLIGHT_TOKENS);
    await reserveGeneration(USER, PREFLIGHT_TOKENS);
    await admitTokenCount(ANON);
    const [a, u, count] = fake.commands.map((c) => parseScriptCall(c).keys);
    // The global generation counters (KEYS[5..8]) are shared across tiers.
    expect(a.slice(4, 8)).toEqual(u.slice(4, 8));
    expect(a[4]).toBe(`${GEN}:min`);
    expect(count[4]).toBe(`${COUNT}:min`);
    // Counting and generation counters stay separate: no quota counter in common.
    expect(new Set([...a.slice(4, 8), ...count.slice(4, 8)]).size).toBe(8);
    // Both scripts read exactly the same control key, as KEYS[9], in this environment.
    expect(new Set([a[8], u[8], count[8]])).toEqual(new Set(['nicode:test:control:chat']));
    // The spending ledger is shared across tiers too. Since Task 3.6.3b the admission reads
    // (never writes) the SAME generation day keys and ledger keys, as KEYS[10..15].
    expect(a.slice(9)).toEqual(u.slice(9));
    expect(a.slice(9).every((key) => key.startsWith(`${SPEND}:day:`))).toBe(true);
    expect(count.slice(9, 12)).toEqual(a.slice(5, 8));
    expect(count.slice(12, 15)).toEqual(a.slice(9, 12));
    for (const keys of [a, u]) expect(keys).toHaveLength(12);
    expect(count).toHaveLength(15);
    for (const keys of [a, u, count]) {
      expect(keys.filter((key) => key.endsWith(':control:chat'))).toEqual([keys[8]]);
    }
  });

  it.each([
    ['global minute', [4, NOW, NOW - 59_000], { limit: 'minute', retryAfterSeconds: 1 }],
    ['global daily', [5, NOW, 100], { limit: 'daily', retryAfterSeconds: 43_200 }],
  ])('maps a %s rejection to capacity-limited', async (_l, result, expected) => {
    const { reserveGeneration } = await load();
    fake.handler = reply(result);
    expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'capacity-limited',
      ...expected,
    });
  });

  it('falls back from EVALSHA to EVAL on NOSCRIPT (2 HTTP calls)', async () => {
    const { reserveGeneration } = await load();
    fake.handler = (command) =>
      command[0] === 'evalsha' ? noScriptResponse() : reply([1, NOW, 1])();
    expect((await reserveGeneration(ANON, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['a WRONGTYPE error', () => json(400, { error: 'WRONGTYPE Operation' }), 'response'],
    ['a duplicate ID ({13})', reply([13, NOW]), 'duplicate-reservation'],
    ['corrupt state ({11})', reply([11, NOW]), 'invalid-state'],
    ['bad arguments ({10})', reply([10]), 'invalid-arguments'],
    ['an unknown code', reply([6, NOW, 1]), 'invalid-result'],
    ['a null reply', reply(null), 'invalid-result'],
  ])('fails closed on %s with one HTTP call (no retry)', async (_l, respond, kind) => {
    const { reserveGeneration } = await load();
    fake.handler = respond;
    expect(await reserveGeneration(USER, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'unavailable',
      errorKind: kind,
    });
    expect(fake.commands).toHaveLength(1);
  });

  it('fails closed after the 1 s operation deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const { reserveGeneration } = await load();
    fake.handler = (_command, signal) => hangUntilAborted(signal);
    const state = track(reserveGeneration(ANON, PREFLIGHT_TOKENS));
    await vi.advanceTimersByTimeAsync(CHAT_QUOTA_POLICY.operationTimeoutMs - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
  });

  it('rejects the test-only clock outside tests, and invalid subjects, without calling Redis', async () => {
    const { reserveGeneration } = await load();
    for (const env of ['development', 'production']) {
      vi.stubEnv('NODE_ENV', env);
      expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS, { scriptTimeMs: NOW })).toMatchObject({
        errorKind: 'configuration',
      });
    }
    vi.stubEnv('NODE_ENV', 'test');
    expect(
      await reserveGeneration({ tier: 'authenticated', userId: 'admin' }, PREFLIGHT_TOKENS),
    ).toMatchObject({
      errorKind: 'invalid-subject',
    });
    expect(fake.commands).toHaveLength(0);
  });
});

describe('compatibility path removed (Task 3.5.4)', () => {
  it('exports only the enforcing entry point, and the script has no enforcement switch', async () => {
    const quota: Record<string, unknown> = await import('@/library/rateLimit/chatQuota');
    for (const name of ['reserveChatQuota', 'toQuotaDecision', 'toLegacyDecision']) {
      expect(quota[name]).toBeUndefined();
    }
    expect(typeof quota.reserveGeneration).toBe('function');
    const script = String(quota.RESERVE_SCRIPT);
    expect(script).not.toMatch(/enforceGlobal|enforceSpend/);
    expect(script).not.toMatch(/if global/);
    // Exactly ARGV[1..13] (ARGV[10..13] = cost, budget, reservation bounds; all mandatory).
    expect(script).toMatch(/ARGV\[13\]/);
    expect(script).not.toMatch(/ARGV\[14\]/);
  });
});

describe('toGenerationReservation', () => {
  const context = (tier: QuotaSubject['tier'] = 'anonymous') => ({
    tier,
    appStartMs: NOW,
    appMidpointMs: NOW,
    durationMs: 4,
    reservedCostNanoUsd: 2_530_000,
  });

  it('maps every reply code', () => {
    expect(toGenerationReservation([1, NOW + 10, 2], context())).toEqual({
      outcome: 'reserved',
      tier: 'anonymous',
      dailyUsed: 2,
      dailyLimit: 5,
      clockSkewMs: 10,
      durationMs: 4,
      reservedCostNanoUsd: 2_530_000,
    });
    expect(toGenerationReservation([2, NOW, NOW - 30_000], context())).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'minute',
      retryAfterSeconds: 30,
    });
    expect(toGenerationReservation([3, NOW, 5], context())).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'daily',
      retryAfterSeconds: 43_200,
    });
    expect(toGenerationReservation([4, NOW, NOW - 1], context())).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'minute',
      retryAfterSeconds: 60,
    });
    expect(toGenerationReservation([5, NOW, 100], context())).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'daily',
      retryAfterSeconds: 43_200,
    });
  });

  it.each([
    ['reserved above the visitor daily limit', [1, NOW, 6]],
    ['a visitor daily rejection below the limit', [3, NOW, 4]],
    ['a global daily rejection below 100', [5, NOW, 99]],
    ['a blocking entry already outside the window', [4, NOW, NOW - 60_000]],
    ['an extra element', [1, NOW, 1, 0]],
    ['Redis more than 24 h from the app', [1, NOW + DAY_MS + 1, 1]],
  ])('fails closed on %s', (_l, result) => {
    expect(toGenerationReservation(result, context()).outcome).toBe('unavailable');
  });
});

/** The fake's model of the contract (route tests rely on it); the Lua is verified live. */
describe('fake Upstash reservation model (contract)', () => {
  let clock = NOW;

  beforeEach(() => {
    fake = installFakeUpstash();
    // The fake starts with a MISSING switch (as a fresh environment): enable it explicitly
    // for the namespace this code resolves, after the env stubs above.
    fake.setChatSwitch(getKeyNamespace(), 'enabled');
    clock = NOW;
    fake.quota.nowMs = () => clock;
  });

  const day = (key: string) => fake.quota.days.get(key) ?? 0;
  const minuteSize = (key: string) => fake.quota.minutes.get(key)?.size ?? 0;

  it('reserves both together; the 11th distinct visitor in a minute is capacity-limited', async () => {
    const { reserveGeneration } = await load();
    const outcomes = [];
    for (let i = 0; i < 11; i++)
      outcomes.push((await reserveGeneration(visitor(i), PREFLIGHT_TOKENS)).outcome);
    expect(outcomes.filter((o) => o === 'reserved')).toHaveLength(10);
    expect(outcomes[10]).toBe('capacity-limited');
    expect(day(`${GEN}:day:${TODAY}`)).toBe(10);
    expect(minuteSize(`${GEN}:min`)).toBe(10);
    // The rejected visitor's own quota is untouched.
    expect(
      fake
        .quotaCalls()[10]
        .keys.slice(0, 4)
        .every((k) => !fake.quota.days.has(k)),
    ).toBe(true);
    expect(minuteSize(fake.quotaCalls()[10].keys[0])).toBe(0);
  });

  it('a visitor rejection leaves the global state unchanged', async () => {
    const { reserveGeneration } = await load();
    await reserveGeneration(ANON, PREFLIGHT_TOKENS);
    await reserveGeneration(ANON, PREFLIGHT_TOKENS);
    expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'minute',
    });
    expect(day(`${GEN}:day:${TODAY}`)).toBe(2);
    expect(minuteSize(`${GEN}:min`)).toBe(2);
  });

  it('keeps counting and generation capacity independent, and routes each script by its keys', async () => {
    const { reserveGeneration, admitTokenCount } = await load();
    fake.quota.days.set(`${COUNT}:day:${TODAY}`, 200); // counting exhausted
    expect((await reserveGeneration(ANON, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
    // Generation exhausted, with its consistent ledger (Task 3.6.3b: admission validates it).
    fake.seedGenerationAccounting(`${GEN}:day:${TODAY}`, 100, 125_030_000);
    // Counting is refused for its own (counting) daily limit, never the generation one.
    expect(await admitTokenCount(USER)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'daily',
    });
    fake.quota.days.set(`${COUNT}:day:${TODAY}`, 0);
    expect((await admitTokenCount(USER)).outcome).toBe('admitted');
    expect(fake.quotaCalls()).toHaveLength(1);
    expect(fake.admissionCalls()).toHaveLength(2);
  });

  it('reports the blocking entry for a lowered limit (both logs)', async () => {
    const { reserveGeneration } = await load();
    const log = (n: number, step: number) =>
      new Map(Array.from({ length: n }, (_, i) => [`s${i}`, NOW - n * step + i * step]));
    fake.quota.minutes.set(`${GEN}:min`, log(15, 1_000)); // 15 live against 10
    // 6 must expire: the 6th oldest is NOW − 10 s → 50 s.
    expect(await reserveGeneration(USER, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'minute',
      retryAfterSeconds: 50,
    });
    await reserveGeneration(ANON, PREFLIGHT_TOKENS); // creates the visitor log key name
    const visitorMin = fake.quotaCalls()[1].keys[0];
    fake.quota.minutes.set(visitorMin, log(4, 10_000)); // 4 live against anonymous 2
    // 3 must expire: the 3rd oldest is NOW − 20 s → 40 s.
    expect(await reserveGeneration(ANON, PREFLIGHT_TOKENS)).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'minute',
      retryAfterSeconds: 40,
    });
  });
});
