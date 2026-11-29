/**
 * Browser-side: attaches the visitor's Supabase access token to chat requests. Uses the
 * existing browser Supabase client (session in localStorage; Supabase refreshes tokens
 * automatically). There is deliberately no recovery after a 401: the user is asked to sign in
 * again. Never logs or stores tokens.
 */
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from '@/library/async/deadline';

/**
 * Bound for the session lookup before a send. auth-js can wait on its storage lock and on a
 * token refresh that has no timeout of its own; useChat's stop()/clear() wait for it too.
 */
export const SESSION_TIMEOUT_MS = 5_000;

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Thrown from the transport's header resolver, so NO request is sent (never as anonymous):
 * - `unavailable`: the session could not be read in time, the lookup returned something
 *   malformed, or a refresh failed temporarily (auth-js keeps the session; retrying may work);
 * - `invalid`: the refresh was definitively rejected (auth-js has removed the session), or the
 *   stored session has no well-formed access token.
 */
export class ChatAuthSessionError extends Error {
  constructor(readonly kind: 'unavailable' | 'invalid') {
    super(kind === 'unavailable' ? 'Session check unavailable' : 'Session invalid');
    this.name = 'ChatAuthSessionError';
  }
}

type AuthClient = Pick<SupabaseClient, 'auth'>;

/**
 * The chat transport's `headers` resolver: called on every send, so sign-in, sign-out and
 * token refresh apply to the very next request. `{}` only for a genuinely absent session.
 */
export async function getChatAuthHeaders(client: AuthClient): Promise<Record<string, string>> {
  const token = await lookUpToken(client);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** Returns the access token, `undefined` only for a genuinely absent session, or throws. */
async function lookUpToken(client: AuthClient): Promise<string | undefined> {
  let result: unknown;
  try {
    result = await withDeadline(client.auth.getSession(), SESSION_TIMEOUT_MS);
  } catch {
    throw new ChatAuthSessionError('unavailable'); // timed out or threw
  }
  // Shape-check before touching anything: `data: null` (typeof 'object') must not throw.
  if (!isRecord(result) || !isRecord(result.data)) throw new ChatAuthSessionError('unavailable');
  const { data, error } = result;
  if (error) {
    throw new ChatAuthSessionError(isAuthRetryableFetchError(error) ? 'unavailable' : 'invalid');
  }
  // The ONLY anonymous answer: no session and no error.
  if (data.session === null) return undefined;
  const token = isRecord(data.session) ? data.session.access_token : undefined;
  if (typeof token !== 'string' || !JWT_SHAPE.test(token)) {
    throw new ChatAuthSessionError('invalid'); // a session object without a usable token
  }
  return token;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
