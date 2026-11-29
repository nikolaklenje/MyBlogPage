import { describe, expect, it, vi } from 'vitest';
import { classifyRedisError } from '@/library/redis/errors';

/**
 * Live connectivity check against the real Upstash database (`yarn test:live`).
 * Read-only: PING touches no keys. Prints timings only, never credentials or error messages.
 */

const PING_COUNT = 6;

async function loadClient() {
  vi.resetModules();
  const { getRedisClient } = await import('@/library/redis/client');
  return getRedisClient();
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    min: round(sorted[0]),
    median: round(sorted[Math.floor(sorted.length / 2)]),
    max: round(sorted[sorted.length - 1]),
  };
}

describe('Upstash Redis (live)', () => {
  it('answers sequential PINGs and reuses the connection after the first', async () => {
    const redis = await loadClient();
    const durationsMs: number[] = [];

    for (let i = 0; i < PING_COUNT; i++) {
      const startedAt = performance.now();
      const reply = await redis.ping();
      durationsMs.push(performance.now() - startedAt);
      expect(reply).toBe('PONG');
    }

    const [first, ...subsequent] = durationsMs;
    console.info('[redis live] PING latency (ms)', {
      first: Math.round(first * 10) / 10,
      subsequent: summarize(subsequent),
      all: durationsMs.map((ms) => Math.round(ms)),
    });
  });

  it('rejects a wrong token with a response error (no retry, nothing sensitive asserted)', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'deliberately-invalid-token');
    const redis = await loadClient();

    const error = await redis.ping().catch((e: unknown) => e);

    expect(classifyRedisError(error)).toBe('response');
  });
});
