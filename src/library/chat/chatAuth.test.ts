import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatAuthSessionError, SESSION_TIMEOUT_MS, createChatAuth } from '@/library/chat/chatAuth';

const TOKEN = 'aaa.bbb.ccc';
const FRESH = 'ddd.eee.fff';
const NEWER = 'ggg.hhh.iii';

type Session = { access_token?: unknown } | null | undefined;
type Result = { data: { session: Session }; error: unknown };

/** A minimal auth client whose getSession()/refreshSession() behaviour is scriptable. */
function fakeClient(initial: Session) {
  const state = {
    session: initial,
    getSession: async (): Promise<Result> => ({ data: { session: state.session }, error: null }),
    refresh: async (): Promise<Result> => ({ data: { session: state.session }, error: null }),
    getSessionCalls: 0,
    refreshCalls: 0,
  };
  const client = {
    auth: {
      getSession: () => {
        state.getSessionCalls += 1;
        return state.getSession();
      },
      refreshSession: () => {
        state.refreshCalls += 1;
        return state.refresh();
      },
    },
  };
  return { state, auth: createChatAuth(client as unknown as Parameters<typeof createChatAuth>[0]) };
}

/** A promise the test resolves by hand, to deliver a session result late. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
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
    const { state, auth } = fakeClient({ access_token: TOKEN });
    expect(await auth.getHeaders()).toEqual({ Authorization: `Bearer ${TOKEN}` });

    state.session = { access_token: FRESH }; // refreshed, or another user signed in
    expect(await auth.getHeaders()).toEqual({ Authorization: `Bearer ${FRESH}` });

    state.session = null; // signed out
    expect(await auth.getHeaders()).toEqual({});
  });

  it.each([
    ['a missing token', {}],
    ['an empty token', { access_token: '' }],
    ['a non-string token', { access_token: 42 }],
    ['a token that is not a JWT', { access_token: 'not-a-jwt' }],
    ['a token with a header-injection attempt', { access_token: `${TOKEN}\r\nX-Evil: 1` }],
  ])('rejects a malformed session (%s) instead of sending anonymously', async (_label, session) => {
    const { auth } = fakeClient(session);
    await expect(auth.getHeaders()).rejects.toEqual(new ChatAuthSessionError('invalid'));
  });

  it.each([
    ['an undefined session', { data: { session: undefined }, error: null }],
    ['a missing data object', { error: null }],
    ['a non-object result', 'oops'],
  ])('does not treat %s as "signed out"', async (_label, result) => {
    const { state, auth } = fakeClient(null);
    state.getSession = async () => result as unknown as Result;
    await expect(auth.getHeaders()).rejects.toBeInstanceOf(ChatAuthSessionError);
  });

  it('fails as "unavailable" (not anonymous) when a refresh fails temporarily', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    state.getSession = async () => ({
      data: { session: null },
      error: new AuthRetryableFetchError('Failed to fetch', 0),
    });
    await expect(auth.getHeaders()).rejects.toEqual(new ChatAuthSessionError('unavailable'));
  });

  it('fails as "invalid" when the refresh is definitively rejected', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    state.getSession = async () => ({
      data: { session: null },
      error: new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found'),
    });
    await expect(auth.getHeaders()).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('fails as "unavailable" when reading the session throws', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    state.getSession = async () => {
      throw new Error('lock acquisition timed out');
    };
    await expect(auth.getHeaders()).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('is bounded: a hanging lookup fails as "unavailable" after the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { state, auth } = fakeClient({ access_token: TOKEN });
    const late = deferred<Result>();
    state.getSession = () => late.promise;

    const headers = auth.getHeaders().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS);

    expect(await headers).toEqual(new ChatAuthSessionError('unavailable'));
  });

  it('ignores a late lookup result: it never becomes the token a later 401 refers to', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { state, auth } = fakeClient({ access_token: TOKEN });
    const late = deferred<Result>();
    state.getSession = () => late.promise;
    const headers = auth.getHeaders().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS);
    await headers;

    late.resolve({ data: { session: { access_token: TOKEN } }, error: null }); // arrives late
    await vi.advanceTimersByTimeAsync(0);
    state.getSession = async () => ({ data: { session: state.session }, error: null });
    await auth.recoverAfterRejection();

    expect(state.refreshCalls).toBe(0); // nothing was "sent", so there is nothing to recover
  });
});

describe('recoverAfterRejection', () => {
  it('refreshes once when the rejected token is still the current one', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    state.refresh = async () => {
      state.session = { access_token: FRESH };
      return { data: { session: state.session }, error: null };
    };
    await auth.getHeaders();

    await auth.recoverAfterRejection();

    expect(state.refreshCalls).toBe(1);
    expect(await auth.getHeaders()).toEqual({ Authorization: `Bearer ${FRESH}` });
  });

  it('runs at most once per rejected request', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    await auth.getHeaders();

    await auth.recoverAfterRejection();
    await auth.recoverAfterRejection();

    expect(state.refreshCalls).toBe(1);
  });

  it('never touches a newer session (signed in again since the request)', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    await auth.getHeaders();
    state.session = { access_token: NEWER };

    await auth.recoverAfterRejection();

    expect(state.refreshCalls).toBe(0);
    expect(state.session).toEqual({ access_token: NEWER });
  });

  it('does nothing when the rejected request carried no token', async () => {
    const { state, auth } = fakeClient(null);
    await auth.getHeaders();

    await auth.recoverAfterRejection();

    expect(state.refreshCalls).toBe(0);
  });

  it('never rejects, whatever the refresh does', async () => {
    const { state, auth } = fakeClient({ access_token: TOKEN });
    state.refresh = async () => {
      throw new Error('boom');
    };
    await auth.getHeaders();

    await expect(auth.recoverAfterRejection()).resolves.toBeUndefined();
  });

  it('is bounded, and a late session lookup cannot start a refresh after the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { state, auth } = fakeClient({ access_token: TOKEN });
    await auth.getHeaders();
    const late = deferred<Result>();
    state.getSession = () => late.promise; // recovery's own lookup hangs

    const recovery = auth.recoverAfterRejection();
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS);
    await recovery; // gave up on time

    late.resolve({ data: { session: { access_token: TOKEN } }, error: null }); // still current!
    await vi.advanceTimersByTimeAsync(0);

    expect(state.refreshCalls).toBe(0);
  });
});
