// @vitest-environment jsdom
/**
 * The chat UI (real component + hook) against the real /api/chat handler with a mock model.
 * Verifies user-visible feedback for the edge cases, through buttons and keyboard only.
 */
import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NextApiHandler } from 'next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/chat';
import type { RateLimitDecision } from '@/library/rateLimit/chatRateLimit';
import type { GenerationReservation } from '@/library/rateLimit/chatQuota';
import { getChatModel } from '@/library/ai/model';
import ModelChat from '@/components/layout/modelChat';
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

beforeAll(() => {
  // jsdom does not implement element scrolling.
  Element.prototype.scrollTo = () => {};
});

beforeEach(() => {
  resetFakeTokenCount();
  vi.stubEnv('NODE_ENV', 'development');
  rateLimit.decision = ALLOWED;
  quota.decision = undefined;
  resetBrowserAuth();
  silenceServerLogs();
});

afterEach(async () => {
  cleanup();
  await backend?.close();
});

const textbox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
const type = (value: string) => fireEvent.change(textbox(), { target: { value } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ModelChat', () => {
  it('shows the fixed model and no model selector', async () => {
    backend = await startChatBackend(handler);
    render(<ModelChat />);
    expect(screen.getByText('Gemini 3.5 Flash-Lite')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('sends once for a rapid double Enter and renders the streamed Markdown reply', async () => {
    vi.mocked(getChatModel).mockReturnValue(scriptedModel([fixed(textReply('Hello **world**'))]));
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('Hi');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    fireEvent.keyDown(textbox(), { key: 'Enter' });

    await waitFor(() => expect(screen.getByText('world').tagName).toBe('STRONG'));
    expect(backend.requests).toHaveLength(1);
    expect(screen.getAllByText('Hi')).toHaveLength(1);
  });

  it('shows "Response stopped." with Retry when stopped before the first token', async () => {
    const model = scriptedModel([stalling([]), fixed(textReply('Second try.'))]);
    vi.mocked(getChatModel).mockReturnValue(model);
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('Hi');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop generating' });
    // Stop only once the request has reached the (stalling) model, i.e. truly "before the
    // first token" — not while the request body is still being uploaded.
    await waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await act(async () => {
      fireEvent.click(stopButton);
    });

    expect(await screen.findByText('Response stopped.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Second try.')).toBeTruthy();
    expect(screen.queryByText('Response stopped.')).toBeNull();
  });

  it('restores a rejected message into the composer alongside a newer draft', async () => {
    const rejecting: NextApiHandler = async (_req, res) => {
      await sleep(100);
      res.status(400).json({ error: 'Invalid request' });
    };
    backend = await startChatBackend(rejecting);
    render(<ModelChat />);

    type('My long question');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(textbox().value).toBe(''));
    type('A new thought');

    expect((await screen.findByRole('alert')).textContent).toMatch(/too long/);
    await waitFor(() => expect(textbox().value).toContain('My long question'));
    expect(textbox().value).toContain('A new thought');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('clears an actively streaming conversation and it stays cleared', async () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
    vi.mocked(getChatModel).mockReturnValue(scriptedModel([fixed(textReply(words), 15)]));
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('Old conversation');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText(/w3/);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear chat' }));
    });
    await act(() => sleep(300));

    expect(screen.queryByText('Old conversation')).toBeNull();
    expect(screen.queryByText(/w3/)).toBeNull();
    expect(screen.getByText('What can I help you with?')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each([
    ['429', LIMITED, /too quickly.*about 42 seconds/],
    ['503', UNAVAILABLE, /temporarily unavailable/],
  ])(
    'on %s shows the banner, puts the message back in the composer, and offers no Retry',
    async (_label, decision, expected) => {
      rateLimit.decision = decision;
      backend = await startChatBackend(handler);
      render(<ModelChat />);

      type('Please answer this');
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

      expect((await screen.findByRole('alert')).textContent).toMatch(expected);
      await waitFor(() => expect(textbox().value).toBe('Please answer this'));
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(getChatModel).not.toHaveBeenCalled();
    },
  );
});

describe('ModelChat quota rejections from the real route', () => {
  it.each([
    ['minute limit', MINUTE_LIMITED, /too quickly.*try again in about 17 seconds\./],
    [
      'daily quota',
      DAILY_LIMITED,
      /daily message limit\. Your quota resets at midnight UTC, in about 6 hours and 20 minutes\. Your message is back in the box\./,
    ],
  ])(
    'on a %s 429 shows the banner, restores the message, offers no Retry, then recovers',
    async (_label, decision, expected) => {
      const model = scriptedModel([fixed(textReply('Answer after waiting.'))]);
      vi.mocked(getChatModel).mockReturnValue(model);
      quota.decision = decision;
      backend = await startChatBackend(handler);
      render(<ModelChat />);

      type('Please answer this');
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

      expect((await screen.findByRole('alert')).textContent).toMatch(expected);
      await waitFor(() => expect(textbox().value).toBe('Please answer this'));
      // Removed from the conversation: the only copy left is the composer's value.
      await waitFor(() =>
        expect(screen.queryByText('Please answer this', { ignore: 'textarea' })).toBeNull(),
      );
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      await act(() => sleep(200));
      expect(backend.requests).toHaveLength(1); // no automatic resend
      expect(model.doStreamCalls).toHaveLength(0);

      quota.decision = undefined;
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

      expect(await screen.findByText('Answer after waiting.')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(textbox().value).toBe('');
      expect(backend.requests).toHaveLength(2);
    },
  );
});

describe('ModelChat input-budget rejection from the real route', () => {
  it('on a 413 input_budget_exceeded keeps earlier turns, restores the message, offers no Retry', async () => {
    const model = scriptedModel([fixed(textReply('First answer.')), fixed(textReply('Later.'))]);
    vi.mocked(getChatModel).mockReturnValue(model);
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('First question');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('First answer.')).toBeTruthy();

    // SIMULATED preflight count over the anonymous budget (4,000) → the route's genuine 413.
    fakeTokenCount.handler = () => ({ outcome: 'counted', inputTokens: 4_001, durationMs: 1 });
    type('A follow-up that is too long');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Your message could not be sent because it or the conversation is too long. Shorten it or clear the chat.',
    );
    await waitFor(() => expect(textbox().value).toBe('A follow-up that is too long'));
    await waitFor(() =>
      expect(screen.queryByText('A follow-up that is too long', { ignore: 'textarea' })).toBeNull(),
    );
    expect(screen.getByText('First question')).toBeTruthy(); // earlier turns intact
    expect(screen.getByText('First answer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(() => sleep(200));
    expect(backend.requests).toHaveLength(2); // no automatic resend
    expect(model.doStreamCalls).toHaveLength(1); // no provider call for the rejected turn
  });
});

describe('ModelChat authentication errors', () => {
  it('on 401 shows the banner and keeps the message in the composer', async () => {
    browserAuth.session = { access_token: fakeToken('revoked', 'alice') };
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('Please answer this');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /no longer valid.*sign in again/,
    );
    await waitFor(() => expect(textbox().value).toBe('Please answer this'));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(getChatModel).not.toHaveBeenCalled();
  });

  it('when the session cannot be read, sends nothing and keeps the message', async () => {
    browserAuth.session = { access_token: fakeToken('user', 'alice') };
    browserAuth.getSessionError = new AuthRetryableFetchError('Failed to fetch', 0);
    backend = await startChatBackend(handler);
    render(<ModelChat />);

    type('Please answer this');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/connection problem/);
    await waitFor(() => expect(textbox().value).toBe('Please answer this'));
    expect(backend.requests).toHaveLength(0);
  });
});
