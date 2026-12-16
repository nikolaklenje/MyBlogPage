import { CHAT_MODEL_ID } from '@/library/ai/model';

/**
 * Test-only `fetch` for opt-in Gemini live tests. Forwards a request unchanged except for
 * redirects, and only when it is a POST to an allowed endpoint of the pinned model and within
 * the per-endpoint budget:
 *
 * - Destination: `https://generativelanguage.googleapis.com` (no other host, port, user info
 *   or fragment), path `/v1beta/models/<CHAT_MODEL_ID>:countTokens`, `:generateContent` or
 *   `:streamGenerateContent` (what the route's `streamText` calls). The query must be empty,
 *   except exactly `?alt=sse` for the streaming endpoint.
 * - Generation (`:generateContent`, `:streamGenerateContent`) must carry a JSON string body
 *   whose `generationConfig.maxOutputTokens` is a positive safe integer of at most
 *   `MAX_LIVE_OUTPUT_TOKENS` (the largest tier cap, 1,000). Missing, malformed or larger caps
 *   are refused before anything is sent, so the per-call output cost is bounded on the wire.
 * - Redirects are never followed: `redirect: 'manual'` (what the production client sets) is
 *   kept; anything else becomes `'error'`, so a 3xx can't carry the key header elsewhere.
 * - A refused call is never sent and doesn't use budget. Refusals throw `LiveFetchRefusedError`
 *   with a fixed message (never the URL, headers, body or key).
 */

export type GeminiCallKind = 'countTokens' | 'generate' | 'stream';
export type GeminiCallBudget = Record<GeminiCallKind, number>;

export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
/** The largest output cap a live test may send (the authenticated tier's 1,000). */
export const MAX_LIVE_OUTPUT_TOKENS = 1_000;
const ALLOWED_PATHS: Record<string, GeminiCallKind> = {
  [`/v1beta/models/${CHAT_MODEL_ID}:countTokens`]: 'countTokens',
  [`/v1beta/models/${CHAT_MODEL_ID}:generateContent`]: 'generate',
  [`/v1beta/models/${CHAT_MODEL_ID}:streamGenerateContent`]: 'stream',
};
/** The only query each endpoint may carry. */
const REQUIRED_QUERY: Record<GeminiCallKind, string> = {
  countTokens: '',
  generate: '',
  stream: '?alt=sse',
};

export type LiveFetchRefusal =
  | 'unsupported-input'
  | 'invalid-url'
  | 'unexpected-destination'
  | 'unexpected-endpoint'
  | 'unexpected-method'
  | 'invalid-output-limit'
  | 'budget-exceeded';

export class LiveFetchRefusedError extends Error {
  readonly refusal: LiveFetchRefusal;

  constructor(refusal: LiveFetchRefusal, kind?: GeminiCallKind) {
    super(`Live Gemini request refused: ${refusal}${kind ? ` (${kind})` : ''}`);
    this.name = 'LiveFetchRefusedError';
    this.refusal = refusal;
  }
}

/** True only for a JSON string body with an allowed `generationConfig.maxOutputTokens`. */
function hasAllowedOutputCap(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.generationConfig)) return false;
  const cap = parsed.generationConfig.maxOutputTokens;
  return (
    typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0 && cap <= MAX_LIVE_OUTPUT_TOKENS
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createGeminiLiveFetch(budget: GeminiCallBudget, forward: typeof fetch) {
  const traffic: Record<GeminiCallKind, number> = { countTokens: 0, generate: 0, stream: 0 };

  const guardedFetch: typeof fetch = async (input, init) => {
    // Both callers pass a URL string; a Request could carry its own redirect mode and body.
    if (typeof input !== 'string' && !(input instanceof URL)) {
      throw new LiveFetchRefusedError('unsupported-input');
    }
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new LiveFetchRefusedError('invalid-url');
    }
    if (
      url.origin !== GEMINI_ORIGIN ||
      url.username !== '' ||
      url.password !== '' ||
      url.hash !== ''
    ) {
      throw new LiveFetchRefusedError('unexpected-destination');
    }
    const kind = Object.hasOwn(ALLOWED_PATHS, url.pathname)
      ? ALLOWED_PATHS[url.pathname]
      : undefined;
    if (!kind) throw new LiveFetchRefusedError('unexpected-endpoint');
    if (url.search !== REQUIRED_QUERY[kind]) {
      throw new LiveFetchRefusedError('unexpected-destination');
    }
    if (init?.method !== 'POST') throw new LiveFetchRefusedError('unexpected-method');
    if (kind !== 'countTokens' && !hasAllowedOutputCap(init.body)) {
      throw new LiveFetchRefusedError('invalid-output-limit', kind);
    }
    if (traffic[kind] >= budget[kind]) throw new LiveFetchRefusedError('budget-exceeded', kind);

    traffic[kind]++;
    return forward(url.href, {
      ...init,
      redirect: init.redirect === 'manual' ? 'manual' : 'error',
    });
  };

  return { fetch: guardedFetch, traffic: traffic as Readonly<typeof traffic> };
}
