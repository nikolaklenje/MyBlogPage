import { Redis } from '@upstash/redis';

/**
 * Server-only module: the single place that knows how to reach the shared Redis store
 * (Upstash, REST over HTTPS). Import it only from `src/pages/api/*` or other server-side code.
 * In the Pages Router the `server-only` package has no effect, so secret safety relies on the
 * credentials having no `NEXT_PUBLIC_` prefix (they are never inlined into client bundles).
 */

const URL_ENV_VAR = 'UPSTASH_REDIS_REST_URL';
const TOKEN_ENV_VAR = 'UPSTASH_REDIS_REST_TOKEN';

/**
 * Budget for one command (one HTTP request). Without it a stalled request has no upper bound.
 * Callers that issue several commands per operation (e.g. the rate limiter's EVALSHA → EVAL
 * fallback) enforce their own, tighter operation deadline on top.
 */
export const REDIS_COMMAND_TIMEOUT_MS = 3_000;

/**
 * No automatic retries. Every operation we run is a counter (rate-limit scripts use INCRBY;
 * spend tracking will too), and retries are not safe for non-idempotent commands: the SDK
 * retries whenever `fetch` rejects, including when Upstash already executed the command but
 * the response was lost — the retry would count the same request twice. A failed command
 * fails the request (fail closed); the visitor retries explicitly. (The SDK never retries
 * HTTP error responses, and its default — 5 retries, ~11.7 s of backoff — was too slow anyway.)
 */
const REDIS_RETRY = false;

/** Thrown when the Redis connection settings are missing or invalid. Never carries values. */
export class RedisConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisConfigurationError';
  }
}

// One client per runtime instance (one per warm serverless instance on Vercel). The client is
// a thin wrapper around `fetch`; reusing it keeps undici's pooled keep-alive connection, so only
// the first command on an instance pays for DNS + TCP + TLS.
let client: Redis | undefined;

/**
 * Returns the shared Redis client, creating it on first use. Reads configuration lazily (at
 * call time, not import time) so a missing variable fails the calling route with a clear
 * error instead of breaking module load or the build. A failed attempt is not cached.
 */
export function getRedisClient(): Redis {
  client ??= createRedisClient();
  return client;
}

function createRedisClient(): Redis {
  const url = readRequiredEnv(URL_ENV_VAR);
  const token = readRequiredEnv(TOKEN_ENV_VAR);

  if (!isHttpsUrl(url)) {
    // Name the variable, never the value: the SDK's own UrlError would echo the URL.
    throw new RedisConfigurationError(`${URL_ENV_VAR} must be an https:// URL`);
  }

  return new Redis({
    url,
    token,
    retry: REDIS_RETRY,
    // Must be a function: the SDK then creates a fresh signal per command and throws on abort.
    // With a static AbortSignal an aborted command resolves to `null` instead of throwing, and
    // one shared timeout signal would expire for every later command.
    signal: () => AbortSignal.timeout(REDIS_COMMAND_TIMEOUT_MS),
    // On by default in v1.41: commands issued in the same tick — including ones from different
    // concurrent requests — are batched into one /pipeline call that shares a single timeout
    // and failure. Rate-limit checks must succeed or fail independently, one call each.
    enableAutoPipelining: false,
    // Telemetry only adds SDK/runtime/platform headers; nothing here needs it.
    enableTelemetry: false,
  });
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new RedisConfigurationError(`${name} is not configured`);
  }
  return value;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
