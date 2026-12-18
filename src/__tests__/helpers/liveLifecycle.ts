import { checkScriptOperation } from '@/__tests__/helpers/liveNetworkGuard';

/**
 * Pure checks for the live route suites (no network; unit-tested in `liveLifecycle.test.ts`),
 * so the assertions the billable Gemini suite relies on can be verified — and mutation-checked
 * — without a single provider call.
 */

/** One request-path call as the live suites record it at the fetch boundary. */
export type WireCall = {
  service: 'upstash' | 'gemini';
  kind: 'ip-limiter' | 'admission' | 'quota' | 'countTokens' | 'stream' | 'other';
  /** The Redis command (`evalsha`, `eval`, …) or the Gemini endpoint kind. */
  name: string;
  start: number;
  end: number;
};

/** Which stages one request must have reached. The IP limiter is always reached. */
export type LifecycleExpectation = {
  admission: boolean;
  countTokens: boolean;
  reservation: boolean;
  stream: boolean;
};

const STAGES = ['ip-limiter', 'admission', 'countTokens', 'quota', 'stream'] as const;

/**
 * Checks one sequential request's wire calls against the route's order:
 * IP limiter → count admission → Gemini countTokens → generation reservation → Gemini stream.
 * Each Redis stage reached is exactly one logical script operation (one EVALSHA, plus at most
 * one EVAL after NOSCRIPT — `checkScriptOperation` — that starts only once the EVALSHA has
 * finished); each Gemini stage reached is exactly one
 * call; unreached stages made no call; nothing else was sent; and each stage finished before
 * the next began. Returns problems as fixed labels (never call data); empty = as expected.
 */
export function checkLifecycle(
  calls: readonly WireCall[],
  expected: LifecycleExpectation,
): string[] {
  const problems: string[] = [];
  const of = (kind: WireCall['kind']) =>
    calls.filter((c) => c.kind === kind).sort((a, b) => a.start - b.start);
  const redis = (kind: 'ip-limiter' | 'admission' | 'quota', reached: boolean) => {
    const stage = of(kind);
    const verdict = checkScriptOperation(
      stage.map((c) => c.name),
      reached,
    );
    if (verdict !== 'ok') problems.push(`${kind}: ${verdict}`);
    // A NOSCRIPT fallback is sent only after the EVALSHA's reply arrived: overlapping calls
    // are two concurrent operations, not one operation and its fallback. Equal times are fine.
    else if (stage.length === 2 && stage[0].end > stage[1].start) {
      problems.push(`${kind}: overlapping-fallback`);
    }
  };
  const gemini = (kind: 'countTokens' | 'stream', reached: boolean) => {
    const count = of(kind).length;
    if (count !== (reached ? 1 : 0)) problems.push(`${kind}: ${count} calls`);
  };

  redis('ip-limiter', true);
  redis('admission', expected.admission);
  gemini('countTokens', expected.countTokens);
  redis('quota', expected.reservation);
  gemini('stream', expected.stream);
  if (of('other').length > 0) problems.push('unexpected calls');

  const groups = STAGES.map((kind) => ({ kind, calls: of(kind) })).filter(
    (group) => group.calls.length > 0,
  );
  for (let i = 1; i < groups.length; i++) {
    const previousEnd = Math.max(...groups[i - 1].calls.map((c) => c.end));
    if (previousEnd > groups[i].calls[0].start) {
      problems.push(`order: ${groups[i - 1].kind} before ${groups[i].kind}`);
    }
  }
  return problems;
}

/** A day counter read together with Redis's UTC day at that moment. */
export type DayReading = { day: number; value: number };

/**
 * How many reservations one request added to a UTC-day counter, from readings taken just
 * before and just after it. Same Redis day → the exact delta. Across 00:00 UTC the old day's
 * key has expired (EXAT midnight), so only the new day's value is known: an upper bound on the
 * reservations made after midnight, not the request's total.
 */
export function dayCounterDelta(
  before: DayReading,
  after: DayReading,
): { exact: true; delta: number } | { exact: false; afterMidnight: number } {
  if (after.day === before.day) return { exact: true, delta: after.value - before.value };
  if (after.day === before.day + 1) return { exact: false, afterMidnight: after.value };
  throw new Error('readings must be on the same or consecutive UTC days');
}

/** Per-scenario consumption: global counting, global generation and visitor reservations. */
export type Consumption = { counting: number; generation: number; visitor: number };

/**
 * Compares measured consumption with the expectation. `exact: false` (a scenario straddled
 * 00:00 UTC) only allows values up to the expectation. Returns fixed labels; empty = as
 * expected.
 */
export function checkConsumption(
  observed: Consumption,
  expected: Consumption,
  exact: boolean,
): string[] {
  return (Object.keys(expected) as (keyof Consumption)[]).flatMap((counter) => {
    const ok = exact
      ? observed[counter] === expected[counter]
      : observed[counter] >= 0 && observed[counter] <= expected[counter];
    return ok ? [] : [`${counter}: ${observed[counter]} (expected ${expected[counter]})`];
  });
}

/**
 * Minute logs: STORED entries (ZCARD) are not ACTIVE entries. The production scripts treat an
 * entry as active while its score is strictly greater than `now − window` (ZCOUNT from
 * `(now − window` to `+inf`) and trim older entries only when they next write, so a log can
 * physically hold expired entries. These are the ZCOUNT bounds for "active at `nowMs`".
 */
export function activeWindowBounds(nowMs: number, windowMs: number): [`(${number}`, '+inf'] {
  return [`(${nowMs - windowMs}`, '+inf'];
}

/** Reference model of the same rule over raw scores (for deterministic tests). */
export function countActive(scores: readonly number[], nowMs: number, windowMs: number): number {
  return scores.filter((score) => score > nowMs - windowMs).length;
}
