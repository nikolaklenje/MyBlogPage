import { createHmac } from 'node:crypto';
import { isTrustedVercelDeployment } from '@/library/rateLimit/clientIp';

/**
 * Server-only: what the rate limiter and the quota store share — the HMAC secret, the
 * pseudonyms derived from it, and the environment segment of every Redis key.
 */

/** Base64 (standard alphabet) of at least 32 random bytes, e.g. `openssl rand -base64 32`. */
export const RATE_LIMIT_SECRET_ENV_VAR = 'RATE_LIMIT_IP_HMAC_SECRET';
const MIN_SECRET_BYTES = 32;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RateLimitConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitConfigurationError';
  }
}

/** Read per call (cheap), so a missing or invalid secret fails the request, never module load. */
export function readPseudonymSecret(): Buffer {
  const value = process.env[RATE_LIMIT_SECRET_ENV_VAR]?.trim();
  if (!value)
    throw new RateLimitConfigurationError(`${RATE_LIMIT_SECRET_ENV_VAR} is not configured`);
  const bytes = BASE64_PATTERN.test(value) ? Buffer.from(value, 'base64') : Buffer.alloc(0);
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new RateLimitConfigurationError(
      `${RATE_LIMIT_SECRET_ENV_VAR} must be base64 of at least ${MIN_SECRET_BYTES} bytes`,
    );
  }
  return bytes;
}

/**
 * HMAC-SHA256 pseudonym of the canonical IP subject. A plain hash of an IPv4 address is
 * reversible by brute force (2^32 candidates); a keyed HMAC is not without the secret.
 * The IP limiter and the anonymous quota tier use this same value.
 */
export function pseudonymizeSubject(subject: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(subject).digest('base64url');
}

/**
 * HMAC-SHA256 pseudonym of a Supabase user ID, so Redis holds no direct identifiers. The
 * `user:` input prefix separates it from IP subjects (which never contain `user:`), so a user
 * ID can never produce the same pseudonym as an IP. Lowercased: UUIDs are case-insensitive.
 * Returns undefined for anything that is not a UUID.
 */
export function pseudonymizeUserId(userId: string, secret: Buffer): string | undefined {
  if (!UUID_PATTERN.test(userId)) return undefined;
  return createHmac('sha256', secret).update(`user:${userId.toLowerCase()}`).digest('base64url');
}

/**
 * The environment segment of every key: `{project}:{environment}`, so environments sharing
 * one database never share counters. Trusted `VERCEL_ENV` on a real deployment, else
 * `NODE_ENV`; anything that is not `[a-z]+` becomes `unknown`.
 */
export function getKeyNamespace(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const environment = isTrustedVercelDeployment(env) ? env.VERCEL_ENV : env.NODE_ENV;
  const safe = environment && /^[a-z]+$/.test(environment) ? environment : 'unknown';
  return `nicode:${safe}`;
}
