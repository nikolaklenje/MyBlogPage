/**
 * Browser-side: attaches the visitor's Supabase access token to chat requests and recovers
 * from a rejected token. Uses the existing browser Supabase client (session in localStorage,
 * auto-refresh). Never logs or stores tokens beyond the one in-memory reference below.
 */
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from '@/library/async/deadline';

/** Upper bound for the one session-recovery attempt after a 401. */
export const SESSION_RECOVERY_TIMEOUT_MS = 5_000;

/**
 * Thrown from the transport's header resolver, so no request is sent:
 * - `unavailable`: the session could not be read or refreshed for a temporary reason
 *   (network). The session is kept; the request must not silently go out as anonymous.
 * - `expired`: the refresh was rejected (the auth-js client has already removed the session).
 */
export class ChatAuthSessionError extends Error {
  constructor(readonly kind: 'unavailable' | 'expired') {
    super(kind === 'unavailable' ? 'Session check unavailable' : 'Session expired');
    this.name = 'ChatAuthSessionError';
  }
}

export type SessionRecovery = 'refreshed' | 'signed-out' | 'failed' | 'skipped';

export type ChatAuth = {
  /** Resolved per request by the chat transport, so login/logout/refresh apply immediately. */
  getHeaders: () => Promise<Record<string, string>>;
  /** Call at most once per 401. Never resends anything. */
  recoverAfterRejection: () => Promise<SessionRecovery>;
};

type AuthClient = Pick<SupabaseClient, 'auth'>;

export function createChatAuth(client: AuthClient): ChatAuth {
  // The token sent with the most recent request (requests are one at a time).
  let lastSentToken: string | undefined;

  return {
    async getHeaders() {
      lastSentToken = undefined;
      let result: Awaited<ReturnType<AuthClient['auth']['getSession']>>;
      try {
        // Refreshes an expiring token itself. `{ session: null, error: null }` is the only
        // "signed out" answer; anything with an error is a failure, not "anonymous".
        result = await client.auth.getSession();
      } catch {
        throw new ChatAuthSessionError('unavailable');
      }
      const { data, error } = result;
      if (error) {
        throw new ChatAuthSessionError(
          isAuthRetryableFetchError(error) ? 'unavailable' : 'expired',
        );
      }
      const token = data.session?.access_token;
      lastSentToken = token;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      return headers;
    },

    async recoverAfterRejection() {
      const rejected = lastSentToken;
      lastSentToken = undefined; // at most one attempt per rejected request
      if (!rejected) return 'skipped';
      try {
        return await withDeadline(recover(client, rejected), SESSION_RECOVERY_TIMEOUT_MS);
      } catch {
        return 'failed';
      }
    },
  };
}

/**
 * One refresh, only if the rejected token is still the current one. A newer session (signed in
 * again, or already refreshed in another tab) is never touched. `refreshSession()` without
 * arguments acts on whatever session is current inside auth-js's lock, so even a login that
 * lands between the check and the refresh is refreshed, not removed. auth-js removes the
 * session only when the refresh is definitively rejected (a revoked/expired refresh token).
 */
async function recover(client: AuthClient, rejected: string): Promise<SessionRecovery> {
  const { data } = await client.auth.getSession();
  if (data.session?.access_token !== rejected) return 'skipped';
  const { error } = await client.auth.refreshSession();
  if (!error) return 'refreshed';
  return isAuthRetryableFetchError(error) ? 'failed' : 'signed-out';
}
