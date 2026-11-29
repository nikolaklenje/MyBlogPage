/**
 * A fake Upstash REST endpoint at the `fetch` boundary, so tests run the real
 * @upstash/ratelimit and @upstash/redis code (EVALSHA, NOSCRIPT → EVAL fallback, error
 * parsing) without a network. Requests to any other URL go to the real `fetch`.
 *
 * The default behaviour emulates the single-region sliding-window script's contract
 * (`[remaining, limit]`, `-1` when limited) with a simple per-key counter — enough to test
 * our decisions. The real algorithm's atomicity and expiry are covered by the live suite.
 */
import { vi } from 'vitest';

export const FAKE_UPSTASH_URL = 'https://fake-db.upstash.io';
export const FAKE_UPSTASH_TOKEN = 'fake-token';
/** 32 bytes, base64 — the documented secret format. */
export const FAKE_HMAC_SECRET = Buffer.alloc(32, 7).toString('base64');

export type RedisCommand = (string | number)[];

type Handler = (command: RedisCommand, signal?: AbortSignal | null) => Promise<Response> | Response;

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function noScriptResponse(): Response {
  return json(400, { error: 'NOSCRIPT No matching script. Please use EVAL.' });
}

/** Resolves never, or rejects with the abort reason when the request's signal aborts. */
export function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

export function installFakeUpstash() {
  const commands: RedisCommand[] = [];
  const counts = new Map<string, number>();

  const slidingWindow: Handler = (command) => {
    // ["evalsha" | "eval", sha | script, numKeys, currentKey, previousKey, tokens, now, ...]
    const currentKey = String(command[3]);
    const tokens = Number(command[5]);
    const used = counts.get(currentKey) ?? 0;
    if (used >= tokens) return json(200, { result: [-1, tokens] });
    counts.set(currentKey, used + 1);
    return json(200, { result: [tokens - (used + 1), tokens] });
  };

  const fake = {
    commands,
    counts,
    /** Replace to script failures; receives every command sent to Upstash. */
    handler: slidingWindow,
    slidingWindow,
    /** Keys (KEYS[1]) of every rate-limit script call, in order. */
    scriptKeys: () => commands.filter((c) => /^eval/.test(String(c[0]))).map((c) => String(c[3])),
  };

  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(FAKE_UPSTASH_URL)) return realFetch(input, init);
      const command = JSON.parse(String(init?.body)) as RedisCommand;
      commands.push(command);
      return fake.handler(command, init?.signal);
    }),
  );

  vi.stubEnv('UPSTASH_REDIS_REST_URL', FAKE_UPSTASH_URL);
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', FAKE_UPSTASH_TOKEN);
  vi.stubEnv('RATE_LIMIT_IP_HMAC_SECRET', FAKE_HMAC_SECRET);

  return fake;
}

export type FakeUpstash = ReturnType<typeof installFakeUpstash>;
