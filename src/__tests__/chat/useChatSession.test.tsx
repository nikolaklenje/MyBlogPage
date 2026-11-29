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

// The limiter itself is covered by rateLimit.route.test.ts. Here its decision is set per test
// (allowed by default) so the real route produces genuine 429/503 responses for the UI.
const rateLimit = vi.hoisted(() => ({
  decision: { outcome: 'allowed', durationMs: 0 } as RateLimitDecision,
}));
vi.mock('@/library/rateLimit/chatRateLimit', () => ({
  checkChatRateLimit: async () => rateLimit.decision,
}));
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
  vi.stubEnv('NODE_ENV', 'development');
  rateLimit.decision = ALLOWED;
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

  it('on 401 restores the message, refreshes once in the background, and never resends', async () => {
    replies('Welcome back.');
    await start();
    browserAuth.session = { access_token: fakeToken('stale', 'alice') };
    browserAuth.refresh = async () => {
      browserAuth.session = { access_token: fakeToken('user', 'alice') };
      return { data: { session: browserAuth.session }, error: null };
    };
    const { result } = renderHook(() => useChatSession());

    await sendText(result, 'Question');

    await waitFor(() => expect(result.current.messages).toEqual([]));
    expect(result.current.draft).toBe('Question');
    expect(result.current.errorMessage).toMatch(/couldn't verify your sign-in/);
    expect(result.current.canRetry).toBe(false);
    await waitFor(() => expect(browserAuth.refreshCalls).toBe(1));
    await act(() => sleep(100));
    expect(backend.received.count).toBe(1); // no automatic resend
    expect(browserAuth.refreshCalls).toBe(1); // once only
    expect(getChatModel).not.toHaveBeenCalled();

    // The user resends explicitly, with the refreshed token.
    await act(() => result.current.send());
    expect(backend.authorizations).toEqual([
      `Bearer ${fakeToken('stale', 'alice')}`,
      `Bearer ${fakeToken('user', 'alice')}`,
    ]);
    expect(texts(result.current.messages)).toEqual(['user:Question', 'assistant:Welcome back.']);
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
