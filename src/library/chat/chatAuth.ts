/**
 * Browser-side: attaches the visitor's Supabase access token to chat requests and makes one
 * bounded recovery attempt after a 401. Uses the existing browser Supabase client (session in
 * localStorage, auto-refresh). Never logs or stores tokens beyond the one in-memory reference.
 */
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from '@/library/async/deadline';

/**
 * Bound for each session operation (lookup before a send; the recovery after a 401). auth-js
 * can wait on its storage lock and on a token refresh that has no timeout of its own.
 */
export const SESSION_TIMEOUT_MS = 5_000;

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Thrown from the transport's header resolver, so NO request is sent (never as anonymous):
 * - `unavailable`: the session could not be read in time, or a refresh failed temporarily
 *   (auth-js keeps the session; trying again may work);
 * - `invalid`: the refresh was definitively rejected (auth-js has removed the session), or the
 *   stored session has no well-formed access token.
 */
export class ChatAuthSessionError extends Error {
  constructor(readonly kind: 'unavailable' | 'invalid') {
    super(kind === 'unavailable' ? 'Session check unavailable' : 'Session invalid');
    this.name = 'ChatAuthSessionError';
  }
}

export type ChatAuth = {
  /** Resolved per request by the chat transport, so login/logout/refresh apply immediately. */
  getHeaders: () => Promise<Record<string, string>>;
  /** After a 401: fire-and-forget, bounded, at most once per rejected request, never resends. */
  recoverAfterRejection: () => Promise<void>;
};

type AuthClient = Pick<SupabaseClient, 'auth'>;

export function createChatAuth(client: AuthClient): ChatAuth {
  // The token sent with the most recent request (requests are one at a time). Only set once a
  // lookup completed in time, so a late result can never become "the token we sent".
  let lastSentToken: string | undefined;

  return {
    async getHeaders() {
      lastSentToken = undefined;
      const token = await lookUpToken(client);
      lastSentToken = token;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      return headers;
    },

    async recoverAfterRejection() {
      const rejected = lastSentToken;
      lastSentToken = undefined; // at most one attempt per rejected request
      if (!rejected) return;
      const attempt = { abandoned: false };
      try {
        await withDeadline(refreshIfStillCurrent(client, rejected, attempt), SESSION_TIMEOUT_MS);
      } catch {
        // Timed out or failed: nothing to do. The user sees the 401 message either way.
      } finally {
        attempt.abandoned = true; // a late lookup must not start a refresh after we gave up
      }
    },
  };
}

/** Returns the access token, `undefined` only for a genuinely absent session, or throws. */
async function lookUpToken(client: AuthClient): Promise<string | undefined> {
  let result: Awaited<ReturnType<AuthClient['auth']['getSession']>>;
  try {
    // Refreshes an expiring token itself (and may wait on auth-js's lock), hence the bound.
    result = await withDeadline(client.auth.getSession(), SESSION_TIMEOUT_MS);
  } catch {
    throw new ChatAuthSessionError('unavailable'); // timed out or threw
  }
  if (typeof result !== 'object' || result === null || typeof result.data !== 'object') {
    throw new ChatAuthSessionError('unavailable');
  }
  const { data, error } = result;
  if (error) {
    throw new ChatAuthSessionError(isAuthRetryableFetchError(error) ? 'unavailable' : 'invalid');
  }
  // The ONLY anonymous answer: no session and no error.
  if (data.session === null) return undefined;
  const token: unknown = data.session?.access_token;
  if (typeof token !== 'string' || !JWT_SHAPE.test(token)) {
    throw new ChatAuthSessionError('invalid'); // a session object without a usable token
  }
  return token;
}

/**
 * Refreshes once, only if the rejected token is still the current one: a newer session
 * (signed in again, or refreshed in another tab) is left alone. `refreshSession()` without
 * arguments acts on whatever session is current inside auth-js's lock, so a sign-in that
 * lands in between is refreshed, not removed. auth-js removes the session only when the
 * refresh is definitively rejected. Every step checks `abandoned`, so nothing happens after
 * the deadline.
 */
async function refreshIfStillCurrent(
  client: AuthClient,
  rejected: string,
  attempt: { abandoned: boolean },
): Promise<void> {
  const { data } = await client.auth.getSession();
  if (attempt.abandoned || data.session?.access_token !== rejected) return;
  await client.auth.refreshSession();
}
