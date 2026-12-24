/**
 * Streaming chat endpoint.
 *
 * DEVELOPMENT ONLY until the remaining Phase 3 cost controls (Task 3.6) and deployment work are
 * done.
 *
 * Flow: rate limit (per IP, fail closed) → validate → verify identity (Bearer, optional) →
 * tier → token policy → resolve model and convert messages (non-billable) → count admission
 * (emergency switch, then read-only visitor pre-check + one global counting attempt; atomic,
 * fail closed) → count input tokens with Gemini `countTokens` (fail closed) → enforce the
 * tier's input budget (413) → generation reservation (emergency switch again, then visitor +
 * global generation limits + the daily estimated-cost budget, reserving this request's cost;
 * atomic, fail closed) → streamText with the tier's output cap
 * (server-controlled settings, no SDK retries) → UI message stream piped to the Node response
 * as SSE (the format `useChat` consumes).
 *
 * Emergency switch (Task 3.6.2): both scripts read the environment's control key first; unless
 * it is exactly 'enabled' the stage refuses with a generic 503 and reserves nothing. Once the
 * switch is off, every later admission or reservation refuses; a request that already holds a
 * generation reservation still streams (no active cancellation).
 *
 * Quota rejections at both stages: the visitor's own limit → 429 (`rate_limited` /
 * `daily_quota_exceeded`); application-wide capacity, including the spending budget (an
 * advisory check at count admission, Task 3.6.3b, and the authoritative one at the reservation,
 * Task 3.6.3a) → 503 `capacity_exhausted`. Inconsistent spending accounting fails closed with
 * the generic 503 at either stage. An admission refusal comes before the token count, so an
 * over-budget input is then answered 503 rather than 413. Neither stage refunds: a counting attempt stays used after a
 * count failure, a 413, a later rejection or a disconnect; a generation attempt and its
 * reserved estimated cost stay used after a provider failure, a timeout or a disconnect.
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
import { CHAT_CALL_SETTINGS, CHAT_MODEL_ID, CHAT_TIMEOUT, getChatModel } from '@/library/ai/model';
import { CHAT_MODEL_PRICING } from '@/library/ai/pricing';
import { observeGenerationCost } from '@/library/ai/costObservation';
import { CHAT_INSTRUCTIONS } from '@/library/ai/prompts';
import { parseChatRequest } from '@/library/ai/validation';
import { classifyAiError, logAiError } from '@/library/ai/errors';
import {
  CAPACITY_EXHAUSTED_CODE,
  CAPACITY_EXHAUSTED_MESSAGE,
  CHAT_STREAM_ERROR_MESSAGE,
  CHAT_TIMEOUT_MESSAGE,
  INPUT_BUDGET_EXCEEDED_CODE,
} from '@/library/ai/chatContract';
import type { ChatErrorCode, ChatErrorResponse } from '@/library/ai/chatContract';
import { CHAT_TOKEN_POLICY } from '@/library/ai/tokenPolicy';
import type { ChatTokenLimits } from '@/library/ai/tokenPolicy';
import { countChatTokens } from '@/library/ai/tokenCount';
import type { TokenCountUnavailableKind } from '@/library/ai/tokenCount';
import { resolveRateLimitSubject } from '@/library/rateLimit/clientIp';
import { checkChatRateLimit } from '@/library/rateLimit/chatRateLimit';
import type { RateLimitDecision } from '@/library/rateLimit/chatRateLimit';
import { reserveGeneration } from '@/library/rateLimit/chatQuota';
import type {
  GenerationReservation,
  QuotaSubject,
  QuotaUnavailableKind,
} from '@/library/rateLimit/chatQuota';
import { admitTokenCount } from '@/library/rateLimit/chatAdmission';
import type { CountAdmissionDecision } from '@/library/rateLimit/chatAdmission';
import type { ChatQuotaTier } from '@/library/rateLimit/policy';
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
  // only once, and a listener added afterwards would miss it and start a generation nobody
  // reads. Later, the signal aborts the provider request, which stops further generation.
  // Whether a cancelled stream is billed depends on when it is cancelled: not before the first
  // chunk; afterwards, input and output up to the last delivered chunk may be (ARCHITECTURE G).
  // `writableFinished` is true on normal completion.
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

  // The tier comes only from server-side verification (a Supabase anonymous sign-in is
  // 'anonymous'), never from the request. The same tier selects the token budgets below and
  // keys the quota reservation.
  const tier: ChatQuotaTier = identity.outcome;
  const tokenLimits: ChatTokenLimits = CHAT_TOKEN_POLICY.tiers[tier];

  // Built once, from the same `identity.outcome` as `tier`, and used by both quota stages.
  // `ipSubject` is defined here: `enforceRateLimit` fails closed without one (and '' would
  // fail closed again in the quota store as `invalid-subject`).
  const quotaSubject: QuotaSubject =
    identity.outcome === 'authenticated'
      ? { tier: 'authenticated', userId: identity.userId }
      : { tier: 'anonymous', ipSubject: ipSubject ?? '' };

  // Everything that can fail without cost happens before any quota is used, so a
  // configuration or conversion failure consumes neither a counting nor a generation attempt.
  let model: LanguageModel;
  let messages: ModelMessage[];
  try {
    model = getChatModel();
    messages = await convertToModelMessages(parsed.messages);
  } catch (error) {
    logAiError('chat', error);
    return sendErrorResponse(res, error);
  }
  if (clientLeft(abortController.signal, 'before count admission')) return;

  // One random ID per request from here on, to correlate this request's admission, token-count,
  // reservation and completion logs (Task 3.6.4). Server-generated only: never read from the
  // request, never derived from the visitor, never stored in Redis or sent to the browser.
  const requestId = newRequestId();

  // One global counting attempt, and ADVISORY read-only checks of the visitor's own quota and of
  // today's spending (a visitor already limited, or a budget that cannot fit even the tier's
  // smallest reservation, costs no `countTokens` call). The final decision is the generation
  // reservation below: concurrent requests can all pass this pre-check.
  const admission = await admitTokenCount(quotaSubject);
  if (!handleQuotaStage('count admission', admission, abortController.signal, res, requestId)) {
    return;
  }

  // Exactly one provider-calculated preflight count of the request generation will send
  // (instructions + every converted message). The route's signal cancels it on disconnect.
  // Over budget → 413; counting unavailable → fail closed. Either way the counting attempt
  // stays used and no generation attempt is reserved.
  const preflight = await enforceInputBudget(
    messages,
    tier,
    tokenLimits,
    abortController.signal,
    res,
    requestId,
  );
  if (preflight === undefined) return;

  // The only decision that admits a generation: the visitor's limits, the global generation
  // limits and the daily spending budget, checked and reserved together. The estimated cost is
  // computed inside from this provider count and the verified tier (never from the request).
  // Only `reserved` reaches streamText.
  const reservation = await reserveGeneration(quotaSubject, preflight.inputTokens);
  const proceed = handleQuotaStage(
    'generation reservation',
    reservation,
    abortController.signal,
    res,
    requestId,
  );
  // Only a confirmed reservation gets a completion event (a timeout or an uncertain reply is
  // `unavailable`, never `reserved`).
  if (reservation.outcome !== 'reserved') return;

  // The streamText callbacks record what happened; exactly one terminal path (the UI stream's
  // onEnd, the catch below, or the not-started path) writes the completion log from this state.
  const generation: GenerationState = {
    requestId,
    startedAt: Date.now(),
    hasError: false,
    aborted: false,
    identity: tier,
    preflightInputTokens: preflight.inputTokens,
    maxOutputTokens: tokenLimits.maxOutputTokens,
    reservedCostNanoUsd: reservation.reservedCostNanoUsd,
    completionAttempted: false,
  };

  // Reserved, but the client left while the reservation was pending (`handleQuotaStage` has
  // logged the disconnect). The reservation and its estimated cost stay used (no refunds);
  // nothing is generated.
  if (!proceed) {
    logCompletionOnce(generation, () => 'not-started');
    return;
  }

  try {
    const result = streamText({
      model,
      ...CHAT_CALL_SETTINGS, // reasoning: server-controlled only
      // After the spread, so the tier's cap always wins over the default. Covers reasoning and
      // answer tokens; enforced by the provider.
      maxOutputTokens: tokenLimits.maxOutputTokens,
      instructions: CHAT_INSTRUCTIONS,
      messages, // the same messages that were counted
      // No SDK retries: one reservation → one provider call from us. Not a billing cap: Google
      // does not bill 4xx/5xx errors (they count against quota), but a stream cancelled after
      // its first chunk may be billed up to the last delivered chunk.
      maxRetries: 0,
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
      onEnd: ({ isCancelled }) =>
        logCompletionOnce(generation, () => resolveOutcome(generation, isCancelled === true)),
    });

    await pipeUIMessageStreamToResponse({
      response: res,
      stream: sanitizeClientStream(uiStream, generation),
    });
  } catch (error) {
    logAiError('chat', error);
    // A synchronous streamText or piping failure: the terminal event, unless onEnd already wrote
    // it (the guard makes this a no-op then).
    if (!generation.hasError) {
      generation.hasError = true;
      generation.error = error;
    }
    logCompletionOnce(generation, () => 'failed');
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

type QuotaStage = 'count admission' | 'generation reservation';

/**
 * One handler for both quota stages, so they map identically. Returns true only for the
 * stage's success outcome (`admitted` / `reserved`) with the client still connected;
 * otherwise the response has been sent — or deliberately not, if the client left during the
 * Redis call (the attempt, if one was taken, stays used: no refunds).
 *
 * - visitor-limited → 429 `rate_limited` (minute) / `daily_quota_exceeded` (daily)
 * - capacity-limited → 503 `capacity_exhausted` (one schema and message for every stage and window)
 * - disabled (emergency switch off or missing) → 503 with the generic unavailable body: no
 *   Retry-After (recovery time unknown), no code, nothing that tells it apart from an outage
 * - unavailable → 500 (configuration) / 503 (anything else), generic bodies
 *
 * Logs one entry per stage under a single label, allowlisted fields only: never the IP, the
 * user ID, their HMAC, Redis keys or error messages. `outcome` tells visitor limits, shared
 * capacity and infrastructure failures apart.
 */
function handleQuotaStage(
  stage: QuotaStage,
  decision: CountAdmissionDecision | GenerationReservation,
  signal: AbortSignal,
  res: NextApiResponse<ErrorResponse>,
  requestId: string | undefined,
): boolean {
  logSafely('quota', requestId, () => logQuotaDecision(stage, decision, requestId));
  const passed = decision.outcome === 'admitted' || decision.outcome === 'reserved';
  if (clientLeft(signal, `after ${stage}`, requestId)) return false;
  if (passed) return true;

  switch (decision.outcome) {
    case 'visitor-limited':
      // Exact on the Redis clock (see ChatErrorResponse).
      sendTooManyRequests(
        res,
        decision.limit === 'daily' ? 'daily_quota_exceeded' : 'rate_limited',
        decision.retryAfterSeconds,
      );
      return false;
    case 'capacity-limited':
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      res.status(503).json({
        error: CAPACITY_EXHAUSTED_MESSAGE,
        code: CAPACITY_EXHAUSTED_CODE,
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      return false;
    case 'disabled':
      res.status(503).json({ error: 'Service unavailable' });
      return false;
    case 'unavailable':
      sendQuotaUnavailable(res, decision.errorKind);
      return false;
  }
}

function logQuotaDecision(
  stage: QuotaStage,
  decision: CountAdmissionDecision | GenerationReservation,
  requestId: string | undefined,
) {
  const label = `[chat] ${stage}`;
  const { outcome, tier, durationMs } = decision;
  const id = requestId === undefined ? {} : { requestId };
  switch (decision.outcome) {
    case 'admitted':
      console.info(label, {
        ...id,
        outcome,
        tier,
        globalUsedToday: decision.globalUsedToday,
        clockSkewMs: decision.clockSkewMs,
        durationMs,
      });
      return;
    case 'reserved':
      // The estimate this request reserved — never the budget, what is left of it, or the ledger.
      console.info(label, {
        ...id,
        outcome,
        tier,
        reservedCostNanoUsd: decision.reservedCostNanoUsd,
        clockSkewMs: decision.clockSkewMs,
        durationMs,
      });
      return;
    case 'visitor-limited':
    case 'capacity-limited':
      // Shared capacity running out affects every visitor: worth a warning, unlike one
      // visitor reaching their own limit.
      (outcome === 'capacity-limited' ? console.warn : console.info)(label, {
        ...id,
        outcome,
        tier,
        limit: decision.limit,
        retryAfterSeconds: decision.retryAfterSeconds,
        clockSkewMs: decision.clockSkewMs,
        durationMs,
      });
      return;
    case 'disabled':
      // An operator's shutdown is expected (warn); a missing switch needs an operator (error).
      // Never the key or the stored value.
      (decision.reason === 'switch-off' ? console.warn : console.error)(label, {
        ...id,
        outcome,
        tier,
        reason: decision.reason,
        durationMs,
      });
      return;
    case 'unavailable':
      console.error(label, { ...id, outcome, tier, errorKind: decision.errorKind, durationMs });
      return;
  }
}

function sendQuotaUnavailable(
  res: NextApiResponse<ErrorResponse>,
  errorKind: QuotaUnavailableKind,
) {
  if (errorKind === 'configuration') {
    res.status(500).json({ error: 'Server configuration error' });
  } else {
    res.status(503).json({ error: 'Service unavailable' });
  }
}

/**
 * Counts the conversation once and enforces the tier's input budget. Returns the preflight
 * result if generation may proceed; otherwise `undefined`, with the response already sent —
 * or deliberately not sent when the client has disconnected (there is no one to send it to).
 * Logs allowlisted fields only: tier, outcome, counts, budget, fixed kinds, status, duration.
 */
async function enforceInputBudget(
  messages: ModelMessage[],
  tier: ChatQuotaTier,
  limits: ChatTokenLimits,
  signal: AbortSignal,
  res: NextApiResponse<ErrorResponse>,
  requestId: string | undefined,
): Promise<{ inputTokens: number } | undefined> {
  const { maxInputTokens } = limits;
  const count = await countChatTokens(messages, { signal });
  const id = requestId === undefined ? {} : { requestId };

  if (count.outcome === 'aborted') {
    logSafely('token-count', requestId, () =>
      console.info('[chat] client disconnected during token count', {
        ...id,
        tier,
        durationMs: count.durationMs,
      }),
    );
    return undefined;
  }

  if (count.outcome === 'unavailable') {
    logSafely('token-count', requestId, () =>
      console.error('[chat] token count unavailable', {
        ...id,
        tier,
        errorKind: count.errorKind,
        ...(count.httpStatus !== undefined && { httpStatus: count.httpStatus }),
        durationMs: count.durationMs,
      }),
    );
    // The client may have left meanwhile; then there is nobody to answer.
    if (signal.aborted) return undefined;
    const status = TOKEN_COUNT_FAILURE_STATUS[count.errorKind];
    res.status(status).json({ error: TOKEN_COUNT_FAILURE_MESSAGES[status] });
    return undefined;
  }

  const { inputTokens } = count;
  // Exactly the budget is allowed; one token more is not.
  const withinBudget = inputTokens <= maxInputTokens;
  logSafely('token-count', requestId, () =>
    console.info(withinBudget ? '[chat] token count' : '[chat] input budget exceeded', {
      ...id,
      tier,
      inputTokens,
      maxInputTokens,
      durationMs: count.durationMs,
    }),
  );
  if (clientLeft(signal, 'after token count', requestId)) return undefined;
  if (!withinBudget) {
    // The budget only — never the count, the provider reply or any submitted content.
    res.status(413).json({
      error: 'Conversation too long',
      code: INPUT_BUDGET_EXCEEDED_CODE,
      maxInputTokens,
    });
    return undefined;
  }
  return { inputTokens };
}

/**
 * Counting failures fail closed. 503: the provider or network (including an upstream Gemini
 * 429 — the project's limit, not the visitor's, so no Retry-After and no rate-limit code).
 * 500: our own configuration (missing key) or a defect (a message shape the builder can't
 * count after validation, or a bug in the client); retrying won't help.
 */
const TOKEN_COUNT_FAILURE_STATUS: Record<TokenCountUnavailableKind, 500 | 503> = {
  configuration: 500,
  'unsupported-request': 500,
  unexpected: 500,
  timeout: 503,
  network: 503,
  redirect: 503,
  'rate-limited': 503,
  'provider-error': 503,
  'invalid-response': 503,
};

const TOKEN_COUNT_FAILURE_MESSAGES = {
  500: 'Internal server error',
  503: 'Service unavailable',
} as const;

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
function clientLeft(
  signal: AbortSignal,
  stage:
    | 'before generation'
    | 'before count admission'
    | 'after token count'
    | `after ${QuotaStage}`,
  requestId?: string,
) {
  if (signal.aborted) {
    // The ID only from count admission on; earlier stages have none (and log nothing new).
    logSafely('disconnect', requestId, () =>
      console.info(
        `[chat] client disconnected ${stage}`,
        ...(requestId === undefined ? [] : [{ requestId }]),
      ),
    );
  }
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

export type GenerationOutcome = 'completed' | 'failed' | 'timed-out' | 'aborted' | 'not-started';

/** Request-local: one per confirmed reservation, never shared between requests. */
type GenerationState = {
  /** Correlates this request's logs; absent only if ID generation failed. */
  requestId: string | undefined;
  startedAt: number;
  /** The verified tier, logged as the kind only — never the user ID. */
  identity: ChatQuotaTier;
  /** Gemini's preflight count of this request, to compare with reported usage later. */
  preflightInputTokens: number;
  maxOutputTokens: number;
  /** Exactly what the reservation added to the spending ledger (`reserveGeneration`). */
  reservedCostNanoUsd: number;
  /** Set before the first (and only) completion attempt by any terminal path. */
  completionAttempted: boolean;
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

/**
 * The single terminal event of a confirmed reservation, whichever path ends the request first:
 * the UI stream's onEnd (completed / failed / aborted / timed-out), the route's catch (failed),
 * or the post-reservation disconnect (not-started). The guard is set BEFORE anything that could
 * throw, so a failing observation or logger can never lead to a second attempt. Never throws:
 * a failure here must not change the stream, the response or any reservation.
 */
function logCompletionOnce(state: GenerationState, resolve: () => GenerationOutcome) {
  if (state.completionAttempted) return;
  state.completionAttempted = true;
  logSafely('completion', state.requestId, () => writeCompletion(state, resolve()));
}

/**
 * Metadata only, built field by field from validated primitives (ADR-17; Task 3.6.4): never
 * message content, provider objects, raw usage, provider strings or error messages. Token counts
 * only when the usage was validated (`reported`, or `unpriced` — complete but with an unpriced
 * cache write): otherwise they may be the provider's placeholder zeros or malformed, and
 * `usageStatus` says why they are absent. Usage-based costs only when `reported`. Estimates, not
 * Google's bill.
 */
function writeCompletion(state: GenerationState, outcome: GenerationOutcome) {
  const { end } = state;
  const usage = end?.usage;
  const observation = observeGenerationCost(state.reservedCostNanoUsd, usage);
  const validUsage =
    usage !== undefined &&
    (observation.usageStatus === 'reported' || observation.usageStatus === 'unpriced');
  const reported = observation.usageStatus === 'reported' ? observation : undefined;
  const finishReason = end !== undefined ? allowlistedFinishReason(end.finishReason) : undefined;
  const warnings = end?.warnings?.map((warning) => allowlistedWarningType(warning?.type));

  const entry = {
    ...(state.requestId !== undefined && { requestId: state.requestId }),
    outcome,
    identity: state.identity,
    model: CHAT_MODEL_ID,
    pricingVerifiedOn: CHAT_MODEL_PRICING.verifiedOn,
    ...(outcome === 'failed' && state.hasError && { errorKind: classifyAiError(state.error) }),
    ...(finishReason !== undefined && { finishReason }),
    durationMs: Date.now() - state.startedAt,
    preflightInputTokens: state.preflightInputTokens,
    maxOutputTokens: state.maxOutputTokens,
    ...(validUsage && {
      inputTokens: tokenCount(usage.inputTokens),
      cachedInputTokens: tokenCount(usage.inputTokenDetails?.cacheReadTokens),
      outputTokens: tokenCount(usage.outputTokens), // includes reasoning tokens
      reasoningTokens: tokenCount(usage.outputTokenDetails?.reasoningTokens),
    }),
    usageStatus: observation.usageStatus,
    ...('reservedCostNanoUsd' in observation && {
      reservedCostNanoUsd: observation.reservedCostNanoUsd,
    }),
    ...(reported && {
      usageCostNanoUsd: reported.usageCostNanoUsd,
      usageMinusReservedNanoUsd: reported.usageMinusReservedNanoUsd,
      exceedsReservation: reported.exceedsReservation,
    }),
    ...(warnings !== undefined && warnings.length > 0 && { warnings }),
  };

  // An estimated overrun is worth a warning; it changes nothing about the request or spending.
  const warn = outcome === 'failed' || outcome === 'timed-out' || reported?.exceedsReservation;
  (warn ? console.warn : console.info)('[chat] completion', entry);
}

/** A count already validated by `observeGenerationCost`; anything else is dropped (defensive). */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const FINISH_REASONS: ReadonlySet<string> = new Set<FinishReason>([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'interrupted',
  'other',
]);

/** The SDK's unified finish reason only — never a provider's raw string. */
function allowlistedFinishReason(value: unknown): FinishReason | undefined {
  return typeof value === 'string' && FINISH_REASONS.has(value)
    ? (value as FinishReason)
    : undefined;
}

const WARNING_TYPES: ReadonlySet<string> = new Set([
  'unsupported',
  'compatibility',
  'deprecated',
  'other',
]);

/** A warning's type when it is one of the SDK's known kinds; never its message or details. */
function allowlistedWarningType(value: unknown): string {
  return typeof value === 'string' && WARNING_TYPES.has(value) ? value : 'unrecognized';
}

/** Random, unrelated to the visitor; `undefined` (and no ID logged) if generation fails. */
function newRequestId(): string | undefined {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return undefined;
  }
}

type ObservabilityStep = 'quota' | 'token-count' | 'disconnect' | 'completion';

/**
 * Runs one observability step (a log line, or the cost observation and its log) so that its
 * failure can never affect the request. Only wraps logging: Redis, provider and application
 * errors are handled where they occur and never reach this. The fallback is a fixed message
 * (the step and the request ID, nothing from the failure); if even that fails, nothing escapes.
 */
function logSafely(step: ObservabilityStep, requestId: string | undefined, write: () => void) {
  try {
    write();
  } catch {
    try {
      console.error('[chat] observability log failed', {
        step,
        ...(requestId !== undefined && { requestId }),
      });
    } catch {
      // Nothing further: logging is unavailable and the request must not be affected.
    }
  }
}
