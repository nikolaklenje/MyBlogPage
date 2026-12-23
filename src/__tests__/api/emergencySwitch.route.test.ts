/**
 * /api/chat emergency switch end to end (Task 3.6.2), through the real handler, the real
 * @upstash/redis client and quota code against `fakeUpstash`'s models of both scripts, real
 * supabase-js against a fake Auth server, simulated token counting and a mock model that counts
 * provider calls. No network beyond localhost; no Gemini.
 *
 * The environment is a simulated Vercel preview (`nicode:preview`): its control key is
 * `nicode:preview:control:chat`. Both scripts read it first; unless it is exactly 'enabled',
 * the stage answers a generic 503 and reserves nothing. Switch changes between stages are made
 * from inside the stage boundary (the fake counter, the mock model), never with timers.
 */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiHandler } from 'next';
import { startApiServer } from '@/__tests__/helpers/apiServer';
import type { TestApiServer } from '@/__tests__/helpers/apiServer';
import {
  FAKE_HMAC_SECRET,
  WRONG_TYPE,
  installFakeUpstash,
  pinClockToWindowMiddle,
} from '@/__tests__/helpers/fakeUpstash';
import type { FakeUpstash } from '@/__tests__/helpers/fakeUpstash';
import { installFakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import type { FakeSupabaseAuth } from '@/__tests__/helpers/fakeSupabaseAuth';
import { fakeTokenCount, resetFakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';
import {
  dayKey,
  getChatControlKey,
  getChatQuotaKeyBase,
  utcDay,
  utcDayLabel,
} from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { getKeyNamespace } from '@/library/rateLimit/keys';

vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, getChatModel: vi.fn() };
});

const DAY_MS = 86_400_000;
const SECRET = Buffer.from(FAKE_HMAC_SECRET, 'base64');
const NOON = utcDay(Date.now()) * DAY_MS + DAY_MS / 2;
const NAMESPACE = 'nicode:preview';
const UNAVAILABLE = { error: 'Service unavailable' };

let providerCalls = 0;
/** Runs inside the provider call, i.e. after the generation reservation succeeded. */
let onProviderCall: (() => void) | undefined;

function countingModel() {
  return new MockLanguageModelV4({
    doStream: async () => {
      providerCalls++;
      onProviderCall?.();
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Hi!' },
            { type: 'text-end', id: 't1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'STOP' },
              usage: {
                inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: undefined },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
            },
          ],
        }) as ReadableStream<never>,
      };
    },
  });
}

let upstash: FakeUpstash;
let auth: FakeSupabaseAuth;
let server: TestApiServer;
let consoleSpies: Record<'info' | 'warn' | 'error' | 'log', ReturnType<typeof vi.spyOn>>;
const responses: { body: string; headers: string }[] = [];

beforeEach(async () => {
  resetFakeTokenCount();
  pinClockToWindowMiddle();
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  providerCalls = 0;
  onProviderCall = undefined;
  responses.length = 0;
  upstash = installFakeUpstash(); // the switch starts MISSING; each test sets what it needs
  upstash.quota.nowMs = () => NOON;
  auth = installFakeSupabaseAuth();
  consoleSpies = {
    info: vi.spyOn(console, 'info').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
  };
  vi.resetModules();
  const model = await import('@/library/ai/model');
  vi.mocked(model.getChatModel).mockImplementation(() => countingModel());
  const { default: handler } = (await import('@/pages/api/chat')) as { default: NextApiHandler };
  server = await startApiServer(handler);
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const setSwitch = (value: string | typeof WRONG_TYPE | undefined) =>
  upstash.setChatSwitch(NAMESPACE, value);

const validBody = { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] };
let nextIp = 1;
const freshIp = () => `203.0.113.${nextIp++ % 250}`;

type Outcome = { status: number; body: string; retryAfter: string | null };

async function send({ ip = freshIp(), token }: { ip?: string; token?: string } = {}) {
  const res = await fetch(`${server.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': ip,
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(validBody),
  });
  const body = await res.text();
  responses.push({ body, headers: JSON.stringify([...res.headers]) });
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') } as Outcome;
}

function expectGeneric503(outcome: Outcome) {
  expect(outcome.status).toBe(503);
  expect(JSON.parse(outcome.body)).toEqual(UNAVAILABLE);
  expect(outcome.retryAfter).toBeNull();
}

const entries = (level: keyof typeof consoleSpies, label: string) =>
  (consoleSpies[level].mock.calls as unknown[][])
    .filter(([first]) => first === label)
    .map(([, entry]) => entry as Record<string, unknown>);
const ADMISSION = '[chat] count admission';
const RESERVATION = '[chat] generation reservation';

const countDay = () => `${NAMESPACE}:quota:chat:global:count:day:${utcDayLabel(utcDay(NOON))}`;
const genDay = () => `${NAMESPACE}:quota:chat:global:gen:day:${utcDayLabel(utcDay(NOON))}`;
const day = (key: string) => upstash.quota.days.get(key) ?? 0;
const visitorDay = (subject: QuotaSubject) =>
  day(dayKey(getChatQuotaKeyBase(subject, SECRET) ?? 'missing', utcDay(NOON)));
/** Every counter and minute log, for "nothing was written" comparisons. */
const quotaState = () =>
  JSON.stringify({
    days: [...upstash.quota.days].sort(),
    minutes: [...upstash.quota.minutes].map(([key, log]) => [key, [...log].sort()]).sort(),
  });

describe('/api/chat emergency switch: the control key', () => {
  it('is the preview environment key, read by both stages as KEYS[9]', async () => {
    setSwitch('enabled');
    expect(getKeyNamespace()).toBe(NAMESPACE);
    expect(getChatControlKey()).toBe(`${NAMESPACE}:control:chat`);
    expect((await send()).status).toBe(200);
    expect(upstash.admissionCalls()[0].keys[8]).toBe(`${NAMESPACE}:control:chat`);
    expect(upstash.quotaCalls()[0].keys[8]).toBe(`${NAMESPACE}:control:chat`);
    expect(upstash.quota.control.get(`${NAMESPACE}:control:chat`)).toBe('enabled'); // unchanged
  });
});

describe('/api/chat emergency switch: enabled', () => {
  it.each(['anonymous', 'authenticated'] as const)(
    'serves %s visitors normally: one admission, count, reservation and stream',
    async (tier) => {
      setSwitch('enabled');
      const token = tier === 'authenticated' ? auth.issue().token : undefined;
      const outcome = await send({ token });
      expect(outcome.status).toBe(200);
      expect(outcome.body).toContain('Hi!');
      expect(upstash.admissionCalls()).toHaveLength(1);
      expect(fakeTokenCount.calls).toHaveLength(1);
      expect(upstash.quotaCalls()).toHaveLength(1);
      expect(providerCalls).toBe(1);
      expect(day(countDay())).toBe(1);
      expect(day(genDay())).toBe(1);
    },
  );
});

describe('/api/chat emergency switch: refused before count admission (A)', () => {
  it.each([
    ['disabled', 'disabled', 'anonymous'],
    ['disabled', 'disabled', 'authenticated'],
    ['missing', undefined, 'anonymous'],
    ['missing', undefined, 'authenticated'],
  ] as const)(
    '%s switch, %s visitor: generic 503; no counting attempt, no countTokens, no reservation, no stream',
    async (_label, value, tier) => {
      setSwitch(value);
      const token = tier === 'authenticated' ? auth.issue().token : undefined;
      const before = quotaState();

      expectGeneric503(await send({ token }));

      expect(upstash.admissionCalls()).toHaveLength(1); // the script ran and refused
      expect(fakeTokenCount.calls).toHaveLength(0);
      expect(upstash.quotaCalls()).toHaveLength(0);
      expect(providerCalls).toBe(0);
      expect(quotaState()).toBe(before);
      expect(entries('info', RESERVATION)).toHaveLength(0);
    },
  );

  it('logs an explicit shutdown as a warning (reason switch-off)', async () => {
    setSwitch('disabled');
    await send();
    expect(entries('warn', ADMISSION)).toEqual([
      expect.objectContaining({ outcome: 'disabled', reason: 'switch-off', tier: 'anonymous' }),
    ]);
    expect(entries('error', ADMISSION)).toHaveLength(0);
  });

  it('logs a missing switch as an error (reason switch-missing)', async () => {
    setSwitch(undefined);
    await send();
    expect(entries('error', ADMISSION)).toEqual([
      expect.objectContaining({ outcome: 'disabled', reason: 'switch-missing' }),
    ]);
  });

  it.each(['Enabled', 'ENABLED', 'enabled ', ' enabled', '\tenabled', 'Disabled', 'on', ''])(
    'an invalid value %j fails closed: generic 503, logged as invalid-switch, nothing written',
    async (value) => {
      setSwitch(value);
      const before = quotaState();
      expectGeneric503(await send());
      expect(fakeTokenCount.calls).toHaveLength(0);
      expect(quotaState()).toBe(before);
      expect(entries('error', ADMISSION)).toEqual([
        expect.objectContaining({ outcome: 'unavailable', errorKind: 'invalid-switch' }),
      ]);
    },
  );

  it('a control key of the wrong type fails closed as a Redis error (WRONGTYPE → response)', async () => {
    setSwitch(WRONG_TYPE);
    const before = quotaState();
    expectGeneric503(await send());
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(quotaState()).toBe(before);
    expect(entries('error', ADMISSION)).toEqual([
      expect.objectContaining({ outcome: 'unavailable', errorKind: 'response' }),
    ]);
  });

  it('10 concurrent requests (anonymous and signed-in) while disabled: all 503, nothing written', async () => {
    setSwitch('disabled');
    const tokens = Array.from({ length: 5 }, () => auth.issue().token);
    const before = quotaState();
    const outcomes = await Promise.all([
      ...tokens.map((token) => send({ token })),
      ...Array.from({ length: 5 }, () => send()),
    ]);
    for (const outcome of outcomes) expectGeneric503(outcome);
    expect(fakeTokenCount.calls).toHaveLength(0);
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(quotaState()).toBe(before);
  });
});

describe('/api/chat emergency switch: disabled between count and reservation (B)', () => {
  it.each(['anonymous', 'authenticated'] as const)(
    '%s: one counting attempt and one countTokens stay used; no generation reservation, no stream',
    async (tier) => {
      setSwitch('enabled');
      const token = tier === 'authenticated' ? auth.issue().token : undefined;
      // Deterministic: the switch flips inside the (in-budget) token count.
      fakeTokenCount.handler = () => {
        setSwitch('disabled');
        return { outcome: 'counted', inputTokens: 100, durationMs: 0 };
      };

      expectGeneric503(await send({ token }));

      expect(day(countDay())).toBe(1);
      expect(fakeTokenCount.calls).toHaveLength(1);
      expect(upstash.quotaCalls()).toHaveLength(1); // ran and refused
      expect(day(genDay())).toBe(0);
      expect(upstash.quota.minutes.get(`${NAMESPACE}:quota:chat:global:gen:min`)).toBeUndefined();
      expect(providerCalls).toBe(0);
      expect(entries('warn', RESERVATION)).toEqual([
        expect.objectContaining({ outcome: 'disabled', reason: 'switch-off', tier }),
      ]);
    },
  );

  it('an over-budget count still answers 413 (counting decides before the reservation)', async () => {
    setSwitch('enabled');
    fakeTokenCount.handler = () => {
      setSwitch('disabled');
      return { outcome: 'counted', inputTokens: 4_001, durationMs: 0 };
    };
    const outcome = await send();
    expect(outcome.status).toBe(413);
    expect(JSON.parse(outcome.body)).toMatchObject({ code: 'input_budget_exceeded' });
    expect(upstash.quotaCalls()).toHaveLength(0);
    expect(day(countDay())).toBe(1);
  });
});

describe('/api/chat emergency switch: disabled after a reservation (C)', () => {
  it('the admitted request still streams; the next one is refused before counting', async () => {
    setSwitch('enabled');
    onProviderCall = () => setSwitch('disabled'); // after the reservation, during generation

    const first = await send();
    expect(first.status).toBe(200);
    expect(first.body).toContain('Hi!');
    expect(day(genDay())).toBe(1);

    onProviderCall = undefined;
    expectGeneric503(await send());
    expect(fakeTokenCount.calls).toHaveLength(1); // only the first request counted
    expect(providerCalls).toBe(1);
    expect(day(countDay())).toBe(1);
    expect(day(genDay())).toBe(1); // the first reservation stays consumed
  });
});

describe('/api/chat emergency switch: re-enabling and precedence', () => {
  it('re-enabling keeps visitor and global quotas exactly where they were', async () => {
    setSwitch('enabled');
    const ip = '198.51.100.7';
    const anon: QuotaSubject = { tier: 'anonymous', ipSubject: ip };
    expect((await send({ ip })).status).toBe(200);
    expect(visitorDay(anon)).toBe(1);

    setSwitch('disabled');
    const frozen = quotaState();
    expectGeneric503(await send({ ip }));
    expect(quotaState()).toBe(frozen);

    setSwitch('enabled');
    upstash.quota.nowMs = () => NOON + 61_000; // past the visitor's rolling minute
    expect((await send({ ip })).status).toBe(200);
    expect(visitorDay(anon)).toBe(2);
    expect(day(countDay())).toBe(2);
    expect(day(genDay())).toBe(2);
  });

  it('the switch wins over an exhausted visitor quota (503, not 429); enabled, the 429 returns', async () => {
    const ip = '198.51.100.8';
    const anon: QuotaSubject = { tier: 'anonymous', ipSubject: ip };
    upstash.quota.days.set(dayKey(getChatQuotaKeyBase(anon, SECRET) ?? 'missing', utcDay(NOON)), 5);
    setSwitch('disabled');
    expectGeneric503(await send({ ip }));
    setSwitch('enabled');
    const limited = await send({ ip });
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toMatchObject({ code: 'daily_quota_exceeded' });
  });

  it('the switch wins over exhausted global capacity (generic 503, not capacity_exhausted)', async () => {
    upstash.quota.days.set(countDay(), 200);
    setSwitch('disabled');
    const disabled = await send();
    expectGeneric503(disabled);
    expect(disabled.body).not.toContain('capacity_exhausted');
    setSwitch('enabled');
    const exhausted = await send();
    expect(exhausted.status).toBe(503);
    expect(JSON.parse(exhausted.body)).toMatchObject({ code: 'capacity_exhausted' });
  });
});

describe('/api/chat emergency switch: environment separation', () => {
  it('enabling every OTHER namespace leaves this environment refused (missing)', async () => {
    for (const namespace of [
      'nicode:production',
      'nicode:development',
      'nicode:test',
      'nicode:preview:x',
    ]) {
      upstash.setChatSwitch(namespace, 'enabled');
    }
    expectGeneric503(await send());
    expect(entries('error', ADMISSION)).toEqual([
      expect.objectContaining({ outcome: 'disabled', reason: 'switch-missing' }),
    ]);
  });

  it('disabling another namespace does not affect this one', async () => {
    setSwitch('enabled');
    upstash.setChatSwitch('nicode:production', 'disabled');
    expect((await send()).status).toBe(200);
  });
});

describe('/api/chat emergency switch: unchanged guards and privacy', () => {
  it.each([
    ['production', 'production'],
    ['test', 'preview'],
  ])(
    'the development-only guard still answers 404 first (NODE_ENV=%s), even with the switch enabled',
    async (nodeEnv, vercelEnv) => {
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('VERCEL_ENV', vercelEnv);
      upstash.setChatSwitch(getKeyNamespace(), 'enabled');
      expect((await send()).status).toBe(404);
      expect(upstash.commands).toHaveLength(0);
    },
  );

  it('never exposes the control key, the stored value or the refusal reason', async () => {
    for (const value of ['disabled', undefined, 'Enabled ', WRONG_TYPE] as const) {
      setSwitch(value);
      expectGeneric503(await send());
    }
    const wire = JSON.stringify(responses);
    for (const secret of ['control', 'switch', 'disabled', 'missing', 'Enabled', 'nicode']) {
      expect(wire).not.toContain(secret);
    }
    const logs = JSON.stringify(Object.values(consoleSpies).map((spy) => spy.mock.calls));
    expect(logs).not.toContain(':control:chat');
    expect(logs).not.toContain('Enabled ');
    expect(logs).not.toContain('nicode:');
  });
});
