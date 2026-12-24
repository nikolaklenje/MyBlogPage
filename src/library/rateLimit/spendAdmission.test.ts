import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WRONG_TYPE, installFakeUpstash, parseScriptCall } from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { getKeyNamespace } from '@/library/rateLimit/keys';
import { ADMIT_SCRIPT } from '@/library/rateLimit/chatAdmission';
import type { CountAdmissionDecision } from '@/library/rateLimit/chatAdmission';
import {
  CANONICAL_INT_LUA,
  GENERATION_ACCOUNTING_LUA,
  RESERVE_SCRIPT,
  reservationCostBounds,
  reservationCostNanoUsd,
} from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { CHAT_SPEND_POLICY } from '@/library/rateLimit/policy';
import { MAX_COST_NANO_USD } from '@/library/ai/pricing';

/**
 * Task 3.6.3b — the advisory spending check inside `admitTokenCount()` (ADR-21).
 *
 * TypeScript side through the real @upstash/redis SDK against the fake Upstash, whose admission
 * model mirrors the Lua contract (it shares ONE accounting model with the reservation model, as
 * the two scripts share one Lua fragment). The Lua is checked statically here and on real Redis
 * by `__tests__/live/chatAdmission.live.test.ts` (not part of `yarn test`).
 *
 * Expected values below are written out (not derived from production code) on purpose:
 * anonymous minimum 1 × 300 + 500 × 2,500 = 1,250,300; authenticated 1 × 300 + 1,000 × 2,500 =
 * 2,500,300; budget 250,000,000 nano-USD.
 */

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const NS = 'nicode:test';
const GLOBAL = `${NS}:quota:chat:global`;
const GEN_TODAY = `${GLOBAL}:gen:day:2026-11-29`;
const SPEND_TODAY = `${GLOBAL}:spend:day:2026-11-29`;
const COUNT_TODAY = `${GLOBAL}:count:day:2026-11-29`;
const COUNT_MIN = `${GLOBAL}:count:min`;
const BUDGET = 250_000_000;
const ANON_MIN = 1_250_300;
const AUTH_MIN = 2_500_300;
const AUTH_MAX = 4_900_000;
const UNTIL_MIDNIGHT = 43_200; // from 12:00 UTC

const ANON: QuotaSubject = { tier: 'anonymous', ipSubject: '10.0.3.1' };
const USER: QuotaSubject = {
  tier: 'authenticated',
  userId: '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f0001',
};
const anon = (i: number): QuotaSubject => ({ tier: 'anonymous', ipSubject: `10.0.3.${i}` });

/** The pinned, live-verified reservation script (`db9212f`, Session 46), stored verbatim. */
const BASELINE_PATH = 'src/library/rateLimit/__fixtures__/RESERVE_SCRIPT.db9212f.lua';
const BASELINE_SHA1 = '56b97f7fb648e6c03dad487e3c72e1d83c9e91a2';
const sha1 = (text: string) => createHash('sha1').update(text, 'utf8').digest('hex');

let fake: FakeUpstash;

async function load() {
  vi.resetModules();
  const admission = await import('@/library/rateLimit/chatAdmission');
  const quota = await import('@/library/rateLimit/chatQuota');
  return { admitTokenCount: admission.admitTokenCount, reserveGeneration: quota.reserveGeneration };
}

/** Every key either model can write, for "nothing was written" comparisons. */
const state = () =>
  JSON.stringify({
    days: [...fake.quota.days].sort(),
    minutes: [...fake.quota.minutes].map(([key, log]) => [key, [...log].sort()]).sort(),
    spend: [...fake.quota.spend].map(([key, value]) => [key, String(value)]).sort(),
  });
/** Spent so far, consistently with `count` generations (always plausible for these values). */
const seedSpent = (spent: number, count = 60) =>
  fake.seedGenerationAccounting(GEN_TODAY, count, spent);
const outcome = (d: CountAdmissionDecision) =>
  d.outcome === 'capacity-limited' || d.outcome === 'visitor-limited'
    ? `${d.outcome}:${d.limit}`
    : d.outcome === 'unavailable'
      ? `unavailable:${d.errorKind}`
      : d.outcome;

beforeEach(() => {
  fake = installFakeUpstash();
  fake.setChatSwitch(getKeyNamespace(), 'enabled');
  fake.quota.nowMs = () => NOW;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('@/library/ai/pricing');
  vi.doUnmock('@/library/rateLimit/policy');
});

describe('the reservation script is byte-identical to the live-verified baseline', () => {
  const baseline = readFileSync(BASELINE_PATH, 'utf8');

  it('the stored baseline is the pinned one (its own SHA-1, written out)', () => {
    expect(sha1(baseline)).toBe(BASELINE_SHA1);
  });

  it('RESERVE_SCRIPT, assembled from the shared fragments, equals it exactly', () => {
    expect(RESERVE_SCRIPT).toBe(baseline);
    expect(sha1(RESERVE_SCRIPT)).toBe(BASELINE_SHA1); // the EVALSHA cache key is unchanged
  });
});

describe('static checks of the admission Lua (it runs only against real Redis, live)', () => {
  const at = (needle: string) => {
    const index = ADMIT_SCRIPT.indexOf(needle);
    expect(index, needle).toBeGreaterThanOrEqual(0);
    return index;
  };

  it('both scripts contain each shared fragment exactly once, verbatim', () => {
    for (const script of [ADMIT_SCRIPT, RESERVE_SCRIPT]) {
      for (const fragment of [CANONICAL_INT_LUA, GENERATION_ACCOUNTING_LUA]) {
        expect(script.split(fragment)).toHaveLength(2);
      }
    }
  });

  it('decision order: arguments → switch → clock → visitor → accounting → spending → counting → write', () => {
    const order = [
      'return {10}',
      "redis.call('GET', KEYS[9])",
      "redis.call('TIME')",
      'counter(KEYS[3 + offset])',
      'blockingEntry(KEYS[1], vPerMinute)',
      GENERATION_ACCOUNTING_LUA,
      'if spent + tierMinCost > budget then return {6, nowMs} end',
      'counter(countDayKey)',
      'blockingEntry(KEYS[5], gPerMinute)',
      "redis.call('SET', countDayKey,",
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('the accounting reads the GENERATION day key and the ledger of the same day offset', () => {
    expect(ADMIT_SCRIPT).toContain(
      'local globalDayKey, spendKey = KEYS[11 + offset], KEYS[14 + offset]',
    );
    expect(ADMIT_SCRIPT).toContain('local countDayKey = KEYS[7 + offset]');
    // The fragment's names never leak into the counting step.
    const counting = ADMIT_SCRIPT.slice(at('-- 3. Global counting capacity.'));
    expect(counting).not.toMatch(/globalDayKey|spendKey|\bspent\b|\bgUsed\b/);
  });

  it('spending refuses only when strictly greater (an exact fit continues)', () => {
    expect(ADMIT_SCRIPT.match(/spent \+ tierMinCost/g)).toEqual(['spent + tierMinCost']);
    expect(ADMIT_SCRIPT).not.toMatch(/spent \+ tierMinCost >=/);
  });

  it('writes only the counting keys: one SET (counting day), ZADD/PEXPIRE/trim on KEYS[5]', () => {
    const writes = ADMIT_SCRIPT.match(
      /redis\.call\('(SET|ZADD|PEXPIRE|ZREMRANGEBYSCORE|DEL|UNLINK|EXPIRE|EXPIREAT|PEXPIREAT|INCR\w*|DECR\w*|APPEND|SETEX|PSETEX|GETSET|GETDEL|PERSIST|HSET|LPUSH|RPUSH)', ([^,)]+)/g,
    );
    expect(writes).toEqual([
      "redis.call('SET', countDayKey",
      "redis.call('ZADD', KEYS[5]",
      "redis.call('PEXPIRE', KEYS[5]",
      "redis.call('ZREMRANGEBYSCORE', KEYS[5]",
    ]);
    expect(ADMIT_SCRIPT).not.toMatch(/KEYS\[1[0-5]\]/); // the new keys only by day offset
  });

  it('the Lua money ceiling equals MAX_COST_NANO_USD', () => {
    expect(ADMIT_SCRIPT).toContain(`local MAX_COST = ${MAX_COST_NANO_USD}`);
  });
});

describe('A. thresholds (derived from pricing and token policy)', () => {
  it('the smallest reservation per tier: 1,250,300 and 2,500,300 nano-USD', () => {
    expect(reservationCostNanoUsd('anonymous', 1)).toBe(ANON_MIN);
    expect(reservationCostNanoUsd('authenticated', 1)).toBe(AUTH_MIN);
    expect(CHAT_SPEND_POLICY.dailyBudgetNanoUsd).toBe(BUDGET);
  });

  it.each([
    ['anonymous', ANON, ANON_MIN],
    ['authenticated', USER, AUTH_MIN],
  ] as const)(
    'passes the %s threshold, the budget and the plausibility bounds as ARGV[10..13]',
    async (_l, subject, min) => {
      const { admitTokenCount } = await load();
      await admitTokenCount(subject);
      const { argv } = parseScriptCall(fake.commands[0] as RedisCommand)!;
      expect(argv).toHaveLength(13);
      expect(argv.slice(9)).toEqual([
        String(min),
        String(BUDGET),
        String(ANON_MIN),
        String(AUTH_MAX),
      ]);
      expect(reservationCostBounds()).toEqual({ min: ANON_MIN, max: AUTH_MAX });
    },
  );

  it.each([
    ['anonymous', ANON, ANON_MIN],
    ['authenticated', USER, AUTH_MIN],
  ] as const)(
    '%s: exact fit admitted; one nano-USD less room refused until 00:00 UTC',
    async (_l, subject, min) => {
      const { admitTokenCount } = await load();
      seedSpent(BUDGET - min);
      expect(await admitTokenCount(subject)).toMatchObject({ outcome: 'admitted' });
      seedSpent(BUDGET - min + 1);
      const before = state();
      expect(await admitTokenCount(subject)).toMatchObject({
        outcome: 'capacity-limited',
        tier: subject.tier,
        limit: 'spend',
        retryAfterSeconds: UNTIL_MIDNIGHT,
      });
      expect(state()).toBe(before);
    },
  );

  it('a fully spent budget refuses both tiers', async () => {
    const { admitTokenCount } = await load();
    seedSpent(BUDGET, 52);
    expect(outcome(await admitTokenCount(ANON))).toBe('capacity-limited:spend');
    expect(outcome(await admitTokenCount(USER))).toBe('capacity-limited:spend');
  });

  it('2,000,000 remaining: anonymous admitted, authenticated refused', async () => {
    const { admitTokenCount } = await load();
    seedSpent(BUDGET - 2_000_000);
    expect(outcome(await admitTokenCount(ANON))).toBe('admitted');
    expect(outcome(await admitTokenCount(USER))).toBe('capacity-limited:spend');
  });

  it('a budget lowered below valid existing spending is exhaustion, not corruption', async () => {
    const { admitTokenCount } = await load();
    seedSpent(260_000_000, 60); // plausible for 60 generations, above today's budget
    expect(outcome(await admitTokenCount(ANON))).toBe('capacity-limited:spend');
  });

  it('a fresh day (both keys absent) admits: spent counts as 0', async () => {
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(USER))).toBe('admitted');
    expect(fake.quota.spend.size).toBe(0);
  });

  it('no valid cost estimate → invalid-cost before any Redis call', async () => {
    vi.doMock('@/library/ai/pricing', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/library/ai/pricing')>()),
      estimateReservedCostNanoUsd: () => undefined,
    }));
    const { admitTokenCount } = await load();
    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-cost',
    });
    expect(fake.commands).toHaveLength(0);
  });

  it.each([0, -1, 1.5, MAX_COST_NANO_USD + 1])(
    'an invalid budget (%s) → configuration, before any Redis call',
    async (dailyBudgetNanoUsd) => {
      vi.doMock('@/library/rateLimit/policy', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/library/rateLimit/policy')>();
        return { ...actual, CHAT_SPEND_POLICY: { dailyBudgetNanoUsd } };
      });
      const { admitTokenCount } = await load();
      expect(await admitTokenCount(ANON)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'configuration',
      });
      expect(fake.commands).toHaveLength(0);
    },
  );

  describe('the model refuses bad ARGV[10..13] ({10}) when everything else is valid', () => {
    async function validCommand() {
      const { admitTokenCount } = await load();
      expect((await admitTokenCount(ANON)).outcome).toBe('admitted');
      fake.quota.days.clear();
      fake.quota.minutes.clear();
      return fake.commands[0] as RedisCommand;
    }
    const withArg = (command: RedisCommand, index: number, value: string | undefined) => {
      const argvAt = 3 + Number(command[2]);
      const next = [...command];
      if (value === undefined) next.splice(argvAt + index, 1);
      else next[argvAt + index] = value;
      return next;
    };
    const resultOf = async (command: RedisCommand) =>
      ((await (await fake.admissionModel(command)).json()) as { result: unknown }).result;

    it('the unmodified command is admitted (so each case fails for its own reason)', async () => {
      expect(await resultOf(await validCommand())).toEqual([1, NOW, 1]);
    });

    it.each([
      ['tier minimum below the lower bound', 9, String(ANON_MIN - 1)],
      ['tier minimum above the upper bound', 9, String(AUTH_MAX + 1)],
      ['tier minimum not an integer', 9, '1250300.5'],
      ['budget 0', 10, '0'],
      ['budget above 10^13', 10, String(MAX_COST_NANO_USD + 1)],
      ['lower bound 0', 11, '0'],
      ['upper bound below the lower one', 12, String(ANON_MIN - 1)],
      ['upper bound above 10^13', 12, String(MAX_COST_NANO_USD + 1)],
      ['a missing argument', 12, undefined],
    ] as const)('%s', async (_l, index, value) => {
      const command = withArg(await validCommand(), index, value);
      expect(await resultOf(command)).toEqual([10]);
    });
  });
});

describe('B. accounting integrity at admission: the reservation rules, read only', () => {
  const matrix = [
    ['counter present, ledger missing', 5, undefined, 'invalid-accounting'],
    ['ledger present, counter missing', undefined, '6251500:5', 'invalid-accounting'],
    ['accounted > counter', 5, '7000000:6', 'invalid-accounting'],
    ['accounted < counter', 5, '7000000:4', 'invalid-accounting'],
    ['existing zero counter, no ledger', 0, undefined, 'invalid-accounting'],
    ['zero ledger, no counter', undefined, '0:0', 'invalid-accounting'],
    ['zero counter, zero ledger', 0, '0:0', 'invalid-accounting'],
    ['zero spend with one generation', 1, '0:1', 'invalid-accounting'],
    ['below the smallest reservation', 1, `${ANON_MIN - 1}:1`, 'invalid-accounting'],
    ['above the largest reservation', 1, `${AUTH_MAX + 1}:1`, 'invalid-accounting'],
    ['above 10^13', 1, '10000000000001:1', 'invalid-accounting'],
    ['unsafe integer', 1, '9007199254740993:1', 'invalid-accounting'],
    ['empty', 1, '', 'invalid-accounting'],
    ['no separator', 1, '1250300', 'invalid-accounting'],
    ['negative', 1, '-1250300:1', 'invalid-accounting'],
    ['exponent', 1, '1.2503e6:1', 'invalid-accounting'],
    ['leading zero', 1, '01250300:1', 'invalid-accounting'],
    ['whitespace', 1, ' 1250300:1', 'invalid-accounting'],
    ['non-canonical counter (fractional)', 1.5, '1250300:1', 'invalid-state'],
    ['non-canonical counter (negative)', -1, '1250300:1', 'invalid-state'],
  ] as const;

  it.each(matrix)(
    '%s → %s, nothing written or repaired (the same as reserveGeneration)',
    async (_l, counter, stored, errorKind) => {
      if (counter !== undefined) fake.quota.days.set(GEN_TODAY, counter);
      if (stored !== undefined) fake.quota.spend.set(SPEND_TODAY, stored);
      const { admitTokenCount, reserveGeneration } = await load();
      const before = state();

      expect(await admitTokenCount(ANON)).toMatchObject({ outcome: 'unavailable', errorKind });
      expect(state()).toBe(before);
      // Parity: the authoritative reservation classifies the same state identically.
      expect(await reserveGeneration(ANON, 1)).toMatchObject({ outcome: 'unavailable', errorKind });
      expect(state()).toBe(before);
      expect(fake.quota.days.get(GEN_TODAY)).toBe(counter);
      expect(fake.quota.spend.get(SPEND_TODAY)).toBe(stored);
    },
  );

  it('accepts ledgers at the smallest and the largest reservation per generation', async () => {
    const { admitTokenCount } = await load();
    for (const stored of [`${ANON_MIN}:1`, `${AUTH_MAX}:1`]) {
      fake.quota.days.set(GEN_TODAY, 1);
      fake.quota.spend.set(SPEND_TODAY, stored);
      expect(outcome(await admitTokenCount(ANON))).toBe('admitted');
    }
  });

  it('a ledger of another Redis type fails closed as a Redis error (both stages)', async () => {
    fake.quota.days.set(GEN_TODAY, 1);
    fake.quota.spend.set(SPEND_TODAY, WRONG_TYPE);
    const { admitTokenCount, reserveGeneration } = await load();
    const before = state();
    for (const decision of [await admitTokenCount(ANON), await reserveGeneration(ANON, 1)]) {
      expect(decision.outcome).toBe('unavailable');
      expect(decision).not.toMatchObject({ errorKind: 'invalid-accounting' });
    }
    expect(state()).toBe(before);
  });

  it('inconsistent accounting is never reported as spending exhaustion', async () => {
    fake.quota.days.set(GEN_TODAY, 52);
    fake.quota.spend.set(SPEND_TODAY, `${BUDGET}:51`);
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('unavailable:invalid-accounting');
  });

  it('reads only the ledger of the selected day: other days never matter', async () => {
    fake.quota.spend.set(`${GLOBAL}:spend:day:2026-11-28`, 'garbage'); // yesterday
    fake.quota.days.set(`${GLOBAL}:gen:day:2026-11-30`, 7); // tomorrow, no ledger
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('admitted');
  });
});

describe('C. no unauthorized consumption', () => {
  it('a spending refusal changes nothing at all', async () => {
    seedSpent(BUDGET, 52);
    const { admitTokenCount } = await load();
    const before = state();
    expect(outcome(await admitTokenCount(USER))).toBe('capacity-limited:spend');
    expect(state()).toBe(before);
  });

  it('a successful admission changes only the counting day counter and counting minute log', async () => {
    seedSpent(100_000_000);
    const { admitTokenCount } = await load();
    const days = new Map(fake.quota.days);
    const spend = new Map(fake.quota.spend);

    expect(outcome(await admitTokenCount(ANON))).toBe('admitted');

    expect(fake.quota.spend).toEqual(spend); // ledger untouched
    const changedDays = [...fake.quota.days].filter(([key, value]) => days.get(key) !== value);
    expect(changedDays).toEqual([[COUNT_TODAY, 1]]); // generation and visitor counters untouched
    expect([...fake.quota.minutes.keys()]).toEqual([COUNT_MIN]);
  });
});

describe('D. precedence and independence', () => {
  /** The visitor day key the admission reads for ANON today (KEYS[3]). */
  async function anonDayKey() {
    const { admitTokenCount } = await load();
    await admitTokenCount(ANON);
    const key = parseScriptCall(fake.commands[0] as RedisCommand)!.keys[2];
    fake.quota.days.clear();
    fake.quota.minutes.clear();
    fake.commands.length = 0;
    return key;
  }

  it('switch disabled + spending exhausted → disabled (generic 503)', async () => {
    seedSpent(BUDGET, 52);
    fake.setChatSwitch(getKeyNamespace(), 'disabled');
    const { admitTokenCount } = await load();
    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'disabled',
      reason: 'switch-off',
    });
  });

  it('visitor daily exhausted + spending exhausted → the visitor 429 reason', async () => {
    const visitorDay = await anonDayKey();
    seedSpent(BUDGET, 52);
    fake.quota.days.set(visitorDay, 5);
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('visitor-limited:daily');
  });

  it('visitor daily exhausted + broken accounting → the visitor 429 reason (as at reservation)', async () => {
    const visitorDay = await anonDayKey();
    fake.quota.days.set(GEN_TODAY, 3); // no ledger
    fake.quota.days.set(visitorDay, 5);
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('visitor-limited:daily');
  });

  it('broken accounting + counting daily full → invalid-accounting', async () => {
    fake.quota.days.set(GEN_TODAY, 3);
    fake.quota.days.set(COUNT_TODAY, 200);
    const { admitTokenCount } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('unavailable:invalid-accounting');
  });

  it.each([
    [
      'counting minute full',
      () =>
        fake.quota.minutes.set(
          COUNT_MIN,
          new Map(Array.from({ length: 20 }, (_, i) => [`s${i}`, NOW - 1_000 + i])),
        ),
    ],
    ['counting daily full', () => fake.quota.days.set(COUNT_TODAY, 200)],
  ])('spending exhausted + %s → spend, Retry-After until 00:00 UTC', async (_l, fill) => {
    seedSpent(BUDGET, 52);
    fill();
    const { admitTokenCount } = await load();
    expect(await admitTokenCount(ANON)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'spend',
      retryAfterSeconds: UNTIL_MIDNIGHT,
    });
  });

  it('generation daily exhausted (consistent) does not refuse counting: the limits stay independent', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 100, 100 * ANON_MIN);
    const { admitTokenCount, reserveGeneration } = await load();
    expect(outcome(await admitTokenCount(ANON))).toBe('admitted');
    expect(await reserveGeneration(ANON, 1)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'daily',
    });
  });
});

describe('E. concurrency and midnight (admission is advisory)', () => {
  it('10 concurrent admissions all pass at the threshold; the reservation admits only what fits', async () => {
    seedSpent(BUDGET - ANON_MIN);
    const { admitTokenCount, reserveGeneration } = await load();
    const subjects = Array.from({ length: 10 }, (_, i) => anon(10 + i));

    const admitted = await Promise.all(subjects.map((s) => admitTokenCount(s)));
    expect(admitted.map(outcome)).toEqual(Array(10).fill('admitted'));
    expect(fake.quota.spend.get(SPEND_TODAY)).toBe(`${BUDGET - ANON_MIN}:60`); // no money moved

    const reserved = await Promise.all(subjects.map((s) => reserveGeneration(s, 1)));
    expect(reserved.filter((d) => d.outcome === 'reserved')).toHaveLength(1);
    expect(fake.quota.spend.get(SPEND_TODAY)).toBe(`${BUDGET}:61`);
    expect(fake.quota.days.get(COUNT_TODAY)).toBe(10); // every counting attempt stays used
  });

  it('just before 00:00 UTC refused (Retry-After 1 s); just after, a fresh ledger admits', async () => {
    seedSpent(BUDGET, 52); // today's budget is spent
    const lastMs = Date.parse('2026-11-29T23:59:59.999Z');
    fake.quota.nowMs = () => lastMs;
    vi.setSystemTime(lastMs);
    const { admitTokenCount } = await load();
    expect(await admitTokenCount(ANON)).toMatchObject({ limit: 'spend', retryAfterSeconds: 1 });

    // Redis has crossed midnight; the app clock has not: the script picks Redis's new day.
    fake.quota.nowMs = () => lastMs + 1;
    expect(outcome(await admitTokenCount(ANON))).toBe('admitted');
    expect(fake.quota.spend.get(SPEND_TODAY)).toBe(`${BUDGET}:52`); // the old day untouched
  });

  it('clock skew beyond 24 h refuses before reading any accounting key', async () => {
    fake.quota.days.set(GEN_TODAY, 3); // broken accounting would otherwise answer {15}
    fake.quota.nowMs = () => NOW + 86_400_001;
    const { admitTokenCount } = await load();
    const before = state();
    expect(outcome(await admitTokenCount(ANON))).toBe('unavailable:clock-skew');
    expect(state()).toBe(before);
  });
});
