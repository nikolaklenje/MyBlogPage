import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errors } from '@upstash/redis';
import { classifyRedisError } from '@/library/redis/errors';

/**
 * Contract tests: the real @upstash/redis client with `fetch` stubbed (no network). They pin
 * down SDK behaviour our configuration relies on, so an SDK upgrade that changes it fails here.
 */

const URL = 'https://example-db.upstash.io';
const TOKEN = 'test-token-value';

async function loadClient() {
  vi.resetModules();
  const { getRedisClient } = await import('@/library/redis/client');
  return getRedisClient();
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Redis client against the real SDK (fetch stubbed)', () => {
  beforeEach(() => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', URL);
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', TOKEN);
  });

  it('sends PING to the REST URL with a bearer token and no telemetry headers', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { result: 'PONG' }));
    vi.stubGlobal('fetch', fetchMock);
    const redis = await loadClient();

    await expect(redis.ping()).resolves.toBe('PONG');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(url).toBe(URL);
    expect(JSON.parse(init.body as string)).toEqual(['ping']);
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(Object.keys(headers).some((h) => h.startsWith('Upstash-Telemetry'))).toBe(false);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not retry a network failure (counters are not idempotent) and throws a network error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const redis = await loadClient();

    const error = await redis.ping().catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1); // retry: false
    expect(classifyRedisError(error)).toBe('network');
  });

  it('does not retry an error response and surfaces it as UpstashError', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'WRONGPASS invalid token' }));
    vi.stubGlobal('fetch', fetchMock);
    const redis = await loadClient();

    const error = await redis.ping().catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(errors.UpstashError);
    expect(classifyRedisError(error)).toBe('response');
    // Why messages are never logged: the SDK appends the full command.
    expect((error as Error).message).toContain('command was:');
  });

  it('throws (rather than resolving to null) when the command times out', async () => {
    // Simulate the timeout having elapsed: the factory hands out an already-aborted signal.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
      AbortSignal.abort(new DOMException('signal timed out', 'TimeoutError')),
    );
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      throw init.signal?.reason;
    });
    vi.stubGlobal('fetch', fetchMock);
    const redis = await loadClient();

    const error = await redis.ping().catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1); // an abort is never retried
    expect(classifyRedisError(error)).toBe('timeout');
  });
});
