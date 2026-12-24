import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from '@upstash/redis';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUpstashLiveFetch,
  isControlKey,
  LiveNetworkRefusedError,
  TEST_CONTROL_KEY_TTL_SECONDS,
  testControlKey,
} from '@/__tests__/helpers/liveNetworkGuard';
import { seedZsetFixture, type ZsetFixtureEntry } from '@/__tests__/helpers/liveFixtures';
import type { CountAdmissionDecision } from '@/library/rateLimit/chatAdmission';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { CHAT_SPEND_POLICY } from '@/library/rateLimit/policy';

/**
 * Live checks of the pre-count admission Lua script (`chatAdmission.ts`, Task 3.5.2) against the
 * real Upstash database (`yarn test:live`). This is where the script itself is verified —
 * atomicity under real concurrency, the rolling windows, UTC rollover, expiry, state
 * validation — the unit suite only runs the TypeScript side against a fake.
 *
 * Isolation:
 * - Every test runs under its OWN random key scope (`nicode:test:adm<hex>`, via a test-only
 *   mock of `getKeyNamespace`), so the global counters — one per environment in production —
 *   are fresh per test, and parallel runs of this suite can never share them.
 * - All Redis traffic goes through `createUpstashLiveFetch`: exact origin and command path, an
 *   allowlist of commands, every key inside `nicode:test:`, no redirects. Keys are recorded
 *   and exactly those are deleted after the suite (never a pattern or FLUSH).
 * - Emergency switch (Task 3.6.2): each test enables ONLY its own scope's control key
 *   (`testControlKey(scope)`), with a safety expiry; the guard refuses any other control key
 *   (the bare `nicode:test`, a real environment, another test) and any SET without an expiry.
 * Clocks (as in `chatQuota.live.test.ts`): most tests freeze the app clock and pass the
 *   test-only script time on SIM_DAY (two UTC days after Redis's date), so they never depend on
 *   when the suite runs. Concurrency, skew and TTL tests also run on the production path (Redis
 *   TIME) and handle a straddled 00:00 UTC explicitly.
 * Advisory spending (Task 3.6.3b, ADR-21): the generation counter and the ledger are seeded
 *   consistently with plain SETs WITH a safety expiry (`seedGen`), wrong-typed ones through the
 *   shared scope-checked sorted-set fixture; every check asserts they are only ever READ.
 * Output: counts and timings only — never keys, subjects or credentials.
 */

/**
 * A valid server-side preflight input count for both tiers (≤ every input budget). The
 * reservation's cost is derived from it inside `reserveGeneration()` (Task 3.6.3).
 */
const PREFLIGHT_TOKENS = 1_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const TEST_PREFIX = 'nicode:test';
const ALLOWED = new Set([
  'evalsha',
  'eval',
  'time',
  'get',
  'set',
  'zcard',
  'zrange',
  'ttl',
  'pttl',
  'del',
  'exists',
]);

const scope = vi.hoisted(() => ({ current: 'nicode:test' }));
vi.mock('@/library/rateLimit/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/rateLimit/keys')>();
  return { ...actual, getKeyNamespace: () => scope.current };
});

const anon = (): QuotaSubject => ({
  tier: 'anonymous',
  ipSubject: `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::/64`,
});
const user = (): QuotaSubject => ({ tier: 'authenticated', userId: randomUUID() });
const round = (ms: number) => Math.round(ms * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const tally = (decisions: CountAdmissionDecision[]) =>
  decisions.reduce<Record<string, number>>((acc, d) => {
    const key = 'limit' in d ? `${d.outcome}:${d.limit}` : d.outcome;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

// --- Network guard (installed once; keys recorded for exact cleanup) -------------------------

const net = { http: 0, commands: [] as string[], violations: 0 };
let guard: ReturnType<typeof createUpstashLiveFetch> | undefined;
const realFetch = globalThis.fetch;

function installGuard() {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '';
  guard ??= createUpstashLiveFetch({
    restUrl,
    namespace: TEST_PREFIX,
    allowedCommands: ALLOWED,
    controlScope: () => scope.current, // control keys: this test's exact scope only
    forward: (input, init) => {
      net.http++;
      return realFetch(input, init);
    },
  });
  const send = guard.send;
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    try {
      const { command, response } = await send(input, init);
      net.commands.push(command.name);
      return response;
    } catch (error) {
      if (error instanceof LiveNetworkRefusedError) net.violations++;
      throw error;
    }
  });
}

async function withAppClock<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now: ms });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

async function load() {
  vi.resetModules();
  const admission = await import('@/library/rateLimit/chatAdmission');
  const quota = await import('@/library/rateLimit/chatQuota');
  const { getRedisClient } = await import('@/library/redis/client');
  const redis = getRedisClient();
  const secret = Buffer.from(process.env.RATE_LIMIT_IP_HMAC_SECRET ?? '', 'base64');
  const { minuteKey, dayKey, utcDay } = quota;

  const redisNowMs = async () => {
    const [seconds, micros] = await redis.time();
    return seconds * 1000 + Math.floor(micros / 1000);
  };
  const visitorKeys = (subject: QuotaSubject) => {
    const base = quota.getChatQuotaKeyBase(subject, secret);
    if (!base) throw new Error('invalid test subject');
    return { minute: minuteKey(base), day: (day: number) => dayKey(base, day) };
  };
  const globalBase = admission.getGlobalCountKeyBase();
  /** This test's control key (KEYS[9]); the app never writes it. */
  const controlKey = testControlKey(scope.current);
  if (quota.getChatControlKey() !== controlKey) throw new Error('control key outside the scope');
  const setSwitch = (value: string) =>
    redis.set(controlKey, value, { ex: TEST_CONTROL_KEY_TTL_SECONDS });
  /**
   * Test-only raw reader (`automaticDeserialization: false`): the shared client JSON-parses GET
   * replies (@upstash/redis 1.41.1 `parseResponse`: stored "true" → true, "1" → 1), so exact
   * stored strings are compared through this one. Same credentials and the same guarded fetch;
   * the production client is unchanged.
   */
  const rawRedis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '',
    token: process.env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? '',
    automaticDeserialization: false,
    // As in `redis/client.ts`: single commands only (the guard refuses /pipeline).
    retry: false,
    enableAutoPipelining: false,
    enableTelemetry: false,
  });
  const rawGet = (key: string): Promise<unknown> => rawRedis.get(key);
  const global = { minute: minuteKey(globalBase), day: (day: number) => dayKey(globalBase, day) };
  // Task 3.6.3b: the GENERATION day counter and the ledger the admission reads (never writes).
  const genBase = quota.getGlobalGenerationKeyBase();
  const spendBase = quota.getGlobalSpendKeyBase();
  const gen = { day: (day: number) => dayKey(genBase, day) };
  const spend = { day: (day: number) => dayKey(spendBase, day) };
  const bounds = quota.reservationCostBounds() ?? { min: Number.NaN, max: Number.NaN };
  const tierMin = (tier: QuotaSubject['tier']) =>
    quota.reservationCostNanoUsd(tier, 1) ?? Number.NaN;
  const budget = CHAT_SPEND_POLICY.dailyBudgetNanoUsd;

  const simDay = utcDay(await redisNowMs()) + 2;
  const sim = { day: simDay, noon: simDay * DAY_MS + 12 * HOUR_MS, start: simDay * DAY_MS };
  /** Both clocks at `ms`. */
  const simAdmit = (subject: QuotaSubject, ms: number) =>
    withAppClock(ms, () => admission.admitTokenCount(subject, { scriptTimeMs: ms }));
  const simReserve = (subject: QuotaSubject, ms: number) =>
    withAppClock(ms, () =>
      quota.reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: ms }),
    );
  /** Everything stored for a visitor on `day`: must never change through admission. */
  const visitorState = async (subject: QuotaSubject, day: number) => {
    const keys = visitorKeys(subject);
    return {
      day: await redis.get(keys.day(day)),
      minute: await redis.zrange(keys.minute, 0, -1, { withScores: true }),
    };
  };
  const globalState = async (day: number) => ({
    day: Number((await redis.get(global.day(day))) ?? 0),
    minute: await redis.zcard(global.minute),
  });
  const seedSeconds = { ex: 3_600 }; // seeds expire even if cleanup never ran
  /**
   * Seeds sorted-set entries WITH a safety expiry through the shared, scope-checked fixture
   * (`liveFixtures.ts`: one atomic EVAL; refuses other scopes and every control key before
   * sending). Also used for the deliberately wrong-typed day key.
   */
  const seedZset = async (key: string, entries: ZsetFixtureEntry[]) => {
    const ttlMs = seedSeconds.ex * 1_000;
    const { pttlMs } = await seedZsetFixture(redis, { scope: scope.current, key, entries, ttlMs });
    expect(pttlMs).toBeGreaterThan(0); // bounded: an interrupted run cannot leave it persistent
    expect(pttlMs).toBeLessThanOrEqual(ttlMs);
  };
  /** A consistent generation counter and ledger, as the reservation writes them (expiring). */
  const seedGen = async (day: number, count: number, spent: number) => {
    await redis.set(gen.day(day), String(count), seedSeconds);
    await redis.set(spend.day(day), `${spent}:${count}`, seedSeconds);
  };
  /** Both accounting keys exactly as stored (raw reader), for read-only assertions. */
  const accounting = async (day: number) => ({
    gen: await rawGet(gen.day(day)),
    spend: await rawGet(spend.day(day)),
  });
  /** The admission script's declared keys for a direct EVAL: KEYS[1..15], SIM_DAY ± 1. */
  const admitKeys = (subject: QuotaSubject) => {
    const v = visitorKeys(subject);
    const days = [sim.day - 1, sim.day, sim.day + 1];
    return [
      v.minute,
      ...days.map(v.day),
      global.minute,
      ...days.map(global.day),
      controlKey,
      ...days.map(gen.day),
      ...days.map(spend.day),
    ];
  };
  /** Valid ARGV[1..13] for an anonymous visitor at `ms` (both clocks). */
  const admitArgs = (ms: number, id: string = randomUUID()) => [
    '2',
    '5',
    '20',
    '200',
    '60000',
    String(ms),
    id,
    String(ms),
    '86400000',
    String(tierMin('anonymous')),
    String(budget),
    String(bounds.min),
    String(bounds.max),
  ];

  return {
    ...admission,
    ...quota,
    redis,
    redisNowMs,
    visitorKeys,
    controlKey,
    setSwitch,
    rawGet,
    global,
    sim,
    simAdmit,
    simReserve,
    visitorState,
    globalState,
    seedSeconds,
    seedZset,
    gen,
    spend,
    bounds,
    tierMin,
    budget,
    seedGen,
    accounting,
    admitKeys,
    admitArgs,
  };
}

beforeEach(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  scope.current = `${TEST_PREFIX}:adm${randomBytes(6).toString('hex')}`;
  installGuard();
  // A fresh scope has a MISSING switch (refused): enable this scope's own key, with an expiry.
  const { getRedisClient } = await import('@/library/redis/client');
  await getRedisClient().set(testControlKey(scope.current), 'enabled', {
    ex: TEST_CONTROL_KEY_TTL_SECONDS,
  });
});

let controlKeysRemaining = 0;

afterEach(async () => {
  vi.useRealTimers();
  try {
    // This test's control key, deleted while its scope is still current (the guard refuses it
    // afterwards). It also expires on its own if this never runs.
    const { getRedisClient } = await import('@/library/redis/client');
    const key = testControlKey(scope.current);
    await getRedisClient().del(key);
    controlKeysRemaining += await getRedisClient().exists(key);
  } finally {
    vi.unstubAllGlobals();
  }
});

afterAll(async () => {
  installGuard(); // cleanup goes through the same guard
  let remaining = Number.NaN;
  const keys = [...(guard?.keys ?? [])].filter((key) => !isControlKey(key)); // see afterEach
  try {
    const { redis } = await load();
    for (let i = 0; i < keys.length; i += 50) await redis.del(...keys.slice(i, i + 50));
    remaining = 0;
    for (let i = 0; i < keys.length; i += 50)
      remaining += await redis.exists(...keys.slice(i, i + 50));
    console.info('[admission live] cleanup', {
      keysRecorded: keys.length,
      remaining,
      isolationViolations: net.violations,
    });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(remaining, 'test keys remain after cleanup').toBe(0);
  expect(controlKeysRemaining, 'test control keys remain after cleanup').toBe(0);
  expect(net.violations, 'isolation violations').toBe(0);
});

describe('pre-count admission script (live Upstash)', () => {
  describe('concurrency (Redis clock, production path)', () => {
    it('30 distinct visitors at once: exactly 20 admitted, 10 capacity-limited, 20 logged', async () => {
      const t = await load();
      const before = await t.redisNowMs();
      const decisions = await Promise.all(
        Array.from({ length: 30 }, () => t.admitTokenCount(anon())),
      );
      const after = await t.redisNowMs();

      // The rolling minute does not reset at midnight: exact either way.
      expect(tally(decisions)).toEqual({ admitted: 20, 'capacity-limited:minute': 10 });
      expect(await t.redis.zcard(t.global.minute)).toBe(20);
      if (t.utcDay(before) === t.utcDay(after)) {
        expect(Number(await t.redis.get(t.global.day(t.utcDay(after))))).toBe(20);
        // One day counter, so every admission saw a distinct count, 1..20. Across midnight two
        // counters each start at 1, so equal values are valid (simulated test below).
        const used = decisions.flatMap((d) =>
          d.outcome === 'admitted' ? [d.globalUsedToday] : [],
        );
        expect([...used].sort((a, b) => a - b)).toEqual(
          Array.from({ length: 20 }, (_, i) => i + 1),
        );
      } else {
        console.info('[admission live] straddled 00:00 UTC; day counts not asserted exactly');
      }
    });

    it('one visitor ×10 at once: all pass the advisory check, 10 counting slots, visitor untouched', async () => {
      const t = await load();
      const subject = user();
      const day = t.utcDay(await t.redisNowMs());
      const decisions = await Promise.all(
        Array.from({ length: 10 }, () => t.admitTokenCount(subject)),
      );

      // The pre-check writes nothing, so it cannot serialize one visitor's requests — that is
      // `reserveGeneration`'s job. It only saves counts once the visitor is already limited.
      expect(tally(decisions)).toEqual({ admitted: 10 });
      expect(await t.redis.exists(t.visitorKeys(subject).minute)).toBe(0);
      expect(await t.redis.exists(t.visitorKeys(subject).day(day))).toBe(0);
    });

    it('a concurrent burst straddling 00:00 UTC: distinct counts per day, shared rolling minute', async () => {
      const t = await load();
      const before = t.sim.start + DAY_MS - 10; // 23:59:59.990 on SIM_DAY
      const after = t.sim.start + DAY_MS; // 00:00:00.000 the next day
      const times = Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? before : after));
      const decisions = await withAppClock(before, () =>
        Promise.all(times.map((ms) => t.admitTokenCount(anon(), { scriptTimeMs: ms }))),
      );

      expect(tally(decisions)).toEqual({ admitted: 20, 'capacity-limited:minute': 4 });
      const perDay = (ms: number) =>
        decisions.flatMap((d, i) =>
          d.outcome === 'admitted' && times[i] === ms ? [d.globalUsedToday] : [],
        );
      const [old, next] = [perDay(before), perDay(after)];
      expect(old.length + next.length).toBe(20);
      // Each day's counter is distinct 1..n; values repeat across the two days.
      expect([...old].sort((a, b) => a - b)).toEqual(old.map((_, i) => i + 1));
      expect([...next].sort((a, b) => a - b)).toEqual(next.map((_, i) => i + 1));
      expect(old.some((v) => next.includes(v))).toBe(true);
      expect(Number(await t.redis.get(t.global.day(t.sim.day)))).toBe(old.length);
      expect(Number(await t.redis.get(t.global.day(t.sim.day + 1)))).toBe(next.length);
    });

    it('global day at 195 of 200: 20 concurrent distinct visitors admit exactly 5', async () => {
      const t = await load();
      await t.redis.set(t.global.day(t.sim.day), '195', t.seedSeconds);
      const decisions = await withAppClock(t.sim.noon, () =>
        Promise.all(
          Array.from({ length: 20 }, () => t.admitTokenCount(anon(), { scriptTimeMs: t.sim.noon })),
        ),
      );
      expect(tally(decisions)).toEqual({ admitted: 5, 'capacity-limited:daily': 15 });
      expect(await t.globalState(t.sim.day)).toEqual({ day: 200, minute: 5 });
    });

    it('a visitor with 1 of 2 left, ×6 at once: admission passes all 6, reservation admits 1', async () => {
      const t = await load();
      const subject = anon();
      expect((await t.simReserve(subject, t.sim.noon)).outcome).toBe('reserved');
      const admissions = await withAppClock(t.sim.noon + 1, () =>
        Promise.all(
          Array.from({ length: 6 }, () =>
            t.admitTokenCount(subject, { scriptTimeMs: t.sim.noon + 1 }),
          ),
        ),
      );
      expect(tally(admissions)).toEqual({ admitted: 6 }); // advisory: the race is bounded, not closed
      const reservations = await withAppClock(t.sim.noon + 2, () =>
        Promise.all(
          Array.from({ length: 6 }, () =>
            t.reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: t.sim.noon + 2 }),
          ),
        ),
      );
      expect(reservations.filter((r) => r.outcome === 'reserved')).toHaveLength(1);
      expect(await t.simAdmit(subject, t.sim.noon + 3)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'minute',
      });
    });
  });

  describe('visitor pre-check (read only)', () => {
    it.each([
      ['anonymous', anon, 2],
      ['authenticated', user, 5],
    ] as const)(
      '%s: minute exhausted → visitor-limited, nothing written anywhere',
      async (_l, make, perMinute) => {
        const t = await load();
        const subject = make();
        for (let i = 0; i < perMinute; i++) {
          expect((await t.simReserve(subject, t.sim.noon + i)).outcome).toBe('reserved');
        }
        const visitorBefore = await t.visitorState(subject, t.sim.day);

        expect(await t.simAdmit(subject, t.sim.noon + 10_000)).toMatchObject({
          outcome: 'visitor-limited',
          limit: 'minute',
          retryAfterSeconds: 50, // the oldest entry (noon) leaves the window at noon + 60 s
        });
        expect(await t.visitorState(subject, t.sim.day)).toEqual(visitorBefore);
        expect(await t.globalState(t.sim.day)).toEqual({ day: 0, minute: 0 });
      },
    );

    it.each([
      ['anonymous', anon, '5'],
      ['authenticated', user, '30'],
    ] as const)(
      '%s: day exhausted → visitor-limited daily until 00:00 UTC, nothing written',
      async (_l, make, perDay) => {
        const t = await load();
        const subject = make();
        await t.redis.set(t.visitorKeys(subject).day(t.sim.day), perDay, t.seedSeconds);
        const visitorBefore = await t.visitorState(subject, t.sim.day);

        expect(await t.simAdmit(subject, t.sim.noon)).toMatchObject({
          outcome: 'visitor-limited',
          limit: 'daily',
          retryAfterSeconds: 43_200,
        });
        expect(await t.visitorState(subject, t.sim.day)).toEqual(visitorBefore);
        expect(await t.globalState(t.sim.day)).toEqual({ day: 0, minute: 0 });
      },
    );

    it('a visitor with quota left is admitted, and admission never changes their quota', async () => {
      const t = await load();
      const subject = user();
      expect((await t.simReserve(subject, t.sim.noon)).outcome).toBe('reserved');
      const visitorBefore = await t.visitorState(subject, t.sim.day);

      for (let i = 1; i <= 3; i++) {
        expect((await t.simAdmit(subject, t.sim.noon + i)).outcome).toBe('admitted');
      }
      expect(await t.visitorState(subject, t.sim.day)).toEqual(visitorBefore);
      expect(await t.globalState(t.sim.day)).toEqual({ day: 3, minute: 3 });
    });

    it('precedence: visitor daily → visitor minute → global daily → global minute', async () => {
      const t = await load();
      const subject = user();
      for (let i = 0; i < 5; i++) await t.simReserve(subject, t.sim.noon + i); // minute full
      await t.redis.set(t.global.day(t.sim.day), '200', t.seedSeconds); // global day full
      expect(await t.simAdmit(subject, t.sim.noon + 10)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'minute',
      });
      await t.redis.set(t.visitorKeys(subject).day(t.sim.day), '30', t.seedSeconds); // day full
      expect(await t.simAdmit(subject, t.sim.noon + 11)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'daily',
      });

      // A fresh visitor sees the global limits: daily before minute.
      await t.seedZset(
        t.global.minute,
        Array.from({ length: 20 }, (_, i) => ({ score: t.sim.noon + i, member: `seed-${i}` })),
      );
      expect(await t.simAdmit(anon(), t.sim.noon + 20)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
      });
      await t.redis.set(t.global.day(t.sim.day), '20', t.seedSeconds);
      expect(await t.simAdmit(anon(), t.sim.noon + 21)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
      });
    });
  });

  describe('global counting limits', () => {
    it('the minute limit is an exact rolling window (exclusive at exactly 60 s)', async () => {
      const t = await load();
      const t0 = t.sim.noon;
      for (let i = 0; i < 20; i++) {
        expect((await t.simAdmit(anon(), t0 + i * 1_000)).outcome).toBe('admitted');
      }
      const limited = await t.simAdmit(anon(), t0 + 59_999);
      expect(limited).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        retryAfterSeconds: 1,
      });
      const stateAfterRejection = await t.globalState(t.sim.day);
      expect(stateAfterRejection).toEqual({ day: 20, minute: 20 }); // the rejection wrote nothing

      expect((await t.simAdmit(anon(), t0 + 60_000)).outcome).toBe('admitted'); // t0 has left
      expect((await t.simAdmit(anon(), t0 + 60_001)).outcome).toBe('capacity-limited');
      expect((await t.simAdmit(anon(), t0 + 61_000)).outcome).toBe('admitted');
      // Old entries are trimmed on admission: the log stays bounded by the limit.
      expect(await t.redis.zcard(t.global.minute)).toBe(20);
    });

    it('Retry-After stays exact when the log holds more entries than the limit (limit lowered)', async () => {
      const t = await load();
      const t0 = t.sim.noon;
      // 25 live entries, 1 s apart, against today's limit of 20 (as after lowering 25 → 20):
      // 6 must leave the window before one more fits, so the 6th oldest (t0 + 5 s) decides.
      await t.seedZset(
        t.global.minute,
        Array.from({ length: 25 }, (_, i) => ({ score: t0 + i * 1_000, member: `seed-${i}` })),
      );
      const now = t0 + 25_000;
      expect(await t.simAdmit(anon(), now)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        retryAfterSeconds: 40, // (t0 + 5 s + 60 s) − now; the oldest entry would say 35
      });
      expect((await t.simAdmit(anon(), t0 + 64_999)).outcome).toBe('capacity-limited');
      expect((await t.simAdmit(anon(), t0 + 65_000)).outcome).toBe('admitted');
    });

    it('the visitor minute log too: 4 live entries against the anonymous limit of 2', async () => {
      const t = await load();
      const subject = anon();
      const t0 = t.sim.noon;
      await t.seedZset(
        t.visitorKeys(subject).minute,
        Array.from({ length: 4 }, (_, i) => ({ score: t0 + i * 10_000, member: `s${i}` })),
      );
      // 3 must leave: the 3rd oldest (t0 + 20 s) frees a slot at t0 + 80 s.
      expect(await t.simAdmit(subject, t0 + 30_000)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'minute',
        retryAfterSeconds: 50,
      });
      expect((await t.simAdmit(subject, t0 + 79_999)).outcome).toBe('visitor-limited');
      expect((await t.simAdmit(subject, t0 + 80_000)).outcome).toBe('admitted');
    });

    it('is rolling across fixed-minute boundaries (no reset at :00)', async () => {
      const t = await load();
      const lateInMinute = t.sim.noon + 59_000; // 12:00:59.000
      for (let i = 0; i < 20; i++) {
        expect((await t.simAdmit(anon(), lateInMinute + i)).outcome).toBe('admitted');
      }
      // 12:01:00.500: a fixed window would have reset here; the rolling log has not.
      expect(await t.simAdmit(anon(), t.sim.noon + 60_500)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        retryAfterSeconds: 59,
      });
      expect((await t.simAdmit(anon(), lateInMinute + 60_000)).outcome).toBe('admitted');
    });

    it('the daily limit admits exactly 200; the 201st is rejected without writing', async () => {
      const t = await load();
      await t.redis.set(t.global.day(t.sim.day), '199', t.seedSeconds);
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'admitted',
        globalUsedToday: 200,
      });
      expect(await t.simAdmit(anon(), t.sim.noon + 1)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
        retryAfterSeconds: 43_200,
      });
      expect(await t.globalState(t.sim.day)).toEqual({ day: 200, minute: 1 });
    });

    it('resets at 00:00 UTC (new day key) while the rolling minute spans midnight', async () => {
      const t = await load();
      const lastMs = t.sim.start + DAY_MS - 1; // 23:59:59.999
      await t.redis.set(t.global.day(t.sim.day), '200', t.seedSeconds);
      expect(await t.simAdmit(anon(), lastMs)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
        retryAfterSeconds: 1,
      });
      const midnight = t.sim.start + DAY_MS;
      expect(await t.simAdmit(anon(), midnight)).toMatchObject({
        outcome: 'admitted',
        globalUsedToday: 1,
      });
      expect(Number(await t.redis.get(t.global.day(t.sim.day)))).toBe(200); // old day untouched

      // 19 more just after midnight fill the rolling minute; it does not reset with the day.
      for (let i = 1; i < 20; i++) await t.simAdmit(anon(), midnight + i);
      expect(await t.simAdmit(anon(), midnight + 30_000)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
      });
    });

    it('Redis clock: the day key expires at the next 00:00 UTC, the minute log after 60 s', async () => {
      const t = await load();
      const before = await t.redisNowMs();
      expect((await t.admitTokenCount(anon())).outcome).toBe('admitted');
      const after = await t.redisNowMs();
      const day = t.utcDay(after);
      const dayTtl = await t.redis.ttl(t.global.day(day));
      const minutePttl = await t.redis.pttl(t.global.minute);
      expect(minutePttl).toBeGreaterThan(55_000);
      expect(minutePttl).toBeLessThanOrEqual(60_000);
      if (t.utcDay(before) === day) {
        const untilMidnight = Math.ceil(((day + 1) * DAY_MS - after) / 1000);
        expect(dayTtl).toBeGreaterThan(0);
        expect(Math.abs(dayTtl - untilMidnight)).toBeLessThanOrEqual(5);
      } else {
        console.info('[admission live] TTL check straddled 00:00 UTC');
      }
    });
  });

  describe('state validation before any write', () => {
    it.each([
      ['a corrupt global day counter', 'global-day', 'abc', 'invalid-state'],
      ['a fractional global day counter', 'global-day', '1.5', 'invalid-state'],
      ['a corrupt visitor day counter', 'visitor-day', 'x', 'invalid-state'],
    ] as const)('%s → %s, nothing written', async (_l, target, value, kind) => {
      const t = await load();
      const subject = anon();
      const key =
        target === 'global-day' ? t.global.day(t.sim.day) : t.visitorKeys(subject).day(t.sim.day);
      await t.redis.set(key, value, t.seedSeconds);
      expect(await t.simAdmit(subject, t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: kind,
      });
      expect(await t.redis.zcard(t.global.minute)).toBe(0);
      expect(await t.redis.get(key)).toBe(value === '1.5' ? 1.5 : value);
    });

    it.each([
      ['global day key', 'global-day'],
      ['global minute key', 'global-minute'],
      ['visitor minute key', 'visitor-minute'],
    ] as const)('a %s of the wrong type → Redis error before any write', async (_l, target) => {
      const t = await load();
      const subject = anon();
      if (target === 'global-day') {
        await t.seedZset(t.global.day(t.sim.day), [{ score: 1, member: 'x' }]); // wrong type
      } else {
        const key = target === 'global-minute' ? t.global.minute : t.visitorKeys(subject).minute;
        await t.redis.set(key, 'not-a-zset', t.seedSeconds);
      }
      expect(await t.simAdmit(subject, t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'response',
      });
      if (target !== 'global-day') {
        expect(await t.redis.exists(t.global.day(t.sim.day))).toBe(0); // day not counted
      }
      if (target !== 'global-minute') expect(await t.redis.exists(t.global.minute)).toBe(0);
    });

    it('a global counter above the limit (e.g. after lowering it) is simply exhausted', async () => {
      const t = await load();
      await t.redis.set(t.global.day(t.sim.day), '500', t.seedSeconds);
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
      });
      expect(Number(await t.redis.get(t.global.day(t.sim.day)))).toBe(500);
    });
  });

  describe('script arguments and clock', () => {
    it.each([
      ['a zero global limit', 2, '0'],
      ['a negative visitor limit', 0, '-1'],
      ['a fractional window', 4, '60000.5'],
      ['an empty reservation ID', 6, ''],
      ['a 65-character reservation ID', 6, 'x'.repeat(65)],
      ['a skew cutoff above 24 h', 8, '86400001'],
      ['a non-numeric time override', 7, 'noon'],
      // Task 3.6.3b: ARGV[10..13] (tier minimum, budget, lower and upper reservation bound).
      ['a tier minimum below the lower bound', 9, '1'],
      ['a fractional tier minimum', 9, '1250300.5'],
      ['a zero budget', 10, '0'],
      ['a budget above 10^13', 10, '10000000000001'],
      ['a zero lower bound', 11, '0'],
      ['an upper bound below the lower bound', 12, '1250299'],
      ['an upper bound above 10^13', 12, '10000000000001'],
    ])('rejects %s ({10}) and writes nothing', async (_l, index, bad) => {
      const t = await load();
      const keys = t.admitKeys(anon()); // KEYS[9] the switch; KEYS[10..15] accounting
      const counters = keys.filter((key) => key !== t.controlKey);
      // The unmodified arguments are valid: each case fails for its own reason only.
      const args = t.admitArgs(t.sim.noon);
      args[index] = bad;
      expect(await t.redis.eval(t.ADMIT_SCRIPT, keys, args)).toEqual([10]);
      expect(await t.redis.exists(...counters)).toBe(0); // no quota or accounting key written
      expect(await t.redis.get(t.controlKey)).toBe('enabled'); // the switch is untouched
    });

    it('the same keys and arguments, unmodified, are admitted (the {10} cases are not vacuous)', async () => {
      const t = await load();
      expect(
        await t.redis.eval(t.ADMIT_SCRIPT, t.admitKeys(anon()), t.admitArgs(t.sim.noon)),
      ).toEqual([1, t.sim.noon, 1]);
    });

    it('a duplicate reservation ID fails closed ({13}); the global day over-counts by one', async () => {
      const t = await load();
      const keys = t.admitKeys(anon());
      const id = randomUUID();
      const args = (ms: number) => t.admitArgs(ms, id);
      expect(await t.redis.eval(t.ADMIT_SCRIPT, keys, args(t.sim.noon))).toEqual([
        1,
        t.sim.noon,
        1,
      ]);
      expect(await t.redis.eval(t.ADMIT_SCRIPT, keys, args(t.sim.noon + 1))).toEqual([
        13,
        t.sim.noon + 1,
      ]);
      // Documented trade: the day counter is the first write, so this can only over-count.
      expect(await t.globalState(t.sim.day)).toEqual({ day: 2, minute: 1 });
    });

    it('24 h skew cutoff (inclusive): +24 h is accepted on the Redis day, +24 h + 1 ms writes nothing', async () => {
      const t = await load();
      const app = t.sim.noon;
      const ok = await withAppClock(app, () =>
        t.admitTokenCount(anon(), { scriptTimeMs: app + DAY_MS }),
      );
      expect(ok.outcome).toBe('admitted');
      expect(Number(await t.redis.get(t.global.day(t.sim.day + 1)))).toBe(1); // Redis's day

      const skewed = await withAppClock(app, () =>
        t.admitTokenCount(anon(), { scriptTimeMs: app + DAY_MS + 1 }),
      );
      expect(skewed).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
      expect(await t.globalState(t.sim.day + 1)).toEqual({ day: 1, minute: 1 });
    });

    it('Redis clock: an app clock 25 h ahead fails closed without writing', async () => {
      const t = await load();
      const now = await t.redisNowMs();
      const decision = await withAppClock(now + 25 * HOUR_MS, () => t.admitTokenCount(anon()));
      expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
      expect(await t.redis.exists(t.global.minute)).toBe(0);
    });
  });

  describe('advisory spending check (Task 3.6.3b): read only, before counting', () => {
    const UNTIL_MIDNIGHT = 43_200; // from SIM_DAY 12:00 UTC

    /** Nothing counted, and both accounting keys exactly as seeded. */
    async function expectNothingWritten(t: Awaited<ReturnType<typeof load>>, before: unknown) {
      expect(await t.globalState(t.sim.day)).toEqual({ day: 0, minute: 0 });
      expect(await t.accounting(t.sim.day)).toEqual(before);
    }

    /**
     * PTTL of both accounting keys of `day` (generation counter, ledger). Each must be a real,
     * bounded expiry: > 0 (not −1 persistent, not −2 missing) and ≤ `maxMs`.
     */
    async function accountingTtls(t: Awaited<ReturnType<typeof load>>, day: number, maxMs: number) {
      const ttls = {
        gen: await t.redis.pttl(t.gen.day(day)),
        spend: await t.redis.pttl(t.spend.day(day)),
      };
      for (const ttl of Object.values(ttls)) {
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(maxMs);
      }
      return ttls;
    }
    /** Admission must not persist, delete or extend either key: still > 0, never above before. */
    async function expectTtlsNotExtended(
      t: Awaited<ReturnType<typeof load>>,
      day: number,
      before: { gen: number; spend: number },
    ) {
      const after = await accountingTtls(t, day, Math.max(before.gen, before.spend));
      expect(after.gen).toBeLessThanOrEqual(before.gen);
      expect(after.spend).toBeLessThanOrEqual(before.spend);
    }

    it.each(['anonymous', 'authenticated'] as const)(
      '%s: exact fit admitted; one nano-USD less room refused until 00:00 UTC, nothing written',
      async (tier) => {
        const t = await load();
        const subject = () => (tier === 'anonymous' ? anon() : user());
        const min = t.tierMin(tier);
        await t.seedGen(t.sim.day, 60, t.budget - min);
        expect((await t.simAdmit(subject(), t.sim.noon)).outcome).toBe('admitted');
        expect(await t.accounting(t.sim.day)).toEqual({
          gen: '60',
          spend: `${t.budget - min}:60`,
        }); // admission reserves no money

        await t.redis.del(t.global.day(t.sim.day), t.global.minute);
        await t.seedGen(t.sim.day, 60, t.budget - min + 1);
        const before = await t.accounting(t.sim.day);
        expect(await t.simAdmit(subject(), t.sim.noon + 1)).toMatchObject({
          outcome: 'capacity-limited',
          tier,
          limit: 'spend',
          retryAfterSeconds: UNTIL_MIDNIGHT,
        });
        await expectNothingWritten(t, before);
      },
    );

    it('the same remaining budget (2,000,000): anonymous admitted, authenticated refused', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 60, t.budget - 2_000_000);
      expect((await t.simAdmit(user(), t.sim.noon)).outcome).toBe('capacity-limited');
      expect((await t.simAdmit(anon(), t.sim.noon + 1)).outcome).toBe('admitted');
    });

    it('a budget lowered below valid existing spending is exhaustion, not corruption', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 60, 260_000_000);
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({ limit: 'spend' });
    });

    it.each([
      ['counter present, ledger missing', '5', undefined, 'invalid-accounting'],
      ['ledger present, counter missing', undefined, '6251500:5', 'invalid-accounting'],
      ['accounted ≠ counter', '5', '7000000:6', 'invalid-accounting'],
      ['existing zero state', '0', '0:0', 'invalid-accounting'],
      ['spend below the smallest reservation', '1', '1250299:1', 'invalid-accounting'],
      ['spend above the largest reservation', '1', '4900001:1', 'invalid-accounting'],
      ['a non-canonical ledger (leading zero)', '1', '01250300:1', 'invalid-accounting'],
      ['a malformed ledger', '1', 'abc', 'invalid-accounting'],
      ['a non-canonical counter (leading zero)', '01', '1250300:1', 'invalid-state'],
    ] as const)('%s → %s, nothing written or repaired', async (_l, counter, stored, kind) => {
      const t = await load();
      if (counter !== undefined) await t.redis.set(t.gen.day(t.sim.day), counter, t.seedSeconds);
      if (stored !== undefined) await t.redis.set(t.spend.day(t.sim.day), stored, t.seedSeconds);
      const before = await t.accounting(t.sim.day);
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: kind,
      });
      await expectNothingWritten(t, before);
    });

    it.each(['generation counter', 'ledger'] as const)(
      'a %s of the wrong type → Redis error before any write',
      async (target) => {
        const t = await load();
        if (target === 'ledger') {
          await t.redis.set(t.gen.day(t.sim.day), '1', t.seedSeconds);
          await t.seedZset(t.spend.day(t.sim.day), [{ score: 1, member: 'x' }]); // wrong type
        } else {
          await t.seedZset(t.gen.day(t.sim.day), [{ score: 1, member: 'x' }]); // wrong type
          await t.redis.set(t.spend.day(t.sim.day), '1250300:1', t.seedSeconds);
        }
        expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
          outcome: 'unavailable',
          errorKind: 'response',
        });
        expect(await t.globalState(t.sim.day)).toEqual({ day: 0, minute: 0 });
      },
    );

    it('a successful admission only reads accounting: values unchanged, both TTLs bounded and never extended', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 60, 100_000_000);
      const before = await accountingTtls(t, t.sim.day, t.seedSeconds.ex * 1_000);
      expect((await t.simAdmit(anon(), t.sim.noon)).outcome).toBe('admitted');
      expect(await t.accounting(t.sim.day)).toEqual({ gen: '60', spend: '100000000:60' });
      await expectTtlsNotExtended(t, t.sim.day, before);
      expect(await t.globalState(t.sim.day)).toEqual({ day: 1, minute: 1 }); // counting only
    });

    it('a spending refusal only reads accounting: values unchanged, both TTLs bounded and never extended', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 52, t.budget);
      const before = await accountingTtls(t, t.sim.day, t.seedSeconds.ex * 1_000);
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({ limit: 'spend' });
      expect(await t.accounting(t.sim.day)).toEqual({ gen: '52', spend: `${t.budget}:52` });
      await expectTtlsNotExtended(t, t.sim.day, before);
      expect(await t.globalState(t.sim.day)).toEqual({ day: 0, minute: 0 }); // nothing counted
    });

    it('a fresh day: both accounting keys absent → admitted, and still absent afterwards', async () => {
      const t = await load();
      expect((await t.simAdmit(user(), t.sim.noon)).outcome).toBe('admitted');
      expect(await t.accounting(t.sim.day)).toEqual({ gen: null, spend: null });
    });

    it('10 concurrent admissions at the threshold all pass; no money moves; 10 counted', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 60, t.budget - t.tierMin('anonymous'));
      const decisions = await withAppClock(t.sim.noon, () =>
        Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            t.admitTokenCount(anon(), { scriptTimeMs: t.sim.noon + i }),
          ),
        ),
      );
      expect(tally(decisions)).toEqual({ admitted: 10 });
      expect(await t.accounting(t.sim.day)).toEqual({
        gen: '60',
        spend: `${t.budget - t.tierMin('anonymous')}:60`,
      });
      expect(await t.globalState(t.sim.day)).toEqual({ day: 10, minute: 10 });
    });

    it('UTC midnight: refused at the last ms of a spent day, admitted on the next (fresh) day', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 52, t.budget);
      const last = (t.sim.day + 1) * DAY_MS - 1;
      expect(await t.simAdmit(anon(), last)).toMatchObject({
        limit: 'spend',
        retryAfterSeconds: 1,
      });
      // Redis has crossed midnight, the app clock has not: Redis's day selects the keys.
      const next = await withAppClock(last, () =>
        t.admitTokenCount(anon(), { scriptTimeMs: last + 1 }),
      );
      expect(next.outcome).toBe('admitted');
      expect(await t.accounting(t.sim.day)).toEqual({ gen: '52', spend: `${t.budget}:52` });
      expect(await t.accounting(t.sim.day + 1)).toEqual({ gen: null, spend: null });
    });

    it('precedence: a disabled switch, then the visitor 429, win over a spent budget', async () => {
      const t = await load();
      const subject = anon();
      await t.seedGen(t.sim.day, 52, t.budget);
      await t.redis.set(t.visitorKeys(subject).day(t.sim.day), '5', t.seedSeconds);
      expect(await t.simAdmit(subject, t.sim.noon)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'daily',
      });
      await t.setSwitch('disabled');
      expect(await t.simAdmit(subject, t.sim.noon + 1)).toMatchObject({ outcome: 'disabled' });
      await t.setSwitch('enabled');
    });

    /** The full counting minute log (20 active entries) through the shared expiring fixture. */
    const fillCountingMinute = (t: Awaited<ReturnType<typeof load>>) =>
      t.seedZset(
        t.global.minute,
        Array.from({ length: 20 }, (_, i) => ({ score: t.sim.noon - 30_000 + i, member: `c${i}` })),
      );
    /** Counting state exactly as stored: the day counter (raw) and the minute log with scores. */
    const countingState = async (t: Awaited<ReturnType<typeof load>>) => ({
      day: await t.rawGet(t.global.day(t.sim.day)),
      minute: await t.redis.zrange(t.global.minute, 0, -1, { withScores: true }),
    });

    it('precedence: spending exhausted + counting daily exhausted → spend (until 00:00 UTC)', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 52, t.budget);
      await t.redis.set(t.global.day(t.sim.day), '200', t.seedSeconds);
      const [counting, accounting] = [await countingState(t), await t.accounting(t.sim.day)];
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'spend',
        retryAfterSeconds: UNTIL_MIDNIGHT,
      });
      expect(await countingState(t)).toEqual(counting);
      expect(await t.accounting(t.sim.day)).toEqual(accounting);
    });

    it('precedence: spending exhausted + counting minute exhausted (daily below its limit) → spend', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 52, t.budget);
      await t.redis.set(t.global.day(t.sim.day), '5', t.seedSeconds); // 5 of 200
      await fillCountingMinute(t); // asserts a bounded positive fixture expiry
      const minuteTtl = await t.redis.pttl(t.global.minute);
      const [counting, accounting] = [await countingState(t), await t.accounting(t.sim.day)];
      // Without the spending refusal this log would answer the counting minute limit.
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'spend',
        retryAfterSeconds: UNTIL_MIDNIGHT,
      });
      expect(await countingState(t)).toEqual(counting);
      expect(await t.accounting(t.sim.day)).toEqual(accounting);
      const after = await t.redis.pttl(t.global.minute);
      expect(after).toBeGreaterThan(0);
      expect(after).toBeLessThanOrEqual(minuteTtl); // not re-expired: nothing was written
    });

    it('precedence: invalid accounting wins over exhausted counting capacity (daily and minute)', async () => {
      const t = await load();
      await t.redis.set(t.gen.day(t.sim.day), '3', t.seedSeconds); // a counter without its ledger
      await t.redis.set(t.global.day(t.sim.day), '200', t.seedSeconds);
      await fillCountingMinute(t);
      const [counting, accounting] = [await countingState(t), await t.accounting(t.sim.day)];
      expect(accounting).toEqual({ gen: '3', spend: null });
      expect(await t.simAdmit(anon(), t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-accounting',
      });
      expect(await countingState(t)).toEqual(counting);
      expect(await t.accounting(t.sim.day)).toEqual(accounting); // never repaired
    });
  });

  it('isolation: a command outside the test namespace is refused before it is sent', async () => {
    const t = await load();
    const violations = net.violations;
    const http = net.http;
    await expect(t.redis.get('nicode:development:quota:chat:global:count:min')).rejects.toThrow();
    expect(net.violations).toBe(violations + 1);
    expect(net.http).toBe(http); // nothing reached Upstash
    net.violations = violations; // the deliberate probe is not a suite violation
  });

  it('measures latency and HTTP requests per outcome', async () => {
    const t = await load();
    const rows: Record<string, unknown>[] = [];
    const measure = async (label: string, run: () => Promise<CountAdmissionDecision>) => {
      const ms: number[] = [];
      const http: number[] = [];
      const commands = new Set<string>();
      for (let i = 0; i < 5; i++) {
        const httpBefore = net.http;
        const cmdBefore = net.commands.length;
        const startedAt = performance.now();
        const decision = await run();
        ms.push(performance.now() - startedAt);
        http.push(net.http - httpBefore);
        for (const c of net.commands.slice(cmdBefore)) commands.add(c);
        expect(decision.outcome).not.toBe('unavailable');
      }
      rows.push({
        outcome: label,
        samples: 5,
        'median ms': round(median(ms)),
        'min ms': round(Math.min(...ms)),
        'max ms': round(Math.max(...ms)),
        'HTTP per call': [...new Set(http)].join('/'),
        commands: [...commands].join('+'),
      });
    };

    // Admitted, on the production path (Redis TIME).
    await measure('admitted (Redis clock)', () => t.admitTokenCount(anon()));
    // Limited outcomes on the simulated day (script time given, so the script skips TIME).
    const dailyVisitor = anon();
    await t.redis.set(t.visitorKeys(dailyVisitor).day(t.sim.day), '5', t.seedSeconds);
    await measure('visitor daily-limited', () => t.simAdmit(dailyVisitor, t.sim.noon));
    const minuteVisitor = anon();
    for (let i = 0; i < 2; i++) await t.simReserve(minuteVisitor, t.sim.noon + i);
    await measure('visitor minute-limited', () => t.simAdmit(minuteVisitor, t.sim.noon + 10));
    await t.redis.set(t.global.day(t.sim.day + 1), '200', t.seedSeconds);
    const nextNoon = t.sim.noon + DAY_MS;
    await measure('capacity daily-limited', () => t.simAdmit(anon(), nextNoon));
    for (let i = 0; i < 20; i++) await t.simAdmit(anon(), t.sim.noon + 1_000 + i);
    await measure('capacity minute-limited', () => t.simAdmit(anon(), t.sim.noon + 2_000));

    console.info(
      '[admission live] per-outcome latency and HTTP requests (one scope; not a benchmark)',
    );
    console.table(rows);
  });
});

describe('emergency switch in the admission script (live Upstash, Task 3.6.2)', () => {
  const nothingWritten = async (t: Awaited<ReturnType<typeof load>>, subject: QuotaSubject) => {
    const day = t.utcDay(await t.redisNowMs());
    expect(await t.redis.exists(t.global.minute, t.global.day(day))).toBe(0);
    expect(
      await t.redis.exists(t.visitorKeys(subject).minute, t.visitorKeys(subject).day(day)),
    ).toBe(0);
  };

  it.each([
    ['disabled', 'switch-off'],
    ['missing', 'switch-missing'],
  ] as const)('%s: refused before anything else, nothing written', async (state, reason) => {
    const t = await load();
    if (state === 'disabled') await t.setSwitch('disabled');
    else await t.redis.del(t.controlKey);
    const subject = user();
    expect(await t.admitTokenCount(subject)).toMatchObject({ outcome: 'disabled', reason });
    await nothingWritten(t, subject);
    expect(await t.redis.get(t.controlKey)).toBe(state === 'disabled' ? 'disabled' : null);
  });

  // [stored string, what the shared (deserializing) client's GET returns for it]
  it.each([
    ['Enabled', 'Enabled'],
    ['enabled ', 'enabled '],
    ['true', true], // JSON-decoded by @upstash/redis; Lua still sees the string "true"
  ] as const)(
    'the invalid value %j fails closed (invalid-switch); the value is left as it was',
    async (value, decoded) => {
      const t = await load();
      await t.setSwitch(value);
      const subject = anon();
      expect(await t.admitTokenCount(subject)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-switch',
      });
      await nothingWritten(t, subject);
      expect(await t.rawGet(t.controlKey)).toBe(value); // the exact stored string
      expect(await t.redis.get(t.controlKey)).toBe(decoded);
      const ttl = await t.redis.ttl(t.controlKey);
      expect(ttl).toBeGreaterThan(0); // still the test's safety expiry: never made persistent
    },
  );

  it('10 concurrent requests while disabled: all refused, no counter written', async () => {
    const t = await load();
    await t.setSwitch('disabled');
    const subjects = Array.from({ length: 10 }, (_, i) => (i % 2 ? user() : anon()));
    const decisions = await Promise.all(subjects.map((s) => t.admitTokenCount(s)));
    expect(tally(decisions)).toEqual({ disabled: 10 });
    for (const subject of subjects) await nothingWritten(t, subject);
  });

  it('re-enabling continues from the stored counts', async () => {
    const t = await load();
    const subject = anon();
    expect(await t.simAdmit(subject, t.sim.noon)).toMatchObject({ globalUsedToday: 1 });
    await t.setSwitch('disabled');
    expect((await t.simAdmit(subject, t.sim.noon + 1)).outcome).toBe('disabled');
    expect(await t.globalState(t.sim.day)).toEqual({ day: 1, minute: 1 });
    await t.setSwitch('enabled');
    expect(await t.simAdmit(subject, t.sim.noon + 2)).toMatchObject({ globalUsedToday: 2 });
  });
});
