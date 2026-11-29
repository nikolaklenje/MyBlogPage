import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaDecision, QuotaSubject } from '@/library/rateLimit/chatQuota';

/**
 * Live checks of the quota Lua script against the real Upstash database (`yarn test:live`).
 * This is where the script itself is verified: the unit suite only fakes its replies.
 * `nicode:test:` prefix (NODE_ENV=test), random subjects per test, every key deleted at the
 * end. Prints timings and counts only — never subjects, keys, or credentials.
 *
 * Most tests pass `scriptTimeMs` (test-only) to cross minute windows and UTC midnight without
 * waiting; the concurrency, TTL and clock-skew tests use Redis's own clock (TIME).
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const randomIp = () =>
  `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::/64`;
const anon = (ipSubject = randomIp()): QuotaSubject => ({ tier: 'anonymous', ipSubject });
const user = (userId: string = randomUUID()): QuotaSubject => ({ tier: 'authenticated', userId });
const round = (ms: number) => Math.round(ms * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const tally = (decisions: QuotaDecision[]) =>
  decisions.reduce<Record<string, number>>((acc, d) => {
    const key = d.outcome === 'limited' ? `limited:${d.limit}` : d.outcome;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

async function load() {
  vi.resetModules();
  const quota = await import('@/library/rateLimit/chatQuota');
  const { getRedisClient } = await import('@/library/redis/client');
  const redis = getRedisClient();
  const secret = Buffer.from(process.env.RATE_LIMIT_IP_HMAC_SECRET ?? '', 'base64');
  const redisNowMs = async () => {
    const [seconds, micros] = await redis.time();
    return seconds * 1000 + Math.floor(micros / 1000);
  };
  /** Keys of a subject; registered for cleanup. */
  const keysOf = (subject: QuotaSubject) => {
    const base = quota.getChatQuotaKeyBase(subject, secret);
    if (!base) throw new Error('invalid test subject');
    created.add(base);
    return { minute: quota.minuteKey(base), day: (day: number) => quota.dayKey(base, day) };
  };
  return { ...quota, redis, redisNowMs, keysOf };
}

const created = new Set<string>();

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  const { redis, minuteKey, dayKey, utcDay } = await load();
  const today = utcDay(Date.now());
  const keys = [...created].flatMap((base) => [
    minuteKey(base),
    ...[-2, -1, 0, 1, 2].map((offset) => dayKey(base, today + offset)),
  ]);
  for (let i = 0; i < keys.length; i += 50) await redis.del(...keys.slice(i, i + 50));
});

describe('chat quota script (live Upstash)', () => {
  describe('concurrency (Redis clock)', () => {
    it('anonymous: exactly 2 of 20 concurrent requests are admitted; the rest consume nothing', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);

      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveChatQuota(subject)),
      );

      expect(tally(decisions)).toEqual({ reserved: 2, 'limited:minute': 18 });
      expect(Number(await redis.get(keys.day(utcDay(await redisNowMs()))))).toBe(2);
      expect(await redis.zcard(keys.minute)).toBe(2);
      console.info('[quota live] anonymous ×20 concurrent', {
        ...tally(decisions),
        maxMs: Math.max(...decisions.map((d) => d.durationMs)),
      });
    });

    it('authenticated: exactly 5 of 20 concurrent requests are admitted', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = user();
      const keys = keysOf(subject);

      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveChatQuota(subject)),
      );

      expect(tally(decisions)).toEqual({ reserved: 5, 'limited:minute': 15 });
      expect(Number(await redis.get(keys.day(utcDay(await redisNowMs()))))).toBe(5);
      expect(await redis.zcard(keys.minute)).toBe(5);
    });

    it('both limits at once: with 4 of 5 used, 20 concurrent requests in a fresh minute admit exactly 1', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const t0 = await redisNowMs();
      for (const at of [t0, t0 + 1, t0 + MINUTE_MS, t0 + MINUTE_MS + 1]) {
        expect((await reserveChatQuota(subject, { scriptTimeMs: at })).outcome).toBe('reserved');
      }

      const decisions = await Promise.all(
        Array.from({ length: 20 }, () =>
          reserveChatQuota(subject, { scriptTimeMs: t0 + 2 * MINUTE_MS + 10 }),
        ),
      );

      expect(tally(decisions)).toEqual({ reserved: 1, 'limited:daily': 19 });
      expect(Number(await redis.get(keys.day(utcDay(t0 + 2 * MINUTE_MS + 10))))).toBe(5);
    });

    it('authenticated: with 28 of 30 used, 20 concurrent requests admit exactly 2', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = user();
      const keys = keysOf(subject);
      const t0 = await redisNowMs();
      for (let i = 0; i < 28; i++) {
        const at = t0 + Math.floor(i / 5) * MINUTE_MS + (i % 5); // 5 per minute
        expect((await reserveChatQuota(subject, { scriptTimeMs: at })).outcome).toBe('reserved');
      }
      const at = t0 + 6 * MINUTE_MS + 10;

      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveChatQuota(subject, { scriptTimeMs: at })),
      );

      expect(tally(decisions)).toEqual({ reserved: 2, 'limited:daily': 18 });
      expect(Number(await redis.get(keys.day(utcDay(at))))).toBe(30);
    });
  });

  describe('limits and Retry-After', () => {
    it('the minute limit is an exact rolling window (exclusive at exactly 60 s)', async () => {
      const { reserveChatQuota, redisNowMs, keysOf } = await load();
      const subject = anon();
      keysOf(subject);
      const t = await redisNowMs();
      const at = (offsetMs: number) => reserveChatQuota(subject, { scriptTimeMs: t + offsetMs });

      expect((await at(0)).outcome).toBe('reserved');
      expect((await at(10_000)).outcome).toBe('reserved');
      expect(await at(30_000)).toMatchObject({ limit: 'minute', retryAfterSeconds: 30 });
      expect(await at(59_999)).toMatchObject({ limit: 'minute', retryAfterSeconds: 1 });
      // The first entry leaves at exactly t + 60 s; the second still occupies a slot.
      expect(await at(60_000)).toMatchObject({ outcome: 'reserved', dailyUsed: 3 });
      expect(await at(60_001)).toMatchObject({ limit: 'minute', retryAfterSeconds: 10 });
    });

    it('daily exhaustion: rejected requests consume neither the day nor the minute', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const t0 = await redisNowMs();
      for (let i = 0; i < 5; i++) {
        const decision = await reserveChatQuota(subject, { scriptTimeMs: t0 + i * MINUTE_MS });
        expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: i + 1, dailyLimit: 5 });
      }
      const minuteBefore = await redis.zcard(keys.minute);

      for (let i = 0; i < 6; i++) {
        const decision = await reserveChatQuota(subject, {
          scriptTimeMs: t0 + (5 + i) * MINUTE_MS,
        });
        expect(decision).toMatchObject({ outcome: 'limited', limit: 'daily' });
      }

      expect(Number(await redis.get(keys.day(utcDay(t0 + 5 * MINUTE_MS))))).toBe(5);
      expect(await redis.zcard(keys.minute)).toBe(minuteBefore);
    });

    it('resets at UTC midnight: a new day key, Retry-After counts down to 00:00', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const midnight = (utcDay(await redisNowMs()) + 1) * DAY_MS; // the coming 00:00 UTC
      const before = utcDay(midnight - 1);
      for (let i = 0; i < 5; i++) {
        const at = midnight - 5 * MINUTE_MS + i * MINUTE_MS;
        expect((await reserveChatQuota(subject, { scriptTimeMs: at })).outcome).toBe('reserved');
      }

      expect(await reserveChatQuota(subject, { scriptTimeMs: midnight - 1 })).toMatchObject({
        limit: 'daily',
        retryAfterSeconds: 1,
      });
      expect(await reserveChatQuota(subject, { scriptTimeMs: midnight })).toMatchObject({
        outcome: 'reserved',
        dailyUsed: 1,
      });

      expect(Number(await redis.get(keys.day(before)))).toBe(5);
      expect(Number(await redis.get(keys.day(before + 1)))).toBe(1);
    });
  });

  describe('clock skew', () => {
    it('uses the Redis day, not the app clock, when the app clock is off by ±3 h', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      for (const skewMs of [3 * 3_600_000, -3 * 3_600_000]) {
        const subject = user();
        const keys = keysOf(subject);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skewMs });

        const decision = await reserveChatQuota(subject);

        vi.useRealTimers();
        expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });
        expect(Number(await redis.get(keys.day(utcDay(await redisNowMs()))))).toBe(1);
        if (decision.outcome === 'reserved') {
          // Reported skew ≈ −skewMs (Redis − app), within network/latency noise.
          expect(Math.abs(decision.clockSkewMs + skewMs)).toBeLessThan(5_000);
        }
      }
    });

    it('enforces one count across instances whose clocks straddle midnight', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const midnight = (utcDay(await redisNowMs()) + 1) * DAY_MS;

      // Instance A's clock says 23:59:59; instance B's says 00:00:01. Redis says 00:00:00.5.
      for (const appNow of [midnight - 1_000, midnight + 1_000]) {
        vi.useFakeTimers({ toFake: ['Date'], now: appNow });
        const decision = await reserveChatQuota(subject, { scriptTimeMs: midnight + 500 });
        vi.useRealTimers();
        expect(decision.outcome).toBe('reserved');
      }

      expect(Number(await redis.get(keys.day(utcDay(midnight))))).toBe(2);
      expect(await redis.exists(keys.day(utcDay(midnight) - 1))).toBe(0);
    });

    it('fails closed without writing when the app clock is off by more than a day', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const redisDay = utcDay(await redisNowMs());
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * DAY_MS });

      const decision = await reserveChatQuota(subject);

      vi.useRealTimers();
      expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
      const touched = [keys.minute, ...[-1, 0, 1, 2, 3].map((d) => keys.day(redisDay + d))];
      expect(await redis.exists(...touched)).toBe(0);
    });
  });

  describe('expiry', () => {
    it('expires the day counter at the next 00:00 UTC and the minute log after 60 s', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);

      expect((await reserveChatQuota(subject)).outcome).toBe('reserved');
      const now = await redisNowMs();
      const dayTtl = await redis.ttl(keys.day(utcDay(now)));
      const minutePttl = await redis.pttl(keys.minute);

      const untilMidnight = Math.ceil(((utcDay(now) + 1) * DAY_MS - now) / 1000);
      expect(dayTtl).toBeGreaterThan(0);
      expect(Math.abs(dayTtl - untilMidnight)).toBeLessThanOrEqual(2);
      expect(minutePttl).toBeGreaterThan(55_000);
      expect(minutePttl).toBeLessThanOrEqual(60_000);
      console.info('[quota live] TTLs', { dayTtlSeconds: dayTtl, untilMidnight, minutePttl });
    });

    it('a day whose midnight has passed is gone immediately (EXAT in the past)', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const yesterday = (await redisNowMs()) - DAY_MS;
      vi.useFakeTimers({ toFake: ['Date'], now: yesterday });

      const decision = await reserveChatQuota(subject, { scriptTimeMs: yesterday });

      vi.useRealTimers();
      expect(decision).toMatchObject({ outcome: 'reserved', dailyUsed: 1 });
      expect(await redis.exists(keys.day(utcDay(yesterday)))).toBe(0);
    });
  });

  describe('state validation happens before any write', () => {
    it('a corrupt counter → invalid-state, nothing written', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const day = keys.day(utcDay(await redisNowMs()));
      await redis.set(day, 'not-a-number', { ex: 300 });

      expect(await reserveChatQuota(subject)).toMatchObject({ errorKind: 'invalid-state' });
      expect(await redis.get(day)).toBe('not-a-number');
      expect(await redis.exists(keys.minute)).toBe(0);
    });

    it('a day key of the wrong type → Redis error before any write', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.lpush(keys.day(utcDay(await redisNowMs())), 'x');

      expect(await reserveChatQuota(subject)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'response',
      });
      expect(await redis.exists(keys.minute)).toBe(0);
    });

    it('a minute key of the wrong type → Redis error before any write (day not counted)', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      await redis.set(keys.minute, 'x', { ex: 300 });

      expect(await reserveChatQuota(subject)).toMatchObject({ errorKind: 'response' });
      expect(await redis.exists(keys.day(utcDay(await redisNowMs())))).toBe(0);
    });

    it('a counter above the limit (e.g. after lowering it) is simply exhausted', async () => {
      const { reserveChatQuota, redis, redisNowMs, keysOf, utcDay } = await load();
      const subject = anon();
      const keys = keysOf(subject);
      const day = keys.day(utcDay(await redisNowMs()));
      await redis.set(day, '7', { ex: 300 });

      expect(await reserveChatQuota(subject)).toMatchObject({ limit: 'daily' });
      expect(await redis.get(day)).toBe(7);
    });
  });

  it('isolates identities and keeps a user’s count across IPs and sign-in transitions', async () => {
    const { reserveChatQuota, redisNowMs, keysOf } = await load();
    const ip = randomIp();
    const userId = randomUUID();
    [anon(ip), anon(), user(userId), user()].forEach(keysOf);
    const t0 = await redisNowMs();
    const at = (subject: QuotaSubject, minute: number) =>
      reserveChatQuota(subject, { scriptTimeMs: t0 + minute * MINUTE_MS });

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
    const realFetch = globalThis.fetch;
    const counter = { requests: 0, commands: [] as string[] };
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith(url)) {
        counter.requests += 1;
        counter.commands.push(String((JSON.parse(String(init?.body)) as unknown[])[0]));
      }
      return realFetch(input, init);
    });
    const { reserveChatQuota, redisNowMs, keysOf } = await load();
    const t0 = await redisNowMs();
    counter.requests = 0;
    counter.commands.length = 0;
    const rows: Record<string, unknown>[] = [];

    async function phase(name: string, runs: { subject: QuotaSubject; at?: number }[]) {
      const before = counter.requests;
      const latencies: number[] = [];
      for (const { subject, at } of runs) {
        const startedAt = performance.now();
        const decision = await reserveChatQuota(
          subject,
          at === undefined ? {} : { scriptTimeMs: at },
        );
        latencies.push(performance.now() - startedAt);
        rows.push({ phase: name, outcome: decision.outcome });
      }
      rows.splice(rows.length - runs.length, runs.length, {
        phase: name,
        runs: runs.length,
        medianMs: round(median(latencies)),
        maxMs: round(Math.max(...latencies)),
        httpRequests: counter.requests - before,
      });
    }

    const reservedSubjects = Array.from({ length: 10 }, () => anon());
    reservedSubjects.forEach(keysOf);
    const limitedMinute = anon();
    const limitedDaily = anon();
    keysOf(limitedMinute);
    keysOf(limitedDaily);

    await phase('1st call on this instance', [{ subject: reservedSubjects[0] }]);
    await phase(
      'reserved, warm',
      reservedSubjects.slice(1).map((subject) => ({ subject })),
    );
    for (let i = 0; i < 2; i++) await reserveChatQuota(limitedMinute, { scriptTimeMs: t0 + i });
    await phase(
      'minute-limited',
      Array.from({ length: 9 }, (_, i) => ({ subject: limitedMinute, at: t0 + 10 + i })),
    );
    for (let i = 0; i < 5; i++) {
      await reserveChatQuota(limitedDaily, { scriptTimeMs: t0 + i * MINUTE_MS });
    }
    await phase(
      'daily-limited',
      Array.from({ length: 9 }, (_, i) => ({
        subject: limitedDaily,
        at: t0 + (5 + i) * MINUTE_MS,
      })),
    );

    console.info('[quota live] per-outcome cost', rows);
    console.info('[quota live] commands sent over HTTP', counter.commands.join(','));
  });
});
