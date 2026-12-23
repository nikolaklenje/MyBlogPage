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
import { activeWindowBounds, countActive } from '@/__tests__/helpers/liveLifecycle';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { CHAT_QUOTA_POLICY, CHAT_SPEND_POLICY } from '@/library/rateLimit/policy';

/**
 * Live checks of the combined generation reservation script (`chatQuota.ts`, Task 3.5.3:
 * visitor limits + global generation limits, reserved together) against the real Upstash
 * database (`yarn test:live`). Atomicity under real concurrency, rolling windows, UTC
 * rollover, expiry, state validation and partial failures are verified here; the unit suites
 * only run the TypeScript side against a fake.
 *
 * Isolation (as in `chatAdmission.live.test.ts`): every test runs under its own random key
 * scope (`nicode:test:gen<hex>`, a test-only mock of `getKeyNamespace`), so the global
 * counters are fresh per test and parallel runs never share them. All Redis traffic goes
 * through `createUpstashLiveFetch` (exact origin and path, command allowlist, keys inside
 * `nicode:test:`, no redirects); exactly the recorded keys are deleted after the suite.
 * Emergency switch (Task 3.6.2): each test enables ONLY its own scope's control key, with a
 * safety expiry; the guard refuses every other control key and any SET without an expiry.
 * Clocks: most tests freeze the app clock and pass the test-only script time on SIM_DAY (two
 * UTC days after Redis's date); concurrency and TTL tests also run on Redis TIME and handle a
 * straddled 00:00 UTC explicitly. Output: counts and timings only.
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
  'zcount',
  'zrange',
  'ttl',
  'pttl',
  'del',
  'exists',
]);

/** Test fixture only: ZADD the (score, member) pairs, then EXPIRE if the key has no TTL. */
const SEED_ZSET_SCRIPT = `
for i = 2, #ARGV - 1, 2 do redis.call('ZADD', KEYS[1], ARGV[i], ARGV[i + 1]) end
if redis.call('PTTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return redis.call('ZCARD', KEYS[1])
`;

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
const tally = (decisions: { outcome: string; limit?: string }[]) =>
  decisions.reduce<Record<string, number>>((acc, d) => {
    const key = d.limit ? `${d.outcome}:${d.limit}` : d.outcome;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

// --- Network guard (installed once; keys recorded for exact cleanup) -------------------------

const net = { http: 0, commands: [] as string[], violations: 0 };
let guard: ReturnType<typeof createUpstashLiveFetch> | undefined;
const realFetch = globalThis.fetch;

function installGuard() {
  guard ??= createUpstashLiveFetch({
    restUrl: process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '',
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
  const quota = await import('@/library/rateLimit/chatQuota');
  const admission = await import('@/library/rateLimit/chatAdmission');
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
  const genBase = quota.getGlobalGenerationKeyBase();
  const gen = { minute: minuteKey(genBase), day: (day: number) => dayKey(genBase, day) };
  /** The spending ledger (Task 3.6.3): `<spentNanoUsd>:<accountedGenerations>` per UTC day. */
  const spendBase = quota.getGlobalSpendKeyBase();
  const spend = { day: (day: number) => dayKey(spendBase, day) };
  const bounds = quota.reservationCostBounds();
  if (!bounds) throw new Error('no reservation bounds');
  /** What every `reserveGeneration(anon, PREFLIGHT_TOKENS)` reserves. */
  const anonCost = quota.reservationCostNanoUsd('anonymous', PREFLIGHT_TOKENS) ?? Number.NaN;
  const countBase = admission.getGlobalCountKeyBase();
  const count = { minute: minuteKey(countBase), day: (day: number) => dayKey(countBase, day) };
  /** This test's control key (KEYS[9] of both scripts); the app never writes it. */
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

  const simDay = utcDay(await redisNowMs()) + 2;
  const sim = { day: simDay, noon: simDay * DAY_MS + 12 * HOUR_MS, start: simDay * DAY_MS };
  /** Both clocks at `ms`. */
  const simReserve = (subject: QuotaSubject, ms: number) =>
    withAppClock(ms, () =>
      quota.reserveGeneration(subject, PREFLIGHT_TOKENS, { scriptTimeMs: ms }),
    );
  const simReserveAll = (subjects: QuotaSubject[], times: number[], appMs = times[0]) =>
    withAppClock(appMs, () =>
      Promise.all(
        subjects.map((s, i) =>
          quota.reserveGeneration(s, PREFLIGHT_TOKENS, { scriptTimeMs: times[i] }),
        ),
      ),
    );
  const visitorState = async (subject: QuotaSubject, day: number) => {
    const keys = visitorKeys(subject);
    return {
      day: await redis.get(keys.day(day)),
      minute: await redis.zrange(keys.minute, 0, -1, { withScores: true }),
    };
  };
  const genState = async (day: number) => ({
    day: Number((await redis.get(gen.day(day))) ?? 0),
    minute: await redis.zcard(gen.minute),
  });
  /** The ledger exactly as stored (raw reader: the shared client would JSON-parse it). */
  const ledger = (day: number) => rawGet(spend.day(day));
  const seed = { ex: 3_600 }; // seeds expire even if cleanup never ran
  /**
   * Seeds sorted-set entries WITH a safety expiry in one atomic test-only script (EVAL is
   * already allowed; the guard validates its one declared key), so an interrupted run cannot
   * leave a persistent sorted set: there is no second HTTP request to miss. The expiry is set
   * only if the key has none, so a minute log the script already PEXPIREd keeps its real TTL.
   * Exact-key cleanup still deletes it. Also used for deliberately wrong-typed keys.
   */
  const seedZset = (key: string, entries: { score: number; member: string }[]) =>
    redis.eval(
      SEED_ZSET_SCRIPT,
      [key],
      [String(seed.ex), ...entries.flatMap(({ score, member }) => [String(score), member])],
    );
  /**
   * Seeds a generation day counter WITH its consistent ledger, as the script writes them
   * (default spend: `count` × the smallest reservation, always inside the plausibility bounds).
   * Seeding only the counter is the inconsistent state the script refuses ({15}).
   */
  const seedGen = async (day: number, count: number, spent = count * bounds.min) => {
    await redis.set(gen.day(day), String(count), seed);
    await redis.set(spend.day(day), `${spent}:${count}`, seed);
  };
  const days3 = () => [sim.day - 1, sim.day, sim.day + 1];
  /** Every key the script can write for a subject on SIM_DAY (all but the switch). */
  const counterKeys = (subject: QuotaSubject) => {
    const v = visitorKeys(subject);
    return [
      v.minute,
      ...days3().map(v.day),
      gen.minute,
      ...days3().map(gen.day),
      ...days3().map(spend.day),
    ];
  };
  /** The script's declared keys (direct EVAL): KEYS[1..8], the switch, the ledger days. */
  const scriptKeys = (subject: QuotaSubject) => {
    const v = visitorKeys(subject);
    return [
      v.minute,
      ...days3().map(v.day),
      gen.minute,
      ...days3().map(gen.day),
      controlKey,
      ...days3().map(spend.day),
    ];
  };
  const scriptArgs = (ms: number, id = randomUUID()) => [
    '2',
    '5',
    '60000',
    String(ms),
    id,
    String(ms),
    '86400000',
    '10',
    '100',
    String(anonCost),
    String(CHAT_SPEND_POLICY.dailyBudgetNanoUsd),
    String(bounds.min),
    String(bounds.max),
  ];

  return {
    ...quota,
    admitTokenCount: admission.admitTokenCount,
    redis,
    redisNowMs,
    visitorKeys,
    controlKey,
    setSwitch,
    rawGet,
    gen,
    spend,
    ledger,
    seedGen,
    bounds,
    anonCost,
    count,
    seedZset,
    sim,
    simReserve,
    simReserveAll,
    visitorState,
    genState,
    counterKeys,
    scriptKeys,
    scriptArgs,
    seed,
  };
}

beforeEach(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  scope.current = `${TEST_PREFIX}:gen${randomBytes(6).toString('hex')}`;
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
    for (let i = 0; i < keys.length; i += 50) {
      remaining += await redis.exists(...keys.slice(i, i + 50));
    }
    console.info('[generation live] cleanup', {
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

describe('combined generation reservation script (live Upstash)', () => {
  it('ZCOUNT active-window bounds: expired entries stay stored but are not active (real Redis)', async () => {
    const t = await load();
    const W = CHAT_QUOTA_POLICY.minuteWindowMs;
    const now = t.sim.noon;
    // Stored, never trimmed: exactly one window old, one window old minus 1 ms, 35 s and 0 s old.
    const scores = [now - W, now - W + 1, now - 35_000, now];
    await t.seedZset(
      t.gen.minute,
      scores.map((score, i) => ({ score, member: `m${i}` })),
    );
    expect(await t.redis.zcard(t.gen.minute)).toBe(4); // stored
    const active = await t.redis.zcount(t.gen.minute, ...activeWindowBounds(now, W));
    expect(active).toBe(3); // the entry exactly one window old has expired
    expect(active).toBe(countActive(scores, now, W)); // Redis agrees with the reference model
    expect(await t.redis.zcount(t.gen.minute, ...activeWindowBounds(now + 1, W))).toBe(2);
  });

  describe('concurrency', () => {
    it('Redis clock: 30 distinct visitors at once → exactly 10 reserved, each counted once', async () => {
      const t = await load();
      const subjects = Array.from({ length: 30 }, anon);
      const before = await t.redisNowMs();
      const decisions = await Promise.all(
        subjects.map((s) => t.reserveGeneration(s, PREFLIGHT_TOKENS)),
      );
      const after = await t.redisNowMs();

      expect(tally(decisions)).toEqual({ reserved: 10, 'capacity-limited:minute': 20 });
      expect(await t.redis.zcard(t.gen.minute)).toBe(10); // rolling: exact across midnight too
      const reservedSubjects = subjects.filter((_, i) => decisions[i].outcome === 'reserved');
      const rejectedSubjects = subjects.filter((_, i) => decisions[i].outcome !== 'reserved');
      for (const s of reservedSubjects) {
        expect(await t.redis.zcard(t.visitorKeys(s).minute)).toBe(1);
      }
      for (const s of rejectedSubjects) {
        expect(await t.redis.exists(t.visitorKeys(s).minute)).toBe(0); // nothing written
      }
      if (t.utcDay(before) === t.utcDay(after)) {
        const day = t.utcDay(after);
        expect(Number(await t.redis.get(t.gen.day(day)))).toBe(10);
        for (const s of reservedSubjects) {
          expect(Number(await t.redis.get(t.visitorKeys(s).day(day)))).toBe(1);
        }
        for (const s of rejectedSubjects) {
          expect(await t.redis.exists(t.visitorKeys(s).day(day))).toBe(0);
        }
      } else {
        console.info('[generation live] straddled 00:00 UTC; day counts not asserted exactly');
      }
    });

    it('mixed anonymous and authenticated visitors share the same global capacity', async () => {
      const t = await load();
      const subjects = Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? anon() : user()));
      const decisions = await t.simReserveAll(
        subjects,
        subjects.map(() => t.sim.noon),
      );
      expect(tally(decisions)).toEqual({ reserved: 10, 'capacity-limited:minute': 6 });
      expect(await t.genState(t.sim.day)).toEqual({ day: 10, minute: 10 });
      const tiers = decisions.flatMap((d) => (d.outcome === 'reserved' ? [d.tier] : []));
      expect(new Set(tiers).size).toBe(2); // both tiers drew on the one pool
    });

    it('global day at 97 of 100: 20 concurrent distinct visitors reserve exactly 3', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 97);
      const decisions = await t.simReserveAll(
        Array.from({ length: 20 }, anon),
        Array.from({ length: 20 }, () => t.sim.noon),
      );
      expect(tally(decisions)).toEqual({ reserved: 3, 'capacity-limited:daily': 17 });
      expect(await t.genState(t.sim.day)).toEqual({ day: 100, minute: 3 });
      // Counter and ledger advanced together, exactly once per reservation.
      expect(await t.ledger(t.sim.day)).toBe(`${97 * t.bounds.min + 3 * t.anonCost}:100`);
    });

    it('one authenticated visitor ×10 at once: exactly 5 reserved (the visitor limit)', async () => {
      const t = await load();
      const subject = user();
      const decisions = await t.simReserveAll(
        Array.from({ length: 10 }, () => subject),
        Array.from({ length: 10 }, () => t.sim.noon),
      );
      expect(tally(decisions)).toEqual({ reserved: 5, 'visitor-limited:minute': 5 });
      expect(await t.genState(t.sim.day)).toEqual({ day: 5, minute: 5 });
      expect(Number(await t.redis.get(t.visitorKeys(subject).day(t.sim.day)))).toBe(5);
    });

    it('a concurrent burst straddling 00:00 UTC: one rolling minute, separate day counters', async () => {
      const t = await load();
      const before = t.sim.start + DAY_MS - 10; // 23:59:59.990
      const after = t.sim.start + DAY_MS; // 00:00:00.000
      const subjects = Array.from({ length: 24 }, anon);
      const times = subjects.map((_, i) => (i % 2 === 0 ? before : after));
      const decisions = await t.simReserveAll(subjects, times, before);

      expect(tally(decisions)).toEqual({ reserved: 10, 'capacity-limited:minute': 14 });
      const reservedAt = (ms: number) =>
        decisions.filter((d, i) => d.outcome === 'reserved' && times[i] === ms).length;
      expect(Number((await t.redis.get(t.gen.day(t.sim.day))) ?? 0)).toBe(reservedAt(before));
      expect(Number((await t.redis.get(t.gen.day(t.sim.day + 1))) ?? 0)).toBe(reservedAt(after));
      // Each reserved visitor counted once, on the Redis day of its own call.
      for (const [i, s] of subjects.entries()) {
        if (decisions[i].outcome !== 'reserved') continue;
        const day = times[i] === before ? t.sim.day : t.sim.day + 1;
        expect(Number(await t.redis.get(t.visitorKeys(s).day(day)))).toBe(1);
      }
    });
  });

  describe('both quotas move together, or neither does', () => {
    it('success increments the visitor and the global quota exactly once each', async () => {
      const t = await load();
      const subject = user();
      expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
        outcome: 'reserved',
        dailyUsed: 1,
        dailyLimit: 30,
      });
      expect(Number(await t.redis.get(t.visitorKeys(subject).day(t.sim.day)))).toBe(1);
      expect(await t.redis.zcard(t.visitorKeys(subject).minute)).toBe(1);
      expect(await t.genState(t.sim.day)).toEqual({ day: 1, minute: 1 });
    });

    it('a global rejection leaves the visitor quota unchanged', async () => {
      const t = await load();
      const subject = anon();
      expect((await t.simReserve(subject, t.sim.noon - 30_000)).outcome).toBe('reserved');
      await t.seedZset(
        t.gen.minute,
        Array.from({ length: 10 }, (_, i) => ({ score: t.sim.noon - 20_000 + i, member: `s${i}` })),
      );
      const visitorBefore = await t.visitorState(subject, t.sim.day);
      const genBefore = await t.genState(t.sim.day);

      expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        // 11 live entries (the visitor's earlier one + 10 seeds) against 10: the 2nd oldest,
        // noon − 20 s, frees a slot at noon + 40 s.
        retryAfterSeconds: 40,
      });
      expect(await t.visitorState(subject, t.sim.day)).toEqual(visitorBefore);
      expect(await t.genState(t.sim.day)).toEqual(genBefore);
    });

    it('a visitor rejection leaves the global quota unchanged', async () => {
      const t = await load();
      const subject = anon();
      await t.redis.set(t.visitorKeys(subject).day(t.sim.day), '5', t.seed);
      expect((await t.simReserve(anon(), t.sim.noon)).outcome).toBe('reserved');
      const genBefore = await t.genState(t.sim.day);
      const visitorBefore = await t.visitorState(subject, t.sim.day);

      expect(await t.simReserve(subject, t.sim.noon + 1)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'daily',
        retryAfterSeconds: 43_200,
      });
      expect(await t.genState(t.sim.day)).toEqual(genBefore);
      expect(await t.visitorState(subject, t.sim.day)).toEqual(visitorBefore);
    });

    it('precedence: visitor daily → visitor minute → global daily → global minute', async () => {
      const t = await load();
      const subject = user();
      for (let i = 0; i < 5; i++) await t.simReserve(subject, t.sim.noon + i); // visitor minute full
      await t.seedZset(
        t.gen.minute,
        Array.from({ length: 10 }, (_, i) => ({ score: t.sim.noon + 10 + i, member: `s${i}` })),
      );
      await t.seedGen(t.sim.day, 100); // global day and minute full
      expect(await t.simReserve(subject, t.sim.noon + 100)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'minute',
      });
      await t.redis.set(t.visitorKeys(subject).day(t.sim.day), '30', t.seed);
      expect(await t.simReserve(subject, t.sim.noon + 101)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'daily',
      });
      expect(await t.simReserve(anon(), t.sim.noon + 102)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
      });
      await t.seedGen(t.sim.day, 15);
      expect(await t.simReserve(anon(), t.sim.noon + 103)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
      });
    });
  });

  describe('windows, days and expiry', () => {
    it('the global minute is an exact rolling window (exclusive at 60 s), across :00', async () => {
      const t = await load();
      const t0 = t.sim.noon + 59_000; // late in a fixed minute
      for (let i = 0; i < 10; i++) {
        expect((await t.simReserve(anon(), t0 + i * 100)).outcome).toBe('reserved');
      }
      // 12:01:00.500 — a fixed window would have reset; the rolling log has not.
      expect(await t.simReserve(anon(), t.sim.noon + 60_500)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        retryAfterSeconds: 59,
      });
      expect((await t.simReserve(anon(), t0 + 59_999)).outcome).toBe('capacity-limited');
      expect((await t.simReserve(anon(), t0 + 60_000)).outcome).toBe('reserved'); // t0 left
      expect(await t.redis.zcard(t.gen.minute)).toBe(10); // trimmed: bounded by the limit
    });

    it('resets at 00:00 UTC with a new day key', async () => {
      const t = await load();
      await t.seedGen(t.sim.day, 100);
      expect(await t.simReserve(anon(), t.sim.start + DAY_MS - 1)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'daily',
        retryAfterSeconds: 1,
      });
      expect((await t.simReserve(anon(), t.sim.start + DAY_MS)).outcome).toBe('reserved');
      expect(Number(await t.redis.get(t.gen.day(t.sim.day + 1)))).toBe(1);
      expect(Number(await t.redis.get(t.gen.day(t.sim.day)))).toBe(100);
    });

    it('Retry-After after a lowered limit: the blocking entry, for both minute logs', async () => {
      const t = await load();
      const t0 = t.sim.noon;
      await t.seedZset(
        t.gen.minute,
        Array.from({ length: 15 }, (_, i) => ({ score: t0 + i * 1_000, member: `g${i}` })),
      );
      // 15 live against 10: 6 must leave; the 6th oldest (t0 + 5 s) frees a slot at t0 + 65 s.
      expect(await t.simReserve(anon(), t0 + 15_000)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'minute',
        retryAfterSeconds: 50, // the oldest would say 45
      });
      expect((await t.simReserve(anon(), t0 + 64_999)).outcome).toBe('capacity-limited');
      expect((await t.simReserve(anon(), t0 + 65_000)).outcome).toBe('reserved');

      const subject = anon();
      await t.seedZset(
        t.visitorKeys(subject).minute,
        Array.from({ length: 4 }, (_, i) => ({ score: t0 + 70_000 + i * 10_000, member: `v${i}` })),
      );
      // 4 live against anonymous 2: the 3rd oldest (t0 + 90 s) frees a slot at t0 + 150 s.
      expect(await t.simReserve(subject, t0 + 100_000)).toMatchObject({
        outcome: 'visitor-limited',
        limit: 'minute',
        retryAfterSeconds: 50,
      });
      expect((await t.simReserve(subject, t0 + 149_999)).outcome).toBe('visitor-limited');
      expect((await t.simReserve(subject, t0 + 150_000)).outcome).toBe('reserved');
    });

    it('Redis clock: day keys expire at the next 00:00 UTC, minute logs after 60 s', async () => {
      const t = await load();
      const subject = anon();
      const before = await t.redisNowMs();
      expect((await t.reserveGeneration(subject, PREFLIGHT_TOKENS)).outcome).toBe('reserved');
      const after = await t.redisNowMs();
      const day = t.utcDay(after);
      for (const key of [t.gen.minute, t.visitorKeys(subject).minute]) {
        const pttl = await t.redis.pttl(key);
        expect(pttl).toBeGreaterThan(55_000);
        expect(pttl).toBeLessThanOrEqual(60_000);
      }
      if (t.utcDay(before) === day) {
        const untilMidnight = Math.ceil(((day + 1) * DAY_MS - after) / 1000);
        for (const key of [t.gen.day(day), t.visitorKeys(subject).day(day)]) {
          expect(Math.abs((await t.redis.ttl(key)) - untilMidnight)).toBeLessThanOrEqual(5);
        }
      } else {
        console.info('[generation live] TTL check straddled 00:00 UTC');
      }
    });

    it('counting and generation capacity are independent', async () => {
      const t = await load();
      await t.redis.set(t.count.day(t.sim.day), '200', t.seed); // counting exhausted
      expect((await t.simReserve(anon(), t.sim.noon)).outcome).toBe('reserved');
      await t.seedGen(t.sim.day, 100); // generation exhausted
      await t.redis.set(t.count.day(t.sim.day), '0', t.seed);
      const admitted = await withAppClock(t.sim.noon + 1, () =>
        t.admitTokenCount(anon(), { scriptTimeMs: t.sim.noon + 1 }),
      );
      expect(admitted.outcome).toBe('admitted');
      expect(Number(await t.redis.get(t.gen.day(t.sim.day)))).toBe(100); // untouched by counting
      expect(Number(await t.redis.get(t.count.day(t.sim.day)))).toBe(1);
    });
  });

  describe('state validation, arguments and partial failures', () => {
    it.each([
      ['a corrupt global day counter', 'gen-day', 'abc'],
      ['a fractional global day counter', 'gen-day', '2.5'],
      ['a non-canonical global day counter', 'gen-day', '01'],
      ['a corrupt visitor day counter', 'visitor-day', 'x'],
    ] as const)('%s → invalid-state, nothing written', async (_l, target, value) => {
      const t = await load();
      const subject = anon();
      const key =
        target === 'gen-day' ? t.gen.day(t.sim.day) : t.visitorKeys(subject).day(t.sim.day);
      await t.redis.set(key, value, t.seed);
      // A present ledger, so a corrupt COUNTER is what the script sees (not one-sided presence).
      if (target === 'gen-day')
        await t.redis.set(t.spend.day(t.sim.day), `${t.bounds.min}:1`, t.seed);
      expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-state',
      });
      expect(await t.redis.exists(t.gen.minute, t.visitorKeys(subject).minute)).toBe(0);
      expect(
        await t.redis.exists(
          target === 'gen-day' ? t.visitorKeys(subject).day(t.sim.day) : t.gen.day(t.sim.day),
        ),
      ).toBe(0);
    });

    it.each([
      ['counter present, ledger missing', '5', undefined],
      ['ledger present, counter missing', undefined, '6251500:5'],
      ['accounted > counter', '5', '7000000:6'],
      ['accounted < counter', '5', '7000000:4'],
      ['zero counter, no ledger', '0', undefined],
      ['zero counter, zero ledger', '0', '0:0'],
      ['below the smallest reservation', '1', 'MIN-1'],
      ['above the largest reservation', '1', 'MAX+1'],
      ['malformed ledger', '1', '1250300:1:1'],
      ['leading zero', '1', '01250300:1'],
      ['exponent', '1', '1.2503e6:1'],
      ['negative', '1', '-1250300:1'],
    ] as const)(
      'accounting: %s → invalid-accounting ({15}); nothing written or repaired',
      async (_l, counter, stored) => {
        const t = await load();
        const subject = anon();
        const ledgerValue =
          stored === 'MIN-1'
            ? `${t.bounds.min - 1}:1`
            : stored === 'MAX+1'
              ? `${t.bounds.max + 1}:1`
              : stored;
        if (counter !== undefined) await t.redis.set(t.gen.day(t.sim.day), counter, t.seed);
        if (ledgerValue !== undefined)
          await t.redis.set(t.spend.day(t.sim.day), ledgerValue, t.seed);
        expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
          outcome: 'unavailable',
          errorKind: 'invalid-accounting',
        });
        expect(await t.rawGet(t.gen.day(t.sim.day))).toBe(counter ?? null);
        expect(await t.ledger(t.sim.day)).toBe(ledgerValue ?? null);
        expect(await t.redis.exists(t.gen.minute)).toBe(0);
        expect(await t.redis.exists(t.visitorKeys(subject).day(t.sim.day))).toBe(0);
        expect(await t.redis.exists(t.visitorKeys(subject).minute)).toBe(0);
      },
    );

    it('spending: exact fit reserved; one nano-USD over refused with nothing written', async () => {
      const t = await load();
      const budget = CHAT_SPEND_POLICY.dailyBudgetNanoUsd;
      await t.seedGen(t.sim.day, 60, budget - t.anonCost); // 60 × max ≥ spent ≥ 60 × min
      expect((await t.simReserve(anon(), t.sim.noon)).outcome).toBe('reserved');
      expect(await t.ledger(t.sim.day)).toBe(`${budget}:61`);

      await t.seedGen(t.sim.day, 60, budget - t.anonCost + 1);
      const subject = anon();
      expect(await t.simReserve(subject, t.sim.noon + 1)).toMatchObject({
        outcome: 'capacity-limited',
        limit: 'spend',
      });
      expect(await t.ledger(t.sim.day)).toBe(`${budget - t.anonCost + 1}:60`);
      expect(await t.rawGet(t.gen.day(t.sim.day))).toBe('60');
      expect(await t.redis.exists(t.visitorKeys(subject).day(t.sim.day))).toBe(0);
    });

    it('spending: concurrent requests for the last of the budget reserve exactly what fits', async () => {
      const t = await load();
      const budget = CHAT_SPEND_POLICY.dailyBudgetNanoUsd;
      await t.seedGen(t.sim.day, 60, budget - 3 * t.anonCost); // room for exactly 3
      const decisions = await t.simReserveAll(
        Array.from({ length: 8 }, anon),
        Array.from({ length: 8 }, () => t.sim.noon),
      );
      expect(tally(decisions)).toEqual({ reserved: 3, 'capacity-limited:spend': 5 });
      expect(await t.ledger(t.sim.day)).toBe(`${budget}:63`);
      expect(await t.genState(t.sim.day)).toEqual({ day: 63, minute: 3 });
    });

    it('spending: the first reservation of a day writes the ledger with the counter and the same TTL', async () => {
      const t = await load();
      expect((await t.simReserve(anon(), t.sim.noon)).outcome).toBe('reserved');
      expect(await t.rawGet(t.gen.day(t.sim.day))).toBe('1');
      expect(await t.ledger(t.sim.day)).toBe(`${t.anonCost}:1`);
      const [genTtl, spendTtl] = [
        await t.redis.ttl(t.gen.day(t.sim.day)),
        await t.redis.ttl(t.spend.day(t.sim.day)),
      ];
      expect(spendTtl).toBeGreaterThan(0);
      expect(Math.abs(spendTtl - genTtl)).toBeLessThanOrEqual(1); // both EXAT next 00:00 UTC
    });

    it('a ledger key of the wrong type → Redis error before any write', async () => {
      const t = await load();
      const subject = anon();
      await t.redis.set(t.gen.day(t.sim.day), '1', t.seed);
      await t.seedZset(t.spend.day(t.sim.day), [{ score: 1, member: 'x' }]); // wrong type, bounded
      expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'response',
      });
      expect(await t.rawGet(t.gen.day(t.sim.day))).toBe('1');
      expect(await t.redis.exists(t.visitorKeys(subject).day(t.sim.day))).toBe(0);
    });

    it.each(['gen-day', 'gen-minute', 'visitor-minute'] as const)(
      'a %s key of the wrong type → Redis error before any write',
      async (target) => {
        const t = await load();
        const subject = anon();
        if (target === 'gen-day') {
          await t.seedZset(t.gen.day(t.sim.day), [{ score: 1, member: 'x' }]); // wrong type, bounded
        } else {
          const key = target === 'gen-minute' ? t.gen.minute : t.visitorKeys(subject).minute;
          await t.redis.set(key, 'not-a-zset', t.seed);
        }
        expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
          outcome: 'unavailable',
          errorKind: 'response',
        });
        expect(await t.redis.exists(t.visitorKeys(subject).day(t.sim.day))).toBe(0);
        if (target !== 'gen-day') expect(await t.redis.exists(t.gen.day(t.sim.day))).toBe(0);
      },
    );

    it.each([
      ['a zero global minute limit', 7, '0'],
      ['a zero global daily limit', 8, '0'],
      ['a fractional visitor limit', 0, '1.5'],
      ['an empty reservation ID', 4, ''],
      ['a skew cutoff above 24 h', 6, '86400001'],
      ['a cost below the smallest reservation', 9, '1250299'],
      ['a cost above the largest reservation', 9, '4900001'],
      ['a fractional cost', 9, '1550000.5'],
      ['a missing cost', 9, ''],
      ['a zero budget', 10, '0'],
      ['a budget above 10^13', 10, '10000000000001'],
      ['a zero minimum reservation', 11, '0'],
      ['a maximum below the minimum', 12, '1250299'],
      ['a maximum above 10^13', 12, '10000000000001'],
    ])('rejects %s ({10}) and writes nothing', async (_l, index, bad) => {
      const t = await load();
      const subject = anon();
      const keys = t.scriptKeys(subject);
      const args = t.scriptArgs(t.sim.noon);
      args[index] = bad;
      expect(await t.redis.eval(t.RESERVE_SCRIPT, keys, args)).toEqual([10]);
      expect(await t.redis.exists(...t.counterKeys(subject))).toBe(0); // no quota counter
      expect(await t.redis.get(t.controlKey)).toBe('enabled'); // the switch is untouched
    });

    it('partial failure (ID already in the global log): refused, and only over-counted', async () => {
      const t = await load();
      const subject = anon();
      const keys = t.scriptKeys(subject);
      const id = randomUUID();
      await t.seedZset(t.gen.minute, [{ score: t.sim.noon - 1_000, member: id }]);
      expect(await t.redis.exists(t.visitorKeys(subject).minute)).toBe(0); // created by the script

      expect(await t.redis.eval(t.RESERVE_SCRIPT, keys, t.scriptArgs(t.sim.noon, id))).toEqual([
        13,
        t.sim.noon,
      ]);
      // Writes before the failing ZADD remain (no rollback): both day counters and the
      // visitor's minute entry. Every one is an over-count; the reply refuses the generation.
      expect(Number(await t.redis.get(t.visitorKeys(subject).day(t.sim.day)))).toBe(1);
      expect(await t.redis.zcard(t.visitorKeys(subject).minute)).toBe(1);
      expect(await t.genState(t.sim.day)).toEqual({ day: 1, minute: 1 }); // the seed only
      // The ledger was written with the counter (before the failing ZADD): over-counted, but
      // consistent, so later reservations proceed.
      expect(await t.ledger(t.sim.day)).toBe(`${t.anonCost}:1`);
      // ...but the visitor's new minute log still expires (PR #76 review): never PTTL −1.
      const pttl = await t.redis.pttl(t.visitorKeys(subject).minute);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    });

    it('a duplicate ID in the visitor log: refused before the global log is touched', async () => {
      const t = await load();
      const subject = anon();
      const keys = t.scriptKeys(subject);
      const id = randomUUID();
      expect(await t.redis.eval(t.RESERVE_SCRIPT, keys, t.scriptArgs(t.sim.noon, id))).toEqual([
        1,
        t.sim.noon,
        1,
      ]);
      expect(await t.redis.eval(t.RESERVE_SCRIPT, keys, t.scriptArgs(t.sim.noon + 1, id))).toEqual([
        13,
        t.sim.noon + 1,
      ]);
      expect(Number(await t.redis.get(t.visitorKeys(subject).day(t.sim.day)))).toBe(2);
      expect(await t.genState(t.sim.day)).toEqual({ day: 2, minute: 1 });
      expect(await t.ledger(t.sim.day)).toBe(`${2 * t.anonCost}:2`);
    });

    it('24 h skew cutoff (inclusive); an app clock 25 h ahead on Redis time writes nothing', async () => {
      const t = await load();
      const app = t.sim.noon;
      const ok = await withAppClock(app, () =>
        t.reserveGeneration(anon(), PREFLIGHT_TOKENS, { scriptTimeMs: app + DAY_MS }),
      );
      expect(ok.outcome).toBe('reserved');
      const skewed = await withAppClock(app, () =>
        t.reserveGeneration(anon(), PREFLIGHT_TOKENS, { scriptTimeMs: app + DAY_MS + 1 }),
      );
      expect(skewed).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
      expect(await t.genState(t.sim.day + 1)).toEqual({ day: 1, minute: 1 });

      const now = await t.redisNowMs();
      const real = await withAppClock(now + 25 * HOUR_MS, () =>
        t.reserveGeneration(anon(), PREFLIGHT_TOKENS),
      );
      expect(real).toMatchObject({ outcome: 'unavailable', errorKind: 'clock-skew' });
    });
  });

  it('measures latency and HTTP requests per outcome', async () => {
    const t = await load();
    const rows: Record<string, unknown>[] = [];
    const measure = async (label: string, run: () => Promise<{ outcome: string }>) => {
      const ms: number[] = [];
      const http: number[] = [];
      for (let i = 0; i < 5; i++) {
        const httpBefore = net.http;
        const startedAt = performance.now();
        const decision = await run();
        ms.push(performance.now() - startedAt);
        http.push(net.http - httpBefore);
        expect(decision.outcome).not.toBe('unavailable');
      }
      rows.push({
        outcome: label,
        samples: 5,
        'median ms': round(median(ms)),
        'min ms': round(Math.min(...ms)),
        'max ms': round(Math.max(...ms)),
        'HTTP per call': [...new Set(http)].join('/'),
      });
    };

    await measure('reserved (Redis clock)', () => t.reserveGeneration(anon(), PREFLIGHT_TOKENS));
    const daily = anon();
    await t.redis.set(t.visitorKeys(daily).day(t.sim.day), '5', t.seed);
    await measure('visitor daily-limited', () => t.simReserve(daily, t.sim.noon));
    const minute = anon();
    for (let i = 0; i < 2; i++) await t.simReserve(minute, t.sim.noon + i);
    await measure('visitor minute-limited', () => t.simReserve(minute, t.sim.noon + 10));
    await t.seedGen(t.sim.day + 1, 100);
    await measure('capacity daily-limited', () => t.simReserve(anon(), t.sim.noon + DAY_MS));
    for (let i = 0; i < 8; i++) await t.simReserve(anon(), t.sim.noon + 1_000 + i);
    await measure('capacity minute-limited', () => t.simReserve(anon(), t.sim.noon + 2_000));

    console.info('[generation live] per-outcome latency and HTTP requests (not a benchmark)');
    console.table(rows);
  });
});

describe('emergency switch in the reservation script (live Upstash, Task 3.6.2)', () => {
  it('both scripts read the same control key (KEYS[9]); counting and generation counters stay separate', async () => {
    const t = await load();
    const keys = t.scriptKeys(anon());
    expect(keys).toHaveLength(12); // + KEYS[10..12], the spending ledger (Task 3.6.3)
    expect(keys[8]).toBe(t.controlKey);
    expect(keys.slice(9)).toEqual([t.sim.day - 1, t.sim.day, t.sim.day + 1].map(t.spend.day));
    expect(t.controlKey).toBe(`${scope.current}:control:chat`);
    expect(t.gen.minute).not.toBe(t.count.minute);
    expect(t.gen.day(t.sim.day)).not.toBe(t.count.day(t.sim.day));
  });

  it.each([
    ['disabled', 'switch-off'],
    ['missing', 'switch-missing'],
  ] as const)('%s: refused, no visitor or global counter written', async (state, reason) => {
    const t = await load();
    if (state === 'disabled') await t.setSwitch('disabled');
    else await t.redis.del(t.controlKey);
    const subject = user();
    expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({ outcome: 'disabled', reason });
    expect(await t.redis.exists(...t.counterKeys(subject))).toBe(0);
    expect(await t.redis.get(t.controlKey)).toBe(state === 'disabled' ? 'disabled' : null);
  });

  // [stored string, what the shared (deserializing) client's GET returns for it]
  it.each([
    ['ENABLED', 'ENABLED'],
    [' enabled', ' enabled'],
    ['1', 1], // JSON-decoded by @upstash/redis; Lua still sees the string "1"
  ] as const)(
    'the invalid value %j fails closed (invalid-switch) and writes nothing',
    async (value, decoded) => {
      const t = await load();
      await t.setSwitch(value);
      const subject = anon();
      expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'invalid-switch',
      });
      expect(await t.redis.exists(...t.counterKeys(subject))).toBe(0);
      expect(await t.rawGet(t.controlKey)).toBe(value); // the exact stored string
      expect(await t.redis.get(t.controlKey)).toBe(decoded);
    },
  );

  it('a disabled switch wins over an exhausted visitor day and an exhausted global day', async () => {
    const t = await load();
    const subject = anon();
    await t.redis.set(t.visitorKeys(subject).day(t.sim.day), 5, t.seed);
    await t.seedGen(t.sim.day, 100);
    await t.setSwitch('disabled');
    expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({ outcome: 'disabled' });
    await t.setSwitch('enabled');
    expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({
      outcome: 'visitor-limited',
      limit: 'daily',
    });
  });

  it('10 concurrent reservations while disabled: all refused; enabled again, the limits are exact', async () => {
    const t = await load();
    await t.setSwitch('disabled');
    const subjects = Array.from({ length: 10 }, (_, i) => (i % 2 ? user() : anon()));
    const refused = await t.simReserveAll(
      subjects,
      subjects.map(() => t.sim.noon),
    );
    expect(tally(refused)).toEqual({ disabled: 10 });
    expect(await t.genState(t.sim.day)).toEqual({ day: 0, minute: 0 });

    await t.setSwitch('enabled');
    const more = Array.from({ length: 12 }, () => anon());
    const decisions = await t.simReserveAll(
      more,
      more.map(() => t.sim.noon + 1),
    );
    expect(tally(decisions)).toEqual({ reserved: 10, 'capacity-limited:minute': 2 });
  });

  it('re-enabling continues from the stored counts', async () => {
    const t = await load();
    const subject = user();
    expect(await t.simReserve(subject, t.sim.noon)).toMatchObject({ dailyUsed: 1 });
    await t.setSwitch('disabled');
    expect((await t.simReserve(subject, t.sim.noon + 61_000)).outcome).toBe('disabled');
    await t.setSwitch('enabled');
    expect(await t.simReserve(subject, t.sim.noon + 122_000)).toMatchObject({ dailyUsed: 2 });
    expect(await t.genState(t.sim.day)).toMatchObject({ day: 2 });
  });
});
