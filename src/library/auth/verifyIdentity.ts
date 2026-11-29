import { createClient, isAuthApiError, isAuthError } from '@supabase/supabase-js';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { IncomingHttpHeaders } from 'node:http';
import { withDeadline } from '@/library/async/deadline';

/**
 * Server-only: verifies the visitor's Supabase access token (Authorization: Bearer) and
 * resolves who they are. The identity comes ONLY from the Supabase Auth server's answer —
 * never from the request body or from unverified JWT claims.
 *
 * Why `getUser(jwt)` and not `getClaims(jwt)` (verified in auth-js 2.95.3):
 * - getUser asks the Auth server, so a signed-out/revoked session is rejected immediately;
 *   getClaims verifies locally (asymmetric keys only) and accepts such a token until `exp`.
 * - getClaims checks only signature + exp (not iss/aud/role) and falls back to getUser anyway
 *   for HS256 projects; it also throws plain Errors for expired/malformed tokens, which can't
 *   be told apart from bugs. Cost of getUser: one round trip per authenticated request.
 *
 * Uses the public anon key only (no service-role key): getUser(jwt) needs nothing more.
 */

export const AUTH_VERIFY_TIMEOUT_MS = 1_500;
/** Supabase access tokens are ~1–2 KB; anything far larger is not one of ours. */
const MAX_TOKEN_LENGTH = 8_192;
const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Supabase Auth error codes we may log. Anything else is logged as `other`: codes are
 * server-controlled strings, and logs must only ever contain values we chose.
 */
const LOGGABLE_AUTH_CODES = [
  'bad_jwt',
  'no_authorization',
  'session_not_found',
  'session_expired',
  'user_not_found',
  'user_banned',
  'over_request_rate_limit',
] as const;

export type AuthRejectReason =
  | 'malformed-header'
  | 'malformed-token'
  | 'expired'
  | 'invalid-user'
  | (typeof LOGGABLE_AUTH_CODES)[number]
  | 'other';

export type AuthUnavailableKind =
  | 'timeout'
  | 'network'
  | 'server'
  | 'rate-limited'
  | 'configuration'
  | 'unexpected';

export type IdentityResult =
  | { outcome: 'anonymous' }
  | { outcome: 'authenticated'; userId: string; durationMs: number }
  | { outcome: 'invalid'; reason: AuthRejectReason; durationMs: number }
  | { outcome: 'unavailable'; errorKind: AuthUnavailableKind; durationMs: number };

class AuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

// One stateless client per runtime instance. It never holds a session (persistSession off),
// and every getUser call carries its own token, so concurrent requests cannot share identity.
let client: SupabaseClient | undefined;

function getAuthClient(): SupabaseClient {
  if (client) return client;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) {
    throw new AuthConfigurationError('NEXT_PUBLIC_SUPABASE_URL / _ANON_KEY are not configured');
  }
  client = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      // Actually cancels the HTTP request. Slightly longer than the overall deadline so the
      // deadline (which is labelled as a timeout) always fires first.
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(AUTH_VERIFY_TIMEOUT_MS + 100) }),
    },
  });
  return client;
}

/** Resolves the request's identity. Never throws. */
export async function verifyIdentity(headers: IncomingHttpHeaders): Promise<IdentityResult> {
  const header = headers.authorization;
  if (header === undefined) return { outcome: 'anonymous' };

  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const invalid = (reason: AuthRejectReason): IdentityResult => ({
    outcome: 'invalid',
    reason,
    durationMs: elapsed(),
  });

  // Local checks first: they reject garbage without a network call. Reading `exp` unverified
  // is safe here because it can only cause a rejection, never grant access.
  const token =
    header.length <= MAX_TOKEN_LENGTH + 7 ? BEARER_PATTERN.exec(header)?.[1] : undefined;
  if (!token) return invalid('malformed-header');
  const exp = readUnverifiedExp(token);
  if (exp === undefined) return invalid('malformed-token');
  if (exp * 1000 <= Date.now()) return invalid('expired');

  try {
    // auth-js issues exactly one fetch for getUser(jwt) (no retries in 2.95.3); the deadline
    // bounds the whole call even if a future version adds retries.
    const { data, error } = await withDeadline(
      getAuthClient().auth.getUser(token),
      AUTH_VERIFY_TIMEOUT_MS,
      'Identity verification timed out',
    );
    if (error) return classifyAuthError(error, elapsed());
    return toIdentity(data.user, elapsed());
  } catch (error) {
    const errorKind: AuthUnavailableKind =
      error instanceof AuthConfigurationError
        ? 'configuration'
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'unexpected';
    return { outcome: 'unavailable', errorKind, durationMs: elapsed() };
  }
}

function readUnverifiedExp(token: string): number | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    if (typeof payload !== 'object' || payload === null || !('exp' in payload)) return undefined;
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp
      : undefined;
  } catch {
    return undefined;
  }
}

function toIdentity(user: User | null, durationMs: number): IdentityResult {
  if (!user || !UUID_PATTERN.test(user.id) || user.aud !== 'authenticated') {
    return { outcome: 'invalid', reason: 'invalid-user', durationMs };
  }
  if (user.banned_until && Date.parse(user.banned_until) > Date.now()) {
    return { outcome: 'invalid', reason: 'user_banned', durationMs };
  }
  // Supabase anonymous sign-ins are real tokens but unverified people: same tier as no token.
  if (user.is_anonymous) return { outcome: 'anonymous' };
  return { outcome: 'authenticated', userId: user.id, durationMs };
}

function classifyAuthError(error: unknown, durationMs: number): IdentityResult {
  const unavailable = (errorKind: AuthUnavailableKind): IdentityResult => ({
    outcome: 'unavailable',
    errorKind,
    durationMs,
  });
  if (!isAuthError(error)) return unavailable('unexpected');

  // session_not_found is surfaced by auth-js as AuthSessionMissingError (not an API error).
  if (error.name === 'AuthSessionMissingError') {
    return { outcome: 'invalid', reason: 'session_not_found', durationMs };
  }
  if (error.name === 'AuthRetryableFetchError') {
    return unavailable(error.status === 0 ? 'network' : 'server'); // 0 = fetch failed; else 5xx
  }
  if (isAuthApiError(error)) {
    if (error.status === 429) return unavailable('rate-limited');
    if (error.status >= 500) return unavailable('server');
    if (error.status >= 400) {
      return { outcome: 'invalid', reason: toLoggableReason(error.code), durationMs };
    }
  }
  return unavailable('unexpected'); // e.g. AuthUnknownError (unparsable response)
}

function toLoggableReason(code: string | undefined): AuthRejectReason {
  return (LOGGABLE_AUTH_CODES as readonly string[]).includes(code ?? '')
    ? (code as AuthRejectReason)
    : 'other';
}
