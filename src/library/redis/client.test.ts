import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisConfigNodejs } from '@upstash/redis';

const constructorCalls = vi.hoisted((): RedisConfigNodejs[] => []);

vi.mock('@upstash/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@upstash/redis')>();
  // Records the config instead of building a real HTTP client: no network in unit tests.
  class FakeRedis {
    constructor(config: RedisConfigNodejs) {
      constructorCalls.push(config);
    }
  }
  return { ...actual, Redis: FakeRedis };
});

const VALID_URL = 'https://example-db.upstash.io';
const VALID_TOKEN = 'test-token-value';

// The client is a module-level singleton, so each test loads a fresh copy of the module.
async function loadClientModule() {
  vi.resetModules();
  return import('@/library/redis/client');
}

describe('getRedisClient', () => {
  beforeEach(() => {
    constructorCalls.length = 0;
    vi.stubEnv('UPSTASH_REDIS_REST_URL', VALID_URL);
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', VALID_TOKEN);
  });

  it('creates the client lazily, on first use rather than at import', async () => {
    const { getRedisClient } = await loadClientModule();
    expect(constructorCalls).toHaveLength(0);

    getRedisClient();
    expect(constructorCalls).toHaveLength(1);
  });

  it('reuses one client within the same runtime instance', async () => {
    const { getRedisClient } = await loadClientModule();

    const first = getRedisClient();
    const second = getRedisClient();

    expect(second).toBe(first);
    expect(constructorCalls).toHaveLength(1);
  });

  it('passes trimmed credentials and the server-controlled client settings', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', `  ${VALID_URL}\n`);
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', ` ${VALID_TOKEN} `);
    const { getRedisClient } = await loadClientModule();

    getRedisClient();

    const config = constructorCalls[0];
    expect(config).toMatchObject({
      url: VALID_URL,
      token: VALID_TOKEN,
      enableAutoPipelining: false,
      enableTelemetry: false,
    });
    expect(config.retry).toMatchObject({ retries: 2 });
  });

  it('bounds retry backoff well below the SDK default', async () => {
    const { getRedisClient } = await loadClientModule();
    getRedisClient();

    const { retry } = constructorCalls[0];
    if (!retry || !retry.backoff || retry.retries === undefined) {
      throw new Error('expected an explicit retry config');
    }
    let totalBackoffMs = 0;
    for (let i = 0; i < retry.retries; i++) totalBackoffMs += retry.backoff(i);
    expect(totalBackoffMs).toBeLessThanOrEqual(500);
  });

  it('uses a signal factory so every command gets its own fresh timeout', async () => {
    const { getRedisClient, REDIS_COMMAND_TIMEOUT_MS } = await loadClientModule();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    getRedisClient();

    const { signal } = constructorCalls[0];
    // A static AbortSignal would make aborted commands resolve to null instead of throwing.
    expect(typeof signal).toBe('function');
    if (typeof signal !== 'function') return;

    const first = signal();
    const second = signal();
    expect(first).not.toBe(second);
    expect(first.aborted).toBe(false);
    expect(timeoutSpy).toHaveBeenCalledWith(REDIS_COMMAND_TIMEOUT_MS);
  });

  it.each([
    ['UPSTASH_REDIS_REST_URL', undefined],
    ['UPSTASH_REDIS_REST_URL', '   '],
    ['UPSTASH_REDIS_REST_TOKEN', undefined],
    ['UPSTASH_REDIS_REST_TOKEN', ''],
  ])('throws a configuration error when %s is %j', async (name, value) => {
    vi.stubEnv(name, value);
    const { getRedisClient, RedisConfigurationError } = await loadClientModule();

    expect(() => getRedisClient()).toThrow(RedisConfigurationError);
    expect(() => getRedisClient()).toThrow(`${name} is not configured`);
    expect(constructorCalls).toHaveLength(0);
  });

  it.each(['http://example-db.upstash.io', 'example-db.upstash.io', 'not a url'])(
    'rejects the non-https URL %j without echoing it',
    async (url) => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', url);
      const { getRedisClient, RedisConfigurationError } = await loadClientModule();

      let thrown: unknown;
      try {
        getRedisClient();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(RedisConfigurationError);
      expect((thrown as Error).message).toBe('UPSTASH_REDIS_REST_URL must be an https:// URL');
      expect(constructorCalls).toHaveLength(0);
    },
  );

  it('never puts credential values in configuration errors', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://secret-host.upstash.io');
    const { getRedisClient } = await loadClientModule();

    expect(() => getRedisClient()).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret-host') }),
    );
  });

  it('does not cache a failed attempt, so a later call can succeed', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', undefined);
    const { getRedisClient } = await loadClientModule();
    expect(() => getRedisClient()).toThrow();

    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', VALID_TOKEN);
    expect(() => getRedisClient()).not.toThrow();
    expect(constructorCalls).toHaveLength(1);
  });
});
