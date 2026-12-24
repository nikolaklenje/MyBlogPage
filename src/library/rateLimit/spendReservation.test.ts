import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WRONG_TYPE, installFakeUpstash, spendKeyFor } from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash, RedisCommand } from '@/__tests__/helpers/fakeUpstash';
import { getKeyNamespace } from '@/library/rateLimit/keys';
import { ADMIT_SCRIPT } from '@/library/rateLimit/chatAdmission';
import {
  RESERVE_SCRIPT,
  reservationCostBounds,
  reservationCostNanoUsd,
  toGenerationReservation,
} from '@/library/rateLimit/chatQuota';
import type { GenerationReservation, QuotaSubject } from '@/library/rateLimit/chatQuota';
import { CHAT_SPEND_POLICY } from '@/library/rateLimit/policy';
import { maxReservedCostNanoUsd } from '@/library/ai/pricing';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';

/**
 * Task 3.6.3a — the daily spending budget inside `reserveGeneration()`.
 *
 * TypeScript side through the real @upstash/redis SDK against the fake Upstash, whose
 * reservation model mirrors the Lua script's ledger rules (presence, canonical integers,
 * accounted = generation counter, per-reservation bounds, budget, write order). The fake is a
 * model: these tests prove the TypeScript contract and the intended semantics. The Lua itself
 * is checked statically here (ordering) and on real Redis by
 * `__tests__/live/reserveGeneration.live.test.ts` (not run as part of `yarn test`).
 *
 * Costs (nano-USD, `pricing.ts`): anonymous 300 × input + 1,250,000 (500 output tokens);
 * authenticated 300 × input + 2,500,000 (1,000 output tokens). Budget 250,000,000.
 */

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const NS = 'nicode:test';
const GEN_TODAY = `${NS}:quota:chat:global:gen:day:2026-11-29`;
const SPEND_TODAY = `${NS}:quota:chat:global:spend:day:2026-11-29`;
const GEN_MIN = `${NS}:quota:chat:global:gen:min`;
const BUDGET = 250_000_000;
const MIN_RESERVATION = 1_250_300; // anonymous, 1 input token
const ANON_MAX = 2_450_000; // 4,000 input tokens
const AUTH_MAX = 4_900_000; // 8,000 input tokens

const anon = (i: number): QuotaSubject => ({ tier: 'anonymous', ipSubject: `10.0.2.${i}` });
const user = (i: number): QuotaSubject => ({
  tier: 'authenticated',
  userId: `6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f${String(i).padStart(4, '0')}`,
});

async function load() {
  vi.resetModules();
  return import('@/library/rateLimit/chatQuota');
}

let fake: FakeUpstash;

/** Every key the reservation model can write, for "nothing was written" comparisons. */
const state = () =>
  JSON.stringify({
    days: [...fake.quota.days].sort(),
    minutes: [...fake.quota.minutes].map(([key, log]) => [key, [...log].sort()]).sort(),
    spend: [...fake.quota.spend].map(([key, value]) => [key, String(value)]).sort(),
  });
const ledger = () => fake.quota.spend.get(SPEND_TODAY);
const genCount = () => fake.quota.days.get(GEN_TODAY);
const outcomes = (decisions: GenerationReservation[]) =>
  decisions.map((d) => (d.outcome === 'capacity-limited' ? `capacity:${d.limit}` : d.outcome));

beforeEach(() => {
  fake = installFakeUpstash(); // the default handler routes to the reservation model
  fake.setChatSwitch(getKeyNamespace(), 'enabled');
  fake.quota.nowMs = () => NOW;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('A. reservation cost and policy', () => {
  it('the budget is $0.25 in integer nano-USD', () => {
    expect(CHAT_SPEND_POLICY.dailyBudgetNanoUsd).toBe(BUDGET);
    expect(Number.isSafeInteger(CHAT_SPEND_POLICY.dailyBudgetNanoUsd)).toBe(true);
  });

  it.each([
    ['anonymous', 1, MIN_RESERVATION],
    ['anonymous', 1_000, 1_550_000],
    ['anonymous', 4_000, ANON_MAX],
    ['authenticated', 1, 2_500_300],
    ['authenticated', 1_000, 2_800_000],
    ['authenticated', 8_000, AUTH_MAX],
  ] as const)('%s, %i preflight input tokens → %i nano-USD', (tier, tokens, cost) => {
    expect(reservationCostNanoUsd(tier, tokens)).toBe(cost);
  });

  it.each([
    ['anonymous', 0],
    ['anonymous', -1],
    ['anonymous', 1.5],
    ['anonymous', Number.NaN],
    ['anonymous', Number.POSITIVE_INFINITY],
    ['anonymous', 4_001], // above the anonymous input budget
    ['authenticated', 8_001], // above the authenticated input budget
    ['authenticated', Number.MAX_SAFE_INTEGER + 1],
  ] as const)('%s, %s tokens → no estimate', (tier, tokens) => {
    expect(reservationCostNanoUsd(tier, tokens)).toBeUndefined();
  });

  it('the bounds: the smallest and the largest reservation any tier can make', () => {
    expect(reservationCostBounds()).toEqual({ min: MIN_RESERVATION, max: AUTH_MAX });
    expect(AUTH_MAX).toBe(maxReservedCostNanoUsd(CHAT_TOKEN_POLICY.tiers.authenticated));
    expect(ANON_MAX).toBe(maxReservedCostNanoUsd(CHAT_TOKEN_POLICY.tiers.anonymous));
  });

  it.each([0, -1, 1.5, Number.NaN, 4_001, Number.MAX_SAFE_INTEGER + 1])(
    'an invalid preflight count (%s) fails closed as invalid-cost without any Redis call',
    async (tokens) => {
      const { reserveGeneration } = await load();
      expect(await reserveGeneration(anon(1), tokens)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-cost',
      });
      expect(fake.commands).toHaveLength(0);
    },
  );

  it('the cost is derived from the tier: 4,001 tokens is invalid anonymous, valid authenticated', async () => {
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(anon(1), 4_001)).outcome).toBe('unavailable');
    expect((await reserveGeneration(user(1), 4_001)).outcome).toBe('reserved');
    expect(ledger()).toBe(`${300 * 4_001 + 2_500_000}:1`);
  });

  it('maps the script replies: {6, now} → capacity-limited spend until 00:00 UTC; {15} → invalid-accounting', () => {
    const context = {
      tier: 'anonymous' as const,
      appStartMs: NOW,
      appMidpointMs: NOW,
      durationMs: 1,
      reservedCostNanoUsd: 1_280_000,
    };
    expect(toGenerationReservation([6, NOW], context)).toEqual({
      outcome: 'capacity-limited',
      tier: 'anonymous',
      limit: 'spend',
      retryAfterSeconds: 43_200,
      clockSkewMs: 0,
      durationMs: 1,
    });
    for (const bad of [[6], [6, NOW, 1], [6, 0], [6, NOW + 2 * DAY_MS]]) {
      expect(toGenerationReservation(bad, context)).toMatchObject({ errorKind: 'invalid-result' });
    }
    expect(toGenerationReservation([15, NOW], context)).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-accounting',
    });
  });
});

describe('B. enforcement (fake model)', () => {
  it('a fresh day: the first reservation creates the ledger <cost>:1 next to the counter', async () => {
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(user(1), 8_000)).toMatchObject({ outcome: 'reserved' });
    expect(genCount()).toBe(1);
    expect(ledger()).toBe(`${AUTH_MAX}:1`);
  });

  it('every reservation adds its cost and one generation exactly once', async () => {
    const { reserveGeneration } = await load();
    await reserveGeneration(anon(1), 1);
    await reserveGeneration(user(1), 1_000);
    await reserveGeneration(anon(2), 4_000);
    expect(genCount()).toBe(3);
    expect(ledger()).toBe(`${MIN_RESERVATION + 2_800_000 + ANON_MAX}:3`);
  });

  it('exact fit: spent + cost = budget is reserved', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 51, BUDGET - AUTH_MAX);
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(user(1), 8_000)).toMatchObject({ outcome: 'reserved' });
    expect(ledger()).toBe(`${BUDGET}:52`);
  });

  it('one nano-USD over: refused as capacity-limited spend, nothing written', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 51, BUDGET - AUTH_MAX + 1);
    const { reserveGeneration } = await load();
    const before = state();
    expect(await reserveGeneration(user(1), 8_000)).toMatchObject({
      outcome: 'capacity-limited',
      limit: 'spend',
      retryAfterSeconds: 43_200,
    });
    expect(state()).toBe(before);
  });

  it('a large request is refused while a smaller one still fits', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 51, BUDGET - AUTH_MAX + 1);
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(user(1), 8_000)).outcome).toBe('capacity-limited');
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('reserved');
    expect(ledger()).toBe(`${BUDGET - AUTH_MAX + 1 + MIN_RESERVATION}:52`);
  });

  it('a full budget refuses everyone, including the smallest request', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 52, BUDGET);
    const { reserveGeneration } = await load();
    const before = state();
    for (const [subject, tokens] of [
      [anon(1), 1],
      [user(1), 1],
    ] as const) {
      expect(await reserveGeneration(subject, tokens)).toMatchObject({ limit: 'spend' });
    }
    expect(state()).toBe(before);
  });

  it('a refused request leaves the visitor quota and minute logs untouched', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 52, BUDGET);
    const { reserveGeneration } = await load();
    await reserveGeneration(anon(1), 1);
    expect([...fake.quota.days.keys()]).toEqual([GEN_TODAY]);
    expect(fake.quota.minutes.size).toBe(0);
  });
});

describe('C. accounting integrity: strict, fail closed, no repair', () => {
  const refusesWithoutWrites = async (subject: QuotaSubject = anon(1)) => {
    const { reserveGeneration } = await load();
    const before = state();
    const decision = await reserveGeneration(subject, 1);
    expect(state()).toBe(before);
    return decision;
  };

  it.each([
    ['counter present, ledger missing', 5, undefined],
    ['ledger present, counter missing', undefined, '6251500:5'],
    ['accounted > counter', 5, '7000000:6'],
    ['accounted < counter', 5, '7000000:4'],
    ['existing zero counter, no ledger', 0, undefined],
    ['zero ledger, no counter', undefined, '0:0'],
    ['zero counter, zero ledger', 0, '0:0'],
    ['zero spend with one generation', 1, '0:1'],
    ['below the smallest reservation', 1, `${MIN_RESERVATION - 1}:1`],
    ['above the largest reservation', 1, `${AUTH_MAX + 1}:1`],
    ['above 10^13', 1, '10000000000001:1'],
    ['unsafe integer', 1, '9007199254740993:1'],
    ['empty', 1, ''],
    ['no separator', 1, '1250300'],
    ['three parts', 1, '1250300:1:1'],
    ['negative', 1, '-1250300:1'],
    ['fractional', 1, '1250300.5:1'],
    ['exponent', 1, '1.2503e6:1'],
    ['leading zero (spent)', 1, '01250300:1'],
    ['leading zero (accounted)', 1, '1250300:01'],
    ['whitespace', 1, ' 1250300:1'],
    ['trailing newline', 1, '1250300:1\n'],
    ['text', 1, 'abc'],
  ] as const)('%s → invalid-accounting, nothing written', async (_l, counter, stored) => {
    if (counter !== undefined) fake.quota.days.set(GEN_TODAY, counter);
    if (stored !== undefined) fake.quota.spend.set(SPEND_TODAY, stored);
    expect(await refusesWithoutWrites()).toMatchObject({
      outcome: 'unavailable',
      errorKind: 'invalid-accounting',
    });
    expect(fake.quota.days.get(GEN_TODAY)).toBe(counter);
    expect(fake.quota.spend.get(SPEND_TODAY)).toBe(stored);
  });

  it.each([
    ['the smallest reservation', `${MIN_RESERVATION}:1`],
    ['the largest reservation', `${AUTH_MAX}:1`],
  ])('accepts a ledger at %s per generation', async (_l, stored) => {
    fake.quota.days.set(GEN_TODAY, 1);
    fake.quota.spend.set(SPEND_TODAY, stored);
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('reserved');
  });

  it('a ledger of another Redis type fails closed as a Redis error, not as budget exhaustion', async () => {
    fake.quota.days.set(GEN_TODAY, 1);
    fake.quota.spend.set(SPEND_TODAY, WRONG_TYPE);
    const decision = await refusesWithoutWrites();
    expect(decision.outcome).toBe('unavailable');
    expect(decision).not.toMatchObject({ errorKind: 'invalid-accounting' });
  });

  it('inconsistent accounting is never reported as spending exhaustion', async () => {
    fake.quota.days.set(GEN_TODAY, 52);
    fake.quota.spend.set(SPEND_TODAY, `${BUDGET}:51`); // full budget, but inconsistent
    const decision = await refusesWithoutWrites();
    expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: 'invalid-accounting' });
  });

  it("the review's sequential key-loss scenario can never overspend", async () => {
    // 50 maximum authenticated reservations: 245,000,000 reserved.
    fake.seedGenerationAccounting(GEN_TODAY, 50, 50 * AUTH_MAX);
    const { reserveGeneration } = await load();

    // The generation counter is lost; the ledger survives → refused, not reset to 1.
    fake.quota.days.delete(GEN_TODAY);
    expect(await reserveGeneration(user(1), 8_000)).toMatchObject({
      errorKind: 'invalid-accounting',
    });
    expect(ledger()).toBe('245000000:50');
    expect(genCount()).toBeUndefined();

    // Later the ledger is lost too while some counter exists → still refused, no reconstruction.
    fake.quota.days.set(GEN_TODAY, 1);
    fake.quota.spend.delete(SPEND_TODAY);
    expect(await reserveGeneration(user(2), 8_000)).toMatchObject({
      errorKind: 'invalid-accounting',
    });
    expect(ledger()).toBeUndefined();
    expect(genCount()).toBe(1);
  });

  it('documented limitation: losing BOTH keys looks exactly like a fresh day', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 50, 50 * AUTH_MAX);
    fake.quota.days.delete(GEN_TODAY);
    fake.quota.spend.delete(SPEND_TODAY);
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(user(1), 8_000)).outcome).toBe('reserved');
    expect(ledger()).toBe(`${AUTH_MAX}:1`);
  });

  it('a stop between the counter and ledger writes (counter one ahead) blocks every later call', async () => {
    // What the script leaves if it stopped after SET counter and before SET ledger.
    fake.quota.days.set(GEN_TODAY, 4);
    fake.quota.spend.set(SPEND_TODAY, `${3 * MIN_RESERVATION}:3`);
    const { reserveGeneration } = await load();
    for (const subject of [anon(1), anon(2), user(1)]) {
      expect(await reserveGeneration(subject, 1)).toMatchObject({
        errorKind: 'invalid-accounting',
      });
    }
  });

  it('a duplicate reservation ID after the day writes keeps counter and ledger consistent', async () => {
    const { reserveGeneration } = await load();
    // Pre-insert the reservation's ID into the visitor's minute log, so ZADD NX fails after
    // the three SETs, as a duplicate would in the script.
    fake.quotaScript = (command: RedisCommand, signal) => {
      const keys = command.slice(3, 15).map(String);
      const id = String(command[15 + 4]);
      fake.quota.minutes.set(keys[0], new Map([[id, NOW - 1]]));
      return fake.quotaModel(command, signal);
    };
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({
      errorKind: 'duplicate-reservation',
    });
    // Over-counted (money reserved for a refused request), but consistent: later calls proceed.
    expect(genCount()).toBe(1);
    expect(ledger()).toBe(`${MIN_RESERVATION}:1`);
    fake.quotaScript = fake.quotaModel;
    expect((await reserveGeneration(anon(2), 1)).outcome).toBe('reserved');
    expect(ledger()).toBe(`${2 * MIN_RESERVATION}:2`);
  });
});

describe('D. concurrency (the fake runs each script call atomically, like Redis)', () => {
  it('competing for the last of the budget: exactly what fits is reserved', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 51, BUDGET - 10_000_000); // 10,000,000 left
    const { reserveGeneration } = await load();
    const decisions = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reserveGeneration(user(i), 8_000)),
    );
    expect(outcomes(decisions).sort()).toEqual([
      'capacity:spend',
      'capacity:spend',
      'capacity:spend',
      'capacity:spend',
      'reserved',
      'reserved',
    ]);
    expect(ledger()).toBe(`${BUDGET - 10_000_000 + 2 * AUTH_MAX}:53`);
  });

  it('mixed tiers and costs: never above the budget, ledger = sum of reserved costs', async () => {
    const start = BUDGET - 10_000_000;
    fake.seedGenerationAccounting(GEN_TODAY, 51, start);
    const { reserveGeneration } = await load();
    const requests = [
      [user(1), 8_000, AUTH_MAX],
      [anon(1), 4_000, ANON_MAX],
      [user(2), 1, 2_500_300],
      [anon(2), 1, MIN_RESERVATION],
      [user(3), 8_000, AUTH_MAX],
      [anon(3), 4_000, ANON_MAX],
      [anon(4), 1, MIN_RESERVATION],
    ] as const;
    const decisions = await Promise.all(
      requests.map(([s, tokens]) => reserveGeneration(s, tokens)),
    );
    const reservedCost = requests
      .filter((_, i) => decisions[i].outcome === 'reserved')
      .reduce((sum, [, , cost]) => sum + cost, 0);
    const reservedCount = decisions.filter((d) => d.outcome === 'reserved').length;
    expect(start + reservedCost).toBeLessThanOrEqual(BUDGET);
    expect(ledger()).toBe(`${start + reservedCost}:${51 + reservedCount}`);
    expect(genCount()).toBe(51 + reservedCount);
    // Each refusal is the budget; none would have fitted at its turn.
    for (const d of decisions) {
      if (d.outcome !== 'reserved') expect(d).toMatchObject({ limit: 'spend' });
    }
    expect(reservedCount).toBeGreaterThan(0);
  });

  it('money runs out before the request cap', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 52, BUDGET - 1); // 52 of 100 requests used
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ limit: 'spend' });
  });

  it('the request cap runs out before money (daily limit, not spend)', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 99, 130_000_000);
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('reserved');
    expect(await reserveGeneration(anon(2), 1)).toMatchObject({ limit: 'daily' });
    expect(ledger()).toBe(`${130_000_000 + MIN_RESERVATION}:100`);
  });
});

describe('E. existing protections and precedence', () => {
  const fullBudget = () => fake.seedGenerationAccounting(GEN_TODAY, 52, BUDGET);

  it('the emergency switch wins over an exhausted budget and over broken accounting', async () => {
    fullBudget();
    fake.setChatSwitch(getKeyNamespace(), 'disabled');
    const { reserveGeneration } = await load();
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('disabled');
    fake.quota.spend.delete(SPEND_TODAY);
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('disabled');
  });

  it("the visitor's own daily limit (429) comes before the budget and accounting checks", async () => {
    const { reserveGeneration, getChatQuotaKeyBase, dayKey, utcDay } = await load();
    const secret = Buffer.from(process.env.RATE_LIMIT_IP_HMAC_SECRET ?? '', 'base64');
    const base = getChatQuotaKeyBase(anon(1), secret) ?? '';
    fake.quota.days.set(dayKey(base, utcDay(NOW)), 5);
    fullBudget();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'daily',
    });
    fake.quota.spend.delete(SPEND_TODAY); // inconsistent now
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ outcome: 'visitor-limited' });
  });

  it('the global daily limit is reported before the budget', async () => {
    fake.seedGenerationAccounting(GEN_TODAY, 100, BUDGET);
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ limit: 'daily' });
  });

  it('the budget is reported before the global minute limit (daily before minute)', async () => {
    fullBudget();
    fake.quota.minutes.set(
      GEN_MIN,
      new Map(Array.from({ length: 10 }, (_, i) => [`id-${i}`, NOW - 1_000])),
    );
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ limit: 'spend' });
  });

  it('accounting consistency is checked before the global limits', async () => {
    fake.quota.days.set(GEN_TODAY, 100); // global day full, but no ledger
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({
      errorKind: 'invalid-accounting',
    });
  });

  it('UTC midnight: the new day has its own ledger; the old day is untouched', async () => {
    fullBudget();
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ limit: 'spend' });
    const midnight = Date.parse('2026-11-30T00:00:00.000Z');
    fake.quota.nowMs = () => midnight + 1;
    vi.setSystemTime(midnight + 1);
    expect((await reserveGeneration(anon(1), 1)).outcome).toBe('reserved');
    expect(fake.quota.spend.get(spendKeyFor(`${NS}:quota:chat:global:gen:day:2026-11-30`))).toBe(
      `${MIN_RESERVATION}:1`,
    );
    expect(ledger()).toBe(`${BUDGET}:52`);
  });

  it('Retry-After for the budget is the Redis clock time to 00:00 UTC', async () => {
    fullBudget();
    fake.quota.nowMs = () => NOW + 3_600_000 + 500; // Redis an hour ahead of the app
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({
      limit: 'spend',
      retryAfterSeconds: 39_600,
    });
  });

  it('clock skew beyond 24 h still refuses before any accounting read', async () => {
    fake.quota.days.set(GEN_TODAY, 5); // inconsistent, but never reached
    fake.quota.nowMs = () => NOW + DAY_MS + 1;
    const { reserveGeneration } = await load();
    expect(await reserveGeneration(anon(1), 1)).toMatchObject({ errorKind: 'clock-skew' });
  });

  it('one Redis command per reservation, refused or not', async () => {
    const { reserveGeneration } = await load();
    await reserveGeneration(anon(1), 1);
    fullBudget();
    await reserveGeneration(anon(2), 1);
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'evalsha']);
  });
});

describe('RESERVE_SCRIPT static checks (the Lua runs only against real Redis, live)', () => {
  const at = (needle: string) => RESERVE_SCRIPT.indexOf(needle);
  const firstWrite = () => at("redis.call('SET'");

  it('reads and validates everything before the first write', () => {
    for (const needle of [
      "redis.call('GET', globalDayKey)",
      "redis.call('GET', spendKey)",
      'return {15, nowMs}',
      'return {5, nowMs, gUsed}',
      'if spent + cost > budget then return {6, nowMs} end',
      'blockingEntry(KEYS[5], gPerMinute)',
    ]) {
      expect(at(needle), needle).toBeGreaterThan(0);
      expect(at(needle), needle).toBeLessThan(firstWrite());
    }
  });

  it('precedence: consistency → global daily → spend → global minute', () => {
    const order = [
      'return {15, nowMs}',
      'return {5, nowMs, gUsed}',
      'return {6, nowMs}',
      'blockingEntry(KEYS[5], gPerMinute)',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The visitor's own limits come before any accounting read.
    expect(at('return {2, nowMs, vBlocking}')).toBeLessThan(at("redis.call('GET', globalDayKey)"));
  });

  it('write order: visitor day, generation day, ledger (same EXAT), then the minute logs', () => {
    const writes = [
      "redis.call('SET', visitorDayKey, used + 1, 'EXAT', expireAt)",
      "redis.call('SET', globalDayKey, string.format('%.0f', gUsed + 1), 'EXAT', expireAt)",
      "redis.call('SET', spendKey, string.format('%.0f:%.0f', spent + cost, gUsed + 1), 'EXAT', expireAt)",
      'if not insert(KEYS[1])',
      'if not insert(KEYS[5])',
    ].map(at);
    expect(writes.every((i) => i > 0)).toBe(true);
    expect(writes).toEqual([...writes].sort((a, b) => a - b));
  });

  it('never deletes, resets or expires accounting keys outside the day SET; no backfill', () => {
    expect(RESERVE_SCRIPT).not.toMatch(/'DEL'|'UNLINK'|'GETDEL'|'INCRBY'|backfill/i);
    expect(RESERVE_SCRIPT.match(/redis\.call\('SET'/g)).toHaveLength(3);
    expect(RESERVE_SCRIPT).not.toMatch(/'%d/); // integers are formatted with %.0f
  });

  it('both keys are read by presence before either is interpreted as zero', () => {
    const block = RESERVE_SCRIPT.slice(at("redis.call('GET', globalDayKey)"), at('return {5'));
    expect(block).toContain('if gRaw or sRaw then');
    expect(block).toContain('if not gRaw or not sRaw then return {15, nowMs} end');
    expect(block).toContain('accounted ~= gUsed');
    expect(block).not.toContain('counter(globalDayKey)');
  });

  it.each([
    ['RESERVE_SCRIPT', RESERVE_SCRIPT, 'key'],
    ['ADMIT_SCRIPT', ADMIT_SCRIPT, 'KEYS[5]'],
  ])(
    '%s: a minute-log ZADD is followed directly by its PEXPIRE, then the trim',
    (_name, script, key) => {
      const lines = script.split('\n').map((line) => line.trim());
      const zadd = lines.findIndex((line) => line.includes(`redis.call('ZADD', ${key}, 'NX'`));
      expect(zadd).toBeGreaterThan(0);
      // No command between the ZADD and the PEXPIRE (the residual TTL window, see the docs).
      expect(lines[zadd + 1]).toMatch(
        new RegExp(`^redis\\.call\\('PEXPIRE', ${key.replace(/[[\]]/g, '\\$&')}, windowMs\\)`),
      );
      expect(lines[zadd + 2]).toMatch(/^redis\.call\('ZREMRANGEBYSCORE'/);
      expect(script.match(/'PEXPIRE'/g)).toHaveLength(1);
    },
  );
});
