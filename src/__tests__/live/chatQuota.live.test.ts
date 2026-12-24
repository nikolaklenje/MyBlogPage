import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUpstashLiveFetch,
  isControlKey,
  LiveNetworkRefusedError,
  TEST_CONTROL_KEY_TTL_SECONDS,
  testControlKey,
} from '@/__tests__/helpers/liveNetworkGuard';
import { seedZsetFixture } from '@/__tests__/helpers/liveFixtures';
import type { GenerationReservation, QuotaSubject } from '@/library/rateLimit/chatQuota';

/**
 * Live checks of the reservation script's VISITOR limits against the real Upstash database
 * (`yarn test:live`), through `reserveGeneration()` (the global generation limits are
 * verified in `reserveGeneration.live.test.ts`). This is where the script itself is verified:
 * the unit suite only fakes its replies. Prints timings and counts only — never subjects,
 * keys, or credentials.
 *
 * Isolation: every test runs under its own random key scope (`nicode:test:q<hex>`, a test-only
 * mock of `getKeyNamespace`), so the application-wide generation counters (10 / minute) start
 * fresh in every test and never couple tests or parallel live suites.
 *
 * Two kinds of test, so results never depend on when the suite runs:
 * - Simulated (most): both clocks are frozen — the app clock (`Date`) and the script time
 *   (`scriptTimeMs`, test-only) — at a fixed time of day on SIM_DAY, two UTC days after Redis's
 *   current date. A test that assumes one day stays inside it, and its day keys (EXAT at the
 *   end of SIM_DAY) cannot expire during the run, whatever the real time.
 * - Real clock (concurrency, ±3 h app skew, TTL): the production path with Redis TIME. Where
 *   they read the date in a separate call, a straddled 00:00 UTC is detected and handled.
 *
 * Isolation and cleanup: all Redis traffic goes through the shared `createUpstashLiveFetch`
 * guard (as in `chatAdmission.live.test.ts`): exact origin and command path, POST, an allowlist
 * of commands, EVERY key (all keys of DEL / EXISTS, the declared EVAL keys) inside
 * `nicode:test:`, no redirects. Keys are recorded only after a command passed every check, and
 * exactly those are deleted after the suite — through the same guard — never a pattern, SCAN or
 * FLUSH; the suite then asserts that none remain.
 *
 * Emergency switch (Task 3.6.2): each test enables ONLY its own scope's control key
 * (`testControlKey(scope)`, with a safety expiry). The guard refuses any other control key (the
 * bare `nicode:test`, a real environment, another test) and any SET without an expiry; each
 * test deletes its own control key in `afterEach`, while its scope is current.
 */

/**
 * A valid server-side preflight input count for both tiers (≤ every input budget). The
 * reservation's cost is derived from it inside `reserveGeneration()` (Task 3.6.3).
 */
const PREFLIGHT_TOKENS = 1_000;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const TEST_PREFIX = 'nicode:test';
/** Every command this suite (and the code under test) sends; anything else is refused. */
const ALLOWED = new Set([
  'evalsha',
  'eval',
  'time',
  'get',
  'set',
  'lpush',
  'expire',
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

const randomIp = () =>
  `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::/64`;
const anon = (ipSubject = randomIp()): QuotaSubject => ({ tier: 'anonymous', ipSubject });
const user = (userId: string = randomUUID()): QuotaSubject => ({ tier: 'authenticated', userId });
const round = (ms: number) => Math.round(ms * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const tally = (decisions: GenerationReservation[]) =>
  decisions.reduce<Record<string, number>>((acc, d) => {
    const key = 'limit' in d ? `${d.outcome}:${d.limit}` : d.outcome;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

// --- Network guard (installed once; keys recorded for exact cleanup) -------------------------

const net = { violations: 0 };
let guard: ReturnType<typeof createUpstashLiveFetch> | undefined;
const realFetch = globalThis.fetch;

function installGuard() {
  guard ??= createUpstashLiveFetch({
    restUrl: process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '',
    namespace: TEST_PREFIX,
    allowedCommands: ALLOWED,
    controlScope: () => scope.current, // control keys: this test's exact scope only
    forward: realFetch,
  });
  const send = guard.send;
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    try {
      return (await send(input, init)).response;
    } catch (error) {
      if (error instanceof LiveNetworkRefusedError) net.violations++;
      throw error;
    }
  });
}

/** Runs `fn` with only the app clock (`Date`) frozen at `ms`; timers and fetch stay real. */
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
  const quota = await import('@/library/rateLimit/chatQuota');
  const { getRedisClient } = await import('@/library/redis/client');
  const { reserveGeneration, utcDay } = quota;
  const redis = getRedisClient();
  const secret = Buffer.from(process.env.RATE_LIMIT_IP_HMAC_SECRET ?? '', 'base64');

  const redisNowMs = async () => {
    const [seconds, micros] = await redis.time();
    return seconds * 1000 + Math.floor(micros / 1000);
  };
  const keysOf = (subject: QuotaSubject) => {
    const base = quota.getChatQuotaKeyBase(subject, secret);
    if (!base) throw new Error('invalid test subject');
    return { minute: quota.minuteKey(base), day: (day: number) => quota.dayKey(base, day) };
  };

  /** SIM_DAY: two UTC days after Redis's current date (see the file comment). */
  const simDay = utcDay(await redisNowMs()) + 2;
  const sim = {
    day: simDay,
    noon: simDay * DAY_MS + 12 * HOUR_MS,
    start: simDay * DAY_MS,
    end: (simDay + 1) * DAY_MS - 1, // 23:59:59.999
  };
  /** Both clocks at `ms`. */
  const simReserve = (subject: QuotaSubject, ms: number) =>
    withAppClock(ms, () => reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: ms }));
  const simReserveMany = (subject: QuotaSubject, ms: number, count: number) =>
    withAppClock(ms, () =>
      Promise.all(
        Array.from({ length: count }, () =>
          reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: ms }),
        ),
      ),
    );

  /**
   * Asserts a day counter after a real-clock call that ran between Redis times `beforeMs` and
   * `afterMs`, which were read separately. Same UTC day → exact. Straddled 00:00 UTC → the
   * admissions before midnight were counted on a key that has just expired (EXAT 00:00), so
   * only an upper bound on the new day's counter holds; the rollover is logged.
   */
  const expectDayCount = async (
    keys: ReturnType<typeof keysOf>,
    beforeMs: number,
    afterMs: number,
    expected: number,
  ) => {
    const first = utcDay(beforeMs);
    const last = utcDay(afterMs);
    if (first === last) {
      expect(Number(await redis.get(keys.day(first)))).toBe(expected);
      return;
    }
    expect(Number((await redis.get(keys.day(last))) ?? 0)).toBeLessThanOrEqual(expected);
    console.info('[quota live] call straddled 00:00 UTC; exact day count not asserted');
  };

  return { ...quota, redis, redisNowMs, keysOf, sim, simReserve, simReserveMany, expectDayCount };
}

beforeEach(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  scope.current = `${TEST_PREFIX}:q${randomBytes(6).toString('hex')}`;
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
    // This test's control key, deleted (through the checked fetch) while its scope is current.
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
    console.info('[quota live] cleanup', {
      keysRecorded: keys.length,
      remaining,
      controlKeysRemaining,
      isolationViolations: net.violations,
    });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(remaining, 'test keys remain after cleanup').toBe(0);
  expect(controlKeysRemaining, 'test control keys remain after cleanup').toBe(0);
  expect(net.violations, 'isolation violations').toBe(0);
});

describe('chat quota script (live Upstash)', () => {
  describe('concurrency', () => {
    it('anonymous, Redis clock: exactly 2 of 20 concurrent requests are admitted; the rest consume nothing', async () => {
      const { reserveGeneration, redis, redisNowMs, keysOf, expectDayCount } = await load();
      const subject = anon();
      const keys = keysOf(subject);

      const before = await redisNowMs();
      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveGeneration(subject, PREFLIGHT_TOKENS)),
      );
      const after = await redisNowMs();

      expect(tally(decisions)).toEqual({ reserved: 2, 'visitor-limited:minute': 18 });
      expect(await redis.zcard(keys.minute)).toBe(2); // rolling window: unaffected by midnight
      await expectDayCount(keys, before, after, 2);
      console.info('[quota live] anonymous ×20 concurrent', {
        ...tally(decisions),
        maxMs: Math.max(...decisions.map((d) => d.durationMs)),
      });
    });

    it('authenticated, Redis clock: exactly 5 of 20 concurrent requests are admitted', async () => {
      const { reserveGeneration, redis, redisNowMs, keysOf, expectDayCount } = await load();
      const subject = user();
      const keys = keysOf(subject);

      const before = await redisNowMs();
      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveGeneration(subject, PREFLIGHT_TOKENS)),
      );
      const after = await redisNowMs();

      expect(tally(decisions)).toEqual({ reserved: 5, 'visitor-limited:minute': 15 });
      expect(await redis.zcard(keys.minute)).toBe(5);
      await expectDayCount(keys, before, after, 5);
    });

    it('both limits at once: with 4 of 5 used, 20 concurrent requests in a fresh minute admit exactly 1', async () => {
      const { redis, keysOf, sim, simReserve, simReserveMany } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const t0 = sim.noon;
      for (const at of [t0, t0 + 1, t0 + MINUTE_MS, t0 + MINUTE_MS + 1]) {
        expect((await simReserve(subject, at)).outcome).toBe('reserved');
      }

      const decisions = await simReserveMany(subject, t0 + 2 * MINUTE_MS + 10, 20);

      expect(tally(decisions)).toEqual({ reserved: 1, 'visitor-limited:daily': 19 });
      expect(Number(await redis.get(keys.day(sim.day)))).toBe(5);
    });

    it('authenticated: with 28 of 30 used, 20 concurrent requests admit exactly 2', async () => {
      const { redis, keysOf, sim, simReserve, simReserveMany } = await load();
      const subject = user();
      const keys = keysOf(subject);
      for (let i = 0; i < 28; i++) {
        const at = sim.noon + Math.floor(i / 5) * MINUTE_MS + (i % 5); // 5 per minute
        expect((await simReserve(subject, at)).outcome).toBe('reserved');
      }

      const decisions = await simReserveMany(subject, sim.noon + 6 * MINUTE_MS + 10, 20);

      expect(tally(decisions)).toEqual({ reserved: 2, 'visitor-limited:daily': 18 });
      expect(Number(await redis.get(keys.day(sim.day)))).toBe(30);
    });
  });

  describe('limits and Retry-After', () => {
    it('the minute limit is an exact rolling window (exclusive at exactly 60 s)', async () => {
      const { sim, simReserve } = await load();
      const subject = anon();
      const at = (offsetMs: number) => simReserve(subject, sim.noon + offsetMs);

      expect((await at(0)).outcome).toBe('reserved');
      expect((await at(10_000)).outcome).toBe('reserved');
      expect(await at(30_000)).toMatchObject({ limit: 'minute', retryAfterSeconds: 30 });
      expect(await at(59_999)).toMatchObject({ limit: 'minute', retryAfterSeconds: 1 });
      // The first entry leaves at exactly +60 s; the second still occupies a slot.
      expect(await at(60_000)).toMatchObject({ outcome: 'reserved', dailyUsed: 3 });
      expect(await at(60_001)).toMatchObject({ limit: 'minute', retryAfterSeconds: 10 });
    });

    it('daily exhaustion: rejected requests consume neither the day nor the minute', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      for (let i = 0; i < 5; i++) {
        const decision = await simReserve(subject, sim.noon + i * MINUTE_MS);
        expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: i + 1, dailyLimit: 5 });
      }
      const minuteBefore = await redis.zrange(keys.minute, 0, -1, { withScores: true });

      for (let i = 0; i < 6; i++) {
        const decision = await simReserve(subject, sim.noon + (5 + i) * MINUTE_MS);
        expect(decision).toMatchObject({ outcome: 'visitor-limited', limit: 'daily' });
      }

      expect(Number(await redis.get(keys.day(sim.day)))).toBe(5);
      expect(await redis.zrange(keys.minute, 0, -1, { withScores: true })).toEqual(minuteBefore);
    });

    it('resets at UTC midnight: a new day key, Retry-After counts down to 00:00', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const midnight = sim.end + 1; // 00:00 UTC after SIM_DAY
      for (let i = 0; i < 5; i++) {
        const at = midnight - 5 * MINUTE_MS + i * MINUTE_MS;
        expect((await simReserve(subject, at)).outcome).toBe('reserved');
      }

      expect(await simReserve(subject, midnight - 1)).toMatchObject({
        limit: 'daily',
        retryAfterSeconds: 1,
      });
      expect(await simReserve(subject, midnight)).toMatchObject({
        outcome: 'reserved',
        dailyUsed: 1,
      });

      expect(Number(await redis.get(keys.day(sim.day)))).toBe(5);
      expect(Number(await redis.get(keys.day(sim.day + 1)))).toBe(1);
    });
  });

  describe('clock skew', () => {
    const touchedKeys = (keys: { minute: string; day: (d: number) => string }, day: number) => [
      keys.minute,
      ...[-2, -1, 0, 1, 2].map((offset) => keys.day(day + offset)),
    ];

    describe('24 h cutoff: |Redis time − app start| in ms, inclusive', () => {
      // [label, app clock, Redis (script) time], relative to SIM_DAY.
      const accepted: [string, (s: SimDay) => number, (s: SimDay) => number][] = [
        ['Redis +24 h (next date)', (s) => s.noon, (s) => s.noon + DAY_MS],
        ['Redis −24 h (previous date)', (s) => s.noon, (s) => s.noon - DAY_MS],
        ['app 23:59:59.999, Redis +24 h (next date)', (s) => s.end, (s) => s.end + DAY_MS],
        ['app 00:00:00.000, Redis −24 h (previous date)', (s) => s.start, (s) => s.start - DAY_MS],
      ];
      const rejected: [string, (s: SimDay) => number, (s: SimDay) => number][] = [
        ['Redis +24 h + 1 ms', (s) => s.noon, (s) => s.noon + DAY_MS + 1],
        ['Redis −24 h − 1 ms', (s) => s.noon, (s) => s.noon - DAY_MS - 1],
        [
          'app 00:00:00.000, Redis 23:59:59.999 the next date (+48 h − 1 ms)',
          (s) => s.start,
          (s) => s.end + DAY_MS,
        ],
        [
          'app 23:59:59.999, Redis 00:00:00.000 the previous date (−48 h + 1 ms)',
          (s) => s.end,
          (s) => s.start - DAY_MS,
        ],
      ];

      it.each(accepted)('accepts %s, counting on Redis’s date', async (_l, app, redisAt) => {
        const { reserveGeneration, redis, keysOf, sim, utcDay } = await load();
        const subject = anon();
        const keys = keysOf(subject);
        const redisTime = redisAt(sim);

        const decision = await withAppClock(app(sim), () =>
          reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: redisTime }),
        );

        expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });
        expect(utcDay(redisTime)).not.toBe(utcDay(app(sim))); // adjacent dates
        expect(Number(await redis.get(keys.day(utcDay(redisTime))))).toBe(1);
        expect(await redis.exists(keys.day(utcDay(app(sim))))).toBe(0);
      });

      it.each(rejected)(
        'rejects %s before any write, leaving both quota keys untouched',
        async (_l, app, redisAt) => {
          const { reserveGeneration, redis, keysOf, sim, utcDay } = await load();
          const subject = anon();
          const keys = keysOf(subject);
          const redisTime = redisAt(sim);
          const redisDay = utcDay(redisTime);
          // Seed both keys the script would use for Redis's date, with long TTLs it would
          // shorten (PEXPIRE 60 s / EXAT midnight) if it wrote anything.
          const seeded = await seedZsetFixture(redis, {
            scope: scope.current,
            key: keys.minute,
            entries: [{ score: redisTime - 1_000, member: 'seed' }],
            ttlMs: 300_000, // one EVAL: entry and safety expiry together (liveFixtures.ts)
          });
          expect(seeded.pttlMs).toBeGreaterThan(250_000); // fresh key: bounded, the full 300 s
          expect(seeded.pttlMs).toBeLessThanOrEqual(300_000);
          await redis.set(keys.day(redisDay), '1', { px: 300_000 });
          const seededMinute = await redis.zrange(keys.minute, 0, -1, { withScores: true });

          const decision = await withAppClock(app(sim), () =>
            reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: redisTime }),
          );

          expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
          expect(await redis.zrange(keys.minute, 0, -1, { withScores: true })).toEqual(
            seededMinute,
          );
          expect(await redis.get(keys.day(redisDay))).toBe(1);
          expect(await redis.pttl(keys.minute)).toBeGreaterThan(250_000);
          expect(await redis.pttl(keys.day(redisDay))).toBeGreaterThan(250_000);
          const others = touchedKeys(keys, redisDay).filter(
            (key) => key !== keys.minute && key !== keys.day(redisDay),
          );
          expect(await redis.exists(...others)).toBe(0);
        },
      );
    });

    it('Redis clock: uses Redis’s date, not the app clock, when the app is off by ±3 h', async () => {
      const { reserveGeneration, redisNowMs, keysOf, expectDayCount } = await load();
      for (const skewMs of [3 * HOUR_MS, -3 * HOUR_MS]) {
        const subject = user();
        const keys = keysOf(subject);

        const before = await redisNowMs();
        const decision = await withAppClock(Date.now() + skewMs, () =>
          reserveGeneration(subject, PREFLIGHT_TOKENS),
        );
        const after = await redisNowMs();

        expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });
        await expectDayCount(keys, before, after, 1);
        if (decision.outcome === 'reserved') {
          // Reported skew ≈ −skewMs (Redis − app), within network/latency noise.
          expect(Math.abs(decision.clockSkewMs + skewMs)).toBeLessThan(5_000);
        }
      }
    });

    it('Redis clock: fails closed without writing when the app is 25 h ahead', async () => {
      const { reserveGeneration, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const redisDay = utcDay(await redisNowMs());

      const decision = await withAppClock(Date.now() + 25 * HOUR_MS, () =>
        reserveGeneration(subject, PREFLIGHT_TOKENS),
      );

      expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
      // A range of days, so a midnight passed meanwhile can't hide a write.
      expect(await redis.exists(...touchedKeys(keys, redisDay))).toBe(0);
    });

    it('instances whose clocks straddle midnight share one count (Redis’s date)', async () => {
      const { reserveGeneration, redis, keysOf, sim } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const midnight = sim.end + 1;

      // Instance A says 23:59:59; instance B says 00:00:01. Redis says 00:00:00.500.
      for (const appNow of [midnight - 1_000, midnight + 1_000]) {
        const decision = await withAppClock(appNow, () =>
          reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: midnight + 500 }),
        );
        expect(decision.outcome).toBe('reserved');
      }

      expect(Number(await redis.get(keys.day(sim.day + 1)))).toBe(2);
      expect(await redis.exists(keys.day(sim.day))).toBe(0);
    });
  });

  describe('expiry', () => {
    it('Redis clock: the day counter expires at the next 00:00 UTC, the minute log after 60 s', async () => {
      const { reserveGeneration, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);

      const before = await redisNowMs();
      expect((await reserveGeneration(subject, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
      const minutePttl = await redis.pttl(keys.minute);
      const dayTtl = await redis.ttl(keys.day(utcDay(before)));
      const after = await redisNowMs();

      expect(minutePttl).toBeGreaterThan(55_000);
      expect(minutePttl).toBeLessThanOrEqual(60_000);
      const midnight = (utcDay(before) + 1) * DAY_MS;
      if (utcDay(before) === utcDay(after)) {
        // Between the TTL implied at `after` and at `before` (whole seconds, ±1 s rounding).
        expect(dayTtl).toBeGreaterThanOrEqual(Math.floor((midnight - after) / 1000) - 1);
        expect(dayTtl).toBeLessThanOrEqual(Math.ceil((midnight - before) / 1000) + 1);
      } else {
        // Straddled 00:00 UTC: the old day's key expired at midnight (or was never written);
        // a reservation after midnight lives until the following one.
        expect(dayTtl).toBe(-2);
        const nextTtl = await redis.ttl(keys.day(utcDay(after)));
        expect(nextTtl === -2 || Math.abs(nextTtl - DAY_MS / 1000) <= 5).toBe(true);
        console.info('[quota live] TTL check straddled 00:00 UTC');
      }
      console.info('[quota live] TTLs', { dayTtlSeconds: dayTtl, minutePttl });
    });

    it('a day whose midnight has passed is gone immediately (EXAT in the past)', async () => {
      const { redis, redisNowMs, keysOf, simReserve, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const yesterdayNoon = (utcDay(await redisNowMs()) - 1) * DAY_MS + 12 * HOUR_MS;

      expect(await simReserve(subject, yesterdayNoon)).toMatchObject({
        outcome: 'reserved',
        dailyUsed: 1,
      });
      expect(await redis.exists(keys.day(utcDay(yesterdayNoon)))).toBe(0);
    });
  });

  describe('state validation happens before any write', () => {
    it('a corrupt counter → invalid-state, nothing written', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.set(keys.day(sim.day), 'not-a-number', { ex: 300 });

      expect(await simReserve(subject, sim.noon)).toMatchObject({ errorKind: 'invalid-state' });
      expect(await redis.get(keys.day(sim.day))).toBe('not-a-number');
      expect(await redis.exists(keys.minute)).toBe(0);
    });

    it('a day key of the wrong type → Redis error before any write', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.lpush(keys.day(sim.day), 'x');
      await redis.expire(keys.day(sim.day), 300);

      expect(await simReserve(subject, sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'response',
      });
      expect(await redis.exists(keys.minute)).toBe(0);
    });

    it('a minute key of the wrong type → Redis error before any write (day not counted)', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.set(keys.minute, 'x', { ex: 300 });

      expect(await simReserve(subject, sim.noon)).toMatchObject({ errorKind: 'response' });
      expect(await redis.exists(keys.day(sim.day))).toBe(0);
    });

    it('a counter above the limit (e.g. after lowering it) is simply exhausted', async () => {
      const { redis, keysOf, sim, simReserve } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.set(keys.day(sim.day), '7', { ex: 300 });

      expect(await simReserve(subject, sim.noon)).toMatchObject({ limit: 'daily' });
      expect(await redis.get(keys.day(sim.day))).toBe(7);
    });
  });

  it('isolates identities and keeps a user’s count across IPs and sign-in transitions', async () => {
    const { sim, simReserve } = await load();
    const ip = randomIp();
    const userId = randomUUID();
    const at = (subject: QuotaSubject, minute: number) =>
      simReserve(subject, sim.noon + minute * MINUTE_MS);

    for (let i = 0; i < 5; i++) expect((await at(anon(ip), i)).outcome).toBe('reserved');
    expect(await at(anon(ip), 5)).toMatchObject({ limit: 'daily' }); // anonymous exhausted

    // Signing in on the same IP: the user's own counter, unaffected by the anonymous one.
    expect(await at(user(userId), 5)).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });
    // The same user again (any IP: the subject has none), with an upper-case UUID spelling.
    expect(await at(user(userId.toUpperCase()), 6)).toMatchObject({ dailyUsed: 2 });
    // Other identities are independent.
    expect(await at(user(), 6)).toMatchObject({ dailyUsed: 1 });
    expect(await at(anon(), 6)).toMatchObject({ dailyUsed: 1 });
    // Signing out: back to the exhausted anonymous counter of that IP.
    expect(await at(anon(ip), 7)).toMatchObject({ limit: 'daily' });
  });

  it('measures latency and HTTP requests per outcome', async () => {
    const url = process.env.UPSTASH_REDIS_REST_URL ?? '';
    const recordingFetch = globalThis.fetch;
    const counter = { requests: 0, commands: [] as string[] };
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith(url)) {
        counter.requests += 1;
        counter.commands.push(String((JSON.parse(String(init?.body)) as unknown[])[0]));
      }
      return recordingFetch(input, init);
    });
    const { reserveGeneration, sim, simReserve } = await load();
    counter.requests = 0;
    counter.commands.length = 0;
    const rows: Record<string, unknown>[] = [];

    async function phase(name: string, calls: (() => Promise<GenerationReservation>)[]) {
      const before = counter.requests;
      const latencies: number[] = [];
      for (const call of calls) {
        const startedAt = performance.now();
        await call();
        latencies.push(performance.now() - startedAt);
      }
      rows.push({
        phase: name,
        runs: calls.length,
        medianMs: round(median(latencies)),
        maxMs: round(Math.max(...latencies)),
        httpRequests: counter.requests - before,
      });
    }

    // Reserved: the production path (Redis TIME), fresh subjects.
    const fresh = Array.from({ length: 10 }, () => anon());
    await phase('1st call on this instance', [() => reserveGeneration(fresh[0], PREFLIGHT_TOKENS)]);
    await phase(
      'reserved, warm (Redis TIME)',
      fresh.slice(1).map((subject) => () => reserveGeneration(subject, PREFLIGHT_TOKENS)),
    );
    // Limited: simulated time, so the setup can cross minutes without waiting.
    const limitedMinute = anon();
    const limitedDaily = anon();
    for (let i = 0; i < 2; i++) await simReserve(limitedMinute, sim.noon + i);
    await phase(
      'minute-limited',
      Array.from({ length: 9 }, (_, i) => () => simReserve(limitedMinute, sim.noon + 10 + i)),
    );
    for (let i = 0; i < 5; i++) await simReserve(limitedDaily, sim.noon + i * MINUTE_MS);
    await phase(
      'daily-limited',
      Array.from(
        { length: 9 },
        (_, i) => () => simReserve(limitedDaily, sim.noon + (5 + i) * MINUTE_MS),
      ),
    );

    console.info('[quota live] per-outcome cost', rows);
    console.info('[quota live] commands sent over HTTP', counter.commands.join(','));
  });
});

type SimDay = { day: number; noon: number; start: number; end: number };
