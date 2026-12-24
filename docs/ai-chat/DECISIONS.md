# AI Chat — Decision records

Lightweight architecture decision records (ADRs) for the AI chat. Each records a decision that is in force (or was, if marked superseded), why it was made, and what it costs. Sources are the project instructions ([CLAUDE.md](../../CLAUDE.md), [AI_CHAT_ROADMAP.md](../../AI_CHAT_ROADMAP.md)), the implementation, and the session reports in the archives ([Phase 1](archive/phase-1.md), [Phase 2](archive/phase-2.md), [Phase 3](archive/phase-3.md)). "Alternatives" lists only alternatives that were actually documented. How the result works today is in [ARCHITECTURE.md](ARCHITECTURE.md).

**Maintaining this file:** add a record when a significant decision is made or reversed; never delete one — mark it `Superseded by ADR-xx` and add the new record. Keep each record short and link to the session that has the details.

| ID                                                                                | Decision                                                       | Status                                           |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------ |
| [ADR-01](#adr-01--keep-the-nextjs-pages-router)                                   | Keep the Next.js Pages Router                                  | Accepted                                         |
| [ADR-02](#adr-02--vercel-ai-sdk-no-langchain-yet)                                 | Vercel AI SDK; no LangChain in the initial phases              | Accepted                                         |
| [ADR-03](#adr-03--one-pinned-gemini-model-with-minimal-thinking)                  | One pinned Gemini model with minimal thinking                  | Accepted                                         |
| [ADR-04](#adr-04--server-controlled-model-configuration-and-input)                | Server-controlled model configuration and input                | Accepted                                         |
| [ADR-05](#adr-05--streaming-over-the-ai-sdk-ui-message-protocol)                  | Streaming over the AI SDK UI message protocol                  | Accepted                                         |
| [ADR-06](#adr-06--server-side-identity-via-supabase-getuser)                      | Server-side identity via Supabase `getUser`                    | Accepted                                         |
| [ADR-07](#adr-07--upstash-redis-for-all-shared-limits)                            | Upstash Redis for all shared limits                            | Accepted                                         |
| [ADR-08](#adr-08--atomic-lua-scripts-redis-time-rolling-minutes-utc-days)         | Atomic Lua scripts, Redis time, rolling minutes, UTC days      | Accepted                                         |
| [ADR-09](#adr-09--tiered-visitor-quotas-pseudonymous-keys)                        | Tiered visitor quotas, pseudonymous keys                       | Accepted                                         |
| [ADR-10](#adr-10--provider-preflight-token-counting-reject-over-budget)           | Provider preflight token counting; reject over budget          | Accepted                                         |
| [ADR-11](#adr-11--separate-global-counting-and-generation-limits)                 | Separate global counting and generation limits                 | Accepted                                         |
| [ADR-12](#adr-12--advisory-pre-count-admission-authoritative-reservation)         | Advisory pre-count admission, authoritative reservation        | Accepted                                         |
| [ADR-13](#adr-13--fail-closed)                                                    | Fail closed                                                    | Accepted                                         |
| [ADR-14](#adr-14--no-automatic-retries)                                           | No automatic retries (provider and Redis)                      | Accepted (supersedes `maxRetries: 1`)            |
| [ADR-15](#adr-15--no-refunds-for-reservations)                                    | No refunds for reservations                                    | Accepted                                         |
| [ADR-16](#adr-16--client-error-contract-generic-capacity-message)                 | Client error contract; generic capacity message                | Accepted                                         |
| [ADR-17](#adr-17--metadata-only-logging-and-stripped-provider-data)               | Metadata-only logging and stripped provider data               | Accepted                                         |
| [ADR-18](#adr-18--apichat-is-development-only-until-phase-3-is-complete)          | `/api/chat` is development-only until Phase 3 is complete      | Accepted                                         |
| [ADR-19](#adr-19--redis-emergency-switch-checked-inside-both-quota-scripts)       | Redis emergency switch checked inside both quota scripts       | Accepted                                         |
| [ADR-20](#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency) | Atomic monetary reservation with strict accounting consistency | Accepted                                         |
| [ADR-21](#adr-21--advisory-spending-check-at-count-admission)                     | Advisory spending check at count admission                     | Accepted (implemented and live-verified, PR #83) |

---

## ADR-01 — Keep the Next.js Pages Router

- **Status:** Accepted (project instruction).
- **Context:** the blog is an existing Next.js 16 Pages Router application.
- **Decision:** implement the chat with Pages Router API routes; no App Router migration unless explicitly approved.
- **Rationale:** preserve working code and conventions; the AI SDK supports Pages Router routes (verified in Session 3: UI message stream piped to the Node response).
- **Consequences:** the `server-only` package has no effect, so secret safety relies on server-only imports and the absence of a `NEXT_PUBLIC_` prefix (Session 1). Route handlers use Node `req`/`res`, not Web `Request`/`Response`.
- **References:** [CLAUDE.md](../../CLAUDE.md); [Session 1](archive/phase-1.md#2026-11-23--session-1); [Session 3](archive/phase-2.md#2026-11-27--session-3-phase-2-task-21).

## ADR-02 — Vercel AI SDK; no LangChain yet

- **Status:** Accepted (project instruction and roadmap).
- **Context:** the first goal is a secure streaming chat; LangChain, LangGraph, Python services and vector stores belong to later phases.
- **Decision:** `ai` (v7) + `@ai-sdk/google` on the server, `@ai-sdk/react` `useChat` in the browser. Token counting uses Gemini's REST `countTokens` directly (no extra dependency).
- **Rationale:** one small, TypeScript-native layer for model calls and streaming; avoid frameworks for hypothetical requirements.
- **Consequences:** when Phase 6 introduces LangChain, LangChain.js vs a Python service must be evaluated then.
- **References:** [CLAUDE.md](../../CLAUDE.md), [roadmap](../../AI_CHAT_ROADMAP.md); [Session 1](archive/phase-1.md#2026-11-23--session-1); [Session 23](archive/phase-3.md#2026-12-14--session-23-task-343-gemini-token-counting-http-client).

## ADR-03 — One pinned Gemini model with minimal thinking

- **Status:** Accepted (chosen 2026-11-23).
- **Context:** one model, no selector; cost and behaviour must change only by deliberate deploys.
- **Decision:** `gemini-3.5-flash-lite`, pinned in one place ([`model.ts`](../../src/library/ai/model.ts)); never a `-latest` alias. `reasoning: 'minimal'` by default; output caps always set explicitly; reasoning tokens counted in usage (they are billed as output).
- **Alternatives:** `gemini-2.5-flash-lite` (access limited to existing users) and `gemini-3.1-flash-lite` (earliest shutdown May 2027) — rejected in Session 1.
- **Rationale:** stable, no announced shutdown, recommended by Google for new projects; minimal thinking keeps output cost low.
- **Consequences:** re-check Google's deprecations page when revisiting the model. Thinking cannot be disabled ('none' maps to 'minimal').
- **References:** [Session 1](archive/phase-1.md#2026-11-23--session-1), [Session 2](archive/phase-1.md#2026-11-27--session-2).

## ADR-04 — Server-controlled model configuration and input

- **Status:** Accepted.
- **Context:** CLAUDE.md: never trust client-supplied identities, model configuration or system instructions.
- **Decision:** the model, instructions, reasoning level, output cap, timeouts and retries are set only on the server. The request schema accepts only user/assistant text messages; unknown fields are stripped and `system` messages rejected.
- **Rationale:** removes the most direct prompt-injection and cost-escalation vectors.
- **Consequences:** the client still sends the whole history (including assistant turns it could fabricate); server-held history is Phase 4.
- **References:** [Session 3](archive/phase-2.md#2026-11-27--session-3-phase-2-task-21); [`validation.ts`](../../src/library/ai/validation.ts).

## ADR-05 — Streaming over the AI SDK UI message protocol

- **Status:** Accepted.
- **Decision:** `streamText` → `toUIMessageStream` → SSE consumed by `useChat`; client disconnects abort the provider request; timeouts surface as a generic `error` chunk; Stop, Retry (regenerate) and Clear in the UI.
- **Rationale:** the roadmap's requirement for real-time replies; aborting on disconnect stops further generation nobody will read. Whether a cancelled request is billed, and for which tokens, depends on when it is cancelled ([Gemini billing](https://ai.google.dev/gemini-api/docs/billing), verified 2026-12-18).
- **Consequences:** `resume-stream` is rejected until server-side stream storage exists.
- **References:** Sessions [3](archive/phase-2.md#2026-11-27--session-3-phase-2-task-21)–[6](archive/phase-2.md#2026-11-27--session-6-task-22-review-follow-ups-edge-cases--hookcomponent-tests).

## ADR-06 — Server-side identity via Supabase `getUser`

- **Status:** Accepted.
- **Context:** the Supabase session lives in the browser (localStorage); the server cannot read it from cookies.
- **Decision:** the browser sends `Authorization: Bearer <access token>`; the server verifies it with `getUser(jwt)` (anon key, no service-role key). No credentials → anonymous; bad credentials → 401 (never silently anonymous); no automatic session recovery after a 401 (removed in Session 12).
- **Alternatives:** `getClaims()` local verification — rejected: it accepts revoked sessions until `exp`, checks only signature and `exp`, and throws plain errors. Revisit only if Auth latency matters (~80 ms per signed-in request).
- **Consequences:** one Auth round trip per authenticated request; an Auth outage returns 503.
- **References:** [Session 10](archive/phase-3.md#2026-11-28--session-10-phase-3-task-32-authentication-and-identity), [Session 11](archive/phase-3.md#2026-11-28--session-11-task-32-review-fixes--live-verification), [Session 12](archive/phase-3.md#2026-11-28--session-12-task-32-remove-401-session-recovery).

## ADR-07 — Upstash Redis for all shared limits

- **Status:** Accepted.
- **Context:** serverless instances share no memory; limits must hold across instances (CLAUDE.md: Redis-backed rate limiting).
- **Decision:** Upstash Redis over REST; `@upstash/ratelimit` sliding window (10 per 60 s per IP) as the outer limiter, run before validation; custom scripts for quotas. Explicit client configuration, one client per instance, no SDK retries.
- **Consequences:** the IP limiter is an approximation of a rolling window (up to 2× in a worst-case burst, Session 9); every request costs Redis commands (about 28–29 per admitted request, an estimate), so the plan's monthly allowance must be checked before launch.
- **References:** [Session 7](archive/phase-3.md#2026-11-28--session-7-phase-3-task-311-redis-client--connectivity), [Session 8](archive/phase-3.md#2026-11-28--session-8-phase-3-task-312-distributed-rate-limiting), [Session 9](archive/phase-3.md#2026-11-28--session-9-task-312-review-follow-ups).

## ADR-08 — Atomic Lua scripts, Redis time, rolling minutes, UTC days

- **Status:** Accepted.
- **Decision:** quota checks and reservations run in single Lua scripts (all checks before any write); Redis `TIME` is the clock (the app clock only bounds skew); minute limits are **exact rolling 60 s sliding logs** (not fixed windows); daily limits reset at 00:00 UTC; Retry-After comes from the blocking entry.
- **Alternatives:** fixed minute windows — rejected for the quota and global limits in Session 28.
- **Rationale:** atomicity prevents over-admission under concurrency across instances; one clock avoids instance skew.
- **Consequences:** a minute log may hold expired entries until the next write; a backwards Redis clock jump is not detected; Google's RPD resets at midnight Pacific, so a daily global value must stay at most half of the provider's RPD.
- **References:** [Session 13](archive/phase-3.md#2026-11-29--session-13-task-331-atomic-tier-quotas--store-only), [Session 28](archive/phase-3.md#2026-12-15--session-28-task-351-aggregate-abuse-protection-research-and-architecture), [Session 30](archive/phase-3.md#2026-12-15--session-30-pr-75-review-follow-ups), [Session 32](archive/phase-3.md#2026-12-17--session-32-pr-76-review-follow-ups).

## ADR-09 — Tiered visitor quotas, pseudonymous keys

- **Status:** Accepted.
- **Decision:** anonymous 2 / min and 5 / day keyed by IP (IPv6 /64); authenticated 5 / min and 30 / day keyed by user ID; separate namespaces, so signing in starts the user's own count. Redis stores only HMAC-SHA256 pseudonyms; keys are namespaced per environment.
- **Rationale:** the roadmap's initial limits; a plain hash of an IPv4 is brute-forceable, a keyed HMAC is not.
- **References:** [roadmap Phase 3](../../AI_CHAT_ROADMAP.md#phase-3--security-rate-limiting-and-cost-control); [Session 8](archive/phase-3.md#2026-11-28--session-8-phase-3-task-312-distributed-rate-limiting), [Session 13](archive/phase-3.md#2026-11-29--session-13-task-331-atomic-tier-quotas--store-only).

## ADR-10 — Provider preflight token counting; reject over budget

- **Status:** Accepted (Session 21 revised Session 20).
- **Decision:** count every request that reaches and passes count admission with Gemini `countTokens` on the exact request (instructions + messages) before generation — requests rejected earlier (IP limiter, validation, identity, admission) never reach `countTokens`; reject over budget with 413 (no trimming or summarizing). Budgets: anonymous 4,000 in / 500 out, authenticated 8,000 in / 1,000 out. Character and body limits stay as infrastructure caps. Counting unavailable → fail closed.
- **Alternatives:** local estimation only (under-counts by up to 82%); a hybrid local bound with counting only near the limit (Session 20 recommendation) — withdrawn because no upper bound on undercounting is established; kept as a possible future optimization.
- **Consequences:** about 80–150 ms and one provider call per request; the count is a preflight limit, not a documented billing guarantee; the character caps can stop ordinary English conversations before the 8,000-token budget.
- **References:** [Session 20](archive/phase-3.md#2026-12-14--session-20-task-341-token-counting-research-and-calibration), [Session 21](archive/phase-3.md#2026-12-14--session-21-task-341-pr-70-review-follow-ups), [Session 25](archive/phase-3.md#2026-12-14--session-25-task-344-token-budget-enforcement-in-apichat).

## ADR-11 — Separate global counting and generation limits

- **Status:** Accepted.
- **Context:** per-IP and per-account limits multiply with the number of IPs or accounts; Google applies rate limits per project, so one abuser can exhaust the provider for everyone.
- **Decision:** application-wide ceilings per environment: counting 20 / min and 200 / day, generation 10 / min and 100 / day, as typed server constants. Exhaustion → 503 `capacity_exhausted`.
- **Rationale:** bounds what distributed traffic can make the app send to Gemini; a bounded cost is preferred over availability.
- **Consequences:** a flood can exhaust shared capacity for legitimate visitors; values are not verified provider quotas; anonymous-only caps deferred; a monetary limit is separate (Task 3.6).
- **References:** [Session 28](archive/phase-3.md#2026-12-15--session-28-task-351-aggregate-abuse-protection-research-and-architecture), [Session 29](archive/phase-3.md#2026-12-15--session-29-task-352-global-counting-policy-and-atomic-pre-count-admission), [Session 31](archive/phase-3.md#2026-12-17--session-31-task-353-atomic-global-generation-quota-reservation), [Session 33](archive/phase-3.md#2026-12-17--session-33-task-354-global-abuse-protection-integrated-into-apichat).

## ADR-12 — Advisory pre-count admission, authoritative reservation

- **Status:** Accepted.
- **Context:** counting ran before reservation, so an exhausted visitor could still trigger a `countTokens` per request (Session 25).
- **Decision:** before counting, one script reads the visitor's quota (read-only) and reserves a global counting attempt. After counting and the budget check, a second script reserves the visitor and global generation limits together; only `reserved` reaches the model.
- **Rationale:** a visitor at their limit costs no provider call, while an over-budget request never consumes a generation attempt.
- **Consequences:** concurrent requests can all pass the advisory check; the authoritative decision is the reservation. An admitted request costs 3 Redis round trips.
- **References:** [Session 28](archive/phase-3.md#2026-12-15--session-28-task-351-aggregate-abuse-protection-research-and-architecture), [Session 33](archive/phase-3.md#2026-12-17--session-33-task-354-global-abuse-protection-integrated-into-apichat).

## ADR-13 — Fail closed

- **Status:** Accepted.
- **Decision:** every limiter, identity, counting or quota path that does not end in a validated success rejects the request: 503 for infrastructure, 500 for configuration, never a bypass. Operations have deadlines (Redis 1 s, Auth 1.5 s, counting 1.5 s); the rate-limit SDK's own fail-open timeout is disabled.
- **Rationale:** an outage must not turn into unbounded spend.
- **Consequences:** Redis, Supabase or counting outages make the chat unavailable.
- **References:** [Session 8](archive/phase-3.md#2026-11-28--session-8-phase-3-task-312-distributed-rate-limiting), [Session 10](archive/phase-3.md#2026-11-28--session-10-phase-3-task-32-authentication-and-identity), [Session 21](archive/phase-3.md#2026-12-14--session-21-task-341-pr-70-review-follow-ups).

## ADR-14 — No automatic retries

- **Status:** Accepted. Supersedes the earlier `maxRetries: 1` for generation (Session 3).
- **Decision:** `streamText` runs with `maxRetries: 0`; `countTokens` has no retries; the Redis client has retries disabled. The visitor retries explicitly.
- **Rationale:** one reservation → one provider call from us; Redis counters are not idempotent, so a retry after a lost response would double-count.
- **Consequences:** transient failures reach the visitor. Not a billing cap: Google does not bill 4xx/5xx errors but counts them against quota, and may bill a stream cancelled after its first chunk ([Gemini billing](https://ai.google.dev/gemini-api/docs/billing), verified 2026-12-18). How Task 3.6 accounts for provider calls is undecided.
- **References:** [Session 8](archive/phase-3.md#2026-11-28--session-8-phase-3-task-312-distributed-rate-limiting) (Redis client retries off), [Session 21](archive/phase-3.md#2026-12-14--session-21-task-341-pr-70-review-follow-ups), [Session 25](archive/phase-3.md#2026-12-14--session-25-task-344-token-budget-enforcement-in-apichat).

## ADR-15 — No refunds for reservations

- **Status:** Accepted.
- **Decision:** a counting or generation attempt, once reserved, stays used — after cancellation, Stop, provider failure, timeout, a 413 or a later rejection. Retry/regenerate is a new attempt. Non-billable checks (model configuration, conversion, disconnects) run before reserving.
- **Rationale:** a reservation is an application-level attempt, not a billing record. The app cannot see what Google bills: no visible text, or no final usage report, establishes neither that a request was billed nor that it was free.
- **Consequences:** a visitor can lose an attempt to a failure; exceptional script failures over-count rather than under-count. Since Task 3.6.3a the same applies to a generation's reserved estimated cost ([ADR-20](#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency)). Task 3.6.3b extends the same advisory pattern to money ([ADR-21](#adr-21--advisory-spending-check-at-count-admission)).
- **References:** [Session 13](archive/phase-3.md#2026-11-29--session-13-task-331-atomic-tier-quotas--store-only), [Session 15](archive/phase-3.md#2026-12-14--session-15-task-332-quota-integration-into-apichat), [Session 33](archive/phase-3.md#2026-12-17--session-33-task-354-global-abuse-protection-integrated-into-apichat).

## ADR-16 — Client error contract; generic capacity message

- **Status:** Accepted.
- **Decision:** 429 bodies carry `code` (`rate_limited` / `daily_quota_exceeded`) and `retryAfterSeconds` mirroring `Retry-After`; the browser trusts only those two codes and a bounded integer. Capacity exhaustion is a 503 with code `capacity_exhausted`: one schema and one fixed message for both stages, with a `retryAfterSeconds` that can differ between requests and windows and no field naming the exhausted stage; deliberately outside the 429 allowlist; the browser shows the generic "temporarily unavailable" message with no countdown. Rejected messages return to the composer; nothing is resent automatically.
- **Rationale:** never show server or provider text; do not state which global limit ran out (the retry time alone can hint at minute vs day).
- **References:** [Session 17](archive/phase-3.md#2026-12-14--session-17-task-333-frontend-quota-handling), [Session 33](archive/phase-3.md#2026-12-17--session-33-task-354-global-abuse-protection-integrated-into-apichat), [Session 35](archive/phase-3.md#2026-12-18--session-35-task-355-final-frontend-and-live-gemini-verification).

## ADR-17 — Metadata-only logging and stripped provider data

- **Status:** Accepted.
- **Decision:** logs contain allowlisted fields only (outcomes, tiers, enum kinds, counts, durations, token usage); never content, identifiers, keys or raw errors. Reasoning text, sources and provider metadata (e.g. `thoughtSignature`) are not sent to the browser.
- **Consequences:** debugging relies on enum kinds; Phase 5 (tool calling with thinking) must revisit preserving signatures, ideally from server-held history.
- **References:** [Session 3](archive/phase-2.md#2026-11-27--session-3-phase-2-task-21), [Session 6](archive/phase-2.md#2026-11-27--session-6-task-22-review-follow-ups-edge-cases--hookcomponent-tests).

## ADR-18 — `/api/chat` is development-only until Phase 3 is complete

- **Status:** Accepted.
- **Decision:** the route returns 404 unless `NODE_ENV === 'development'` (production, previews, `next start` and tests).
- **Rationale:** the remaining cost controls (spend limit and emergency switch, Task 3.6) and deployment configuration are not done. (The emergency switch exists since Task 3.6.2, [ADR-19](#adr-19--redis-emergency-switch-checked-inside-both-quota-scripts), and the atomic spending reservation since Task 3.6.3a, [ADR-20](#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency), and the advisory spending check since Task 3.6.3b, [ADR-21](#adr-21--advisory-spending-check-at-count-admission); cost observability (3.6.4) and the launch checklist remain.)
- **Consequences:** lifting the guard is an explicit launch decision after Task 3.6 and the launch checklist.
- **References:** [Session 3](archive/phase-2.md#2026-11-27--session-3-phase-2-task-21); [`chat.ts`](../../src/pages/api/chat.ts).

## ADR-19 — Redis emergency switch checked inside both quota scripts

- **Status:** Accepted (Task 3.6.2, Session 40).
- **Context:** an operator needs to stop new provider work quickly across every serverless instance, without a redeploy, a public admin endpoint or an extra Redis round trip per request.
- **Decision:** one persistent string key per environment, `{namespace}:control:chat`, with the exact values `enabled` / `disabled`, read as `KEYS[9]` at the start of **both** atomic scripts (count admission and generation reservation), after argument validation and before the clock or any quota key. Codes: `{7}` disabled, `{8}` missing, `{14}` invalid; a wrong-type key raises WRONGTYPE (script error). **Missing means disabled**; invalid values and Redis failures fail closed. The application never writes, initializes or caches the key. A shutdown returns the generic 503 `{ "error": "Service unavailable" }` with no `Retry-After` and no code; logs distinguish `switch-off` (warn), `switch-missing` (error) and `invalid-switch` (error).
- **Alternatives:** (A) a server-side environment variable — needs a redeploy (minutes), so it is too slow as the only switch, but it does not depend on Redis; deferred as a possible launch-time gate, not built now. (B) A standalone `GET` before each stage — an extra round trip and a check-then-act gap. (C) An in-memory cache of the switch — faster, but a disabled switch would take effect only after the cache expired on every instance. Missing-means-enabled was rejected: data loss or a new environment would silently open the chat.
- **Consequences:** checking at both stages closes the window between counting and generation: a request already admitted for counting is refused at its reservation (its counting attempt stays consumed, ADR-15). Requests that already hold a generation reservation may still stream (≤ 60 s); there is no active cancellation. Every environment, including local development, is disabled until an operator sets its key (runbook in [ARCHITECTURE E](ARCHITECTURE.md#emergency-switch-operator-runbook)). The switch wins over quota checks inside the scripts, so during a shutdown visitors see the generic 503 rather than a 429. Whether a switch write is visible immediately to the scripts depends on Upstash routing write-capable scripts to the primary — inferred, not documented. The script behaviour was verified against the real database (Session 42), which does not establish this provider guarantee; it is tracked as a launch blocker.
- **References:** [`chatQuota.ts`](../../src/library/rateLimit/chatQuota.ts), [`chatAdmission.ts`](../../src/library/rateLimit/chatAdmission.ts), [`chat.ts`](../../src/pages/api/chat.ts); Session 40 in [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md).

## ADR-20 — Atomic monetary reservation with strict accounting consistency

- **Status:** Accepted (Task 3.6.3a, Session 43). The advisory spending check during count admission is [ADR-21](#adr-21--advisory-spending-check-at-count-admission) (3.6.3b); cost observability (3.6.4) is a separate, later decision.
- **Context:** the request limits bound how many generations run, not what they cost; one authenticated visitor could use most of a small daily budget. The limit must hold across serverless instances and concurrent requests, add no Redis round trip, and survive partial failures without ever admitting an unaccounted generation.
- **Decision:** a daily **estimated-cost** budget per environment, `CHAT_SPEND_POLICY.dailyBudgetNanoUsd` = 250,000,000 nano-USD ($0.25), enforced inside the existing reservation script, atomically with the visitor and global request limits. Each reservation reserves the provider's preflight input count at the standard input rate plus the tier's full output cap at the output rate (`pricing.ts`; no cache discount), computed by `reserveGeneration(subject, preflightInputTokens)` from server state only — the count is a mandatory argument, with no optional cost or bypass. The ledger is one string per environment and UTC day, `{ns}:quota:chat:global:spend:day:YYYY-MM-DD` = `<spentNanoUsd>:<accountedGenerations>`, written with `SET … EXAT` next 00:00 UTC by the same script that increments the global generation day counter. **Strict consistency, fail closed (`{15}`):** both keys absent = a fresh day; exactly one present, `accounted ≠ counter`, a non-canonical, negative, fractional, unsafe or above-10^13 value, present zeros, or `spent` outside `[accounted × min, accounted × max]` reservation → refused, with nothing written and nothing repaired. `spent + cost > budget` → `{6}`, the existing 503 `capacity_exhausted` with Retry-After to 00:00 UTC. No refunds, no reconciliation with reported usage.
- **Alternatives:** (A) **Backfilling** a missing ledger from the generation counter × maximum cost (the first proposal) — rejected in review: after a sequential loss (counter lost → ledger "resets" to one generation → ledger lost → backfill from the small new counter) it can reconstruct far less than was reserved and overspend. (B) Reserving the tier's full allowance (max input + max output) — simpler, but refuses legitimate small requests earlier; the preflight count is already available and server-validated. (C) A separate spending script or `INCRBY` — an extra round trip and a check-then-act gap between request and money limits. (D) Deriving a request cap from the maximum cost — no new state, but the budget would no longer track actual request sizes. (E) Reconciling with reported usage — the app cannot see billing, usage can be missing or unbilled, and refunds open a window for overspend (observability only, Task 3.6.4).
- **Consequences:** concurrent requests can never jointly exceed the budget (one atomic script); a larger request can be refused while a smaller one still fits. Any detectable inconsistency stops generation for that environment until 00:00 UTC or an operator writes a conservative consistent pair; this trades availability for never undercounting. The checks detect the supported inconsistencies (one key missing, a partial write, malformed or implausible values), not every corruption: a plausible, mutually consistent wrong pair passes, and a coordinated loss or rollback of both keys is undetectable — losing both at once looks exactly like a fresh day. Accepted without other durable state. A script stop between the counter and ledger writes is detected by every later call; a stop after both over-counts. Mid-day changes to prices or token caps change the plausibility bounds and can (depending on what was already reserved) fail the rest of the day closed, so they ship at a UTC day boundary; deployment requires disabling, draining old versions and preferably starting on a fresh UTC day (rollout runbook in [ARCHITECTURE E](ARCHITECTURE.md#spending-ledger-rollout-and-recovery)). The budget limits estimated cost, **not** Google's bill: failed requests are unbilled, cancellations after the first chunk may be billed, and `countTokens` is outside the ledger (documented as unbilled only via the "GetTokens" FAQ wording and a forum clarification). Verification: the exact production script was executed in an independent review with a local Lua runtime and simulated Redis commands (boundaries, malformed state, sequential key loss, injected partial-write failures); the repository's offline tests use a TypeScript model of its contract plus static checks; after the merge, the three Redis script suites passed on the real (non-production) Upstash database (Session 46, `db9212f`, 135/135). That run does not establish Upstash primary routing, failover durability or cross-region consistency, and no live end-to-end request through the route has exercised the budget yet. A rollback to a version without the ledger keeps the chat disabled unless an operator explicitly accepts running without spending enforcement.
- **References:** [`chatQuota.ts`](../../src/library/rateLimit/chatQuota.ts), [`policy.ts`](../../src/library/rateLimit/policy.ts), [`pricing.ts`](../../src/library/ai/pricing.ts), [`chat.ts`](../../src/pages/api/chat.ts); Session 43 in [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md).

## ADR-21 — Advisory spending check at count admission

- **Status:** Accepted (design approved after the Session 46 proposal); implemented in PR #83 (Task 3.6.3b, Session 47; review follow-ups Session 48); independently reviewed and live-verified (Session 49). Builds on [ADR-12](#adr-12--advisory-pre-count-admission-authoritative-reservation) (advisory admission, authoritative reservation) and [ADR-20](#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency) (the ledger and its consistency rules), neither of which changes.
- **Context:** once today's estimated-cost budget is spent, every request still passed count admission, used a global counting attempt and made a Gemini `countTokens` call, only to be refused at the reservation.
- **Decision:** the admission script also reads, never writes, the global **generation** day counter and the spending ledger of Redis's UTC day (`KEYS[10..15]`, after the existing nine; `ARGV[10..13]` = the tier's smallest reservation, the budget, the reservation bounds). It validates them with the **same Lua** as the reservation and refuses (`{6}` → 503 `capacity_exhausted`, Retry-After to 00:00 UTC) only if `spent + reservationCostNanoUsd(tier, 1) > budget`. Order: switch → clock → visitor daily → visitor minute → accounting consistency → spending → counting daily → counting minute → write. Inconsistent accounting → `{15}` generic 503; a non-canonical counter `{11}`; a wrong type a Redis error — exactly as at reservation. Invalid pricing → `invalid-cost` before Redis; an invalid budget → configuration (500). The generation request limits are not checked early (counting and generation limits stay independent, [ADR-11](#adr-11--separate-global-counting-and-generation-limits)).
- **Shared Lua:** the canonical-integer helper and the accounting block are text fragments (`CANONICAL_INT_LUA`, `GENERATION_ACCOUNTING_LUA` in `chatQuota.ts`) spliced into both scripts, with their required locals documented. `RESERVE_SCRIPT` is assembled from them **byte-identical** to the live-verified `db9212f` version; a test compares it with a stored copy whose SHA-1 is written out, so the reservation's behaviour and its EVALSHA cache entry are unchanged.
- **Alternatives:** (A) threshold = the maximum reservation (full input budget) — refuses affordable requests: with 2,000,000 left an anonymous 100-token request (1,280,000) fits but the maximum (2,450,000) does not. (B) A measured system-prompt token floor — would need a tokenizer or a hardcoded measurement; rejected. (C) Two independent copies of the accounting checks — drift either refuses valid requests (stricter admission) or wastes counts (laxer); the shared fragment removes it. (D) Refactoring the reservation into a Lua function — would change the live-verified script; rejected. (E) Also refusing early on the generation daily limit — out of scope; limits stay independent.
- **Consequences:** a spent budget no longer costs a counting attempt or a `countTokens` call; an admission refusal precedes the input-budget check, so an over-budget input gets the 503 rather than a 413. The one-token threshold is sound (it never refuses a request the reservation could admit) but loose: when what is left lies between the tier minimum and the real request's cost, the request is counted and then refused at reservation, its counting attempt kept. Admission reserves no money: concurrent requests can all pass it, and the reservation re-checks the full cost, the switch and every limit on its own Redis clock and day. A successful admission adds two `GET`s inside the script (10 → 12 inner commands) and six key names, no extra round trip. Verification: an independent production review; the reviewer's offline execution of the actual Lua with **simulated** Redis commands (38 admission checks; Session 48); and a Redis-only run on real Upstash at `dc01011` (167/167, Session 49), the first real execution of the admission Lua. Not established: Upstash routing, failover and cross-region guarantees, or the live route spending path.
- **References:** [`chatAdmission.ts`](../../src/library/rateLimit/chatAdmission.ts), [`chatQuota.ts`](../../src/library/rateLimit/chatQuota.ts), [`chat.ts`](../../src/pages/api/chat.ts); Sessions 47–49 in [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md).
