/**
 * Shared setup for browser-side chat tests (hook + component): the real /api/chat handler on
 * a local HTTP server, a scripted mock model, and a fetch that resolves the app's relative
 * `/api/chat` URL against that server.
 */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { NextApiHandler } from 'next';
import { vi } from 'vitest';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';

export type StreamPart = Parameters<typeof simulateReadableStream>[0]['chunks'][number];

export const finishPart = (unified: 'stop' | 'length' = 'stop'): StreamPart => ({
  type: 'finish',
  finishReason: { unified, raw: unified.toUpperCase() },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: undefined },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
});

export const textReply = (text: string): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  ...text
    .split(' ')
    .map((word, i) => ({ type: 'text-delta', id: 't1', delta: (i ? ' ' : '') + word })),
  { type: 'text-end', id: 't1' },
  finishPart(),
];

export type ReplyScript = () => ReadableStream<never>;

export const fixed =
  (parts: StreamPart[], chunkDelayInMs: number | null = null): ReplyScript =>
  () =>
    simulateReadableStream({ chunks: parts, chunkDelayInMs }) as ReadableStream<never>;

/** Emits `parts`, then stalls forever (only a stop/abort/timeout can end it). */
export const stalling =
  (parts: StreamPart[]): ReplyScript =>
  () =>
    new ReadableStream<never>({
      start(controller) {
        for (const part of parts) controller.enqueue(part as never);
      },
    });

/** Model that answers successive requests with successive scripts (last one repeats). */
export function scriptedModel(replies: ReplyScript[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const next = replies[Math.min(call, replies.length - 1)]!;
      call += 1;
      return { stream: next() };
    },
  });
}

/**
 * Starts the handler and routes the app's relative fetches to it. Counts requests so tests
 * can assert on duplicate submissions.
 */
export async function startChatBackend(handler: NextApiHandler) {
  // Counts requests that actually reached the server (an aborted fetch never does).
  const received = { count: 0 };
  const server: TestApiServer = await startApiServer((req, res) => {
    received.count += 1;
    return handler(req, res);
  });
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  /** The Authorization header of each request (null when absent), in order. */
  const authorizations: (string | null)[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? server.baseUrl + input : input;
    requests.push(String(url));
    authorizations.push(new Headers(init?.headers).get('authorization'));
    return realFetch(url, init);
  });
  return {
    requests,
    authorizations,
    received,
    close: async () => {
      vi.unstubAllGlobals();
      await server.close();
    },
  };
}

export const silenceServerLogs = () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
};

// --- Browser Supabase session (replaces @/library/supabaseApi in UI tests) --------------------

type FakeSession = { access_token: string } | null;
type FakeAuthResult = { data: { session: FakeSession }; error: unknown };

/** Mutable browser-session state; reset with `resetBrowserAuth()` in beforeEach. */
export const browserAuth = {
  session: null as FakeSession,
  /** When set, getSession() fails with this error (e.g. a failed refresh). */
  getSessionError: undefined as unknown,
  /** What refreshSession() does; defaults to "refresh rejected, session removed". */
  refresh: async (): Promise<FakeAuthResult> => {
    browserAuth.session = null;
    return { data: { session: null }, error: { name: 'AuthApiError', status: 400 } };
  },
  /** When set, getSession() waits for it first (a slow lookup, e.g. a refresh in flight). */
  gate: undefined as Promise<void> | undefined,
  getSessionCalls: 0,
  refreshCalls: 0,
};

export function resetBrowserAuth() {
  browserAuth.session = null;
  browserAuth.getSessionError = undefined;
  browserAuth.refresh = async () => {
    browserAuth.session = null;
    return { data: { session: null }, error: { name: 'AuthApiError', status: 400 } };
  };
  browserAuth.gate = undefined;
  browserAuth.getSessionCalls = 0;
  browserAuth.refreshCalls = 0;
}

export const fakeBrowserSupabase = {
  auth: {
    getSession: async (): Promise<FakeAuthResult> => {
      browserAuth.getSessionCalls += 1;
      if (browserAuth.gate) await browserAuth.gate;
      if (browserAuth.getSessionError) {
        return { data: { session: null }, error: browserAuth.getSessionError };
      }
      return { data: { session: browserAuth.session }, error: null };
    },
    refreshSession: async (): Promise<FakeAuthResult> => {
      browserAuth.refreshCalls += 1;
      return browserAuth.refresh();
    },
  },
};

/**
 * Stand-in for server-side `verifyIdentity` in UI tests (the real one is covered against a
 * fake Supabase Auth server in auth.route.test.ts). Tokens are JWT-shaped `<kind>.<name>.sig`:
 * `user.<id>.sig` is valid; any other kind (e.g. `revoked`, `stale`) is rejected.
 */
export const fakeToken = (kind: string, name: string) => `${kind}.${name}.sig`;

export async function fakeVerifyIdentity(headers: { authorization?: string }) {
  const header = headers.authorization;
  if (!header) return { outcome: 'anonymous' as const };
  const [kind, name] = header.replace(/^Bearer /, '').split('.');
  if (kind === 'user') return { outcome: 'authenticated' as const, userId: name, durationMs: 1 };
  return { outcome: 'invalid' as const, reason: 'bad_jwt' as const, durationMs: 1 };
}
