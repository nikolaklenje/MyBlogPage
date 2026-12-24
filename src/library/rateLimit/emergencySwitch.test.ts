import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WRONG_TYPE,
  installFakeUpstash,
  json,
  noScriptResponse,
} from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import { ADMIT_SCRIPT, toAdmissionDecision } from '@/library/rateLimit/chatAdmission';
import {
  RESERVE_SCRIPT,
  getChatControlKey,
  switchReply,
  toGenerationReservation,
} from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace } from '@/library/rateLimit/keys';

/**
 * The emergency switch (Task 3.6.2) in both quota scripts, on the TypeScript side: the reply
 * contract (`{7}` disabled, `{8}` missing, `{14}` invalid), the control key as KEYS[9], the
 * real SDK against the fake's models (no writes on a refusal, quotas kept across a re-enable,
 * namespace separation, WRONGTYPE, NOSCRIPT), and static checks of the Lua ordering. The Lua
 * itself runs against real Redis only in the live suites.
 */

/**
 * A valid server-side preflight input count for both tiers (≤ every input budget). The
 * reservation's cost is derived from it inside `reserveGeneration()` (Task 3.6.3).
 */
const PREFLIGHT_TOKENS = 1_000;

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const ANON: QuotaSubject = { tier: 'anonymous', ipSubject: '203.0.113.7' };
const USER: QuotaSubject = {
  tier: 'authenticated',
  userId: '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b',
};
const CONTROL_KEY = 'nicode:test:control:chat';

// Module-level script handles cache the SHA-1: load fresh copies per test.
async function load() {
  vi.resetModules();
  const admission = await import('@/library/rateLimit/chatAdmission');
  const quota = await import('@/library/rateLimit/chatQuota');
  return {
    admitTokenCount: admission.admitTokenCount,
    // Same call shape for both stages; the reservation needs a (valid) preflight count.
    reserveGeneration: (subject: QuotaSubject) =>
      quota.reserveGeneration(subject, PREFLIGHT_TOKENS),
  };
}

const context = {
  tier: 'anonymous' as const,
  appStartMs: NOW,
  appMidpointMs: NOW,
  durationMs: 3,
  reservedCostNanoUsd: 1_280_000,
};

let fake: FakeUpstash;

/** Every counter and minute log the fake holds, for "nothing was written" comparisons. */
const quotaState = () =>
  JSON.stringify({
    days: [...fake.quota.days].sort(),
    minutes: [...fake.quota.minutes].map(([key, log]) => [key, [...log].sort()]).sort(),
    spend: [...fake.quota.spend].map(([key, value]) => [key, String(value)]).sort(),
  });

beforeEach(() => {
  fake = installFakeUpstash(); // the switch starts MISSING; each test sets what it needs
  fake.quota.nowMs = () => NOW;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getChatControlKey', () => {
  it('is {namespace}:control:chat for the resolved environment', () => {
    expect(getKeyNamespace()).toBe('nicode:test');
    expect(getChatControlKey()).toBe(CONTROL_KEY);
  });

  it.each([
    [{ VERCEL: '1', VERCEL_ENV: 'production' }, 'nicode:production:control:chat'],
    [{ VERCEL: '1', VERCEL_ENV: 'preview' }, 'nicode:preview:control:chat'],
    [{ NODE_ENV: 'development' }, 'nicode:development:control:chat'],
  ])('follows the environment namespace (%o)', (env, expected) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    expect(getChatControlKey()).toBe(expected);
  });
});

describe('switch replies (shared by both scripts)', () => {
  it('maps {7} to switch-off, {8} to switch-missing, {14} to invalid; other codes are not switch replies', () => {
    expect(switchReply([7])).toEqual({ kind: 'disabled', reason: 'switch-off' });
    expect(switchReply([8])).toEqual({ kind: 'disabled', reason: 'switch-missing' });
    expect(switchReply([14])).toEqual({ kind: 'invalid' });
    for (const code of [1, 2, 3, 4, 5, 6, 10, 11, 12, 13, 15]) {
      expect(switchReply([code, NOW, 1])).toBeUndefined();
    }
  });

  it.each([
    ['{7}', [7], { outcome: 'disabled', reason: 'switch-off' }],
    ['{8}', [8], { outcome: 'disabled', reason: 'switch-missing' }],
    ['{14}', [14], { outcome: 'unavailable', errorKind: 'invalid-switch' }],
  ])('maps %s identically at both stages', (_l, result, expected) => {
    const admission = toAdmissionDecision(result, context);
    const reservation = toGenerationReservation(result, context);
    expect(admission).toEqual({ tier: 'anonymous', durationMs: 3, ...expected });
    expect(reservation).toEqual(admission);
  });

  it.each([
    ['an extra element on {7}', [7, NOW]],
    ['an extra element on {8}', [8, 0]],
    ['an extra element on {14}', [14, NOW]],
    ['a fractional code', [7.5]],
    ['a string code', ['7']],
    ['a numeric-string switch reply', ['8']],
    ['a null element', [7, null]],
    ['an empty reply', []],
    ['an object', { result: 7 }],
    ['a bare number', 7],
  ])('rejects %s as invalid-result at both stages', (_l, result) => {
    expect(toAdmissionDecision(result, context)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-result',
    });
    expect(toGenerationReservation(result, context)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-result',
    });
  });

  it('code 6 is the spending refusal at both stages, exactly {6, nowMs}', () => {
    expect(toGenerationReservation([6, NOW], context)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'spend',
    });
    expect(toGenerationReservation([6, NOW, 1], context)).toMatchObject({
      errorKind: 'invalid-result',
    });
    // Task 3.6.3b: the admission's advisory spending refusal, the same shape.
    expect(toAdmissionDecision([6, NOW], context)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'spend',
    });
    expect(toAdmissionDecision([6, NOW, 1], context)).toMatchObject({
      errorKind: 'invalid-result',
    });
    expect(toAdmissionDecision([6], context)).toMatchObject({ errorKind: 'invalid-result' });
  });
});

describe('both scripts against the fake models (real SDK)', () => {
  const stages = ['admitTokenCount', 'reserveGeneration'] as const;

  it.each(stages)(
    '%s: a missing switch refuses (switch-missing) and writes nothing',
    async (stage) => {
      const fns = await load();
      const before = quotaState();
      expect(await fns[stage](ANON)).toMatchObject({
        outcome: 'disabled',
        reason: 'switch-missing',
      });
      expect(quotaState()).toBe(before);
      expect(fake.quota.control.has(CONTROL_KEY)).toBe(false); // never created by a script
    },
  );

  it.each(stages)(
    '%s: an explicitly disabled switch refuses (switch-off) and writes nothing',
    async (stage) => {
      fake.setChatSwitch('nicode:test', 'disabled');
      const fns = await load();
      const before = quotaState();
      for (const subject of [ANON, USER]) {
        expect(await fns[stage](subject)).toMatchObject({
          outcome: 'disabled',
          tier: subject.tier,
          reason: 'switch-off',
        });
      }
      expect(quotaState()).toBe(before);
      expect(fake.quota.control.get(CONTROL_KEY)).toBe('disabled');
    },
  );

  it.each(
    stages.flatMap((stage) =>
      ['Enabled', 'ENABLED', 'enabled ', ' enabled', 'enabled\n', 'Disabled', 'true', '1', ''].map(
        (value) => [stage, value] as const,
      ),
    ),
  )('%s: the invalid value %j fails closed (invalid-switch)', async (stage, value) => {
    fake.setChatSwitch('nicode:test', value);
    const fns = await load();
    const before = quotaState();
    expect(await fns[stage](ANON)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-switch',
    });
    expect(quotaState()).toBe(before);
    expect(fake.quota.control.get(CONTROL_KEY)).toBe(value);
  });

  it.each(stages)(
    '%s: a control key of the wrong type is a Redis error (response)',
    async (stage) => {
      fake.setChatSwitch('nicode:test', WRONG_TYPE);
      const fns = await load();
      const before = quotaState();
      expect(await fns[stage](ANON)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'response',
      });
      expect(quotaState()).toBe(before);
    },
  );

  it.each(stages)('%s: enabling ANOTHER namespace does not enable this one', async (stage) => {
    for (const namespace of [
      'nicode:production',
      'nicode:preview',
      'nicode:development',
      'nicode:test:other',
    ]) {
      fake.setChatSwitch(namespace, 'enabled');
    }
    const fns = await load();
    expect(await fns[stage](ANON)).toMatchObject({
      outcome: 'disabled',
      reason: 'switch-missing',
    });
  });

  it('only this namespace counts: disabling another one does not disable this one', async () => {
    fake.setChatSwitch('nicode:test', 'enabled');
    fake.setChatSwitch('nicode:production', 'disabled');
    const { admitTokenCount, reserveGeneration } = await load();
    expect((await admitTokenCount(ANON)).outcome).toBe('admitted');
    expect((await reserveGeneration(ANON)).outcome).toBe('reserved');
  });

  it('a disabled switch wins over an exhausted visitor quota and exhausted global capacity', async () => {
    fake.setChatSwitch('nicode:test', 'enabled');
    const { admitTokenCount, reserveGeneration } = await load();
    // Use up the anonymous visitor's minute (2) and, with other visitors, check the limits work.
    expect((await reserveGeneration(ANON)).outcome).toBe('reserved');
    expect((await reserveGeneration(ANON)).outcome).toBe('reserved');
    expect(await reserveGeneration(ANON)).toMatchObject({ outcome: 'visitor-limited' });
    for (const day of [...fake.quota.days.keys()]) {
      // Global day full, with the consistent ledger the script requires (100 × the minimum).
      if (day.includes(':global:gen:day:')) fake.seedGenerationAccounting(day, 100, 125_030_000);
    }
    const other: QuotaSubject = { tier: 'anonymous', ipSubject: '198.51.100.1' };
    expect(await reserveGeneration(other)).toMatchObject({ outcome: 'capacity-limited' });

    fake.setChatSwitch('nicode:test', 'disabled');
    const before = quotaState();
    expect(await admitTokenCount(ANON)).toMatchObject({ outcome: 'disabled' });
    expect(await reserveGeneration(ANON)).toMatchObject({ outcome: 'disabled' });
    expect(await reserveGeneration(other)).toMatchObject({ outcome: 'disabled' });
    expect(quotaState()).toBe(before);
  });

  it('re-enabling keeps every quota exactly where it was', async () => {
    fake.setChatSwitch('nicode:test', 'enabled');
    const { admitTokenCount, reserveGeneration } = await load();
    expect(await admitTokenCount(USER)).toMatchObject({ outcome: 'admitted', globalUsedToday: 1 });
    expect(await reserveGeneration(USER)).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });

    fake.setChatSwitch('nicode:test', 'disabled');
    const frozen = quotaState();
    expect((await admitTokenCount(USER)).outcome).toBe('disabled');
    expect((await reserveGeneration(USER)).outcome).toBe('disabled');
    expect(quotaState()).toBe(frozen);

    fake.setChatSwitch('nicode:test', 'enabled');
    expect(await admitTokenCount(USER)).toMatchObject({ outcome: 'admitted', globalUsedToday: 2 });
    expect(await reserveGeneration(USER)).toMatchObject({ outcome: 'reserved', dailyUsed: 2 });
  });

  it('concurrent requests while disabled: all refused, nothing written', async () => {
    fake.setChatSwitch('nicode:test', 'disabled');
    const { admitTokenCount, reserveGeneration } = await load();
    const subjects = Array.from(
      { length: 10 },
      (_, i): QuotaSubject =>
        i % 2 === 0
          ? { tier: 'anonymous', ipSubject: `203.0.113.${i + 1}` }
          : { tier: 'authenticated', userId: `6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a${10 + i}` },
    );
    const before = quotaState();
    const decisions = await Promise.all(
      subjects.flatMap((subject) => [admitTokenCount(subject), reserveGeneration(subject)]),
    );
    expect(decisions.map((d) => d.outcome)).toEqual(Array(20).fill('disabled'));
    expect(quotaState()).toBe(before);
  });

  it.each(stages)(
    '%s: the NOSCRIPT → EVAL fallback carries the same keys and decision',
    async (stage) => {
      fake.setChatSwitch('nicode:test', 'disabled');
      const model = stage === 'admitTokenCount' ? fake.admissionModel : fake.quotaModel;
      const route = (command: Parameters<typeof model>[0], signal?: AbortSignal | null) =>
        command[0] === 'evalsha' ? noScriptResponse() : model(command, signal);
      if (stage === 'admitTokenCount') fake.admissionScript = route;
      else fake.quotaScript = route;
      const fns = await load();
      expect(await fns[stage](ANON)).toMatchObject({ outcome: 'disabled', reason: 'switch-off' });
      expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
      const [evalsha, evalCall] = fake.commands;
      // The same key count, keys and arguments (admission 15 keys since Task 3.6.3b, reservation 12).
      expect(evalCall.slice(2)).toEqual(evalsha.slice(2));
      expect(evalsha[2]).toBe(stage === 'admitTokenCount' ? 15 : 12);
      expect(evalsha[11]).toBe(CONTROL_KEY);
    },
  );

  it('a script-level Redis error and an Upstash 500 stay unavailable (existing classification)', async () => {
    fake.setChatSwitch('nicode:test', 'enabled');
    const { admitTokenCount, reserveGeneration } = await load();
    fake.handler = () => json(500, { error: 'ERR internal' });
    expect(await admitTokenCount(ANON)).toMatchObject({ outcome: 'unavailable' });
    expect(await reserveGeneration(ANON)).toMatchObject({ outcome: 'unavailable' });
  });
});

describe('the Lua scripts (static checks; the Lua runs against real Redis only live)', () => {
  describe.each([
    ['ADMIT_SCRIPT', ADMIT_SCRIPT],
    ['RESERVE_SCRIPT', RESERVE_SCRIPT],
  ])('%s', (_name, script) => {
    const at = (needle: string) => script.indexOf(needle);

    it('reads the switch (KEYS[9]) as the FIRST Redis call — before TIME, any quota key and any write', () => {
      const switchRead = at("redis.call('GET', KEYS[9])");
      expect(switchRead).toBeGreaterThan(0);
      expect(at('redis.call(')).toBe(switchRead);
      expect(switchRead).toBeLessThan(at("redis.call('TIME')"));
      expect(switchRead).toBeLessThan(at("redis.call('SET'"));
      expect(switchRead).toBeLessThan(at("redis.call('ZADD'"));
      // Argument validation ({10}) still comes first.
      expect(at('return {10}')).toBeLessThan(switchRead);
    });

    it('never writes, expires or deletes KEYS[9]; it appears only in that one GET', () => {
      expect(script.match(/KEYS\[9\]/g)).toHaveLength(1);
      expect(script).not.toMatch(/redis\.call\('(SET|DEL|EXPIRE|PEXPIRE|EXPIREAT)', KEYS\[9\]/);
    });

    it('continues only on the exact string enabled: missing → {8}, disabled → {7}, else {14}', () => {
      const block = script.slice(at("redis.call('GET', KEYS[9])"), at("redis.call('TIME')"));
      expect(block).toContain('if not switch then return {8} end');
      expect(block).toContain("if switch == 'disabled' then return {7} end");
      expect(block).toContain("if switch ~= 'enabled' then return {14} end");
    });
  });

  it('each script returns {6} (spending) exactly once; the admission only ever reads money', () => {
    expect(ADMIT_SCRIPT.match(/return \{6\b/g)).toHaveLength(1);
    expect(RESERVE_SCRIPT.match(/return \{6\b/g)).toHaveLength(1);
    // Task 3.6.3b: the admission's one SET is the counting day counter (detailed checks in
    // `spendAdmission.test.ts`).
    expect(ADMIT_SCRIPT.match(/redis\.call\('SET'/g)).toHaveLength(1);
    expect(ADMIT_SCRIPT).toContain("redis.call('SET', countDayKey,");
  });
});
