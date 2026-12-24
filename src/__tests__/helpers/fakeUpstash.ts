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
 *   emergency switch (KEYS[9]), the 24 h skew cutoff, the candidate-day keys, precedence
 *   (visitor daily → minute → accounting consistency → global daily → spending budget → global
 *   minute), the spending ledger (KEYS[10..12], `quota.spend`) with the same presence,
 *   canonical-integer and plausibility checks, exact sliding minute logs with the
 *   blocking-entry Retry-After, every reservation together, and the reply codes. It reads its
 *   clock from `quota.nowMs` (Redis time), so tests control it.
 * - Count admission (KEYS[5] = `…:global:count:min`, `chatAdmission.ts`): `admissionScript`, the same kind of
 *   model of the pre-count script — the switch, a read-only visitor check, then the global
 *   counting limits and one reservation — sharing `quota`'s state, so it sees what the
 *   reservation model wrote.
 * Script calls are split into KEYS and ARGV by their declared key count (`parseScriptCall`),
 * never by fixed positions. Each quota model requires its exact layout — admission 9 keys,
 * reservation 12; KEYS[9] the control key of the same namespace as the quota keys; for the
 * reservation, KEYS[10..12] that namespace's spending-ledger day keys for the same three days as
 * KEYS[6..8] — and answers anything else with an Upstash-style error, so a layout bug fails the
 * test loudly instead of being modelled.
 *
 * Spending ledger: absent by default (a fresh day). A test that seeds a global generation day
 * counter must seed a consistent ledger with it (`seedGenerationAccounting`), exactly as the
 * real script requires; seeding only one of them is the inconsistent state the script refuses.
 *
 * Emergency switch: `quota.control` holds the control keys. It starts EMPTY — a missing switch,
 * exactly like a fresh environment — so every test that expects a request to get past either
 * quota script must enable it explicitly, for the namespace the code under test really uses:
 * `fake.setChatSwitch(getKeyNamespace(), 'enabled')`, called after the test's environment stubs
 * (several suites simulate a Vercel preview, whose namespace is `nicode:preview`). The models
 * only read it, like the scripts.
 *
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
  /**
   * Emergency switches by control key (`{namespace}:control:chat`). Absent = missing switch.
   * `WRONG_TYPE` models a key of another Redis type: the script's GET raises WRONGTYPE.
   */
  control: Map<string, string | typeof WRONG_TYPE>;
  /**
   * Spending ledgers by key (`{ns}:quota:chat:global:spend:day:YYYY-MM-DD`), raw strings as Redis
   * stores them (`<spentNanoUsd>:<accountedGenerations>`). Absent = no ledger. `WRONG_TYPE` =
   * a key of another type (the script's GET raises WRONGTYPE).
   */
  spend: Map<string, string | typeof WRONG_TYPE>;
};

/** A control key holding a non-string Redis type (e.g. a hash): GET raises WRONGTYPE. */
export const WRONG_TYPE = Symbol('wrong-type');

/**
 * Declared key count of the count admission script (KEYS[9] the emergency switch; Task 3.6.3b:
 * KEYS[10..12] the generation day counters, KEYS[13..15] the spending ledger, read only).
 */
export const ADMISSION_SCRIPT_KEY_COUNT = 15;
/** Declared key count of the reservation script (KEYS[9] switch, KEYS[10..12] spending ledger). */
export const RESERVATION_SCRIPT_KEY_COUNT = 12;

/** The spending-ledger key paired with a global generation day key (same namespace and day). */
export const spendKeyFor = (generationDayKey: string) =>
  generationDayKey.replace(':quota:chat:global:gen:day:', ':quota:chat:global:spend:day:');

/** A stored integer in canonical form (what the script's `canonical()` accepts). */
const canonicalInt = (text: string | undefined): number | undefined => {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) && String(n) === text ? n : undefined;
};

const MAX_COST_NANO_USD = 10_000_000_000_000;

/**
 * Splits an EVAL/EVALSHA command — `[name, sha | script, numKeys, ...KEYS, ...ARGV]` — by its
 * declared key count. Undefined when the count is not a safe integer or exceeds the command.
 */
export function parseScriptCall(
  command: RedisCommand,
): { keys: string[]; argv: (string | number)[] } | undefined {
  const numKeys = Number(command[2]);
  if (!Number.isSafeInteger(numKeys) || numKeys < 0 || 3 + numKeys > command.length) {
    return undefined;
  }
  return {
    keys: command.slice(3, 3 + numKeys).map(String),
    argv: command.slice(3 + numKeys),
  };
}

const toInt = (value: string | number | undefined): number | undefined => {
  const n = Number(value);
  return value !== '' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

export function installFakeUpstash() {
  const commands: RedisCommand[] = [];
  const counts = new Map<string, number>();
  const quota: FakeQuotaState = {
    nowMs: () => Date.now(),
    days: new Map(),
    minutes: new Map(),
    control: new Map(),
    spend: new Map(),
  };

  const layoutError = () => json(400, { error: 'ERR fake: unexpected quota script key layout' });

  /**
   * The exact key layout of one quota script, and the positions of its generation day keys and
   * spending-ledger keys (the same namespace, the same three days):
   * - reservation (12 keys): KEYS[5] `…:global:gen:min`, KEYS[6..8] generation days, KEYS[9]
   *   control, KEYS[10..12] ledger;
   * - admission (15 keys): KEYS[5] `…:global:count:min`, KEYS[6..8] counting days, KEYS[9]
   *   control, KEYS[10..12] generation days for the SAME days as KEYS[6..8], KEYS[13..15] ledger.
   * Returns the parsed call and those positions, or the response to send.
   */
  const parseQuotaCall = (command: RedisCommand, keyCount: number) => {
    const call = parseScriptCall(command);
    if (!call || call.keys.length !== keyCount) return { response: layoutError() };
    const namespace = call.keys[4].split(':quota:chat:')[0];
    if (!namespace || call.keys[8] !== `${namespace}:control:chat`) {
      return { response: layoutError() };
    }
    const admission = keyCount === ADMISSION_SCRIPT_KEY_COUNT;
    const genAt = admission ? 9 : 5;
    const spendAt = admission ? 12 : 9;
    const genDayPrefix = `${namespace}:quota:chat:global:gen:day:`;
    const countDayPrefix = `${namespace}:quota:chat:global:count:day:`;
    for (let i = 0; i < 3; i++) {
      const genDay = call.keys[genAt + i];
      if (!genDay.startsWith(genDayPrefix)) return { response: layoutError() };
      if (call.keys[spendAt + i] !== spendKeyFor(genDay)) return { response: layoutError() };
      if (admission) {
        // The counting and generation day keys must name the same UTC day, in order.
        const countDay = call.keys[5 + i];
        if (!countDay.startsWith(countDayPrefix)) return { response: layoutError() };
        if (countDay.slice(countDayPrefix.length) !== genDay.slice(genDayPrefix.length)) {
          return { response: layoutError() };
        }
      }
    }
    return { call, genAt, spendAt };
  };

  /**
   * Both scripts' shared accounting validation (`GENERATION_ACCOUNTING_LUA`), mirrored once:
   * presence first, then the two keys checked together. Read only. Returns the reply to send,
   * or today's generation count and spending.
   */
  const checkAccounting = (
    generationDayKey: string,
    spendKey: string,
    minCost: number,
    maxCost: number,
    nowMs: number,
  ): { response: Response } | { gUsed: number; spent: number } => {
    const reply = (result: number[]) => ({ response: json(200, { result }) });
    const ledger = quota.spend.get(spendKey);
    const counter = quota.days.get(generationDayKey);
    // A ledger of another type raises WRONGTYPE at its GET (counters are numbers here; a
    // wrong-type generation counter is covered by the live suites).
    if (ledger === WRONG_TYPE) return { response: wrongType() };
    if (counter === undefined && ledger === undefined) return { gUsed: 0, spent: 0 };
    if (counter === undefined || ledger === undefined) return reply([15, nowMs]);
    const gUsed = canonicalInt(String(counter));
    if (gUsed === undefined) return reply([11, nowMs]);
    const match = /^(\d+):(\d+)$/.exec(ledger);
    const spent = canonicalInt(match?.[1]);
    const accounted = canonicalInt(match?.[2]);
    if (
      gUsed < 1 ||
      spent === undefined ||
      accounted === undefined ||
      accounted !== gUsed ||
      spent > MAX_COST_NANO_USD ||
      accounted * minCost > spent ||
      spent > accounted * maxCost
    ) {
      return reply([15, nowMs]);
    }
    return { gUsed, spent };
  };

  const wrongType = () =>
    json(400, { error: 'WRONGTYPE Operation against a key holding the wrong kind of value' });

  /** The scripts' switch check: undefined = 'enabled' (continue); otherwise the reply. */
  const switchReply = (controlKey: string): Response | undefined => {
    const value = quota.control.get(controlKey);
    if (value === undefined) return json(200, { result: [8] });
    if (value === WRONG_TYPE) return wrongType();
    if (value === 'disabled') return json(200, { result: [7] });
    if (value !== 'enabled') return json(200, { result: [14] });
    return undefined;
  };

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
    // ["evalsha" | "eval", sha | script, 12, vMin, vDay−1, vDay, vDay+1, gMin, gDay−1..+1,
    //  control, spendDay−1..+1, ...ARGV(13): perMinute, perDay, windowMs, appStart, id,
    //  timeOverride, maxSkew, gPerMinute, gPerDay, cost, budget, minCost, maxCost]
    const parsed = parseQuotaCall(command, RESERVATION_SCRIPT_KEY_COUNT);
    if (parsed.response) return parsed.response;
    const { keys, argv } = parsed.call;
    const reply = (result: number[]) => json(200, { result });
    const [perMinute, perDay, windowMs, appStartMs] = argv.slice(0, 4).map(toInt);
    const reservationId = String(argv[4] ?? '');
    const maxSkewMs = toInt(argv[6]);
    const [gPerMinute, gPerDay] = argv.slice(7, 9).map(toInt);
    const [cost, budget, minCost, maxCost] = argv.slice(9, 13).map(toInt);
    if (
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
      !minCost ||
      maxCost === undefined ||
      maxCost < minCost ||
      maxCost > MAX_COST_NANO_USD ||
      cost === undefined ||
      cost < minCost ||
      cost > maxCost ||
      !budget ||
      budget > MAX_COST_NANO_USD ||
      argv.length !== 13
    ) {
      return reply([10]);
    }
    const switched = switchReply(keys[8]);
    if (switched) return switched;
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

    // Accounting: the shared validation (presence first, then the two keys together).
    const globalDayKey = keys[6 + offset];
    const spendKey = keys[10 + offset];
    const accounting = checkAccounting(globalDayKey, spendKey, minCost, maxCost, nowMs);
    if ('response' in accounting) return accounting.response;
    const { gUsed, spent } = accounting;

    if (gUsed >= gPerDay) return reply([5, nowMs, gUsed]);
    if (spent + cost > budget) return reply([6, nowMs]);
    const gRecent = recent(keys[4]);
    if (gRecent.length >= gPerMinute)
      return reply([4, nowMs, gRecent[gRecent.length - gPerMinute]]);

    quota.days.set(visitorDayKey, used + 1);
    quota.days.set(globalDayKey, gUsed + 1);
    quota.spend.set(spendKey, `${spent + cost}:${gUsed + 1}`);
    // Per log, as in the script: insert (in Redis, then PEXPIRE), then trim, before the next.
    for (const key of [keys[0], keys[4]]) {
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
    // ["evalsha" | "eval", sha | script, 15, vMin, vDay−1, vDay, vDay+1, countMin,
    //  countDay−1..+1, control, genDay−1..+1, spendDay−1..+1, ...ARGV(13): vPerMinute, vPerDay,
    //  gPerMinute, gPerDay, windowMs, appStart, id, timeOverride, maxSkew, tierMinCost, budget,
    //  minCost, maxCost]
    const parsed = parseQuotaCall(command, ADMISSION_SCRIPT_KEY_COUNT);
    if (parsed.response) return parsed.response;
    const { keys, argv } = parsed.call;
    const reply = (result: number[]) => json(200, { result });
    const [vPerMinute, vPerDay, gPerMinute, gPerDay, windowMs, appStartMs] = argv
      .slice(0, 6)
      .map(toInt);
    const reservationId = String(argv[6] ?? '');
    const maxSkewMs = toInt(argv[8]);
    const [tierMinCost, budget, minCost, maxCost] = argv.slice(9, 13).map(toInt);
    if (
      !vPerMinute ||
      !vPerDay ||
      !gPerMinute ||
      !gPerDay ||
      !windowMs ||
      appStartMs === undefined ||
      reservationId.length < 1 ||
      reservationId.length > 64 ||
      maxSkewMs === undefined ||
      maxSkewMs > DAY_MS ||
      !minCost ||
      maxCost === undefined ||
      maxCost < minCost ||
      maxCost > MAX_COST_NANO_USD ||
      tierMinCost === undefined ||
      tierMinCost < minCost ||
      tierMinCost > maxCost ||
      !budget ||
      budget > MAX_COST_NANO_USD ||
      argv.length !== 13
    ) {
      return reply([10]);
    }
    const switched = switchReply(keys[8]);
    if (switched) return switched;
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

    // Generation accounting and the advisory spending check: read only (Task 3.6.3b).
    const accounting = checkAccounting(
      keys[10 + offset],
      keys[13 + offset],
      minCost,
      maxCost,
      nowMs,
    );
    if ('response' in accounting) return accounting.response;
    if (accounting.spent + tierMinCost > budget) return reply([6, nowMs]);

    const countDayKey = keys[6 + offset];
    const countUsed = quota.days.get(countDayKey) ?? 0;
    if (countUsed >= gPerDay) return reply([5, nowMs, countUsed]);
    const gRecent = recent(keys[4]);
    if (gRecent.length >= gPerMinute)
      return reply([4, nowMs, gRecent[gRecent.length - gPerMinute]]);

    quota.days.set(countDayKey, countUsed + 1);
    const log = quota.minutes.get(keys[4]) ?? new Map<string, number>();
    if (log.has(reservationId)) return reply([13, nowMs]);
    log.set(reservationId, nowMs);
    for (const [id, t] of log) if (t <= windowStart) log.delete(id);
    quota.minutes.set(keys[4], log);
    return reply([1, nowMs, countUsed + 1]);
  };

  const isScriptCall = (command: RedisCommand) => /^eval/.test(String(command[0]));
  // Routed by key CONTENT, after splitting by the declared key count: both quota scripts start
  // with a visitor key and differ by KEYS[5] — the global counting log (admission) or the
  // global generation log (reservation). Their layout is validated by the models themselves.
  const scriptKeysOf = (command: RedisCommand) =>
    isScriptCall(command) ? (parseScriptCall(command)?.keys ?? []) : [];
  const isQuotaFamily = (command: RedisCommand) =>
    (scriptKeysOf(command)[0] ?? '').includes(':quota:chat:');
  const isAdmissionCall = (command: RedisCommand) =>
    isQuotaFamily(command) &&
    (scriptKeysOf(command)[4] ?? '').includes(':quota:chat:global:count:');
  const isQuotaCall = (command: RedisCommand) =>
    isQuotaFamily(command) && (scriptKeysOf(command)[4] ?? '').includes(':quota:chat:global:gen:');
  const callOf = (command: RedisCommand) => {
    const call = parseScriptCall(command);
    return { keys: call?.keys ?? [], args: (call?.argv ?? []).map(String) };
  };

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
    /** Quota script calls, in order: their keys and arguments (split by the key count). */
    quotaCalls: () => commands.filter(isQuotaCall).map(callOf),
    /** Count admission script calls, in order: their keys and arguments. */
    admissionCalls: () => commands.filter(isAdmissionCall).map(callOf),
    /**
     * Sets (or, with `undefined`, removes) the emergency switch of ONE namespace — always pass
     * the namespace the code under test resolves (`getKeyNamespace()` after the env stubs).
     * Test setup only: the models never write it, like the real scripts.
     */
    setChatSwitch(namespace: string, value: string | typeof WRONG_TYPE | undefined) {
      const key = `${namespace}:control:chat`;
      if (value === undefined) quota.control.delete(key);
      else quota.control.set(key, value);
    },
    /**
     * Seeds a global generation day counter AND its spending ledger consistently, as the real
     * script writes them (`<spent>:<count>` with accounted = count). `spentNanoUsd` must lie in
     * [count × min, count × max] reservation, or the script refuses the ledger ({15}) — pass a
     * value chosen for the test. Test setup only.
     */
    seedGenerationAccounting(generationDayKey: string, count: number, spentNanoUsd: number) {
      quota.days.set(generationDayKey, count);
      quota.spend.set(spendKeyFor(generationDayKey), `${spentNanoUsd}:${count}`);
    },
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
