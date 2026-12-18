# AI Chat — Session archive: Phase 1 — Project audit and AI setup (Sessions 1–2)

> **Historical documentation.** These are the original session reports, copied verbatim from
> `AI_CHAT_PROGRESS.md` on 2026-12-18 (Session 37) and kept in chronological order. They describe the
> project _as it was_ at each session; later sessions may supersede them. For the current state see
> [AI_CHAT_PROGRESS.md](../../../AI_CHAT_PROGRESS.md), [ARCHITECTURE.md](../ARCHITECTURE.md) and
> [DECISIONS.md](../DECISIONS.md). Other archives: [Phase 2](phase-2.md), [Phase 3](phase-3.md).

## Contents

- [2026-11-23 — Session 1](#2026-11-23--session-1)
- [2026-11-27 — Session 2](#2026-11-27--session-2)

---

## 2026-11-23 — Session 1

### Completed

**Repository audit**

- Chat UI (`src/components/layout/modelChat/index.tsx`) is self-contained with mocked streaming. Reuse the visuals (bubbles, typing dots, composer, autoscroll). Remove the model selector and mock `send()` in Phase 2.
- Local `Message` type (`content: string`) must move to AI SDK `UIMessage` (`parts[]`) in Phase 2.
- Only API route is the `api/hello.ts` scaffold; `/api/chat` will be the first real route.
- Supabase is browser-only (`createClient`, session in localStorage). The server cannot read the session from cookies. Planned for Phase 3: client sends `Authorization: Bearer <access_token>`, server verifies it. `@supabase/ssr` is installed but unused.
- CSP `connect-src 'self'` is already compatible (browser only calls same-origin `/api/chat`).
- No test runner yet. Plan: add Vitest before Phase 2/3 logic.
- Tooling: Yarn Classic 1.22.22, Node 26.13.1, Next 16.1.6, TS strict.

**Model selection** (verified against Google docs on 2026-11-23)

- Chosen: `gemini-3.5-flash-lite`. Stable, no announced shutdown, and Google recommends it for new projects. Currently resolves to snapshot `3.5-flash-lite-07-2026`.
- Rejected `gemini-2.5-flash-lite` (access limited to existing users) and `gemini-3.1-flash-lite` (earliest shutdown May 7, 2027).
- Rules: pin the exact ID in `model.ts`, never use a `-latest` alias, minimal thinking by default, and count reasoning tokens in cost tracking.
- Paid Standard pricing: $0.30 / 1M input tokens, $2.50 / 1M output tokens (output includes thinking tokens).
- `CLAUDE.md` and `AI_CHAT_ROADMAP.md` updated to reflect this.

**API key and environment**

- Gemini API key created in a dedicated Google Cloud project and restricted to the Generative Language API.
- `GOOGLE_GENERATIVE_AI_API_KEY` set in `.env.local` (no `NEXT_PUBLIC_` prefix). Confirmed ignored by `.gitignore:28` (`.env*.local`).
- Connectivity verified via the model metadata endpoint: input limit 1,048,576, output limit 65,536, thinking supported.
- Not yet done: Vercel env var. Add it to Production only, marked Sensitive, when there's a route to deploy.
- Reminder: switch to the **paid tier before public launch**, because free-tier content is used to improve Google's products.

**Dependencies installed**

- `ai@7.0.181`: core SDK (`generateText`, `streamText`, usage, streaming helpers).
- `@ai-sdk/google@4.0.125`: Gemini provider. Only `model.ts` may import it.
- `zod@4.6.7`: peer dependency of `ai`, also used later for request validation. Now a direct dependency.
- `@ai-sdk/react` is deferred to Phase 2 (`useChat`).

**SDK facts verified in installed `node_modules`**

- Factory: `createGoogle` (`createGoogleGenerativeAI` is only a compatibility alias).
- Thinking: call-level `reasoning` option. For this model the supported levels are `minimal | low | medium | high`. `'none'` maps to `minimal` with a warning. Leaving it unset sends no config, so Google's default applies. `providerOptions.google.thinkingConfig` overrides `reasoning`, so never set both.
- `maxOutputTokens`: call-level option. The SDK only checks that it's an integer ≥ 1, with no upper bound. If unset, no limit is sent (up to 65,536), so always set it. It covers thinking and the answer together.
- Usage: `outputTokens` already **includes** reasoning. `outputTokenDetails.reasoningTokens` is a breakdown and must not be added on top. `reasoningTokens` is `number | undefined`, so log `undefined` as "not reported".
- v7 changes: `result.usage` is summed across steps (`totalUsage` is deprecated); `result.response` is deprecated in favor of `result.finalStep.response`; `result.warnings` exposes reasoning-mapping warnings.

### Key concepts learned

- Tokens: input and output are billed separately, output costs more, and thinking tokens are billed as output.
- Multi-turn chats re-send the full history, so cost grows roughly quadratically with conversation length.
- Choosing the free or paid tier is a data-retention decision as well as a cost decision.
- Billing alerts notify but don't stop spending. The hard cap comes from app code in Phase 3.
- Pinned model IDs vs. `-latest` aliases: model changes should be deliberate and reviewed.
- In the Pages Router, the `server-only` package doesn't work. Secret safety relies on the missing `NEXT_PUBLIC_` prefix plus importing secrets only from `pages/api/*`.

---

## 2026-11-27 — Session 2

### Completed

- `src/library/ai/model.ts` implemented (by Claude, at the user's request). It contains `CHAT_MODEL_ID`, `DEFAULT_MAX_OUTPUT_TOKENS` (500), `CHAT_CALL_SETTINGS` (`reasoning: 'minimal'`, `as const satisfies Pick<LanguageModelCallOptions, …>`; switched from the deprecated `CallSettings`), and a lazy `getChatModel(): LanguageModel` using `createGoogle`.
- Verified: `tsc --noEmit` passes for the whole project and Prettier check passes. A runtime check without network calls confirmed the getter throws for an undefined, empty or whitespace-only key without leaking the value, and that it returns provider `google.generative-ai`, model `gemini-3.5-flash-lite`, spec `v4`.
- Note: `as const` is compile-time readonly only; the object isn't frozen at runtime. That's acceptable because callers spread it.
- Added `ModelConfigurationError` to `model.ts`, thrown for a missing or blank key, so routes can tell configuration failures apart from other errors without matching message text.

**Smoke-test endpoint `src/pages/api/ai-smoke.ts`** (temporary, local development only; delete when `/api/chat` exists)

- Guard: `NODE_ENV !== 'development'` returns 404, checked before the method so production, previews, `next start` and tests never reveal the route. A non-POST request returns 405 with `Allow: POST`.
- Hard-coded prompt; `req.body` is never read. Uses `getChatModel()` and `...CHAT_CALL_SETTINGS`, overridden with `maxOutputTokens: 100`, plus `maxRetries: 0` and `timeout: 15_000`.
- Response fields are whitelisted: `text`, `finishReason`, `usage` (input, output, text, reasoning, total), `model` (provider, requested model ID, response ID) and `warnings`.
- Errors: `ModelConfigurationError` → 500 "Server configuration error"; `TimeoutError` → 504; `APICallError` / `RetryError` → 502 "Model request failed"; anything else → 500 "Internal server error". The server log records only `kind`, `name`, `statusCode` and `isRetryable`. It never logs the raw error, URL, request body or response body.

**Test results (actual)**

| Test                                                                                 | Result                                                                                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `tsc --noEmit` (whole project)                                                       | Pass                                                                                                   |
| Deprecation diagnostics `ts(6385)` (checker validated with a `CallSettings` control) | 0 in both files                                                                                        |
| Prettier                                                                             | Pass                                                                                                   |
| POST in dev (real call)                                                              | 200, about 0.95s. `finishReason: stop`; in 17, out 36 (text 36, reasoning 0), total 53; `warnings: []` |
| GET in dev                                                                           | 405, `Allow: POST`                                                                                     |
| POST with an injected body                                                           | 200; body ignored                                                                                      |
| `NODE_ENV` production or test (POST and GET)                                         | 404                                                                                                    |
| Key missing or blank                                                                 | 500 "Server configuration error"; log has no key                                                       |
| Invalid key                                                                          | 502 "Model request failed"; log: `AI_APICallError`, status 400, not retryable; no key                  |
| `next build` + `next start`                                                          | 404 for POST and GET                                                                                   |
| Real key in `.next/static` or the server build                                       | 0 files                                                                                                |
| Timeout path (504)                                                                   | **Not exercised live** (the code maps it; it would need a slow provider or an injectable timeout)      |

**Experiments: thinking and token limits**

- `maxOutputTokens: 5` → `finishReason: length`, text "In".
- `reasoning: 'low'`, 20 tokens → `length`; out 16 = 15 reasoning + 1 text. Thinking used up the budget, which shows reasoning is billed as output and shares the cap.
- `reasoning: 'low'`, 400 tokens, same prompt → reasoning 0. Thinking is dynamic and varies from run to run even at the same level.
- `reasoning: 'none'` → `compatibility` warning, mapped to `minimal`.
- In every run, `outputTokens === textTokens + reasoningTokens`, so there's no double counting.
- At `minimal`, ordinary prompts used 0 reasoning tokens.

**Correction:** the SDK does not expose the resolved model snapshot (for example `3.5-flash-lite-07-2026`). `response.modelId` only echoes the requested ID; the Google provider maps only `responseId`. Detecting snapshot changes would need another approach (Phase 3 concern).

### Found (pre-existing, not fixed)

- ESLint is broken repo-wide. ESLint 8 with the legacy `.eslintrc.json` crashes loading `eslint-config-next@16`, and `yarn lint` uses `next lint`, which Next 16 removed. Fixing it needs a migration to flat config. Tracked as an open item.
