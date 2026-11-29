import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_HMAC_SECRET,
  hangUntilAborted,
  installFakeUpstash,
  json,
  noScriptResponse,
} from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import {
  BoundedBlockCache,
  getChatRateLimitPrefix,
  pseudonymizeSubject,
  toDecision,
} from '@/library/rateLimit/chatRateLimit';
import { CHAT_RATE_LIMIT_POLICY } from '@/library/rateLimit/policy';

const SUBJECT = '203.0.113.7';
const SECRET = Buffer.from(FAKE_HMAC_SECRET, 'base64');

// The limiter (and its block cache) is a module-level singleton: load a fresh copy per test.
async function loadLimiter() {
  vi.resetModules();
  return import('@/library/rateLimit/chatRateLimit');
}

/** Tracks whether a promise has settled, without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => Object.assign(state, { settled: true, value }));
  return state;
}

let fake: FakeUpstash;

beforeEach(() => {
  fake = installFakeUpstash();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('checkChatRateLimit (real SDKs, fake Upstash)', () => {
  it('allows within the limit with one HTTP call, keyed by HMAC under the env prefix', async () => {
    const { checkChatRateLimit } = await loadLimiter();

    const decision = await checkChatRateLimit(SUBJECT);

    expect(decision.outcome).toBe('allowed');
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0][0]).toBe('evalsha');
    const [key] = fake.scriptKeys();
    const window = Math.floor(Date.now() / 60_000);
    expect(key).toBe(`nicode:test:rl:chat:ip:${pseudonymizeSubject(SUBJECT, SECRET)}:${window}`);
    expect(JSON.stringify(fake.commands)).not.toContain(SUBJECT);
  });

  it('returns limited with Retry-After after 10 requests, then serves rejections from the cache', async () => {
    const { checkChatRateLimit } = await loadLimiter();

    for (let i = 0; i < CHAT_RATE_LIMIT_POLICY.requests; i++) {
      expect((await checkChatRateLimit(SUBJECT)).outcome).toBe('allowed');
    }
    const fromRedis = await checkChatRateLimit(SUBJECT);
    const callsAfterRedisRejection = fake.commands.length;
    const fromCache = await checkChatRateLimit(SUBJECT);

    expect(fromRedis).toMatchObject({ outcome: 'limited', source: 'redis' });
    expect(fromCache).toMatchObject({ outcome: 'limited', source: 'cache' });
    expect(fake.commands).toHaveLength(callsAfterRedisRejection); // 0 HTTP calls from cache
    if (fromRedis.outcome !== 'limited') return;
    expect(fromRedis.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(fromRedis.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it('allows again once the window resets (cache entry expires, Redis is consulted)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T12:00:30Z'));
    const { checkChatRateLimit } = await loadLimiter();
    fake.handler = () => json(200, { result: [-1, 10] });
    expect(await checkChatRateLimit(SUBJECT)).toMatchObject({
      outcome: 'limited',
      source: 'redis',
    });
    expect(await checkChatRateLimit(SUBJECT)).toMatchObject({ source: 'cache' });

    vi.setSystemTime(new Date('2026-11-28T12:01:00.001Z')); // past the window's reset
    fake.handler = fake.slidingWindow;
    const callsBefore = fake.commands.length;

    expect((await checkChatRateLimit(SUBJECT)).outcome).toBe('allowed');
    expect(fake.commands.length).toBe(callsBefore + 1);
  });

  it('wires the bounded block cache: the oldest blocked subject is evicted at capacity', async () => {
    const { checkChatRateLimit } = await loadLimiter();
    fake.handler = () => json(200, { result: [-1, 10] }); // every subject is over its limit
    const blocked = (i: number) => `198.51.${Math.floor(i / 256)}.${i % 256}`;

    expect(await checkChatRateLimit(SUBJECT)).toMatchObject({ source: 'redis' });
    expect(await checkChatRateLimit(SUBJECT)).toMatchObject({ source: 'cache' });
    for (let i = 0; i < CHAT_RATE_LIMIT_POLICY.maxBlockCacheEntries; i++) {
      await checkChatRateLimit(blocked(i));
    }

    // Evicted, so it is checked against Redis again (still limited — eviction is safe).
    expect(await checkChatRateLimit(SUBJECT)).toMatchObject({
      outcome: 'limited',
      source: 'redis',
    });
    // A recent entry is still cached.
    expect(await checkChatRateLimit(blocked(999))).toMatchObject({ source: 'cache' });
  });

  it('limits each subject independently', async () => {
    const { checkChatRateLimit } = await loadLimiter();
    fake.handler = (command) =>
      String(command[3]).includes(pseudonymizeSubject(SUBJECT, SECRET))
        ? json(200, { result: [-1, 10] })
        : fake.slidingWindow(command);

    expect((await checkChatRateLimit(SUBJECT)).outcome).toBe('limited');
    expect((await checkChatRateLimit('198.51.100.1')).outcome).toBe('allowed');
  });

  it('falls back from EVALSHA to EVAL on NOSCRIPT (2 HTTP calls) and still allows', async () => {
    const { checkChatRateLimit } = await loadLimiter();
    let first = true;
    fake.handler = (command) => {
      if (first) {
        first = false;
        return noScriptResponse();
      }
      return fake.slidingWindow(command);
    };

    expect((await checkChatRateLimit(SUBJECT)).outcome).toBe('allowed');
    expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
  });

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['an Upstash error response', () => json(500, { error: 'ERR internal' }), 'response'],
    ['a wrong token', () => json(401, { error: 'WRONGPASS invalid token' }), 'response'],
  ])('fails closed on %s, with exactly one HTTP call (no retry)', async (_label, respond, kind) => {
    const { checkChatRateLimit } = await loadLimiter();
    fake.handler = respond;

    const decision = await checkChatRateLimit(SUBJECT);

    expect(decision).toMatchObject({ outcome: 'unavailable', errorKind: kind });
    expect(fake.commands).toHaveLength(1);
  });

  it.each([
    ['a non-numeric result', { result: ['x', 'y'] }],
    ['an unexpected limit', { result: [5, 99] }],
    ['a null result', { result: null }],
  ])('fails closed on %s', async (_label, body) => {
    const { checkChatRateLimit } = await loadLimiter();
    fake.handler = () => json(200, body);

    expect((await checkChatRateLimit(SUBJECT)).outcome).toBe('unavailable');
  });

  describe('operation deadline (1 s)', () => {
    it('fails closed when Redis does not answer', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { checkChatRateLimit } = await loadLimiter();
      fake.handler = (_command, signal) => hangUntilAborted(signal);

      const state = track(checkChatRateLimit(SUBJECT));
      await vi.advanceTimersByTimeAsync(CHAT_RATE_LIMIT_POLICY.operationTimeoutMs - 1);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
    });

    it('covers the whole operation: EVALSHA (600 ms) + NOSCRIPT EVAL (600 ms) times out', async () => {
      // Each command alone is well under the 3 s per-command HTTP timeout; only the
      // operation-level deadline can catch this.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { checkChatRateLimit } = await loadLimiter();
      const delayed = (ms: number, response: () => Response) =>
        new Promise<Response>((resolve) => setTimeout(() => resolve(response()), ms));
      fake.handler = (command) =>
        command[0] === 'evalsha'
          ? delayed(600, noScriptResponse)
          : delayed(600, () => json(200, { result: [9, 10] }));

      const state = track(checkChatRateLimit(SUBJECT));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(fake.commands.map((c) => c[0])).toEqual(['evalsha', 'eval']);
      expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });

      // The late "allowed" answer at 1.2 s must not change anything (and must not throw).
      await vi.advanceTimersByTimeAsync(500);
      expect(state.value).toMatchObject({ outcome: 'unavailable' });
    });

    it("the SDK's own fail-open timeout (5 s → success: true) is disabled", async () => {
      // Give our deadline 10 s, so the SDK's default 5 s timer would win if it were active.
      vi.doMock('@/library/rateLimit/policy', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/library/rateLimit/policy')>();
        return {
          CHAT_RATE_LIMIT_POLICY: { ...actual.CHAT_RATE_LIMIT_POLICY, operationTimeoutMs: 10_000 },
        };
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { checkChatRateLimit } = await loadLimiter();
      fake.handler = (_command, signal) => hangUntilAborted(signal);

      const state = track(checkChatRateLimit(SUBJECT));
      await vi.advanceTimersByTimeAsync(6_000);
      expect(state.settled).toBe(false); // not resolved as "allowed" at 5 s

      await vi.advanceTimersByTimeAsync(4_000);
      expect(state.value).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
      vi.doUnmock('@/library/rateLimit/policy');
    });
  });

  describe('configuration', () => {
    it.each([
      ['missing', undefined],
      ['not base64', 'this is not base64!'],
      ['shorter than 32 bytes', Buffer.alloc(16, 1).toString('base64')],
    ])('fails closed with a configuration error when the secret is %s', async (_label, value) => {
      vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', value);
      const { checkChatRateLimit } = await loadLimiter();

      expect(await checkChatRateLimit(SUBJECT)).toMatchObject({
        outcome: 'unavailable',
        errorKind: 'configuration',
      });
      expect(fake.commands).toHaveLength(0);
    });

    it('fails closed with a configuration error when Redis is not configured', async () => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', undefined);
      const { checkChatRateLimit } = await loadLimiter();

      expect(await checkChatRateLimit(SUBJECT)).toMatchObject({ errorKind: 'configuration' });
    });
  });
});

describe('toDecision', () => {
  const W = 60_000;
  const windowEnd = 1_000 * W; // a real window boundary
  const now = windowEnd - 30_000; // halfway through that window
  type Result = Parameters<typeof toDecision>[0];
  const allowed = {
    success: true,
    limit: 10,
    remaining: 3,
    reset: windowEnd,
    pending: Promise.resolve(),
  };
  const limited = { ...allowed, success: false, remaining: 0 };
  const decide = (result: Record<string, unknown>, at = now) =>
    toDecision(result as unknown as Result, at, 0).outcome;

  it('maps valid allowed and limited results', () => {
    expect(toDecision(allowed, now, 5)).toEqual({ outcome: 'allowed', durationMs: 5 });
    expect(toDecision(limited, now, 5)).toMatchObject({
      outcome: 'limited',
      source: 'redis',
      retryAfterSeconds: 30,
    });
    expect(toDecision({ ...limited, reason: 'cacheBlock' }, now, 5)).toMatchObject({
      source: 'cache',
    });
  });

  it.each([0, 9])(
    'accepts remaining=%i on an allowed result (range [0, limit − 1])',
    (remaining) => {
      expect(decide({ ...allowed, remaining })).toBe('allowed');
    },
  );

  it('rounds the Retry-After estimate up to whole seconds and never returns 0', () => {
    expect(toDecision(limited, windowEnd - 1_200, 0)).toMatchObject({ retryAfterSeconds: 2 });
    // Window rolled over while the call was in flight: reset is just behind `now`, still valid.
    expect(toDecision(limited, windowEnd + 50, 0)).toMatchObject({ retryAfterSeconds: 1 });
    expect(decide(allowed, windowEnd + 50)).toBe('allowed');
  });

  it.each([
    // Fail-open / impossible reasons
    [
      "the SDK's fail-open timeout result",
      { ...allowed, limit: 0, remaining: 0, reset: 0, reason: 'timeout' },
    ],
    ['a timeout reason with otherwise plausible values', { ...allowed, reason: 'timeout' }],
    ['a deny-list result', { ...limited, reason: 'denyList', deniedValue: 'x' }],
    ['a cache block on an allowed result', { ...allowed, reason: 'cacheBlock' }],
    // remaining
    ['negative remaining on success', { ...allowed, remaining: -1 }],
    ['remaining equal to the limit on success', { ...allowed, remaining: 10 }],
    ['remaining above the limit', { ...allowed, remaining: 11 }],
    ['fractional remaining', { ...allowed, remaining: 2.5 }],
    ['non-zero remaining on a limited result', { ...limited, remaining: 3 }],
    ['negative remaining on a limited result', { ...limited, remaining: -1 }],
    // reset
    ['a NaN reset', { ...limited, reset: Number.NaN }],
    ['an infinite reset', { ...allowed, reset: Number.POSITIVE_INFINITY }],
    ['a fractional reset', { ...allowed, reset: windowEnd + 0.5 }],
    ['a reset that is not a window boundary', { ...limited, reset: windowEnd - 1 }],
    ['a reset two windows ahead', { ...limited, reset: windowEnd + W }],
    ['a reset more than a window in the past', { ...limited, reset: windowEnd - 2 * W }],
    ['a zero reset', { ...limited, reset: 0 }],
    // limit / success
    ['a different limit', { ...allowed, limit: 99 }],
    ['a non-boolean success', { ...allowed, success: 'yes' }],
  ])('treats %s as unavailable, never allowed', (_label, result) => {
    expect(decide(result)).toBe('unavailable');
  });

  it.each([null, undefined, 'allowed', 42])(
    'treats a non-object result (%j) as unavailable',
    (result) => {
      expect(toDecision(result as unknown as Result, now, 0).outcome).toBe('unavailable');
    },
  );
});

describe('BoundedBlockCache', () => {
  it('never exceeds its capacity', () => {
    const cache = new BoundedBlockCache(3);
    for (let i = 0; i < 50; i++) cache.set(`id-${i}`, Date.now() + 60_000);
    expect(cache.size).toBe(3);
    expect([...cache.keys()]).toEqual(['id-47', 'id-48', 'id-49']); // oldest dropped first
  });

  it('prunes expired entries before dropping live ones', () => {
    const cache = new BoundedBlockCache(3);
    cache.set('expired-1', Date.now() - 1);
    cache.set('live', Date.now() + 60_000);
    cache.set('expired-2', Date.now() - 1);

    cache.set('new', Date.now() + 60_000);

    expect([...cache.keys()].sort()).toEqual(['live', 'new']);
  });

  it('updating an existing identifier at capacity does not evict anything', () => {
    const cache = new BoundedBlockCache(2);
    cache.set('a', Date.now() + 1_000);
    cache.set('b', Date.now() + 1_000);
    cache.set('a', Date.now() + 2_000);
    expect([...cache.keys()]).toEqual(['a', 'b']);
  });
});

describe('pseudonymizeSubject / getChatRateLimitPrefix', () => {
  it('is stable, keyed by the secret, and never contains the input', () => {
    const id = pseudonymizeSubject(SUBJECT, SECRET);
    expect(pseudonymizeSubject(SUBJECT, SECRET)).toBe(id);
    expect(pseudonymizeSubject(SUBJECT, Buffer.alloc(32, 8))).not.toBe(id);
    expect(pseudonymizeSubject('203.0.113.8', SECRET)).not.toBe(id);
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/); // 256-bit base64url
    expect(id).not.toContain('203');
  });

  it('separates environments', () => {
    expect(getChatRateLimitPrefix({ NODE_ENV: 'development' })).toBe(
      'nicode:development:rl:chat:ip',
    );
    expect(
      getChatRateLimitPrefix({ VERCEL: '1', VERCEL_ENV: 'preview', NODE_ENV: 'production' }),
    ).toBe('nicode:preview:rl:chat:ip');
    expect(
      getChatRateLimitPrefix({ VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'production' }),
    ).toBe('nicode:production:rl:chat:ip');
    expect(getChatRateLimitPrefix({ NODE_ENV: 'weird:value' })).toBe('nicode:unknown:rl:chat:ip');
  });
});
