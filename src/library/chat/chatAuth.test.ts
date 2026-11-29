import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatAuthSessionError,
  SESSION_RECOVERY_TIMEOUT_MS,
  createChatAuth,
} from '@/library/chat/chatAuth';

type Session = { access_token: string } | null;
type Result = { data: { session: Session }; error: unknown };

/** A minimal auth client: `session` is what getSession() returns; refresh is scriptable. */
function fakeClient(initial: Session) {
  const state = {
    session: initial,
    getSessionError: undefined as unknown,
    getSessionThrows: false,
    refresh: async (): Promise<Result> => ({ data: { session: state.session }, error: null }),
    refreshCalls: 0,
  };
  const client = {
    auth: {
      getSession: async (): Promise<Result> => {
        if (state.getSessionThrows) throw new Error('lock acquisition timed out');
        return state.getSessionError
          ? { data: { session: null }, error: state.getSessionError }
          : { data: { session: state.session }, error: null };
      },
      refreshSession: async (): Promise<Result> => {
        state.refreshCalls += 1;
        return state.refresh();
      },
    },
  };
  return { state, auth: createChatAuth(client as unknown as Parameters<typeof createChatAuth>[0]) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('getHeaders', () => {
  it('sends no Authorization header only when there is genuinely no session', async () => {
    const { auth } = fakeClient(null);
    expect(await auth.getHeaders()).toEqual({});
  });

  it('attaches the current access token, read at request time', async () => {
    const { state, auth } = fakeClient({ access_token: 'token-1' });
    expect(await auth.getHeaders()).toEqual({ Authorization: 'Bearer token-1' });

    state.session = { access_token: 'token-2' }; // refreshed (or a different user signed in)
    expect(await auth.getHeaders()).toEqual({ Authorization: 'Bearer token-2' });

    state.session = null; // signed out
    expect(await auth.getHeaders()).toEqual({});
  });

  it('fails as "unavailable" (not anonymous) when a refresh fails temporarily', async () => {
    const { state, auth } = fakeClient({ access_token: 'expired' });
    state.getSessionError = new AuthRetryableFetchError('Failed to fetch', 0);

    await expect(auth.getHeaders()).rejects.toEqual(new ChatAuthSessionError('unavailable'));
  });

  it('fails as "expired" when the refresh is definitively rejected', async () => {
    const { state, auth } = fakeClient({ access_token: 'expired' });
    state.getSessionError = new AuthApiError(
      'Invalid Refresh Token',
      400,
      'refresh_token_not_found',
    );

    await expect(auth.getHeaders()).rejects.toMatchObject({ kind: 'expired' });
  });

  it('fails as "unavailable" when reading the session throws', async () => {
    const { state, auth } = fakeClient({ access_token: 't' });
    state.getSessionThrows = true;

    await expect(auth.getHeaders()).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('recoverAfterRejection', () => {
  it('refreshes once when the rejected token is still the current one', async () => {
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    state.refresh = async () => {
      state.session = { access_token: 'fresh' };
      return { data: { session: state.session }, error: null };
    };
    await auth.getHeaders();

    expect(await auth.recoverAfterRejection()).toBe('refreshed');
    expect(state.refreshCalls).toBe(1);
    expect(await auth.getHeaders()).toEqual({ Authorization: 'Bearer fresh' });
  });

  it('runs at most once per rejected request', async () => {
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    await auth.getHeaders();

    await auth.recoverAfterRejection();
    expect(await auth.recoverAfterRejection()).toBe('skipped');
    expect(state.refreshCalls).toBe(1);
  });

  it('never touches a newer session (signed in again since the request)', async () => {
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    await auth.getHeaders();
    state.session = { access_token: 'newer-session' };

    expect(await auth.recoverAfterRejection()).toBe('skipped');
    expect(state.refreshCalls).toBe(0);
    expect(state.session).toEqual({ access_token: 'newer-session' });
  });

  it('reports signed-out when the refresh is definitively rejected', async () => {
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    state.refresh = async () => {
      state.session = null; // what auth-js does on a non-retryable refresh failure
      return {
        data: { session: null },
        error: new AuthApiError('revoked', 400, 'session_not_found'),
      };
    };
    await auth.getHeaders();

    expect(await auth.recoverAfterRejection()).toBe('signed-out');
    expect(await auth.getHeaders()).toEqual({}); // the next send is anonymous — and the UI said so
  });

  it('reports failed (keeping the session) when the refresh fails temporarily', async () => {
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    state.refresh = async () => ({
      data: { session: null },
      error: new AuthRetryableFetchError('Failed to fetch', 0),
    });
    await auth.getHeaders();

    expect(await auth.recoverAfterRejection()).toBe('failed');
    expect(state.session).toEqual({ access_token: 'rejected' });
  });

  it('is bounded: gives up after the recovery timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { state, auth } = fakeClient({ access_token: 'rejected' });
    state.refresh = () => new Promise<Result>(() => {}); // never settles
    await auth.getHeaders();

    const recovery = auth.recoverAfterRejection();
    await vi.advanceTimersByTimeAsync(SESSION_RECOVERY_TIMEOUT_MS);

    expect(await recovery).toBe('failed');
  });

  it('skips when the rejected request carried no token', async () => {
    const { state, auth } = fakeClient(null);
    await auth.getHeaders();

    expect(await auth.recoverAfterRejection()).toBe('skipped');
    expect(state.refreshCalls).toBe(0);
  });
});
