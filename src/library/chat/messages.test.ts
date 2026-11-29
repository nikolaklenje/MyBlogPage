import { APICallError } from 'ai';
import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  CHAT_LIMITS,
  CHAT_STREAM_ERROR_MESSAGE,
  CHAT_TIMEOUT_MESSAGE,
} from '@/library/ai/chatContract';
import {
  checkCanSend,
  classifyReplyEnding,
  describeChatError,
  getConversationChars,
  getEndingTargetId,
  getMessageText,
  isRejectedRequest,
  readRetryAfterSeconds,
  mergeRejectedIntoDraft,
} from '@/library/chat/messages';

const msg = (role: UIMessage['role'], text: string): UIMessage => ({
  id: `${role}-${Math.random()}`,
  role,
  parts: [{ type: 'step-start' }, { type: 'text', text }],
});

const httpError = (statusCode: number, responseBody = '{"error":"Invalid request"}') =>
  new APICallError({
    message: responseBody,
    url: '/api/chat',
    requestBodyValues: undefined,
    statusCode,
    responseBody,
  });

describe('getMessageText / getConversationChars', () => {
  it('joins text parts and ignores other parts', () => {
    const message: UIMessage = {
      id: 'a',
      role: 'assistant',
      parts: [{ type: 'step-start' }, { type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' }],
    };
    expect(getMessageText(message)).toBe('Hello');
  });

  it('counts characters across the conversation like the server does', () => {
    expect(getConversationChars([msg('user', 'abc'), msg('assistant', 'de')])).toBe(5);
  });
});

describe('checkCanSend (mirrors server validation)', () => {
  it('accepts a normal message', () => {
    expect(checkCanSend([], 'Hello')).toEqual({ ok: true });
  });

  it('rejects empty and whitespace-only drafts', () => {
    expect(checkCanSend([], '')).toEqual({ ok: false, reason: 'empty' });
    expect(checkCanSend([], '   \n')).toEqual({ ok: false, reason: 'empty' });
  });

  it('enforces the per-message limit at the exact boundary', () => {
    expect(checkCanSend([], 'a'.repeat(CHAT_LIMITS.maxUserMessageChars)).ok).toBe(true);
    expect(checkCanSend([], 'a'.repeat(CHAT_LIMITS.maxUserMessageChars + 1))).toEqual({
      ok: false,
      reason: 'message-too-long',
    });
  });

  it('enforces the total conversation length including the draft', () => {
    const history = [msg('user', 'a'.repeat(CHAT_LIMITS.maxTotalChars - 5))];
    expect(checkCanSend(history, 'abcde').ok).toBe(true);
    expect(checkCanSend(history, 'abcdef')).toEqual({ ok: false, reason: 'conversation-too-long' });
  });

  it('enforces the message-count limit including the new message', () => {
    const full = Array.from({ length: CHAT_LIMITS.maxMessages }, () => msg('user', 'x'));
    expect(checkCanSend(full.slice(1), 'hi').ok).toBe(true);
    expect(checkCanSend(full, 'hi')).toEqual({ ok: false, reason: 'too-many-messages' });
  });
});

describe('classifyReplyEnding', () => {
  it.each([
    [{ isAbort: false, isError: false, finishReason: 'stop' as const }, 'completed'],
    [{ isAbort: true, isError: false, finishReason: undefined }, 'stopped'],
    [{ isAbort: false, isError: false, finishReason: undefined }, 'interrupted'],
    [{ isAbort: false, isError: false, finishReason: 'length' as const }, 'truncated'],
    [{ isAbort: false, isError: true, finishReason: undefined }, 'failed'],
    [{ isAbort: false, isError: false, finishReason: 'error' as const }, 'failed'],
  ])('%o → %s', (event, expected) => {
    expect(classifyReplyEnding(event)).toBe(expected);
  });
});

describe('describeChatError', () => {
  it('maps validation rejections (400/413) to an actionable message', () => {
    for (const status of [400, 413]) {
      const error = httpError(status, 'Body exceeded 64kb limit');
      expect(isRejectedRequest(error)).toBe(true);
      expect(describeChatError(error)).toMatch(/too long/);
    }
  });

  it('treats 429 and 503 as rejected (message returns to the composer, no Retry)', () => {
    expect(isRejectedRequest(httpError(429))).toBe(true);
    expect(isRejectedRequest(httpError(503))).toBe(true);
  });

  it('shows the server-provided wait for 429, and a generic wait if the body is unusable', () => {
    const body = (retryAfterSeconds: unknown) =>
      JSON.stringify({ error: 'Too many requests', retryAfterSeconds });
    expect(describeChatError(httpError(429, body(42)))).toMatch(/too quickly.*in about 42 seconds/);
    expect(describeChatError(httpError(429, body(1)))).toMatch(/in about 1 second\./);
    expect(describeChatError(httpError(429, 'not json'))).toMatch(/in a moment/);
    expect(describeChatError(httpError(503))).toMatch(/temporarily unavailable/);
  });

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['null', undefined],
    ['{"retryAfterSeconds":"42"}', undefined],
    ['{"retryAfterSeconds":0}', undefined],
    ['{"retryAfterSeconds":1.5}', undefined],
    ['{"retryAfterSeconds":3601}', undefined],
    ['{"retryAfterSeconds":60}', 60],
  ])('readRetryAfterSeconds(%j) → %j', (input, expected) => {
    expect(readRetryAfterSeconds(input)).toBe(expected);
  });

  it('maps server-sent stream errors to their user-facing text', () => {
    expect(describeChatError(new Error(CHAT_TIMEOUT_MESSAGE))).toMatch(/took too long/);
    expect(describeChatError(new Error(CHAT_STREAM_ERROR_MESSAGE))).toMatch(/could not complete/);
  });

  it('maps network failures', () => {
    expect(describeChatError(new TypeError('Failed to fetch'))).toMatch(/Network error/);
  });

  it('never shows raw error content for unknown or server errors', () => {
    const leaky = 'SECRET stack trace at /var/task/chat.js';
    expect(describeChatError(new Error(leaky))).not.toContain('SECRET');
    expect(describeChatError(httpError(500, leaky))).not.toContain('SECRET');
    expect(isRejectedRequest(httpError(500))).toBe(false);
  });
});

describe('getEndingTargetId', () => {
  it('uses the reply itself when it is visible', () => {
    const user = msg('user', 'Hi');
    const reply = msg('assistant', 'Hello');
    expect(getEndingTargetId(reply, [user, reply])).toBe(reply.id);
  });

  it('falls back to the answered user turn when the reply never appeared', () => {
    const user = msg('user', 'Hi');
    expect(getEndingTargetId(msg('assistant', ''), [user])).toBe(user.id);
  });

  it('returns nothing when there is no user turn to attach to (e.g. after a clear)', () => {
    expect(getEndingTargetId(msg('assistant', ''), [])).toBeUndefined();
  });
});

describe('mergeRejectedIntoDraft', () => {
  it('restores the rejected message into an empty composer', () => {
    expect(mergeRejectedIntoDraft('Long question', '')).toBe('Long question');
    expect(mergeRejectedIntoDraft('Long question', '  ')).toBe('Long question');
  });

  it('keeps a draft typed meanwhile, with the rejected message first', () => {
    expect(mergeRejectedIntoDraft('Long question', 'New thought')).toBe(
      'Long question\n\nNew thought',
    );
  });

  it('does not duplicate the rejected message if it is already in the draft', () => {
    expect(mergeRejectedIntoDraft('Long question', 'Long question')).toBe('Long question');
  });
});
