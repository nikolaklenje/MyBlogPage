import { describe, expect, it, vi } from 'vitest';
import { errors } from '@upstash/redis';
import { RedisConfigurationError } from '@/library/redis/client';
import { classifyRedisError, logRedisError, toSafeRedisErrorLog } from '@/library/redis/errors';

const SENSITIVE_KEY = 'ratelimit:anon:203.0.113.7';

describe('classifyRedisError', () => {
  it.each([
    [
      'our configuration error',
      new RedisConfigurationError('X is not configured'),
      'configuration',
    ],
    ['the SDK URL error', new errors.UrlError('http://host'), 'configuration'],
    ['a timeout abort', new DOMException('signal timed out', 'TimeoutError'), 'timeout'],
    ['an Upstash error response', new errors.UpstashError('WRONGPASS'), 'response'],
    ['an unparsable response', new errors.UpstashJSONParseError('<html>'), 'response'],
    ['a fetch failure', new TypeError('fetch failed'), 'network'],
    ['anything else', new Error('boom'), 'unexpected'],
    ['a non-error throw', 'boom', 'unexpected'],
  ])('classifies %s', (_label, error, kind) => {
    expect(classifyRedisError(error)).toBe(kind);
  });
});

describe('toSafeRedisErrorLog', () => {
  it('keeps only the kind and the error name', () => {
    // Real SDK shape: the command (including keys) is appended to the message.
    const error = new errors.UpstashError(
      `ERR something, command was: [["incr","${SENSITIVE_KEY}"]]`,
    );

    const entry = toSafeRedisErrorLog(error);

    expect(entry).toEqual({ kind: 'response', name: 'UpstashError' });
    expect(JSON.stringify(entry)).not.toContain(SENSITIVE_KEY);
  });

  it('does not leak the URL from the SDK URL error or the cause of a fetch failure', () => {
    const urlEntry = toSafeRedisErrorLog(new errors.UrlError('http://secret-host.upstash.io'));
    const fetchError = new TypeError('fetch failed', {
      cause: new Error('getaddrinfo ENOTFOUND secret-host.upstash.io'),
    });
    const fetchEntry = toSafeRedisErrorLog(fetchError);

    expect(JSON.stringify([urlEntry, fetchEntry])).not.toContain('secret-host');
  });

  it('names non-error throws by type without including the value', () => {
    expect(toSafeRedisErrorLog('token=abc')).toEqual({ kind: 'unexpected', name: 'string' });
  });
});

describe('logRedisError', () => {
  it('logs the scope and the safe entry only', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    logRedisError('ratelimit', new errors.UpstashError(`command was: ["get","${SENSITIVE_KEY}"]`));

    expect(consoleError).toHaveBeenCalledWith('[ratelimit] redis command failed', {
      kind: 'response',
      name: 'UpstashError',
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(SENSITIVE_KEY);
  });
});
