import { randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Live checks of identity verification against the real Supabase project (`yarn test:live`).
 * Never creates users. The authenticated tests run only if a DEDICATED test account is
 * configured in .env.local (SUPABASE_TEST_EMAIL / SUPABASE_TEST_PASSWORD) — never a personal
 * one. Prints timings and enum outcomes only: never tokens, user IDs, or emails.
 */

const url = () => process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const anonKey = () => process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const hasTestAccount = () =>
  Boolean(process.env.SUPABASE_TEST_EMAIL && process.env.SUPABASE_TEST_PASSWORD);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Well-formed, unexpired, but signed by nobody: only the Auth server can reject it. */
const forgedToken = () =>
  `${b64({ alg: 'ES256', typ: 'JWT', kid: randomUUID() })}.${b64({
    sub: randomUUID(),
    aud: 'authenticated',
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.${randomBytes(64).toString('base64url')}`;

async function loadVerifier() {
  vi.resetModules(); // fresh module → fresh client → a genuinely cold first call
  return import('@/library/auth/verifyIdentity');
}

const round = (ms: number) => Math.round(ms * 10) / 10;

beforeAll(async () => {
  const host = url()
    .replace(/^https?:\/\//, '')
    .split('/')[0];
  if (!host) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set (.env / .env.local)');
  await lookup(host).catch(() => {
    throw new Error(
      'Supabase project host does not resolve (NXDOMAIN): the project is paused/deleted, or ' +
        'NEXT_PUBLIC_SUPABASE_URL still points at an old project ref',
    );
  });
});

describe('identity verification (live Supabase)', () => {
  // Runs first: the process has no connection to the Supabase host yet, so the first call
  // really pays DNS + TCP + TLS (later tests reuse undici's pooled connection).
  it('rejects forged tokens via the Auth server and measures cold vs warm latency', async () => {
    const { verifyIdentity } = await loadVerifier();
    const timings: number[] = [];
    for (let i = 0; i < 6; i++) {
      const startedAt = performance.now();
      const result = await verifyIdentity({ authorization: `Bearer ${forgedToken()}` });
      timings.push(performance.now() - startedAt);
      expect(result.outcome).toBe('invalid');
    }
    const [cold, ...warm] = timings;
    console.info('[auth live] getUser latency, forged token (ms)', {
      cold: round(cold),
      warm: { min: round(Math.min(...warm)), max: round(Math.max(...warm)) },
      all: timings.map(Math.round),
    });
  });

  it('reports the JWT signing configuration (informational)', async () => {
    const res = await fetch(`${url()}/auth/v1/.well-known/jwks.json`, {
      headers: { apikey: anonKey() },
    });
    const body = (await res.json()) as { keys?: { kty?: string; alg?: string }[] };
    const keys = (body.keys ?? []).map((k) => `${k.kty}/${k.alg}`);
    console.info('[auth live] JWKS', {
      status: res.status,
      asymmetricKeys: keys,
      mode: keys.length > 0 ? 'asymmetric (getClaims could verify locally)' : 'legacy HS256 only',
    });
    expect(res.status).toBe(200);
  });

  describe.skipIf(!hasTestAccount())('with the dedicated test account', () => {
    it('verifies a real session, then rejects the same token after sign-out', async () => {
      const client = createClient(url(), anonKey(), {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data, error } = await client.auth.signInWithPassword({
        email: process.env.SUPABASE_TEST_EMAIL ?? '',
        password: process.env.SUPABASE_TEST_PASSWORD ?? '',
      });
      expect(error).toBeNull();
      const token = data.session?.access_token ?? '';
      const { verifyIdentity } = await loadVerifier();

      const timings: number[] = [];
      for (let i = 0; i < 6; i++) {
        const startedAt = performance.now();
        const result = await verifyIdentity({ authorization: `Bearer ${token}` });
        timings.push(performance.now() - startedAt);
        expect(result).toMatchObject({ outcome: 'authenticated', userId: data.user?.id });
      }

      await client.auth.signOut({ scope: 'local' }); // ends this session on the server
      const afterSignOut = await verifyIdentity({ authorization: `Bearer ${token}` });

      expect(afterSignOut).toMatchObject({ outcome: 'invalid' }); // getClaims would still accept it
      const [cold, ...warm] = timings;
      console.info('[auth live] getUser latency, valid token (ms)', {
        cold: round(cold),
        warm: { min: round(Math.min(...warm)), max: round(Math.max(...warm)) },
        afterSignOut:
          afterSignOut.outcome === 'invalid' ? afterSignOut.reason : afterSignOut.outcome,
      });
    });
  });
});
