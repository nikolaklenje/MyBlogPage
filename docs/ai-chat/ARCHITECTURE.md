# AI Chat — Architecture

How the chat works **today** (after Task 3.5, PR #78). This describes the current implementation; for status and open work see [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md), for the reasons behind the design see [DECISIONS.md](DECISIONS.md), and for history see the [session archives](archive/phase-3.md).

The source is the source of truth: where this document and the code disagree, the code wins and this document should be fixed.

## A. System overview

| Layer         | Technology                                                                      | Where                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Web app       | Next.js 16, **Pages Router**, React 19, TypeScript (strict), Tailwind           | [`src/pages/chat.tsx`](../../src/pages/chat.tsx)                                                                                 |
| Chat UI       | `useChat` (`@ai-sdk/react`) behind a session hook; Markdown rendering           | [`useChatSession.ts`](../../src/library/chat/useChatSession.ts), [`modelChat/`](../../src/components/layout/modelChat/index.tsx) |
| API           | One Pages Router API route, **development only**                                | [`src/pages/api/chat.ts`](../../src/pages/api/chat.ts)                                                                           |
| Model         | Vercel AI SDK (`ai` v7) + `@ai-sdk/google`, pinned `gemini-3.5-flash-lite`      | [`model.ts`](../../src/library/ai/model.ts)                                                                                      |
| Token counter | Gemini REST `countTokens`, called directly (no SDK)                             | [`tokenCount.ts`](../../src/library/ai/tokenCount.ts), [`geminiRequest.ts`](../../src/library/ai/geminiRequest.ts)               |
| Identity      | Supabase Auth: browser session; server verifies the Bearer token with `getUser` | [`chatAuth.ts`](../../src/library/chat/chatAuth.ts), [`verifyIdentity.ts`](../../src/library/auth/verifyIdentity.ts)             |
| Limits        | Upstash Redis (REST): `@upstash/ratelimit` + two custom Lua scripts             | [`rateLimit/`](../../src/library/rateLimit/policy.ts), [`redis/client.ts`](../../src/library/redis/client.ts)                    |

Secrets (`GOOGLE_GENERATIVE_AI_API_KEY`, `UPSTASH_REDIS_REST_URL` / `_TOKEN`, `RATE_LIMIT_IP_HMAC_SECRET`) are server-only: none has a `NEXT_PUBLIC_` prefix, and they are read lazily at call time, so a missing value fails the request (500), not the build. The browser only talks to same-origin `/api/chat` and to Supabase.

## B. Request lifecycle

`POST /api/chat`, in the order the route executes it ([`chat.ts`](../../src/pages/api/chat.ts)):

```mermaid
flowchart TD
  A[POST /api/chat] --> B{NODE_ENV is development?}
  B -- no --> R404[404 Not found]
  B -- yes --> C{method is POST?}
  C -- no --> R405[405 + Allow: POST]
  C -- yes --> D[Register disconnect listener / AbortController]
  D --> E[Resolve canonical IP subject]
  E --> F{IP limiter: 10 per 60 s}
  F -- limited --> R429a[429 rate_limited]
  F -- Redis or IP unavailable --> R503a[503 / 500 config]
  F -- allowed --> G{Zod validation}
  G -- invalid --> R400[400 Invalid request]
  G -- valid --> H{verifyIdentity}
  H -- invalid token --> R401[401 + WWW-Authenticate]
  H -- Auth down --> R503b[503 / 500 config]
  H -- anonymous or authenticated --> I[Tier, token limits, quota subject]
  I --> J[Resolve model, convert messages]
  J --> K{Count admission script}
  K -- visitor limit --> R429b[429 rate_limited / daily_quota_exceeded]
  K -- global counting capacity --> R503c[503 capacity_exhausted]
  K -- admitted --> L{Gemini countTokens}
  L -- unavailable --> R503d[503 / 500]
  L -- over input budget --> R413[413 input_budget_exceeded]
  L -- within budget --> M{Generation reservation script}
  M -- visitor limit --> R429c[429 rate_limited / daily_quota_exceeded]
  M -- global generation capacity --> R503e[503 capacity_exhausted]
  M -- reserved --> N[streamText, tier output cap, no retries]
  N --> O[UI message stream over SSE, sanitized]
  O --> P[Completion log: outcome and usage]
```

| #   | Stage                  | Notes                                                                                                                                                                                                                     |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Dev guard, method      | 404 outside `NODE_ENV=development` (production, previews, tests), checked before the method. Body limit 64 KB → 413 from Next before the handler.                                                                         |
| 2   | Disconnect listener    | Registered before the first `await`; `res` `close` aborts an `AbortController` whose signal cancels counting and generation.                                                                                              |
| 3   | IP limiter             | Runs before validation: every POST, valid or not, consumes a token. Fails closed.                                                                                                                                         |
| 4   | Validation             | User/assistant roles only, text parts only (plus `step-start`), character and count caps, last message must be a non-blank user message; unknown fields (model, system, settings) are stripped.                           |
| 5   | Identity               | After the limiter and validation, so neither floods nor malformed bodies cost an Auth round trip. Then a disconnect check.                                                                                                |
| 6   | Tier and subject       | Tier from the verified identity only. One `QuotaSubject` (user ID, or canonical IP) for both quota stages.                                                                                                                |
| 7   | Model + conversion     | Non-billable failures (missing key, conversion error) happen before any quota is used. Then a disconnect check.                                                                                                           |
| 8   | Count admission        | One atomic script: a read-only check of the visitor's own quota plus a reservation of one global counting attempt. Advisory for the visitor (see E).                                                                      |
| 9   | Token count + budget   | Exactly one `countTokens` of the exact generation request (instructions + all messages), 1.5 s deadline, no retries, cancelled on disconnect. `inputTokens <= maxInputTokens` passes.                                     |
| 10  | Generation reservation | One atomic script: visitor minute + day and global generation minute + day, checked and reserved together. The only decision that admits a generation.                                                                    |
| 11  | Generation             | `streamText` with server-controlled settings: `reasoning: 'minimal'`, the tier's `maxOutputTokens`, server instructions, `maxRetries: 0`, timeouts (60 s total, 15 s first chunk, 15 s between chunks), the abort signal. |
| 12  | Stream to browser      | `toUIMessageStream` (no reasoning, no sources) piped as SSE; provider metadata stripped from every chunk; a timeout becomes a generic `error` chunk.                                                                      |
| 13  | Completion log         | Exactly one per generation: `completed`, `failed`, `timed-out` or `aborted`, with token usage (see G).                                                                                                                    |

**Disconnects.** The route checks the signal before count admission, after each quota stage and after counting; it never sends a response to a client that has gone. A disconnect during counting aborts the `countTokens` call; during generation it aborts the provider request, so generation (and billing) stops. Nothing already reserved is refunded (see E).

## C. Authentication and identity

- **Anonymous visitors** send no `Authorization` header and are keyed by IP. A Supabase anonymous sign-in (`is_anonymous`) is also treated as anonymous.
- **Authenticated visitors:** the browser attaches `Authorization: Bearer <access token>` from the existing Supabase session ([`chatAuth.ts`](../../src/library/chat/chatAuth.ts)). If the session can't be read, **no request is sent** (never silently anonymous).
- **Server verification** ([`verifyIdentity.ts`](../../src/library/auth/verifyIdentity.ts)): local shape checks (one Bearer JWT, ≤ 8 KB, unverified `exp` in the future — rejecting on it can never grant access), then Supabase `getUser(jwt)` with the public anon key (no service-role key), 1.5 s deadline. Accepts only a UUID user, `aud === 'authenticated'`, not banned. Invalid → 401; Auth outage / timeout / Supabase 429 → 503.
- **IP normalization** ([`clientIp.ts`](../../src/library/rateLimit/clientIp.ts)): `x-real-ip` is trusted only on a real Vercel preview/production deployment (`VERCEL=1` and `VERCEL_ENV` set); elsewhere the TCP peer address is used and forwarding headers are ignored. IPv4-mapped IPv6 → the IPv4; other IPv6 → its /64. No valid IP → 503 (fail closed).
- **Pseudonymization** ([`keys.ts`](../../src/library/rateLimit/keys.ts)): IP subjects and user IDs are stored only as HMAC-SHA256 pseudonyms under `RATE_LIMIT_IP_HMAC_SECRET` (≥ 32 bytes, base64); user IDs are prefixed (`user:`) so they can never collide with an IP.
- **Trust boundary:** nothing in the request body selects identity, tier, model, instructions, reasoning or limits.

## D. Quota and token policies

Values as in [`policy.ts`](../../src/library/rateLimit/policy.ts) and [`tokenPolicy.ts`](../../src/library/ai/tokenPolicy.ts):

| Limit                                     | Anonymous | Authenticated | Scope / unit                                       |
| ----------------------------------------- | --------: | ------------: | -------------------------------------------------- |
| IP limiter                                |        10 |            10 | per IP (or IPv6 /64), Upstash sliding window, 60 s |
| Visitor generations per minute            |         2 |             5 | exact rolling 60 s                                 |
| Visitor generations per day               |         5 |            30 | UTC day                                            |
| Max input tokens (instructions + history) |     4,000 |         8,000 | per request, Gemini `countTokens` preflight        |
| Max output tokens (reasoning + answer)    |       500 |         1,000 | per request, enforced by the provider              |

Application-wide limits, shared by every visitor and instance of one environment:

| Global limit                       | Per rolling minute | Per UTC day |
| ---------------------------------- | -----------------: | ----------: |
| Token counts (`countTokens` calls) |                 20 |         200 |
| Generation attempts                |                 10 |         100 |

Infrastructure caps that stay in place under the token budget ([`chatContract.ts`](../../src/library/ai/chatContract.ts)): 40 messages, 4,000 characters per user message, 8,000 per assistant message, 24,000 total, 20 parts per message, 64 KB body. Redis operations have a 1 s budget each (Auth 1.5 s, `countTokens` 1.5 s).

The global values are conservative application defaults, **not** verified provider quotas (see the launch checklist in the progress log).

## E. Redis architecture

**Keys** — every key starts with the environment namespace `nicode:{environment}` (trusted `VERCEL_ENV` on a deployment, else `NODE_ENV`), so environments sharing one database never share counters:

| Key                                                    | Used by                                            |
| ------------------------------------------------------ | -------------------------------------------------- |
| `{ns}:rl:chat:ip…`                                     | IP limiter (`@upstash/ratelimit`, HMAC identifier) |
| `{ns}:quota:chat:{anon\|user}:{HMAC}:min`              | visitor minute log (sorted set)                    |
| `{ns}:quota:chat:{anon\|user}:{HMAC}:day:YYYY-MM-DD`   | visitor day counter                                |
| `{ns}:quota:chat:global:count:min` / `:day:YYYY-MM-DD` | global counting                                    |
| `{ns}:quota:chat:global:gen:min` / `:day:YYYY-MM-DD`   | global generation                                  |

**Scripts.** [`chatAdmission.ts`](../../src/library/rateLimit/chatAdmission.ts) and [`chatQuota.ts`](../../src/library/rateLimit/chatQuota.ts) each run one Lua script (EVALSHA, EVAL after NOSCRIPT) — atomic, so concurrent requests on any number of instances can never over-admit.

- **Clock:** Redis `TIME` is authoritative; the app's clock is only a sanity check (|skew| > 24 h → fail closed, nothing written).
- **Minute limits:** exact sliding logs. An entry is active while its score is greater than `now − 60 s`; Retry-After comes from the blocking entry. Expired entries are trimmed on the next write, so a log may physically hold expired entries.
- **Day limits:** counters for the UTC day, `EXAT` next 00:00 UTC.
- **Order inside a script:** validate state and check **all** limits before any write, in the order visitor day → visitor minute → global day → global minute (the first that fails decides the response); then write — day counters first, then each minute log is inserted, trimmed and given its TTL.
- **Advisory vs authoritative:** count admission only _reads_ the visitor quota (concurrent requests can all pass it) and _reserves_ a global counting attempt. The generation reservation is the authoritative visitor decision.
- **Failures:** anything other than a validated success — timeout, network, malformed reply, corrupt state, skew — is `unavailable` and fails closed (503; 500 for configuration). The Redis client has no automatic retries (counters are not idempotent).
- **No refunds:** a counting attempt stays used after a count failure, a 413, a later rejection or a disconnect; a generation attempt stays used after a provider failure, timeout or disconnect.
- **Partial writes:** after its checks a script can only fail on an exceptional error (e.g. a duplicate reservation ID). It then over-counts rather than under-counts, and every key written still gets its expiry.

## F. Error handling and frontend behaviour

Server responses ([`chatContract.ts`](../../src/library/ai/chatContract.ts)) and what the browser shows ([`messages.ts`](../../src/library/chat/messages.ts)):

| Status | Body                                                                                           | When                                          | Browser                                                                      |
| ------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| 400    | `{ error }`                                                                                    | validation                                    | "too long" message; text back in the composer                                |
| 401    | `{ error }` + `WWW-Authenticate`                                                               | invalid token                                 | asks to sign in again; text back                                             |
| 413    | `{ error, code: 'input_budget_exceeded', maxInputTokens }`                                     | over input budget (or body > 64 KB)           | "too long — shorten or clear"; text back                                     |
| 429    | `{ error, code: 'rate_limited' \| 'daily_quota_exceeded', retryAfterSeconds }` + `Retry-After` | IP limiter or visitor quota                   | wait time from the allowlisted body; text back                               |
| 503    | `{ error, code: 'capacity_exhausted', retryAfterSeconds }` + `Retry-After`                     | global capacity (either stage, either window) | generic "temporarily unavailable"; text back (no countdown)                  |
| 503    | `{ error: 'Service unavailable' }`                                                             | Redis, Auth or counting unavailable           | same generic message                                                         |
| 500    | `{ error }`                                                                                    | configuration or defect                       | generic error                                                                |
| 200    | SSE UI message stream; failures become a fixed `error` chunk                                   | generation                                    | streamed reply; on error/timeout the partial reply is kept and Retry offered |

For every rejected request (400/401/413/429/503) the message returns to the composer once, merged with anything typed meanwhile; earlier turns are kept; nothing is resent automatically and no Retry is offered. The browser never shows server or provider text: only fixed messages, plus a validated `retryAfterSeconds` for the two 429 codes. Retry-After is an estimate for the IP limiter and exact on the Redis clock for quotas. The UI also supports Stop, Retry (regenerate) after a stopped or failed reply, and Clear.

## G. Observability and privacy

- **Logs** are structured `console` calls with allowlisted fields only: fixed labels (`[chat] rate limited`, `[chat] auth rejected`, `[chat] count admission`, `[chat] token count`, `[chat] input budget exceeded`, `[chat] generation reservation`, `[chat] completion`, …), outcomes, tiers, enum error kinds, counts and durations.
- **Never logged or returned:** message content, instructions, IPs, user IDs, tokens, HMAC pseudonyms, Redis keys and raw provider/Redis/Supabase errors. Responses also omit the model ID and provider metadata. `streamText`'s default `onError` (which would log the conversation) is overridden.
- **Usage:** the completion log records `preflightInputTokens`, `inputTokens`, `outputTokens` (which **already include** reasoning tokens) and `reasoningTokens` (a breakdown, not an addition), finish reason and duration. Reasoning text is never sent to the browser.
- **Measurement limits:** aborted and timed-out generations report no usage although tokens were billed; the preflight count equalled reported input in every measurement so far, but Google does not document it as the billed amount; there are no correlation IDs and no cost aggregation yet (Task 3.6).

## H. Testing strategy

| Suite                                     | Runs with                                                          | What is real                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit + route integration (`*.test.ts[x]`) | `yarn test` (no network)                                           | Real route, real Upstash/ratelimit SDKs and Lua script models over [`fakeUpstash.ts`](../../src/__tests__/helpers/fakeUpstash.ts); fake Supabase Auth and token counting; mocked model |
| Frontend                                  | `yarn test`                                                        | Real `useChat`/components against the real route in-process                                                                                                                            |
| Live Redis / Auth (`src/__tests__/live`)  | `yarn test:live`                                                   | Real Upstash and Supabase; Gemini suites skipped                                                                                                                                       |
| Live Gemini                               | `RUN_GEMINI_LIVE_TESTS=1 yarn test:live <file>` (billable, opt-in) | Real Gemini `countTokens` and streaming, with a fixed call budget                                                                                                                      |

Live suites run behind network guards ([`liveNetworkGuard.ts`](../../src/__tests__/helpers/liveNetworkGuard.ts), [`geminiLiveFetch.ts`](../../src/__tests__/helpers/geminiLiveFetch.ts)): exact origins and paths, POST only, allowlisted Redis commands, every key inside a random per-run `nicode:test:…` scope, no redirects, Gemini call budgets and output caps enforced **before** sending, and exact-key cleanup (never patterns or FLUSH). Authenticated route scenarios use a **simulated** identity; the genuine-session test needs a dedicated Supabase test account (`SUPABASE_TEST_EMAIL` / `SUPABASE_TEST_PASSWORD`) and is skipped without one.

## I. Current limitations

Implemented: everything above. **Not implemented** (tracked in [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md)):

- Monetary spend limit and emergency disable switch (Task 3.6); `/api/chat` therefore stays development-only.
- Usage estimates for aborted/timed-out generations; correlation IDs.
- Deployment configuration (Vercel env vars, `maxDuration`), provider quota and Upstash allowance checks, paid Gemini tier.
- Bot protection beyond the limits; anonymous-only global caps.
- Server-held conversation history: the client sends (and could fabricate) the whole history, bounded by validation and the token budget (Phase 4).
- Accepted trade-offs: a flood from many IPs can exhaust the shared global limits for everyone (bounded cost over availability); a Redis clock jumping backwards is not detected.
