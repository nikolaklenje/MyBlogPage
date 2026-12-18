/**
 * A fake Upstash REST endpoint at the `fetch` boundary, so tests run the real
 * @upstash/ratelimit and @upstash/redis code (EVALSHA, NOSCRIPT → EVAL fallback, error
 * parsing) without a network. Requests to any other URL go to the real `fetch`.
 *
 * The default handler routes each script call by its first key:
 * - IP limiter: emulates the single-region sliding-window script's contract (`[remaining,
 *   limit]`, `-1` when limited) with a simple per-key counter — enough to test our decisions.
 *   The key is the SDK's fixed-window bucket (`Math.floor(Date.now() / 60 s)`) and the
 *   previous window is ignored, so a test that counts sequential requests must not cross a
 *   minute boundary: use `pinClockToWindowMiddle()` (the real script would also admit extra
 *   requests right after a boundary, by flooring the previous window's weighted count).
 * - Quota store (KEYS[5] = `…:global:gen:min`): `quotaScript`, a deterministic TypeScript
 *   model of the reservation script's contract (see `chatQuota.ts`): argument validation, the
 *   24 h skew cutoff, the candidate-day keys, precedence (visitor daily → minute → global
 *   daily → minute; the global steps only with `enforceGlobal = '1'`), exact sliding minute
 *   logs with the blocking-entry Retry-After, both reservations together, and the reply codes. It reads its clock from `quota.nowMs` (Redis time), so tests control it.
 * - Count admission (KEYS[5] = `…:global:count:min`, `chatAdmission.ts`): `admissionScript`, the same kind of
 *   model of the pre-count script — a read-only visitor check, then the global counting limits
 *   and one reservation — sharing `quota`'s state, so it sees what the reservation model wrote.
 * Handlers run synchronously per command, so the fake is atomic like Redis. The real
 * algorithms (Lua, atomicity under real concurrency, expiry) are covered by the live suite.
 */
import { vi } from 'vitest';

/**
 * Freezes `Date` (only; real timers keep running) in the middle of the IP limiter's current
 * 60 s fixed window, so a sequence of requests can never straddle a window boundary, which
 * resets the limiter's count (Session 25: the root cause of the intermittent
 * `auth.route.test.ts` failure). Undo with `vi.useRealTimers()`.
 */
export function pinClockToWindowMiddle(windowMs = 60_000) {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Math.floor(now / windowMs) * windowMs + windowMs / 2);
}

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

const DAY_MS = 86_400_000;

/** In-memory state of the quota model (inspect or seed it in tests). */
export type FakeQuotaState = {
  /** Redis's clock for the quota model. Default: the real clock. */
  nowMs: () => number;
  /** Day counters by key. */
  days: Map<string, number>;
  /** Minute logs by key: admission times (ms) of reservation IDs. */
  minutes: Map<string, Map<string, number>>;
};

const toInt = (value: string | number | undefined): number | undefined => {
  const n = Number(value);
  return value !== '' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

export function installFakeUpstash() {
  const commands: RedisCommand[] = [];
  const counts = new Map<string, number>();
  const quota: FakeQuotaState = { nowMs: () => Date.now(), days: new Map(), minutes: new Map() };

  const slidingWindow: Handler = (command) => {
    // ["evalsha" | "eval", sha | script, numKeys, currentKey, previousKey, tokens, now, ...]
    const currentKey = String(command[3]);
    const tokens = Number(command[5]);
    const used = counts.get(currentKey) ?? 0;
    if (used >= tokens) return json(200, { result: [-1, tokens] });
    counts.set(currentKey, used + 1);
    return json(200, { result: [tokens - (used + 1), tokens] });
  };

  /** The reservation script's contract, mirrored step by step (same order of checks). */
  const quotaScript: Handler = (command) => {
    // ["evalsha" | "eval", sha | script, 8, vMin, vDay−1, vDay, vDay+1, gMin, gDay−1..+1,
    //  ...ARGV(10): perMinute, perDay, windowMs, appStart, id, timeOverride, maxSkew,
    //  gPerMinute, gPerDay, enforceGlobal]
    const keys = command.slice(3, 11).map(String);
    const argv = command.slice(11);
    const reply = (result: number[]) => json(200, { result });
    const [perMinute, perDay, windowMs, appStartMs] = argv.slice(0, 4).map(toInt);
    const reservationId = String(argv[4] ?? '');
    const maxSkewMs = toInt(argv[6]);
    const [gPerMinute, gPerDay] = argv.slice(7, 9).map(toInt);
    const enforceGlobal = String(argv[9]);
    if (
      Number(command[2]) !== 8 ||
      !perMinute ||
      !perDay ||
      !windowMs ||
      appStartMs === undefined ||
      reservationId.length < 1 ||
      reservationId.length > 64 ||
      maxSkewMs === undefined ||
      maxSkewMs > DAY_MS ||
      !gPerMinute ||
      !gPerDay ||
      (enforceGlobal !== '1' && enforceGlobal !== '0')
    ) {
      return reply([10]);
    }
    const nowMs = argv[5] === '' ? quota.nowMs() : toInt(argv[5]);
    if (nowMs === undefined) return reply([10]);

    if (Math.abs(nowMs - appStartMs) > maxSkewMs) return reply([12, nowMs]);
    const day = Math.floor(nowMs / DAY_MS);
    const offset = day - Math.floor(appStartMs / DAY_MS);
    if (offset < -1 || offset > 1) return reply([12, nowMs]);
    const windowStart = nowMs - windowMs;
    const recent = (key: string) =>
      [...(quota.minutes.get(key) ?? new Map<string, number>()).values()]
        .filter((t) => t > windowStart)
        .sort((a, b) => a - b);

    const visitorDayKey = keys[2 + offset];
    const used = quota.days.get(visitorDayKey) ?? 0;
    if (used >= perDay) return reply([3, nowMs, used]);
    // The entry whose expiry frees a slot (the oldest unless the log exceeds the limit).
    const vRecent = recent(keys[0]);
    if (vRecent.length >= perMinute) return reply([2, nowMs, vRecent[vRecent.length - perMinute]]);

    const global = enforceGlobal === '1';
    const globalDayKey = keys[6 + offset];
    const gUsed = global ? (quota.days.get(globalDayKey) ?? 0) : 0;
    if (global) {
      if (gUsed >= gPerDay) return reply([5, nowMs, gUsed]);
      const gRecent = recent(keys[4]);
      if (gRecent.length >= gPerMinute) {
        return reply([4, nowMs, gRecent[gRecent.length - gPerMinute]]);
      }
    }

    quota.days.set(visitorDayKey, used + 1);
    if (global) quota.days.set(globalDayKey, gUsed + 1);
    // Per log, as in the script: insert, then trim (and, in Redis, PEXPIRE) before the next.
    for (const key of global ? [keys[0], keys[4]] : [keys[0]]) {
      const log = quota.minutes.get(key) ?? new Map<string, number>();
      if (log.has(reservationId)) return reply([13, nowMs]);
      log.set(reservationId, nowMs);
      for (const [id, t] of log) if (t <= windowStart) log.delete(id);
      quota.minutes.set(key, log);
    }
    return reply([1, nowMs, used + 1]);
  };

  /** The pre-count admission script's contract, mirrored step by step (same order of checks). */
  const admissionScript: Handler = (command) => {
    // ["evalsha" | "eval", sha | script, 8, vMin, vDay−1, vDay, vDay+1, gMin, gDay−1..+1, ...ARGV(9)]
    const keys = command.slice(3, 11).map(String);
    const argv = command.slice(11);
    const reply = (result: number[]) => json(200, { result });
    const [vPerMinute, vPerDay, gPerMinute, gPerDay, windowMs, appStartMs] = argv
      .slice(0, 6)
      .map(toInt);
    const reservationId = String(argv[6] ?? '');
    const maxSkewMs = toInt(argv[8]);
    if (
      Number(command[2]) !== 8 ||
      !vPerMinute ||
      !vPerDay ||
      !gPerMinute ||
      !gPerDay ||
      !windowMs ||
      appStartMs === undefined ||
      reservationId.length < 1 ||
      reservationId.length > 64 ||
      maxSkewMs === undefined ||
      maxSkewMs > DAY_MS
    ) {
      return reply([10]);
    }
    const nowMs = argv[7] === '' ? quota.nowMs() : toInt(argv[7]);
    if (nowMs === undefined) return reply([10]);

    if (Math.abs(nowMs - appStartMs) > maxSkewMs) return reply([12, nowMs]);
    const day = Math.floor(nowMs / DAY_MS);
    const offset = day - Math.floor(appStartMs / DAY_MS);
    if (offset < -1 || offset > 1) return reply([12, nowMs]);
    const windowStart = nowMs - windowMs;
    const recent = (key: string) =>
      [...(quota.minutes.get(key) ?? new Map<string, number>()).values()]
        .filter((t) => t > windowStart)
        .sort((a, b) => a - b);

    const vUsed = quota.days.get(keys[2 + offset]) ?? 0;
    if (vUsed >= vPerDay) return reply([3, nowMs, vUsed]);
    const vRecent = recent(keys[0]);
    // The entry whose expiry frees a slot (the oldest unless the log exceeds the limit).
    if (vRecent.length >= vPerMinute)
      return reply([2, nowMs, vRecent[vRecent.length - vPerMinute]]);

    const globalDayKey = keys[6 + offset];
    const gUsed = quota.days.get(globalDayKey) ?? 0;
    if (gUsed >= gPerDay) return reply([5, nowMs, gUsed]);
    const gRecent = recent(keys[4]);
    if (gRecent.length >= gPerMinute)
      return reply([4, nowMs, gRecent[gRecent.length - gPerMinute]]);

    quota.days.set(globalDayKey, gUsed + 1);
    const log = quota.minutes.get(keys[4]) ?? new Map<string, number>();
    if (log.has(reservationId)) return reply([13, nowMs]);
    log.set(reservationId, nowMs);
    for (const [id, t] of log) if (t <= windowStart) log.delete(id);
    quota.minutes.set(keys[4], log);
    return reply([1, nowMs, gUsed + 1]);
  };

  const isScriptCall = (command: RedisCommand) => /^eval/.test(String(command[0]));
  // Both quota scripts declare 8 keys; they differ by what KEYS[5] is: the global counting
  // log (admission) or the global generation log (reservation).
  const isQuotaFamily = (command: RedisCommand) =>
    isScriptCall(command) && String(command[3]).includes(':quota:chat:');
  const isAdmissionCall = (command: RedisCommand) =>
    isQuotaFamily(command) && String(command[7]).includes(':quota:chat:global:count:');
  const isQuotaCall = (command: RedisCommand) =>
    isQuotaFamily(command) && String(command[7]).includes(':quota:chat:global:gen:');

  const fake = {
    commands,
    counts,
    quota,
    /** Replace to script failures; receives every command sent to Upstash. */
    handler: ((command, signal) =>
      isAdmissionCall(command)
        ? fake.admissionScript(command, signal)
        : isQuotaCall(command)
          ? fake.quotaScript(command, signal)
          : fake.slidingWindow(command, signal)) as Handler,
    /** Replace to script the IP limiter only (the default handler routes to it). */
    slidingWindow,
    /** Replace to script the quota store only (the default handler routes to it). */
    quotaScript,
    /** The unmodified quota model, for tests that wrap it (e.g. to delay its reply). */
    quotaModel: quotaScript,
    /** Replace to script the count admission only (the default handler routes to it). */
    admissionScript,
    /** The unmodified admission model, for tests that wrap it. */
    admissionModel: admissionScript,
    /** Keys (KEYS[1]) of every IP rate-limit script call, in order. */
    scriptKeys: () =>
      commands
        .filter((c) => isScriptCall(c) && !isQuotaCall(c) && !isAdmissionCall(c))
        .map((c) => String(c[3])),
    /** Quota script calls, in order: their keys and arguments. */
    quotaCalls: () =>
      commands.filter(isQuotaCall).map((c) => ({
        keys: c.slice(3, 11).map(String),
        args: c.slice(11).map(String),
      })),
    /** Count admission script calls, in order: their keys and arguments. */
    admissionCalls: () =>
      commands.filter(isAdmissionCall).map((c) => ({
        keys: c.slice(3, 11).map(String),
        args: c.slice(11).map(String),
      })),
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
