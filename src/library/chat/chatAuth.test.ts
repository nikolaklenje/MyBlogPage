import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatAuthSessionError,
  SESSION_TIMEOUT_MS,
  getChatAuthHeaders,
} from '@/library/chat/chatAuth';

const TOKEN = 'aaa.bbb.ccc';
const FRESH = 'ddd.eee.fff';

/** A minimal auth client whose getSession() result is scriptable. */
function fakeClient(getSession: () => Promise<unknown>) {
  return { auth: { getSession } } as unknown as Parameters<typeof getChatAuthHeaders>[0];
}
const returning = (result: unknown) => fakeClient(async () => result);
const withSession = (session: unknown) => returning({ data: { session }, error: null });

afterEach(() => {
  vi.useRealTimers();
});

describe('getChatAuthHeaders', () => {
  it('sends no Authorization header only when there is genuinely no session', async () => {
    expect(await getChatAuthHeaders(withSession(null))).toEqual({});
  });

  it('attaches the current access token, read at request time', async () => {
    let session: unknown = { access_token: TOKEN };
    const client = fakeClient(async () => ({ data: { session }, error: null }));
    expect(await getChatAuthHeaders(client)).toEqual({ Authorization: `Bearer ${TOKEN}` });

    session = { access_token: FRESH }; // refreshed by Supabase, or another user signed in
    expect(await getChatAuthHeaders(client)).toEqual({ Authorization: `Bearer ${FRESH}` });

    session = null; // signed out
    expect(await getChatAuthHeaders(client)).toEqual({});
  });

  it.each([
    ['a missing token', {}],
    ['an empty token', { access_token: '' }],
    ['a non-string token', { access_token: 42 }],
    ['a token that is not a JWT', { access_token: 'not-a-jwt' }],
    ['a token with a header-injection attempt', { access_token: `${TOKEN}\r\nX-Evil: 1` }],
    ['a non-object session', 'session'],
    ['an undefined session', undefined],
  ])('rejects a malformed session (%s) instead of sending anonymously', async (_label, session) => {
    await expect(getChatAuthHeaders(withSession(session))).rejects.toEqual(
      new ChatAuthSessionError('invalid'),
    );
  });

  it.each([
    ['data: null', { data: null, error: null }],
    ['a missing data object', { error: null }],
    ['a null result', null],
    ['a non-object result', 'oops'],
  ])('turns a malformed lookup result (%s) into a controlled error', async (_label, result) => {
    await expect(getChatAuthHeaders(returning(result))).rejects.toEqual(
      new ChatAuthSessionError('unavailable'),
    );
  });

  it('fails as "unavailable" (not anonymous) when a refresh fails temporarily', async () => {
    const client = returning({
      data: { session: null },
      error: new AuthRetryableFetchError('Failed to fetch', 0),
    });
    await expect(getChatAuthHeaders(client)).rejects.toEqual(
      new ChatAuthSessionError('unavailable'),
    );
  });

  it('fails as "invalid" when the refresh is definitively rejected', async () => {
    const client = returning({
      data: { session: null },
      error: new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found'),
    });
    await expect(getChatAuthHeaders(client)).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('fails as "unavailable" when reading the session throws', async () => {
    const client = fakeClient(async () => {
      throw new Error('lock acquisition timed out');
    });
    await expect(getChatAuthHeaders(client)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('is bounded: a hanging lookup fails as "unavailable" after the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const client = fakeClient(() => new Promise(() => {})); // never settles

    const headers = getChatAuthHeaders(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS);

    expect(await headers).toEqual(new ChatAuthSessionError('unavailable'));
  });
});
