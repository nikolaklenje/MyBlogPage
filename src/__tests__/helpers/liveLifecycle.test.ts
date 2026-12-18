import { describe, expect, it } from 'vitest';
import {
  activeWindowBounds,
  checkConsumption,
  countActive,
  checkLifecycle,
  dayCounterDelta,
  type LifecycleExpectation,
  type WireCall,
} from '@/__tests__/helpers/liveLifecycle';

// Network-free: synthetic call lists in the shape the live suites record.
let clock = 0;
function call(
  kind: WireCall['kind'],
  name = kind === 'countTokens' || kind === 'stream' ? kind : 'evalsha',
): WireCall {
  const start = (clock += 10);
  clock += 5;
  return {
    service: kind === 'countTokens' || kind === 'stream' ? 'gemini' : 'upstash',
    kind,
    name,
    start,
    end: clock,
  };
}

const ADMITTED: LifecycleExpectation = {
  admission: true,
  countTokens: true,
  reservation: true,
  stream: true,
};
const OVER_BUDGET: LifecycleExpectation = {
  admission: true,
  countTokens: true,
  reservation: false,
  stream: false,
};
const CAPACITY_AT_COUNTING: LifecycleExpectation = {
  admission: true,
  countTokens: false,
  reservation: false,
  stream: false,
};

const admitted = () => [
  call('ip-limiter'),
  call('admission'),
  call('countTokens'),
  call('quota'),
  call('stream'),
];

describe('checkLifecycle', () => {
  it('accepts the full order: limiter → admission → countTokens → reservation → stream', () => {
    expect(checkLifecycle(admitted(), ADMITTED)).toEqual([]);
  });

  it('accepts a NOSCRIPT fallback (EVALSHA then EVAL) at any Redis stage', () => {
    const calls = [
      call('ip-limiter'),
      call('ip-limiter', 'eval'),
      call('admission'),
      call('admission', 'eval'),
      call('countTokens'),
      call('quota'),
      call('quota', 'eval'),
      call('stream'),
    ];
    expect(checkLifecycle(calls, ADMITTED)).toEqual([]);
  });

  it('accepts a 413: counted, never reserved or streamed', () => {
    const calls = [call('ip-limiter'), call('admission'), call('countTokens')];
    expect(checkLifecycle(calls, OVER_BUDGET)).toEqual([]);
  });

  it('accepts a capacity rejection at counting: no countTokens, no reservation', () => {
    expect(checkLifecycle([call('ip-limiter'), call('admission')], CAPACITY_AT_COUNTING)).toEqual(
      [],
    );
  });

  it.each<[string, () => WireCall[], LifecycleExpectation, string]>([
    [
      'a missing IP limiter',
      () => admitted().filter((c) => c.kind !== 'ip-limiter'),
      ADMITTED,
      'ip-limiter: missing',
    ],
    [
      'a missing counting admission',
      () => admitted().filter((c) => c.kind !== 'admission'),
      ADMITTED,
      'admission: missing',
    ],
    [
      'a missing generation reservation',
      () => admitted().filter((c) => c.kind !== 'quota'),
      ADMITTED,
      'quota: missing',
    ],
    [
      'a reservation after a 413',
      () => [call('ip-limiter'), call('admission'), call('countTokens'), call('quota')],
      OVER_BUDGET,
      'quota: not-expected',
    ],
    [
      'a stream after a 413',
      () => [call('ip-limiter'), call('admission'), call('countTokens'), call('stream')],
      OVER_BUDGET,
      'stream: 1 calls',
    ],
    [
      'a duplicate admission',
      () => [call('ip-limiter'), call('admission'), call('admission'), call('countTokens')],
      OVER_BUDGET,
      'admission: duplicate-evalsha',
    ],
    [
      'a duplicate reservation',
      () => [...admitted().slice(0, 4), call('quota'), call('stream')],
      ADMITTED,
      'quota: duplicate-evalsha',
    ],
    [
      'two provider counts',
      () => [call('ip-limiter'), call('admission'), call('countTokens'), call('countTokens')],
      OVER_BUDGET,
      'countTokens: 2 calls',
    ],
    [
      'a countTokens call although capacity refused counting',
      () => [call('ip-limiter'), call('admission'), call('countTokens')],
      CAPACITY_AT_COUNTING,
      'countTokens: 1 calls',
    ],
    [
      'an unexpected Redis command',
      () => [...admitted(), call('other', 'get')],
      ADMITTED,
      'unexpected calls',
    ],
    [
      'counting before the admission',
      () => [
        call('ip-limiter'),
        call('countTokens'),
        call('admission'),
        call('quota'),
        call('stream'),
      ],
      ADMITTED,
      'order: admission before countTokens',
    ],
    [
      'the reservation before counting',
      () => [
        call('ip-limiter'),
        call('admission'),
        call('quota'),
        call('countTokens'),
        call('stream'),
      ],
      ADMITTED,
      'order: countTokens before quota',
    ],
  ])('detects %s', (_label, calls, expected, problem) => {
    expect(checkLifecycle(calls(), expected)).toContain(problem);
  });
});

describe('dayCounterDelta', () => {
  it('same UTC day: the exact delta', () => {
    expect(dayCounterDelta({ day: 20_000, value: 3 }, { day: 20_000, value: 4 })).toEqual({
      exact: true,
      delta: 1,
    });
  });

  it('across 00:00 UTC: only the new day is known (the old key expired at midnight)', () => {
    expect(dayCounterDelta({ day: 20_000, value: 3 }, { day: 20_001, value: 1 })).toEqual({
      exact: false,
      afterMidnight: 1,
    });
  });

  it('rejects readings that are not on the same or consecutive days', () => {
    expect(() => dayCounterDelta({ day: 20_001, value: 0 }, { day: 20_000, value: 0 })).toThrow();
    expect(() => dayCounterDelta({ day: 20_000, value: 0 }, { day: 20_002, value: 0 })).toThrow();
  });
});

describe('checkConsumption', () => {
  const ONE_EACH = { counting: 1, generation: 1, visitor: 1 };

  it('exact: every counter must match', () => {
    expect(checkConsumption(ONE_EACH, ONE_EACH, true)).toEqual([]);
    expect(checkConsumption({ counting: 2, generation: 1, visitor: 1 }, ONE_EACH, true)).toEqual([
      'counting: 2 (expected 1)',
    ]);
    expect(checkConsumption({ counting: 1, generation: 0, visitor: 1 }, ONE_EACH, true)).toEqual([
      'generation: 0 (expected 1)',
    ]);
    expect(
      checkConsumption(
        { counting: 1, generation: 1, visitor: 0 },
        { counting: 1, generation: 0, visitor: 0 },
        true,
      ),
    ).toEqual(['generation: 1 (expected 0)']);
  });

  it('across midnight: only an upper bound', () => {
    expect(checkConsumption({ counting: 0, generation: 1, visitor: 0 }, ONE_EACH, false)).toEqual(
      [],
    );
    expect(checkConsumption({ counting: 2, generation: 0, visitor: 0 }, ONE_EACH, false)).toEqual([
      'counting: 2 (expected 1)',
    ]);
  });
});

describe('checkLifecycle: a NOSCRIPT fallback starts after its EVALSHA finished', () => {
  const at = (kind: WireCall['kind'], name: string, start: number, end: number): WireCall => ({
    service: kind === 'countTokens' || kind === 'stream' ? 'gemini' : 'upstash',
    kind,
    name,
    start,
    end,
  });
  /** A full admitted request whose `kind` stage is EVALSHA [20, 30] + EVAL [evalStart, …]. */
  function withFallback(kind: 'ip-limiter' | 'admission' | 'quota', evalStart: number) {
    const order = ['ip-limiter', 'admission', 'countTokens', 'quota', 'stream'] as const;
    return order.flatMap((stage, i) => {
      const base = i * 100;
      const name = stage === 'countTokens' || stage === 'stream' ? stage : 'evalsha';
      if (stage !== kind) return [at(stage, name, base + 20, base + 30)];
      return [
        at(stage, 'evalsha', base + 20, base + 30),
        at(stage, 'eval', base + evalStart, base + evalStart + 5),
      ];
    });
  }

  it.each(['ip-limiter', 'admission', 'quota'] as const)(
    '%s: rejects an overlapping EVAL',
    (kind) => {
      expect(checkLifecycle(withFallback(kind, 21), ADMITTED)).toEqual([
        `${kind}: overlapping-fallback`,
      ]);
    },
  );

  it.each(['ip-limiter', 'admission', 'quota'] as const)(
    '%s: accepts a sequential fallback, including end === start',
    (kind) => {
      expect(checkLifecycle(withFallback(kind, 31), ADMITTED)).toEqual([]);
      expect(checkLifecycle(withFallback(kind, 30), ADMITTED)).toEqual([]);
    },
  );

  it('still reports duplicates and unexpected commands as before', () => {
    const duplicate = [...withFallback('admission', 31)];
    duplicate.splice(3, 0, at('admission', 'evalsha', 150, 160));
    expect(checkLifecycle(duplicate, ADMITTED)).toContain('admission: duplicate-evalsha');
    const foreign = [...withFallback('quota', 31), at('quota', 'get', 360, 365)];
    expect(checkLifecycle(foreign, ADMITTED)).toContain('quota: unexpected-command');
  });
});

describe('active minute-log entries (ZCOUNT bounds) vs stored entries', () => {
  const WINDOW = 60_000;

  it('uses an exclusive lower bound of now − window, as the production scripts do', () => {
    expect(activeWindowBounds(65_000, WINDOW)).toEqual(['(5000', '+inf']);
  });

  it('counts expired-but-untrimmed entries as stored, not active', () => {
    const stored = [0, 25_000]; // reservations at 0 s and 25 s, read at 65 s
    expect(stored).toHaveLength(2);
    expect(countActive(stored, 65_000, WINDOW)).toBe(1);
  });

  it('an entry exactly one window old has expired; one ms younger is still active', () => {
    expect(countActive([0], 60_000, WINDOW)).toBe(0);
    expect(countActive([0], 59_999, WINDOW)).toBe(1);
    expect(countActive([1], 60_000, WINDOW)).toBe(1);
  });
});
