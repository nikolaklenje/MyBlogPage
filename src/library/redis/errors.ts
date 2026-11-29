import { errors } from '@upstash/redis';
import { RedisConfigurationError } from '@/library/redis/client';

export type RedisErrorKind = 'configuration' | 'timeout' | 'response' | 'network' | 'unexpected';

/** Allowlisted, non-sensitive error fields that are safe to log. */
export type SafeRedisErrorLog = {
  kind: RedisErrorKind;
  name: string;
};

/**
 * - configuration: missing/invalid env vars (ours) or a URL the SDK rejected.
 * - timeout: `REDIS_COMMAND_TIMEOUT_MS` elapsed (the SDK rethrows the abort as-is).
 * - response: Upstash answered with an error, e.g. a wrong token or a rejected command.
 * - network: `fetch` itself failed (DNS, TLS, connection reset) after all retries.
 */
export function classifyRedisError(error: unknown): RedisErrorKind {
  if (error instanceof RedisConfigurationError || error instanceof errors.UrlError) {
    return 'configuration';
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  // Covers UpstashJSONParseError, which extends UpstashError.
  if (error instanceof errors.UpstashError) return 'response';
  if (error instanceof TypeError) return 'network'; // how undici reports "fetch failed"
  return 'unexpected';
}

/**
 * Builds a log entry from allowlisted fields only. Never log raw Redis errors or their
 * `message`: `UpstashError` appends the full command (`command was: [...]`), which will contain
 * rate-limit keys derived from user IDs and IP addresses; `UrlError` echoes the REST URL;
 * `UpstashJSONParseError` embeds the response body; and a fetch failure's `cause` carries the
 * hostname.
 */
export function toSafeRedisErrorLog(error: unknown): SafeRedisErrorLog {
  return {
    kind: classifyRedisError(error),
    name: error instanceof Error ? error.name : typeof error,
  };
}

export function logRedisError(scope: string, error: unknown): void {
  console.error(`[${scope}] redis command failed`, toSafeRedisErrorLog(error));
}
