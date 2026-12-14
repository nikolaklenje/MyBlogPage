/**
 * Streaming chat endpoint.
 *
 * DEVELOPMENT ONLY until the remaining Phase 3 cost controls (token budgets, a global spend
 * cap) and deployment work are done.
 *
 * Flow: rate limit (per IP, fail closed) → validate → verify identity (Bearer, optional) →
 * resolve model and convert messages (non-billable) → reserve the visitor's quota (per tier,
 * atomic, fail closed) → streamText (server-controlled settings) → UI message stream piped to
 * the Node response as SSE (the format `useChat` consumes).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  convertToModelMessages,
  pipeUIMessageStreamToResponse,
  streamText,
  toUIMessageStream,
} from 'ai';
import type {
  CallWarning,
  FinishReason,
  LanguageModel,
  LanguageModelUsage,
  ModelMessage,
  UIMessageChunk,
} from 'ai';
import { CHAT_CALL_SETTINGS, CHAT_TIMEOUT, getChatModel } from '@/library/ai/model';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import { parseChatRequest } from '@/library/ai/validation';
import { classifyAiError, logAiError } from '@/library/ai/errors';
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TIMEOUT_MESSAGE } from '@/library/ai/chatContract';
import type { ChatErrorCode, ChatErrorResponse } from '@/library/ai/chatContract';
import { resolveRateLimitSubject } from '@/library/rateLimit/clientIp';
import { checkChatRateLimit } from '@/library/rateLimit/chatRateLimit';
import type { RateLimitDecision } from '@/library/rateLimit/chatRateLimit';
import { reserveChatQuota } from '@/library/rateLimit/chatQuota';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';
import { verifyIdentity } from '@/library/auth/verifyIdentity';
import type { IdentityResult } from '@/library/auth/verifyIdentity';

export const config = {
  api: {
    // Rejects oversized payloads with 413 before the handler runs.
    bodyParser: { sizeLimit: '64kb' },
  },
};

// Re-exported so existing tests keep importing it from the route.
export { CHAT_STREAM_ERROR_MESSAGE };

type ErrorResponse = ChatErrorResponse;

export default async function handler(req: NextApiRequest, res: NextApiResponse<ErrorResponse>) {
  if (process.env.NODE_ENV !== 'development') {
    return res.status(404).json({ error: 'Not found' });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Registered before the first `await`: a disconnect during the rate-limit check emits 'close'
  // only once, and a listener added afterwards would miss it and start a billable generation.
  // Later, the signal aborts the provider request, so the model stops generating (and billing
  // for) tokens nobody will read. `writableFinished` is true on normal completion.
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abortController.abort();
  });

  // Resolved once: the same canonical subject keys the IP limiter and the anonymous quota.
  const ipSubject = resolveRateLimitSubject(req);

  // Before validation and before anything billable: every POST consumes a token.
  if (!(await enforceRateLimit(ipSubject, res))) return;

  const parsed = parseChatRequest(req.body);
  if (!parsed.success) {
    console.warn('[chat] invalid request', { issues: parsed.issues });
    return res.status(400).json({ error: 'Invalid request' });
  }

  // After the rate limit (which caps how many auth round trips one IP can cause) and after
  // validation (malformed bodies never cost one). No credentials → anonymous; bad credentials
  // → 401 (never silently anonymous); Auth server trouble → 503. Identity is from Supabase only.
  const identity = await verifyIdentity(req.headers);
  if (!sendIdentityError(identity, res)) return;

  // The client may have left while the rate-limit or identity check was pending.
  if (clientLeft(abortController.signal, 'before generation')) return;

  // Everything that can fail without cost happens before the quota is reserved, so a
  // configuration or conversion error never uses up a visitor's attempt.
  let model: LanguageModel;
  let messages: ModelMessage[];
  try {
    model = getChatModel();
    messages = await convertToModelMessages(parsed.messages);
  } catch (error) {
    logAiError('chat', error);
    return sendErrorResponse(res, error);
  }
  if (clientLeft(abortController.signal, 'before generation')) return;

  // The tier and subject come only from server-side verification, never from the request.
  // `ipSubject` is defined here: `enforceRateLimit` fails closed without one (and '' would
  // fail closed again in the quota store as `invalid-subject`).
  const quotaSubject: QuotaSubject =
    identity.outcome === 'authenticated'
      ? { tier: 'authenticated', userId: identity.userId }
      : { tier: 'anonymous', ipSubject: ipSubject ?? '' };
  if (!(await enforceQuota(quotaSubject, res))) return;

  // A disconnect during the reservation: the attempt stays consumed (no refunds), but no
  // generation starts for a client that is gone.
  if (clientLeft(abortController.signal, 'after quota reservation')) return;

  // The streamText callbacks record what happened; the UI stream's onEnd (which fires exactly
  // once per request) writes the single completion log from this state.
  const generation: GenerationState = {
    startedAt: Date.now(),
    hasError: false,
    aborted: false,
    identity: identity.outcome,
  };

  try {
    const result = streamText({
      model,
      ...CHAT_CALL_SETTINGS, // reasoning + maxOutputTokens: server-controlled only
      instructions: CHAT_INSTRUCTIONS,
      messages,
      maxRetries: 1,
      timeout: CHAT_TIMEOUT,
      abortSignal: abortController.signal,
      // Must be overridden: the SDK default is `console.error(error)`, which would log the
      // raw provider error including the full conversation.
      onError: ({ error }) => {
        if (!generation.hasError) generation.error = error;
        generation.hasError = true;
        logAiError('chat', error);
      },
      onEnd: ({ finishReason, usage, warnings }) => {
        generation.end = { finishReason, usage, warnings };
      },
      // Fires for client disconnects (AbortError) and for timeouts (TimeoutError).
      onAbort: ({ reason }) => {
        generation.aborted = true;
        generation.abortReason = reason;
      },
    });

    const uiStream = toUIMessageStream({
      stream: result.stream,
      sendReasoning: false, // default is true; reasoning text never goes to the browser
      sendSources: false,
      // Errors are logged by `streamText`'s onError above; this only shapes the client message.
      onError: () => CHAT_STREAM_ERROR_MESSAGE,
      onEnd: ({ isCancelled }) => logCompletion(generation, isCancelled === true),
    });

    await pipeUIMessageStreamToResponse({
      response: res,
      stream: sanitizeClientStream(uiStream, generation),
    });
  } catch (error) {
    logAiError('chat', error);
    // Once streaming has started, the status is already sent; just close the connection.
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    return sendErrorResponse(res, error);
  }
}

/** Returns true if the request may proceed; otherwise the response has been sent. */
async function enforceRateLimit(
  subject: string | undefined,
  res: NextApiResponse<ErrorResponse>,
): Promise<boolean> {
  const decision: RateLimitDecision = subject
    ? await checkChatRateLimit(subject)
    : { outcome: 'unavailable', errorKind: 'unexpected', durationMs: 0 };

  if (decision.outcome === 'allowed') return true;

  // Never logs the IP, its HMAC, the Redis key, or error messages.
  if (decision.outcome === 'limited') {
    console.info('[chat] rate limited', {
      source: decision.source,
      durationMs: decision.durationMs,
    });
    // An estimate (end of the current fixed window); a retry at that time may still be limited.
    sendTooManyRequests(res, 'rate_limited', decision.retryAfterSeconds);
    return false;
  }

  console.error('[chat] rate limit unavailable', {
    errorKind: decision.errorKind,
    ...(!subject && { reason: 'no-client-ip' }),
    durationMs: decision.durationMs,
  });
  if (decision.errorKind === 'configuration') {
    res.status(500).json({ error: 'Server configuration error' });
  } else {
    res.status(503).json({ error: 'Service unavailable' });
  }
  return false;
}

/**
 * Reserves one generation attempt against the visitor's tier limits. Returns true if the
 * request may proceed; otherwise the response has been sent. Exactly one reservation per
 * admitted request; it is never refunded (see `CHAT_QUOTA_POLICY`).
 */
async function enforceQuota(
  subject: QuotaSubject,
  res: NextApiResponse<ErrorResponse>,
): Promise<boolean> {
  const decision = await reserveChatQuota(subject);

  // Allowlisted fields only: never the IP, user ID, their HMAC, Redis keys or error messages.
  if (decision.outcome === 'reserved') {
    console.info('[chat] quota reserved', {
      tier: decision.tier,
      clockSkewMs: decision.clockSkewMs,
      durationMs: decision.durationMs,
    });
    return true;
  }

  if (decision.outcome === 'limited') {
    console.info('[chat] quota limited', {
      tier: decision.tier,
      limit: decision.limit,
      retryAfterSeconds: decision.retryAfterSeconds,
      clockSkewMs: decision.clockSkewMs,
      durationMs: decision.durationMs,
    });
    // Exact on the Redis clock (see ChatErrorResponse).
    sendTooManyRequests(
      res,
      decision.limit === 'daily' ? 'daily_quota_exceeded' : 'rate_limited',
      decision.retryAfterSeconds,
    );
    return false;
  }

  console.error('[chat] quota unavailable', {
    tier: decision.tier,
    errorKind: decision.errorKind,
    durationMs: decision.durationMs,
  });
  if (decision.errorKind === 'configuration') {
    res.status(500).json({ error: 'Server configuration error' });
  } else {
    res.status(503).json({ error: 'Service unavailable' });
  }
  return false;
}

const TOO_MANY_REQUESTS_MESSAGES: Record<ChatErrorCode, string> = {
  rate_limited: 'Too many requests',
  daily_quota_exceeded: 'Daily message limit reached',
};

/** Every 429: a safe message, the code, and Retry-After in both the header and the body. */
function sendTooManyRequests(
  res: NextApiResponse<ErrorResponse>,
  code: ChatErrorCode,
  retryAfterSeconds: number,
) {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(429).json({ error: TOO_MANY_REQUESTS_MESSAGES[code], code, retryAfterSeconds });
}

/** True (and logged) if the client has disconnected; the caller must then stop. */
function clientLeft(signal: AbortSignal, stage: 'before generation' | 'after quota reservation') {
  if (signal.aborted) console.info(`[chat] client disconnected ${stage}`);
  return signal.aborted;
}

/** Returns true if the request may proceed; otherwise the error response has been sent. */
function sendIdentityError(
  identity: IdentityResult,
  res: NextApiResponse<ErrorResponse>,
): identity is Extract<IdentityResult, { outcome: 'anonymous' | 'authenticated' }> {
  // Logs only our own enum values and timings: never tokens, user IDs, or Supabase messages.
  if (identity.outcome === 'invalid') {
    console.info('[chat] auth rejected', {
      reason: identity.reason,
      durationMs: identity.durationMs,
    });
    res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  if (identity.outcome === 'unavailable') {
    console.error('[chat] auth unavailable', {
      errorKind: identity.errorKind,
      durationMs: identity.durationMs,
    });
    if (identity.errorKind === 'configuration') {
      res.status(500).json({ error: 'Server configuration error' });
    } else {
      res.status(503).json({ error: 'Service unavailable' });
    }
    return false;
  }
  return true;
}

function sendErrorResponse(res: NextApiResponse<ErrorResponse>, error: unknown) {
  if (classifyAiError(error) === 'configuration') {
    return res.status(500).json({ error: 'Server configuration error' });
  }
  return res.status(500).json({ error: 'Internal server error' });
}

export type GenerationOutcome = 'completed' | 'failed' | 'timed-out' | 'aborted';

type GenerationState = {
  startedAt: number;
  /** Logged as the kind only — never the user ID. */
  identity: 'anonymous' | 'authenticated';
  hasError: boolean;
  error?: unknown;
  aborted: boolean;
  abortReason?: unknown;
  end?: { finishReason: FinishReason; usage: LanguageModelUsage; warnings?: CallWarning[] };
};

/**
 * Why each signal is needed (verified against ai@7.0.181):
 * - `onEnd` also fires after a mid-stream error, with finishReason 'error' — or even 'stop' if
 *   the provider keeps streaming afterwards — so finishReason alone cannot mean "completed".
 * - When the provider fails before streaming, neither `onEnd` nor `onAbort` fires.
 * - Timeouts and disconnects both arrive via `onAbort`; only the reason's name differs.
 * - On a client disconnect the UI stream ends (isCancelled) before `onAbort` may have run.
 */
function resolveOutcome(state: GenerationState, isCancelled: boolean): GenerationOutcome {
  if (isCancelled) return 'aborted';
  if (state.aborted) return isTimeout(state.abortReason) ? 'timed-out' : 'aborted';
  if (state.hasError || !state.end || state.end.finishReason === 'error') return 'failed';
  return 'completed';
}

function isTimeout(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'TimeoutError';
}

/**
 * Shapes the browser-facing stream:
 * - Timeouts: the browser's chat client ignores `abort` chunks, so a server timeout would
 *   otherwise look like a normal completion, and the SDK puts its timeout message (incl. our
 *   budgets) in the chunk's `reason`. Timeouts become a generic `error` chunk (useChat shows
 *   an error and keeps the partial reply); other aborts are forwarded without the reason.
 *   Relies on `onAbort` running before the abort chunk is emitted (verified in ai@7.0.181).
 * - Provider metadata (e.g. Gemini's encrypted `thoughtSignature`) is removed: the text-only
 *   chat doesn't need it in the browser. Revisit when tool calling needs signatures preserved.
 */
function sanitizeClientStream(
  stream: ReadableStream<UIMessageChunk>,
  generation: GenerationState,
): ReadableStream<UIMessageChunk> {
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === 'abort') {
          controller.enqueue(
            isTimeout(generation.abortReason)
              ? { type: 'error', errorText: CHAT_TIMEOUT_MESSAGE }
              : { type: 'abort' },
          );
          return;
        }
        controller.enqueue(withoutProviderMetadata(chunk));
      },
    }),
  );
}

function withoutProviderMetadata(chunk: UIMessageChunk): UIMessageChunk {
  if (!('providerMetadata' in chunk) || chunk.providerMetadata === undefined) return chunk;
  const { providerMetadata: _removed, ...rest } = chunk;
  return rest as UIMessageChunk;
}

/** Metadata only — never message content. Cost/quota tracking builds on this in Phase 3. */
function logCompletion(state: GenerationState, isCancelled: boolean) {
  const outcome = resolveOutcome(state, isCancelled);
  const { end } = state;
  const write = outcome === 'failed' || outcome === 'timed-out' ? console.warn : console.info;

  write('[chat] completion', {
    outcome,
    identity: state.identity,
    ...(outcome === 'failed' && state.hasError && { errorKind: classifyAiError(state.error) }),
    finishReason: end?.finishReason,
    durationMs: Date.now() - state.startedAt,
    // Absent for aborted/timed-out streams: the provider never sent final usage (Phase 3 item).
    inputTokens: end?.usage.inputTokens,
    outputTokens: end?.usage.outputTokens, // includes reasoning tokens
    reasoningTokens: end?.usage.outputTokenDetails.reasoningTokens,
    warnings: end?.warnings?.map((warning) => warning.type),
  });
}
