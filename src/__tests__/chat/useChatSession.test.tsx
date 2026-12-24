// @vitest-environment jsdom
/**
 * useChatSession against the real /api/chat handler (mock model) via React Testing Library.
 * Covers the edge cases the Chat-class tests cannot: React state timing and hook logic.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { AuthRetryableFetchError } from '@supabase/supabase-js';
import type { NextApiHandler } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/chat';
import type { RateLimitDecision } from '@/library/rateLimit/chatRateLimit';
import type { GenerationReservation } from '@/library/rateLimit/chatQuota';
import { getChatModel } from '@/library/ai/model';
import { getMessageText } from '@/library/chat/messages';
import { useChatSession } from '@/library/chat/useChatSession';
import { SESSION_TIMEOUT_MS } from '@/library/chat/chatAuth';
import {
  fixed,
  scriptedModel,
  silenceServerLogs,
  stalling,
  startChatBackend,
  browserAuth,
  fakeToken,
  resetBrowserAuth,
  textReply,
} from '@/__tests__/chat/testUtils';
import { fakeTokenCount, resetFakeTokenCount } from '@/__tests__/helpers/fakeTokenCount';

// SIMULATED token counting (no Gemini traffic): every request counts as a fixed in-budget
// number unless a test overrides `fakeTokenCount.handler`.
vi.mock('@/library/ai/tokenCount', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/library/ai/tokenCount')>()),
  countChatTokens: (await import('@/__tests__/helpers/fakeTokenCount')).fakeCountChatTokens,
}));

// The limiter itself is covered by rateLimit.route.test.ts. Here its decision is set per test
// (allowed by default) so the real route produces genuine 429/503 responses for the UI.
const rateLimit = vi.hoisted(() => ({
  decision: { outcome: 'allowed', durationMs: 0 } as RateLimitDecision,
}));
vi.mock('@/library/rateLimit/chatRateLimit', () => ({
  checkChatRateLimit: async () => rateLimit.decision,
}));
// Tier quotas have their own tests (quota.route.test.ts). Here the count admission always
// admits, and the generation reservation's decision is set per test (reserved by default) so
// the real route produces genuine quota 429s.
const quota = vi.hoisted(() => ({ decision: undefined as GenerationReservation | undefined }));
vi.mock('@/library/rateLimit/chatAdmission', () => ({
  admitTokenCount: async () => ({
    outcome: 'admitted',
    tier: 'anonymous',
    globalUsedToday: 1,
    globalDailyLimit: 200,
    clockSkewMs: 0,
    durationMs: 0,
  }),
}));
vi.mock('@/library/rateLimit/chatQuota', () => ({
  reserveGeneration: async () => quota.decision ?? RESERVED,
}));
const RESERVED: GenerationReservation = {
  outcome: 'reserved',
  tier: 'anonymous',
  dailyUsed: 1,
  dailyLimit: 5,
  clockSkewMs: 0,
  durationMs: 0,
  reservedCostNanoUsd: 1_280_000,
};
const quotaLimited = (
  limit: 'minute' | 'daily',
  retryAfterSeconds: number,
): GenerationReservation => ({
  outcome: 'visitor-limited',
  tier: 'anonymous',
  limit,
  retryAfterSeconds,
  clockSkewMs: 0,
  durationMs: 1,
});
const MINUTE_LIMITED = quotaLimited('minute', 17);
// Shared capacity (503 capacity_exhausted): the browser shows its generic 503 text and never
// a countdown — the body's code is deliberately not on the 429 allowlist.
const CAPACITY_LIMITED: GenerationReservation = {
  outcome: 'capacity-limited',
  tier: 'anonymous',
  limit: 'minute',
  retryAfterSeconds: 37,
  clockSkewMs: 0,
  durationMs: 1,
};
// Emergency shutdown (Task 3.6.2): the route answers the generic 503 `{ error }`, no code.
const SWITCH_OFF: GenerationReservation = {
  outcome: 'disabled',
  tier: 'anonymous',
  reason: 'switch-off',
  durationMs: 1,
};
const DAILY_LIMITED = quotaLimited('daily', 22_800); // 6 h 20 min until 00:00 UTC
const ALLOWED: RateLimitDecision = { outcome: 'allowed', durationMs: 0 };
const LIMITED: RateLimitDecision = {
  outcome: 'limited',
  source: 'redis',
  retryAfterSeconds: 42,
  durationMs: 1,
};
const UNAVAILABLE: RateLimitDecision = {
  outcome: 'unavailable',
  errorKind: 'timeout',
  durationMs: 1000,
};

// Browser session and server identity are replaced by controllable fakes (see testUtils).
vi.mock('@/library/supabaseApi', async () => ({
  supabase: (await import('@/__tests__/chat/testUtils')).fakeBrowserSupabase,
}));
vi.mock('@/library/auth/verifyIdentity', async () => ({
  verifyIdentity: (await import('@/__tests__/chat/testUtils')).fakeVerifyIdentity,
}));

vi.mock('@/library/ai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/ai/model')>();
  return { ...actual, getChatModel: vi.fn() };
});

let backend: Awaited<ReturnType<typeof startChatBackend>>;

async function start(customHandler: NextApiHandler = handler) {
  backend = await startChatBackend(customHandler);
}

beforeEach(() => {
  resetFakeTokenCount();
  vi.stubEnv('NODE_ENV', 'development');
  rateLimit.decision = ALLOWED;
  quota.decision = undefined;
  resetBrowserAuth();
  silenceServerLogs();
});

afterEach(async () => {
  await backend?.close();
});

const texts = (messages: ReturnType<typeof useChatSession>['messages']) =>
  messages.map((m) => `${m.role}:${getMessageText(m)}`);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('useChatSession', () => {
  it('sends a message and streams the reply', async () => {
    vi.mocked(getChatModel).mockReturnValue(scriptedModel([fixed(textReply('Hello there.'))]));
    await start();
    const { result } = renderHook(() => useChatSession());

    act(() => result.current.setDraft('Hi'));
    await act(() => result.current.send());

    expect(texts(result.current.messages)).toEqual(['user:Hi', 'assistant:Hello there.']);
    expect(result.current.draft).toBe('');
  });

  it('ignores a second submission made before React re-renders', async () => {
    vi.mocked(getChatModel).mockReturnValue(scriptedModel([fixed(textReply('Only once.'))]));
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Hi'));

    // Both calls use the same render's closure: `isBusy` is still false for the second one.
    const { send } = result.current;
    await act(async () => {
      await Promise.all([send(), send()]);
    });

    expect(backend.requests).toHaveLength(1);
    expect(texts(result.current.messages)).toEqual(['user:Hi', 'assistant:Only once.']);
  });

  it('gives feedback and allows retry when stopped before the first token', async () => {
    const model = scriptedModel([stalling([]), fixed(textReply('Second try.'))]);
    vi.mocked(getChatModel).mockReturnValue(model);
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Hi'));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.send();
    });
    await waitFor(() => expect(result.current.status).toBe('submitted'));
    // The request reached the (stalling) model: no token will ever arrive.
    await waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await act(() => result.current.stop());
    await act(() => pending);

    // No assistant message exists, yet the user turn shows it was stopped and can be retried.
    expect(texts(result.current.messages)).toEqual(['user:Hi']);
    const lastUser = result.current.messages.at(-1)!;
    expect(result.current.getReplyEnding(lastUser.id)).toBe('stopped');
    expect(result.current.canRetry).toBe(true);

    await act(() => result.current.retry());
    expect(texts(result.current.messages)).toEqual(['user:Hi', 'assistant:Second try.']);
  });

  it('restores a rejected message without losing a draft typed meanwhile', async () => {
    // A slow 400, as the server sends for over-limit requests the client did not catch.
    const rejecting: NextApiHandler = async (_req, res) => {
      await sleep(100);
      res.status(400).json({ error: 'Invalid request' });
    };
    await start(rejecting);
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('My long question'));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.send();
    });
    act(() => result.current.setDraft('A new thought')); // user keeps typing during the request
    await act(() => pending);

    await waitFor(() => expect(result.current.messages).toEqual([]));
    expect(result.current.draft).toContain('My long question');
    expect(result.current.draft).toContain('A new thought');
    expect(result.current.errorMessage).toMatch(/too long/);
    expect(result.current.canRetry).toBe(false);
  });

  it('keeps a cleared conversation empty even if the old stream was still running', async () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
    vi.mocked(getChatModel).mockReturnValue(
      scriptedModel([fixed(textReply(words), 15), fixed(textReply('Fresh reply.'))]),
    );
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Old conversation'));

    act(() => {
      void result.current.send();
    });
    await waitFor(() => expect(getMessageText(result.current.messages.at(-1)!)).toContain('w3'));
    await act(() => result.current.clear());
    await act(() => sleep(300)); // give any late chunks/callbacks a chance to land

    expect(result.current.messages).toEqual([]);
    expect(result.current.errorMessage).toBeUndefined();
    expect(result.current.isBusy).toBe(false);

    act(() => result.current.setDraft('New conversation'));
    await act(() => result.current.send());
    expect(texts(result.current.messages)).toEqual([
      'user:New conversation',
      'assistant:Fresh reply.',
    ]);
    expect(result.current.getReplyEnding(result.current.messages[1]!.id)).toBe('completed');
  });

  it('ignores a send issued while a clear is still in progress', async () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
    vi.mocked(getChatModel).mockReturnValue(
      scriptedModel([fixed(textReply(words), 15), fixed(textReply('Should not be sent.'))]),
    );
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Old conversation'));
    act(() => {
      void result.current.send();
    });
    await waitFor(() => expect(getMessageText(result.current.messages.at(-1)!)).toContain('w3'));
    act(() => result.current.setDraft('Typed during clear'));

    const { clear, send } = result.current;
    await act(async () => {
      const clearing = clear();
      await send(); // the stale send() closure still has the old draft; must be a no-op
      await clearing;
    });
    await act(() => sleep(200));

    expect(result.current.messages).toEqual([]);
    expect(backend.requests).toHaveLength(1);
    expect(result.current.draft).toBe('Typed during clear'); // nothing was lost
  });

  it('keeps the conversation empty when cleared before the request became active', async () => {
    vi.mocked(getChatModel).mockReturnValue(scriptedModel([fixed(textReply('Late reply.'), 10)]));
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Hi'));

    // Send and clear from the same render, before `status` has changed.
    const { send, clear } = result.current;
    await act(async () => {
      void send();
      await clear();
    });
    await act(() => sleep(300));

    expect(result.current.messages).toEqual([]);
    expect(result.current.errorMessage).toBeUndefined();
    expect(result.current.isBusy).toBe(false);
  });
  it.each([
    ['429 rate limited', LIMITED, /too quickly.*in about 42 seconds/],
    ['503 unavailable', UNAVAILABLE, /temporarily unavailable/],
  ])(
    'on %s from the real route, keeps earlier turns and restores the message with a newer draft',
    async (_label, decision, expectedError) => {
      vi.mocked(getChatModel).mockReturnValue(
        scriptedModel([fixed(textReply('First answer.')), fixed(textReply('Second answer.'))]),
      );
      await start();
      const { result } = renderHook(() => useChatSession());
      act(() => result.current.setDraft('First question'));
      await act(() => result.current.send());

      rateLimit.decision = decision;
      act(() => result.current.setDraft('Second question'));
      let pending!: Promise<void>;
      act(() => {
        pending = result.current.send();
      });
      act(() => result.current.setDraft('Typed meanwhile'));
      await act(() => pending);

      await waitFor(() =>
        expect(texts(result.current.messages)).toEqual([
          'user:First question',
          'assistant:First answer.',
        ]),
      );
      expect(result.current.draft).toBe('Second question\n\nTyped meanwhile');
      expect(result.current.errorMessage).toMatch(expectedError);
      expect(result.current.canRetry).toBe(false);
      expect(getChatModel).toHaveBeenCalledTimes(1); // no billable call for the rejected turn

      // Once allowed again, sending the restored text continues the conversation normally.
      rateLimit.decision = ALLOWED;
      await act(() => result.current.send());
      expect(texts(result.current.messages)).toEqual([
        'user:First question',
        'assistant:First answer.',
        'user:Second question\n\nTyped meanwhile',
        'assistant:Second answer.',
      ]);
      expect(result.current.errorMessage).toBeUndefined();
    },
  );
});

describe('useChatSession quota rejections from the real route', () => {
  it.each([
    [
      'minute limit',
      MINUTE_LIMITED,
      "You're sending messages too quickly. Your message is back in the box — try again in about 17 seconds.",
    ],
    [
      'daily quota',
      DAILY_LIMITED,
      "You've reached your daily message limit. Your quota resets at midnight UTC, in about 6 hours and 20 minutes. Your message is back in the box.",
    ],
    [
      'shared capacity (503 capacity_exhausted)',
      CAPACITY_LIMITED,
      'The chat is temporarily unavailable. Your message is back in the box — please try again shortly.',
    ],
    [
      'emergency shutdown (generic 503)',
      SWITCH_OFF,
      'The chat is temporarily unavailable. Your message is back in the box — please try again shortly.',
    ],
  ])(
    'on a %s rejection, restores the message once, keeps earlier turns and the newer draft, never resends',
    async (_label, decision, expectedError) => {
      const model = scriptedModel([
        fixed(textReply('First answer.')),
        fixed(textReply('Second answer.')),
      ]);
      vi.mocked(getChatModel).mockReturnValue(model);
      await start();
      const { result } = renderHook(() => useChatSession());
      act(() => result.current.setDraft('First question'));
      await act(() => result.current.send());

      quota.decision = decision;
      act(() => result.current.setDraft('Second question'));
      let pending!: Promise<void>;
      act(() => {
        pending = result.current.send();
      });
      act(() => result.current.setDraft('Typed meanwhile'));
      await act(() => pending);

      await waitFor(() =>
        expect(texts(result.current.messages)).toEqual([
          'user:First question',
          'assistant:First answer.',
        ]),
      );
      expect(result.current.errorMessage).toBe(expectedError);
      expect(result.current.draft).toBe('Second question\n\nTyped meanwhile'); // restored once
      expect(result.current.canRetry).toBe(false);
      await act(() => sleep(200)); // no automatic resend
      expect(backend.requests).toHaveLength(2);
      expect(result.current.draft).toBe('Second question\n\nTyped meanwhile');
      expect(model.doStreamCalls).toHaveLength(1); // no provider call for the rejected turn

      // Once the server admits requests again, sending continues the conversation normally.
      quota.decision = undefined;
      await act(() => result.current.send());
      expect(texts(result.current.messages)).toEqual([
        'user:First question',
        'assistant:First answer.',
        'user:Second question\n\nTyped meanwhile',
        'assistant:Second answer.',
      ]);
      expect(result.current.errorMessage).toBeUndefined();
      expect(result.current.draft).toBe('');
      expect(model.doStreamCalls).toHaveLength(2);
    },
  );
});

describe('useChatSession input-budget rejection from the real route', () => {
  it('on a 413 input_budget_exceeded, restores the message, keeps earlier turns, offers no Retry', async () => {
    const model = scriptedModel([fixed(textReply('First answer.'))]);
    vi.mocked(getChatModel).mockReturnValue(model);
    await start();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('First question'));
    await act(() => result.current.send());

    // SIMULATED preflight count over the anonymous budget (4,000).
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_001, durationMs: 1 });
    act(() => result.current.setDraft('A very long follow-up'));
    await act(() => result.current.send());

    await waitFor(() =>
      expect(texts(result.current.messages)).toEqual([
        'user:First question',
        'assistant:First answer.',
      ]),
    );
    expect(result.current.errorMessage).toBe(
      'Your message could not be sent because it or the conversation is too long. Shorten it or clear the chat.',
    );
    expect(result.current.draft).toBe('A very long follow-up');
    expect(result.current.canRetry).toBe(false);
    await act(() => sleep(200)); // no automatic resend
    expect(backend.requests).toHaveLength(2);
    expect(model.doStreamCalls).toHaveLength(1); // no provider call for the rejected turn
  });
});

describe('useChatSession authentication', () => {
  const replies = (...texts: string[]) =>
    vi.mocked(getChatModel).mockReturnValue(scriptedModel(texts.map((t) => fixed(textReply(t)))));

  async function sendText(result: { current: ReturnType<typeof useChatSession> }, text: string) {
    act(() => result.current.setDraft(text));
    await act(() => result.current.send());
  }

  /** Holds every getSession() until `release()`: a slow lookup (e.g. a refresh in flight). */
  function holdSessionLookup() {
    let release!: () => void;
    browserAuth.gate = new Promise<void>((resolve) => (release = resolve));
    return () => {
      browserAuth.gate = undefined;
      release();
    };
  }

  it('reads the token at request time: sign-in, refresh and sign-out apply to the next send', async () => {
    replies('One.', 'Two.', 'Three.', 'Four.');
    await start();
    const { result } = renderHook(() => useChatSession());

    await sendText(result, 'as a guest');
    browserAuth.session = { access_token: fakeToken('user', 'alice') }; // signed in after mount
    await sendText(result, 'signed in');
    browserAuth.session = { access_token: fakeToken('user', 'alice2') }; // token refreshed
    await sendText(result, 'after refresh');
    browserAuth.session = null; // signed out
    await sendText(result, 'signed out');

    expect(backend.authorizations).toEqual([
      null,
      `Bearer ${fakeToken('user', 'alice')}`,
      `Bearer ${fakeToken('user', 'alice2')}`,
      null,
    ]);
    expect(result.current.errorMessage).toBeUndefined();
  });

  it.each([
    [
      'a temporary refresh failure',
      () => new AuthRetryableFetchError('Failed to fetch', 0),
      /connection problem/,
    ],
    ['a malformed stored session', undefined, /no longer valid/],
  ])('never sends anonymously on %s; the draft is kept', async (_label, makeError, expected) => {
    replies('unused');
    await start();
    browserAuth.session = makeError
      ? { access_token: fakeToken('user', 'alice') }
      : ({ access_token: '' } as unknown as { access_token: string });
    if (makeError) browserAuth.getSessionError = makeError();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Important question'));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.send();
    });
    act(() => result.current.setDraft('more'));
    await act(() => pending);

    expect(backend.requests).toHaveLength(0); // nothing was sent, as anonymous or otherwise
    await waitFor(() => expect(result.current.messages).toEqual([]));
    expect(result.current.draft).toBe('Important question\n\nmore');
    expect(result.current.errorMessage).toMatch(expected);
  });

  it('on 401 restores the message, asks to sign in again, and does nothing else', async () => {
    replies('unused');
    await start();
    const revoked = { access_token: fakeToken('revoked', 'alice') };
    browserAuth.session = revoked;
    const { result } = renderHook(() => useChatSession());

    await sendText(result, 'Question');

    await waitFor(() => expect(result.current.messages).toEqual([]));
    expect(result.current.draft).toBe('Question');
    expect(result.current.errorMessage).toMatch(/no longer valid.*sign in again/);
    expect(result.current.canRetry).toBe(false);
    await act(() => sleep(100));
    expect(backend.received.count).toBe(1); // no automatic resend
    expect(browserAuth.getSessionCalls).toBe(1); // no follow-up session activity
    expect(browserAuth.session).toBe(revoked); // the session is left to Supabase / the user
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('Stop during a slow session lookup sends nothing, even when the session arrives later', async () => {
    replies('unused');
    await start();
    browserAuth.session = { access_token: fakeToken('user', 'alice') };
    const release = holdSessionLookup();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Question'));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.send();
    });
    await waitFor(() => expect(browserAuth.getSessionCalls).toBe(1)); // lookup in flight
    // useChat's stop() waits for the in-flight send job, which is waiting on the lookup — so
    // Stop completes when the (bounded) lookup does. Start it, then deliver the late session.
    let stopping!: Promise<void>;
    act(() => {
      stopping = result.current.stop();
    });
    release(); // the session result arrives after the user pressed Stop
    await act(() => stopping);
    await act(() => pending);
    await act(() => sleep(100));

    expect(backend.received.count).toBe(0);
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('Clear during a slow session lookup stays cleared, and the late session sends nothing', async () => {
    replies('Fresh reply.');
    await start();
    browserAuth.session = { access_token: fakeToken('user', 'alice') };
    const release = holdSessionLookup();
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Old conversation'));

    act(() => {
      void result.current.send();
    });
    await waitFor(() => expect(browserAuth.getSessionCalls).toBe(1));
    let clearing!: Promise<void>;
    act(() => {
      clearing = result.current.clear();
    });
    release(); // the session result arrives after the user pressed Clear
    await act(() => clearing);
    await act(() => sleep(100));

    expect(result.current.messages).toEqual([]);
    expect(result.current.errorMessage).toBeUndefined();
    expect(backend.received.count).toBe(0);

    // A new conversation afterwards works normally.
    await sendText(result, 'New');
    expect(texts(result.current.messages)).toEqual(['user:New', 'assistant:Fresh reply.']);
  });

  it('a lookup that exceeds the bound fails the send; the late session result sends nothing', async () => {
    replies('unused');
    await start();
    browserAuth.session = { access_token: fakeToken('user', 'alice') };
    const release = holdSessionLookup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { result } = renderHook(() => useChatSession());
    act(() => result.current.setDraft('Question'));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.send();
    });
    await act(() => vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS));
    await act(() => pending);
    // Flush timers queued on the fake clock meanwhile (useChat's 50 ms state throttle).
    await act(() => vi.advanceTimersByTimeAsync(500));
    vi.useRealTimers();

    await waitFor(() => expect(result.current.errorMessage).toMatch(/connection problem/));
    await waitFor(() => expect(result.current.draft).toBe('Question'));
    release(); // the session finally arrives
    await act(() => sleep(100));

    expect(backend.received.count).toBe(0);
    expect(result.current.messages).toEqual([]);
  });
});
