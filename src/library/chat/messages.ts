/**
 * Pure, browser-side chat logic: message text, request-size checks that mirror the server's
 * validation, reply-ending classification, and user-facing error messages.
 *
 * Must only import browser-safe modules (never `@/library/ai/model`, `validation`, `errors`).
 */
import { APICallError } from 'ai';
import type { FinishReason, UIMessage } from 'ai';
import {
  CHAT_ERROR_CODES,
  CHAT_LIMITS,
  CHAT_STREAM_ERROR_MESSAGE,
  CHAT_TIMEOUT_MESSAGE,
} from '@/library/ai/chatContract';
import type { ChatErrorCode } from '@/library/ai/chatContract';
import { ChatAuthSessionError } from '@/library/chat/chatAuth';

export function getMessageText(message: UIMessage): string {
  return message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** Same measure the server uses: total characters of text parts. */
export function getConversationChars(messages: UIMessage[]): number {
  return messages.reduce((sum, message) => sum + getMessageText(message).length, 0);
}

export type SendBlockReason =
  | 'empty'
  | 'message-too-long'
  | 'conversation-too-long'
  | 'too-many-messages';

export type SendCheck = { ok: true } | { ok: false; reason: SendBlockReason };

/**
 * Mirrors the server's limits so the UI can block a request the server would reject (400).
 * The server remains the authority; this only avoids a pointless round trip.
 */
export function checkCanSend(messages: UIMessage[], draft: string): SendCheck {
  if (draft.trim().length === 0) return { ok: false, reason: 'empty' };
  if (draft.length > CHAT_LIMITS.maxUserMessageChars) {
    return { ok: false, reason: 'message-too-long' };
  }
  if (messages.length + 1 > CHAT_LIMITS.maxMessages) {
    return { ok: false, reason: 'too-many-messages' };
  }
  if (getConversationChars(messages) + draft.length > CHAT_LIMITS.maxTotalChars) {
    return { ok: false, reason: 'conversation-too-long' };
  }
  return { ok: true };
}

export const SEND_BLOCK_MESSAGES: Record<Exclude<SendBlockReason, 'empty'>, string> = {
  'message-too-long': `Messages are limited to ${CHAT_LIMITS.maxUserMessageChars.toLocaleString('en-US')} characters.`,
  'conversation-too-long':
    'This conversation has reached its length limit. Clear the chat to continue.',
  'too-many-messages':
    'This conversation has reached its message limit. Clear the chat to continue.',
};

/**
 * How an assistant reply ended, from useChat's `onFinish` event.
 * - `stopped`: the user pressed stop (`isAbort` is only set by the client's own abort).
 * - `interrupted`: the stream ended without a `finish` chunk and nobody stopped it — e.g. a
 *   connection drop, or a server abort (the client ignores `abort` chunks).
 * - `truncated`: the model hit the output-token limit.
 * - `failed`: an error chunk or request error (useChat also exposes it as `error`).
 */
export type ReplyEnding = 'completed' | 'stopped' | 'interrupted' | 'truncated' | 'failed';

export function classifyReplyEnding(event: {
  isAbort: boolean;
  isError: boolean;
  finishReason?: FinishReason;
}): ReplyEnding {
  if (event.isError) return 'failed';
  if (event.isAbort) return 'stopped';
  if (event.finishReason === undefined) return 'interrupted';
  if (event.finishReason === 'length') return 'truncated';
  if (event.finishReason === 'error') return 'failed';
  return 'completed';
}

export const REPLY_ENDING_NOTES: Partial<Record<ReplyEnding, string>> = {
  stopped: 'Response stopped.',
  interrupted: 'The response was interrupted.',
  truncated: 'The response was cut off at the length limit.',
};

/**
 * Which visible message a finished reply's ending belongs to. If the reply never produced a
 * visible assistant message (e.g. stopped before the first token), the ending is attached to
 * the user turn it answered, so the UI can still show feedback and offer a retry.
 */
export function getEndingTargetId(
  reply: UIMessage,
  messages: readonly UIMessage[],
): string | undefined {
  if (messages.some((message) => message.id === reply.id)) return reply.id;
  const last = messages.at(-1);
  return last?.role === 'user' ? last.id : undefined;
}

/** Puts a rejected message back in the composer without discarding a draft typed meanwhile. */
export function mergeRejectedIntoDraft(rejected: string, currentDraft: string): string {
  if (currentDraft.trim().length === 0) return rejected;
  if (currentDraft.includes(rejected)) return currentDraft;
  return `${rejected}\n\n${currentDraft}`;
}

/**
 * Errors for which the server did not process the turn, so the user message is returned to
 * the composer (and removed from history) instead of offering Retry:
 * 400/413 too long (edit it); 401 sign-in rejected; 429 rate limited and 503 unavailable
 * (send it again later); and a session that could not be read before sending (no request).
 */
const REJECTED_STATUS_CODES: ReadonlySet<number> = new Set([400, 401, 413, 429, 503]);

export function isRejectedRequest(error: Error): boolean {
  if (error instanceof ChatAuthSessionError) return true;
  return (
    APICallError.isInstance(error) &&
    error.statusCode !== undefined &&
    REJECTED_STATUS_CODES.has(error.statusCode)
  );
}

/** For a 401 and for an unusable stored session: no automatic recovery, the user signs in. */
const SIGN_IN_AGAIN_MESSAGE =
  'Your sign-in is no longer valid. Your message is back in the box — please sign in again.';

/**
 * Largest `retryAfterSeconds` accepted per 429 kind. Only an allowlisted
 * `daily_quota_exceeded` code unlocks the full day (the quota resets at 00:00 UTC); a missing
 * or unknown code keeps the short-term limit, so it cannot enable the extended range.
 */
const MAX_RETRY_AFTER_SECONDS = { shortTerm: 3_600, daily: 86_400 } as const;

export type RateLimitDetails = { code?: ChatErrorCode; retryAfterSeconds?: number };

function isChatErrorCode(value: unknown): value is ChatErrorCode {
  return CHAT_ERROR_CODES.some((code) => code === value);
}

/**
 * Reads a 429 body once. The body is untrusted text, so only two fields are used, and only
 * when valid: `code` (allowlisted, else absent) and `retryAfterSeconds` (an integer in
 * (0, max] for that code, else absent). Anything else, including `error`, is ignored.
 * Older bodies without a code are still read (short-term range).
 */
export function readRateLimitDetails(responseBody: string | undefined): RateLimitDetails {
  if (!responseBody) return {};
  let body: unknown;
  try {
    body = JSON.parse(responseBody);
  } catch {
    return {};
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};

  const code = 'code' in body && isChatErrorCode(body.code) ? body.code : undefined;
  const max =
    code === 'daily_quota_exceeded'
      ? MAX_RETRY_AFTER_SECONDS.daily
      : MAX_RETRY_AFTER_SECONDS.shortTerm;
  const seconds = 'retryAfterSeconds' in body ? body.retryAfterSeconds : undefined;
  const retryAfterSeconds =
    typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= max
      ? seconds
      : undefined;
  return { ...(code && { code }), ...(retryAfterSeconds && { retryAfterSeconds }) };
}

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;

/**
 * A wait in readable units, never shorter than the real one: under a minute in seconds;
 * otherwise rounded UP to the minute, as hours and/or minutes (86,400 s → "24 hours").
 */
export function formatWaitDuration(seconds: number): string {
  if (seconds < 60) return plural(seconds, 'second');
  const totalMinutes = Math.ceil(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return plural(minutes, 'minute');
  if (minutes === 0) return plural(hours, 'hour');
  return `${plural(hours, 'hour')} and ${plural(minutes, 'minute')}`;
}

function describeRateLimit(error: APICallError): string {
  const { code, retryAfterSeconds: seconds } = readRateLimitDetails(error.responseBody);
  if (code === 'daily_quota_exceeded') {
    // Exact on the server's clock; without a valid value, no duration is invented.
    const when = seconds === undefined ? '' : `, in about ${formatWaitDuration(seconds)}`;
    return `You've reached your daily message limit. Your quota resets at midnight UTC${when}. Your message is back in the box.`;
  }
  // `rate_limited`, or an older/unknown body: the short-term message.
  const wait =
    // An estimate from the server: the sliding window can still reject a retry sent right then.
    seconds === undefined ? 'in a moment' : `in about ${plural(seconds, 'second')}`;
  return `You're sending messages too quickly. Your message is back in the box — try again ${wait}.`;
}

/**
 * Maps any chat error to a fixed, user-facing message. Never shows `error.message` for unknown
 * errors: for HTTP errors it is the raw response body.
 */
export function describeChatError(error: Error): string {
  if (APICallError.isInstance(error)) {
    if (error.statusCode === 401) return SIGN_IN_AGAIN_MESSAGE;
    if (error.statusCode === 429) return describeRateLimit(error);
    if (error.statusCode === 503) {
      return 'The chat is temporarily unavailable. Your message is back in the box — please try again shortly.';
    }
    if (isRejectedRequest(error)) {
      return 'Your message could not be sent because it or the conversation is too long. Shorten it or clear the chat.';
    }
    if (error.statusCode === 404) return 'The chat is not available right now.';
    return 'Something went wrong on our side. Please try again.';
  }
  if (error instanceof ChatAuthSessionError) {
    return error.kind === 'unavailable'
      ? "We couldn't confirm your sign-in because of a connection problem. Your message is back in the box — please try again."
      : SIGN_IN_AGAIN_MESSAGE;
  }
  if (error.message === CHAT_TIMEOUT_MESSAGE) {
    return 'The assistant took too long to respond. You can retry.';
  }
  if (error.message === CHAT_STREAM_ERROR_MESSAGE) {
    return 'The assistant could not complete the response. You can retry.';
  }
  if (error instanceof TypeError) {
    return 'Network error. Check your connection and try again.';
  }
  return 'Something went wrong. Please try again.';
}
