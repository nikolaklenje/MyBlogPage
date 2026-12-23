import type { ModelMessage } from 'ai';
import { buildGeminiCountRequest, GeminiRequestError } from '@/library/ai/geminiRequest';
import { CHAT_MODEL_ID, getGoogleApiKey, ModelConfigurationError } from '@/library/ai/model';

/**
 * Server-only client for Gemini's `models.countTokens` (Task 3.4.3; used by `/api/chat` since
 * Task 3.4.4). It measures the exact request body generation would send
 * (`buildGeminiCountRequest`): the server's system instructions plus the whole conversation.
 *
 * The result is the **provider's preflight count** of that body, not a billing guarantee
 * (Sessions 20–22). Tier budgets are not applied here; the caller compares `inputTokens`.
 *
 * - One POST per call, never retried. The API key goes in the `x-goog-api-key` header, never
 *   the URL, and is read at call time. Model and endpoint are server constants.
 * - Redirects are not followed (`redirect: 'manual'`): a 3xx is a failure, so the key header
 *   is never sent anywhere else and no second request is made.
 * - One overall deadline (`TOKEN_COUNT_TIMEOUT_MS`) covers the request AND reading and
 *   validating the body. On timeout or caller abort the fetch is cancelled, the result is
 *   decided at once, and anything that settles later is ignored.
 * - Never throws, never logs. Results carry fixed kinds and numbers only — no provider
 *   bodies or messages, exception text, abort reasons, URLs, credentials or content — so the
 *   caller can log them as they are.
 */

/** Overall budget for one count, including the response body (Session 21: 1.5 s). */
export const TOKEN_COUNT_TIMEOUT_MS = 1_500;

const COUNT_TOKENS_URL = `https://generativelanguage.googleapis.com/v1beta/models/${CHAT_MODEL_ID}:countTokens`;

export type TokenCountUnavailableKind =
  | 'configuration' // API key missing or blank (no request made)
  | 'unsupported-request' // a message shape the builder rejects (no request made)
  | 'timeout' // the overall deadline elapsed (request cancelled)
  | 'network' // fetch or body read failed (DNS, TLS, reset, ...)
  | 'redirect' // a 3xx: not followed
  | 'rate-limited' // HTTP 429
  | 'provider-error' // any other non-2xx
  | 'invalid-response' // 2xx whose body is not a valid count
  | 'unexpected'; // a bug in this module

export type TokenCountResult =
  | { outcome: 'counted'; inputTokens: number; durationMs: number }
  | {
      outcome: 'unavailable';
      errorKind: TokenCountUnavailableKind;
      /** Only for provider HTTP failures; always an integer in 100–599. */
      httpStatus?: number;
      durationMs: number;
    }
  /** The caller's signal aborted (e.g. client disconnect). Not an error. */
  | { outcome: 'aborted'; durationMs: number };

export type CountChatTokensOptions = {
  /** Aborts the count, including an in-flight request. */
  signal?: AbortSignal;
};

/** What the HTTP exchange produced; turned into a `TokenCountResult` by the caller. */
type Exchange =
  | { ok: true; inputTokens: number }
  | { ok: false; errorKind: TokenCountUnavailableKind; httpStatus?: number };

export async function countChatTokens(
  messages: readonly ModelMessage[],
  { signal: callerSignal }: CountChatTokensOptions = {},
): Promise<TokenCountResult> {
  const startedAt = performance.now();
  const durationMs = () => Math.round(performance.now() - startedAt);
  const unavailable = (
    errorKind: TokenCountUnavailableKind,
    httpStatus?: number,
  ): TokenCountResult =>
    httpStatus === undefined
      ? { outcome: 'unavailable', errorKind, durationMs: durationMs() }
      : { outcome: 'unavailable', errorKind, httpStatus, durationMs: durationMs() };

  if (callerSignal?.aborted) return { outcome: 'aborted', durationMs: durationMs() };

  // Local checks first: neither costs a request.
  let body: string;
  let apiKey: string;
  try {
    body = JSON.stringify(buildGeminiCountRequest(messages));
    apiKey = getGoogleApiKey();
  } catch (error) {
    if (error instanceof GeminiRequestError) return unavailable('unsupported-request');
    if (error instanceof ModelConfigurationError) return unavailable('configuration');
    return unavailable('unexpected');
  }

  // One controller cancels the fetch (and its body) for both the deadline and the caller.
  // `stoppedBy` records which came first; the abort reason itself is never inspected.
  const controller = new AbortController();
  let stoppedBy: 'timeout' | 'caller' | undefined;
  const stop = (cause: 'timeout' | 'caller') => {
    stoppedBy ??= cause;
    controller.abort();
  };
  const onCallerAbort = () => stop('caller');
  const timer = setTimeout(() => stop('timeout'), TOKEN_COUNT_TIMEOUT_MS);
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  // Settles the moment the controller aborts, even if the fetch or body read ignores it.
  const stopped = new Promise<'stopped'>((resolve) =>
    controller.signal.addEventListener('abort', () => resolve('stopped'), { once: true }),
  );
  const exchange = requestCount(body, apiKey, controller.signal);
  exchange.catch(() => {}); // a late failure after a stop must never be unhandled

  try {
    const settled = await Promise.race([exchange, stopped]);
    if (settled === 'stopped') {
      return stoppedBy === 'caller'
        ? { outcome: 'aborted', durationMs: durationMs() }
        : unavailable('timeout');
    }
    return settled.ok
      ? { outcome: 'counted', inputTokens: settled.inputTokens, durationMs: durationMs() }
      : unavailable(settled.errorKind, settled.httpStatus);
  } catch {
    return unavailable('unexpected');
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/** The single HTTP exchange. Never inspects error messages or provider error bodies. */
async function requestCount(body: string, apiKey: string, signal: AbortSignal): Promise<Exchange> {
  let response: Response;
  try {
    response = await fetch(COUNT_TOKENS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body,
      redirect: 'manual',
      cache: 'no-store',
      signal,
    });
  } catch {
    return { ok: false, errorKind: 'network' };
  }

  const status = response.status;
  if (!response.ok) {
    void response.body?.cancel().catch(() => {}); // never read an error body
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      return { ok: false, errorKind: 'redirect' };
    }
    const httpStatus =
      Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    return { ok: false, errorKind: status === 429 ? 'rate-limited' : 'provider-error', httpStatus };
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false, errorKind: 'network' };
  }
  const inputTokens = readTotalTokens(text);
  return inputTokens === undefined
    ? { ok: false, errorKind: 'invalid-response' }
    : { ok: true, inputTokens };
}

/**
 * `totalTokens` from a countTokens reply: a JSON object (not null, not an array) whose
 * `totalTokens` is a positive safe integer. Other fields are ignored.
 *
 * Zero is rejected: every request includes the non-empty system instructions (118 tokens with
 * "Hi", Session 20), so a zero count means a broken reply, and treating it as valid would let
 * any conversation through a budget check. Nothing is ever defaulted to zero.
 */
function readTotalTokens(text: string): number | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const { totalTokens } = json as { totalTokens?: unknown };
  return typeof totalTokens === 'number' && Number.isSafeInteger(totalTokens) && totalTokens > 0
    ? totalTokens
    : undefined;
}
