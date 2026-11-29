import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAKE_SUPABASE_ANON_KEY,
  gotrueError,
  installFakeSupabaseAuth,
  makeToken,
  tamperPayload,
} from '@/__tests__/helpers/fakeSupabaseAuth';
import type { FakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import type { IdentityResult } from '@/library/auth/verifyIdentity';

// The Supabase client is a module-level singleton: load a fresh copy per test.
async function load() {
  vi.resetModules();
  return import('@/library/auth/verifyIdentity');
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let fake: FakeSupabaseAuth;

beforeEach(() => {
  fake = installFakeSupabaseAuth();
});

describe('verifyIdentity (real supabase-js, fake Auth server)', () => {
  it('treats a request without Authorization as anonymous, with no Auth call', async () => {
    const { verifyIdentity } = await load();

    expect(await verifyIdentity({})).toEqual({ outcome: 'anonymous' });
    expect(fake.calls).toHaveLength(0);
  });

  it('returns the user ID from the Auth server for a valid token, using only the anon key', async () => {
    const { verifyIdentity } = await load();
    const { id, token } = fake.issue();

    const result = await verifyIdentity(bearer(token));

    expect(result).toMatchObject({ outcome: 'authenticated', userId: id });
    expect(fake.calls).toEqual([{ token, apikey: FAKE_SUPABASE_ANON_KEY }]);
  });

  it.each([
    ['an empty header', ''],
    ['another scheme', 'Basic dXNlcjpwYXNz'],
    ['Bearer without a token', 'Bearer '],
    ['a non-JWT token', 'Bearer not-a-jwt'],
    ['two tokens', `Bearer ${makeToken()} ${makeToken()}`],
    ['an oversized token', `Bearer ${'a'.repeat(9_000)}.b.c`],
  ])('rejects %s locally (401) without calling Auth', async (_label, authorization) => {
    const { verifyIdentity } = await load();

    expect(await verifyIdentity({ authorization })).toMatchObject({
      outcome: 'invalid',
      reason: 'malformed-header',
    });
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['without exp', makeToken({ exp: undefined })],
    ['with a non-JSON payload', `${makeToken().split('.')[0]}.bm90LWpzb24.c2ln`],
  ])('rejects a token %s locally', async (_label, token) => {
    const { verifyIdentity } = await load();

    expect(await verifyIdentity(bearer(token))).toMatchObject({ reason: 'malformed-token' });
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects an expired token locally (401) without calling Auth', async () => {
    const { verifyIdentity } = await load();
    const expired = makeToken({ exp: Math.floor(Date.now() / 1000) - 1 });

    expect(await verifyIdentity(bearer(expired))).toMatchObject({
      outcome: 'invalid',
      reason: 'expired',
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects a forged identity: a valid token whose payload was edited to another user', async () => {
    const { verifyIdentity } = await load();
    const victim = fake.issue();
    const attacker = fake.issue();
    const forged = tamperPayload(attacker.token, { sub: victim.id });

    expect(await verifyIdentity(bearer(forged))).toMatchObject({
      outcome: 'invalid',
      reason: 'bad_jwt',
    });
  });

  it('rejects a token after logout (session revoked on the Auth server)', async () => {
    const { verifyIdentity } = await load();
    const { token } = fake.issue();
    expect((await verifyIdentity(bearer(token))).outcome).toBe('authenticated');

    fake.handler = () => gotrueError(403, 'session_not_found');

    expect(await verifyIdentity(bearer(token))).toMatchObject({
      outcome: 'invalid',
      reason: 'session_not_found',
    });
  });

  it.each([
    ['a non-UUID id', { id: 'not-a-uuid' }],
    ['a wrong audience', { aud: 'anon' }],
  ])('rejects an Auth response with %s', async (_label, overrides) => {
    const { verifyIdentity } = await load();
    const { token } = fake.issue(overrides);

    expect(await verifyIdentity(bearer(token))).toMatchObject({ reason: 'invalid-user' });
  });

  it('rejects a banned user and treats a Supabase anonymous sign-in as anonymous', async () => {
    const { verifyIdentity } = await load();
    const banned = fake.issue({ banned_until: '2999-01-01T00:00:00Z' });
    const anonymousSignIn = fake.issue({ is_anonymous: true });

    expect(await verifyIdentity(bearer(banned.token))).toMatchObject({ reason: 'user_banned' });
    expect(await verifyIdentity(bearer(anonymousSignIn.token))).toEqual({ outcome: 'anonymous' });
  });

  it('logs only allowlisted Auth error codes', async () => {
    const { verifyIdentity } = await load();
    fake.handler = () => gotrueError(401, 'some_new_code_with_detail');

    expect(await verifyIdentity(bearer(makeToken()))).toMatchObject({
      outcome: 'invalid',
      reason: 'other',
    });
  });

  it.each<[string, () => Promise<Response> | Response, string]>([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['a 500', () => gotrueError(500, 'unexpected_failure'), 'server'],
    ['a 503', () => new Response('unavailable', { status: 503 }), 'server'],
    ['Auth rate limiting (429)', () => gotrueError(429, 'over_request_rate_limit'), 'rate-limited'],
  ])(
    'returns unavailable (503, not anonymous) on %s, with one call (no retry)',
    async (_label, respond, kind) => {
      const { verifyIdentity } = await load();
      fake.handler = respond;

      expect(await verifyIdentity(bearer(makeToken()))).toMatchObject({
        outcome: 'unavailable',
        errorKind: kind,
      });
      expect(fake.calls).toHaveLength(1);
    },
  );

  it('returns unavailable (configuration) when Supabase env vars are missing', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', undefined);
    const { verifyIdentity } = await load();

    expect(await verifyIdentity(bearer(makeToken()))).toMatchObject({ errorKind: 'configuration' });
  });

  it('times out at 1500 ms and also cancels the HTTP request', async () => {
    const { verifyIdentity, AUTH_VERIFY_TIMEOUT_MS } = await load();
    let requestSignal: AbortSignal | null | undefined;
    fake.handler = (_token, signal) => {
      requestSignal = signal;
      return new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason)),
      );
    };
    const startedAt = performance.now();

    const result = await verifyIdentity(bearer(makeToken()));
    const elapsedMs = performance.now() - startedAt;

    expect(result).toMatchObject({ outcome: 'unavailable', errorKind: 'timeout' });
    expect(elapsedMs).toBeGreaterThanOrEqual(AUTH_VERIFY_TIMEOUT_MS - 5);
    expect(elapsedMs).toBeLessThan(AUTH_VERIFY_TIMEOUT_MS + 90); // deadline wins over fetch abort
    await vi.waitFor(() => expect(requestSignal?.aborted).toBe(true), { timeout: 500 });
    expect(fake.calls).toHaveLength(1);
  });

  it('never mixes identities across concurrent requests on the shared client', async () => {
    const { verifyIdentity } = await load();
    const users = Array.from({ length: 30 }, () => fake.issue());
    // Answer in a scrambled order, so responses interleave with later requests.
    fake.handler = async (token, signal) => {
      await sleep(Math.floor(Math.random() * 40));
      return fake.byRegistry(token, signal);
    };

    const results = await Promise.all(users.map((u) => verifyIdentity(bearer(u.token))));

    results.forEach((result: IdentityResult, i) => {
      expect(result).toMatchObject({ outcome: 'authenticated', userId: users[i].id });
    });
  });
});
