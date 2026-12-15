import type { ModelMessage } from 'ai';
import { CHAT_MODEL_ID } from '@/library/ai/model';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';

/**
 * Server-only, pure: builds the body for Gemini's `models.countTokens` from the same
 * `ModelMessage[]` the route passes to `streamText` (Task 3.4.2; not yet used by `/api/chat`).
 *
 * The count is only meaningful if `systemInstruction` and `contents` are exactly what the
 * installed Google provider sends for generation. This mirrors `@ai-sdk/google` 4.0.125
 * (`convertToGoogleMessages`) after the AI SDK's own prompt conversion (`ai` 7.0.181), for the
 * text-only shapes this chat produces; `geminiRequest.test.ts` captures the real `streamText`
 * request and fails if they ever diverge:
 *
 * - The instructions become `systemInstruction: { parts: [{ text }] }`.
 * - Each message becomes exactly one content, in order: `user` → `user`, `assistant` →
 *   `model`. Consecutive messages with the same role are NOT merged (two user messages in a
 *   row, e.g. after an aborted reply was dropped, are sent as two user turns).
 * - Each text part becomes one `{ text }` part, keeping multipart boundaries. Empty text parts
 *   in content arrays are dropped (they carry no tokens). Content given as a string becomes one
 *   part, except an empty assistant string, which the provider also drops. A content can end
 *   up with no parts; it is sent like that, exactly as generation would send it.
 *
 * Anything else — system or tool messages, file/image/reasoning/tool parts, provider options
 * (which could add e.g. thought signatures) — throws `GeminiRequestError` instead of producing
 * a count that would miss input. Nothing here comes from the browser except message text: the
 * model and instructions are server constants, and generation settings are not part of a count.
 */

export type GeminiTextPart = { text: string };
export type GeminiContent = { role: 'user' | 'model'; parts: GeminiTextPart[] };

export type GeminiCountTokensRequest = {
  generateContentRequest: {
    model: `models/${typeof CHAT_MODEL_ID}`;
    systemInstruction: { parts: [GeminiTextPart] };
    contents: GeminiContent[];
  };
};

export type GeminiRequestErrorReason =
  | 'empty-conversation'
  | 'unsupported-role'
  | 'unsupported-content'
  | 'unsupported-provider-options';

/** Carries only a fixed reason — never message content — so it is safe to log. */
export class GeminiRequestError extends Error {
  readonly reason: GeminiRequestErrorReason;

  constructor(reason: GeminiRequestErrorReason) {
    super(`Cannot build Gemini request: ${reason}`);
    this.name = 'GeminiRequestError';
    this.reason = reason;
  }
}

export function buildGeminiCountRequest(
  messages: readonly ModelMessage[],
): GeminiCountTokensRequest {
  if (messages.length === 0) throw new GeminiRequestError('empty-conversation');

  return {
    generateContentRequest: {
      model: `models/${CHAT_MODEL_ID}`,
      systemInstruction: { parts: [{ text: CHAT_INSTRUCTIONS }] },
      contents: messages.map(toContent),
    },
  };
}

function toContent(message: ModelMessage): GeminiContent {
  if (message.role !== 'user' && message.role !== 'assistant') {
    throw new GeminiRequestError('unsupported-role');
  }
  if (message.providerOptions != null) throw new GeminiRequestError('unsupported-provider-options');

  const role = message.role === 'user' ? 'user' : 'model';
  const { content } = message;
  if (typeof content === 'string') {
    // The SDK wraps a string in one text part; the provider then drops an empty assistant text.
    return { role, parts: role === 'model' && content === '' ? [] : [{ text: content }] };
  }

  const parts: GeminiTextPart[] = [];
  for (const part of content) {
    if (part.type !== 'text' || typeof part.text !== 'string') {
      throw new GeminiRequestError('unsupported-content');
    }
    if (part.providerOptions != null) throw new GeminiRequestError('unsupported-provider-options');
    if (part.text !== '') parts.push({ text: part.text });
  }
  return { role, parts };
}
