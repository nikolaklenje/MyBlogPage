/**
 * A fake Supabase Auth server (GoTrue) at the `fetch` boundary, so tests run the real
 * supabase-js/auth-js code (request building, error parsing and classes) without a network.
 * Only `GET {url}/auth/v1/user` is implemented — the one call `verifyIdentity` makes.
 * Requests to any other URL go to the previously installed `fetch` (e.g. the Upstash fake).
 */
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';

export const FAKE_SUPABASE_URL = 'https://fake-project.supabase.co';
export const FAKE_SUPABASE_ANON_KEY = 'fake-anon-key';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A JWT-shaped token. Only the fake server decides whether it is "valid". */
export function makeToken(claims: Record<string, unknown> = {}): string {
  const payload = {
    sub: randomUUID(),
    aud: 'authenticated',
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
    jti: randomUUID(), // makes every token unique
    ...claims,
  };
  return `${b64({ alg: 'ES256', typ: 'JWT', kid: 'k1' })}.${b64(payload)}.${b64('sig')}`;
}

/** Re-signs nothing: swaps the payload of a token but keeps its header and signature. */
export function tamperPayload(token: string, claims: Record<string, unknown>): string {
  const [header, payload, signature] = token.split('.');
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString()) as object;
  return `${header}.${b64({ ...decoded, ...claims })}.${signature}`;
}

export function authUser(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    aud: 'authenticated',
    role: 'authenticated',
    email: `${id}@example.test`,
    is_anonymous: false,
    app_metadata: {},
    user_metadata: {},
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export function gotrueError(status: number, code: string): Response {
  return new Response(JSON.stringify({ code, message: `fake ${code} detail` }), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' },
  });
}

type Handler = (token: string, signal?: AbortSignal | null) => Promise<Response> | Response;

export function installFakeSupabaseAuth() {
  const users = new Map<string, ReturnType<typeof authUser>>();
  const calls: { token: string; apikey: string | null }[] = [];

  const byRegistry: Handler = (token) => {
    const user = users.get(token);
    return user
      ? new Response(JSON.stringify(user), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      : gotrueError(403, 'bad_jwt');
  };

  const fake = {
    calls,
    /** Registers a valid token for a new user; returns both. */
    issue(overrides: Record<string, unknown> = {}) {
      const id = randomUUID();
      const token = makeToken({ sub: id });
      users.set(token, authUser(id, overrides));
      return { id, token };
    },
    revoke(token: string) {
      users.delete(token);
    },
    handler: byRegistry,
    byRegistry,
  };

  const previousFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(`${FAKE_SUPABASE_URL}/auth/v1/user`)) return previousFetch(input, init);
      const headers = new Headers(init?.headers);
      const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
      calls.push({ token, apikey: headers.get('apikey') });
      return fake.handler(token, init?.signal);
    }),
  );

  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', FAKE_SUPABASE_URL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', FAKE_SUPABASE_ANON_KEY);
  return fake;
}

export type FakeSupabaseAuth = ReturnType<typeof installFakeSupabaseAuth>;
