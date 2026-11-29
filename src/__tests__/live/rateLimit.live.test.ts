import { randomBytes } from 'node:crypto';
import { Ratelimit } from '@upstash/ratelimit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RateLimitDecision } from '@/library/rateLimit/chatRateLimit';

/**
 * Live checks of the rate limiter against the real Upstash database (`yarn test:live`).
 * Uses the `nicode:test:` prefix (NODE_ENV=test) and random IPv6 /64 subjects, so runs never
 * touch development counters or each other. Keys are left to expire on their own TTL.
 * Prints timings and counts only — never subjects, keys, or credentials.
 */

const LIMIT = 10;

const randomSubject = () =>
  `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::/64`;
const round = (ms: number) => Math.round(ms * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function load() {
  vi.resetModules();
  const rateLimit = await import('@/library/rateLimit/chatRateLimit');
  const { getRedisClient } = await import('@/library/redis/client');
  return { ...rateLimit, redis: getRedisClient() };
}

/**
 * Counts HTTP requests to Upstash. This is NOT the billable command count: Upstash bills the
 * Redis commands a script runs (EVALSHA + GET + GET + INCRBY [+ PEXPIRE]) — see the SDK's
 * docs/costs.mdx. Upstash's INFO counters were tried and rejected: deltas were inconsistent
 * (even negative) between consecutive reads.
 */
function countUpstashRequests() {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? '';
  const realFetch = globalThis.fetch;
  const counter = { requests: 0, commands: [] as string[] };
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    if (String(input).startsWith(url)) {
      counter.requests += 1;
      counter.commands.push(String((JSON.parse(body) as unknown[])[0]));
    }
    return realFetch(input, init);
  });
  return counter;
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
});

describe('chat rate limit (live Upstash)', () => {
  it('measures latency and HTTP requests per outcome', async () => {
    const counter = countUpstashRequests();
    const { checkChatRateLimit } = await load();
    const subject = randomSubject();
    const rows: Record<string, unknown>[] = [];

    async function phase(name: string, calls: number, expected: RateLimitDecision['outcome']) {
      const requestsBefore = counter.requests;
      const latencies: number[] = [];
      for (let i = 0; i < calls; i++) {
        const startedAt = performance.now();
        const decision = await checkChatRateLimit(subject);
        latencies.push(performance.now() - startedAt);
        expect(decision.outcome).toBe(expected);
      }
      rows.push({
        phase: name,
        calls,
        medianMs: round(median(latencies)),
        maxMs: round(Math.max(...latencies)),
        httpRequests: counter.requests - requestsBefore,
      });
    }

    await phase('1st call (new connection)', 1, 'allowed');
    await phase('allowed, warm', LIMIT - 1, 'allowed');
    await phase('rejected by Redis', 1, 'limited');
    await phase('rejected by block cache', 5, 'limited');

    console.info('[rate limit live] per-outcome cost', rows);
    console.info('[rate limit live] commands sent over HTTP', counter.commands.join(','));
  });

  it('admits exactly 10 of 15 concurrent checks within one fixed window (atomic script)', async () => {
    const { checkChatRateLimit } = await load();
    const subject = randomSubject();

    const decisions = await Promise.all(
      Array.from({ length: 15 }, () => checkChatRateLimit(subject)),
    );

    const outcomes = decisions.map((d) => d.outcome);
    expect(outcomes.filter((o) => o === 'allowed')).toHaveLength(LIMIT);
    expect(outcomes.filter((o) => o === 'limited')).toHaveLength(5);
    console.info('[rate limit live] concurrent', {
      allowed: LIMIT,
      limited: 5,
      maxMs: Math.max(...decisions.map((d) => d.durationMs)),
    });
  });

  it('sets an expiry on the counter key (2 windows + 1 s)', async () => {
    const { checkChatRateLimit, getChatRateLimitPrefix, pseudonymizeSubject, redis } = await load();
    const subject = randomSubject();
    expect((await checkChatRateLimit(subject)).outcome).toBe('allowed');

    const secret = Buffer.from(process.env.RATE_LIMIT_IP_HMAC_SECRET ?? '', 'base64');
    const window = Math.floor(Date.now() / 60_000);
    const key = `${getChatRateLimitPrefix()}:${pseudonymizeSubject(subject, secret)}:${window}`;
    const ttlMs = await redis.pttl(key);

    expect(ttlMs).toBeGreaterThan(100_000);
    expect(ttlMs).toBeLessThanOrEqual(121_000);
    console.info('[rate limit live] key TTL (ms)', ttlMs);
  });

  it('resets after the window and the keys expire (same SDK algorithm, 2 s window)', async () => {
    const { redis } = await load();
    const prefix = `nicode:test:rl:live-reset:${randomBytes(6).toString('hex')}`;
    const limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(3, '2 s'),
      prefix,
      timeout: 0,
      analytics: false,
      ephemeralCache: false, // observe Redis itself, not the in-memory cache
    });

    // Start at the beginning of a window, so the 3 tokens land in one window.
    await sleep(2_000 - (Date.now() % 2_000) + 20);
    const firstWindow = Math.floor(Date.now() / 2_000);
    for (let i = 0; i < 3; i++) expect((await limiter.limit('id')).success).toBe(true);
    expect((await limiter.limit('id')).success).toBe(false);

    // Sliding window: the previous window still weighs in during the next one, so a full
    // reset needs the window after that.
    await sleep((firstWindow + 2) * 2_000 - Date.now() + 20);
    expect((await limiter.limit('id')).success).toBe(true);

    const firstKey = `${prefix}:id:${firstWindow}`;
    const ttlMs = await redis.pttl(firstKey);
    expect(ttlMs).toBeGreaterThan(0);
    await sleep(ttlMs + 300);
    expect(await redis.exists(firstKey)).toBe(0);
  }, 20_000);
});
