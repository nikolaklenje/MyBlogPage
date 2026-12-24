# AI Chat — Progress

The working document for AI chat sessions: where the project stands, what is open, and what comes next. Read this first.

| Document                                                                                                                                       | Use it for                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [AI_CHAT_ROADMAP.md](AI_CHAT_ROADMAP.md)                                                                                                       | Phases, tasks, learning objectives                                         |
| [docs/ai-chat/ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md)                                                                                   | How the current implementation works (lifecycle, policies, Redis, testing) |
| [docs/ai-chat/DECISIONS.md](docs/ai-chat/DECISIONS.md)                                                                                         | Why: decision records with alternatives and trade-offs                     |
| Archives: [Phase 1](docs/ai-chat/archive/phase-1.md) · [Phase 2](docs/ai-chat/archive/phase-2.md) · [Phase 3](docs/ai-chat/archive/phase-3.md) | Full session reports 1–36 (measurements, test results, history)            |

---

## Current status

- **Phase:** 3 — Security, Rate Limiting, and Cost Control (in progress). Phases 1 and 2 are complete.
- **Done in Phase 3:** Tasks 3.1–3.5. **Task 3.5 (global abuse protection) is complete**, merged through PR #78.
- **In progress:** 3.6 — application-level spend limit and emergency disable switch. Approach approved for incremental delivery (Session 39); 3.6.1 (pricing) merged as **PR #80**; 3.6.2 (Redis emergency switch) merged as **PR #81** (`dev` at `0221dc1`). **3.6.3a (atomic spending reservation, $0.25/day): PR #82 open** at reviewed commit `c8eb3f1` (Session 43); core architecture approved; Session 44 review follow-ups pushed as `208281f` and approved; Session 45 test-only fixture follow-up (shared scoped expiring sorted-set fixtures) pushed on the same branch, pending review. Its Lua ran in the review with simulated Redis commands, not yet on real Redis/Upstash. Then 3.6.3b (advisory check).
- **Local chat now needs the development switch:** `/api/chat` answers 503 until `nicode:development:control:chat` is set to `enabled` ([runbook](docs/ai-chat/ARCHITECTURE.md#emergency-switch-operator-runbook)).
- **`/api/chat` is development-only** (404 outside `NODE_ENV=development`) until Task 3.6 and the launch checklist below are done.
- **Latest validation:** offline (Session 45) `yarn test` 1219/1219, `tsc` clean (build last run in Session 44; no production code changed since); live (Session 42, PR #81 at `2ad7daa`) the three Redis script suites 109/109, Gemini and Supabase not contacted — before the spending ledger existed. Last full `yarn test:live` (Session 36, PR #78): 119 passed, 9 skipped; the one authorized live Gemini run (Session 35) passed within its budget. Details in the [Phase 3 archive](docs/ai-chat/archive/phase-3.md).

## Completed milestones

| Task        | What                                                                                                             | Sessions | PR                 |
| ----------- | ---------------------------------------------------------------------------------------------------------------- | -------- | ------------------ |
| Phase 1     | Repository audit, model selection, `model.ts`, Gemini key, AI SDK                                                | 1–2      | —                  |
| 2.1         | Streaming `/api/chat`, validation, server-controlled settings                                                    | 3–4      | #60                |
| 2.2         | `useChat` integration, error/stop/retry UX, edge cases                                                           | 5–6      | —                  |
| 3.1.1       | Upstash Redis client and connectivity                                                                            | 7        | —                  |
| 3.1.2       | Distributed per-IP rate limiting (fail closed, HMAC keys)                                                        | 8–9      | #63                |
| 3.2         | Server-side Supabase identity, 401/503 contract                                                                  | 10–12    | #64                |
| 3.3.1–3.3.4 | Atomic tier quotas: store, route integration, frontend, live verification                                        | 13–19    | #65, #67, #68, #69 |
| 3.4.1–3.4.5 | Token budgets: research, policy, `countTokens` client, enforcement, live verification                            | 20–27    | #70–#74            |
| 3.5.1–3.5.5 | Global abuse protection: research, count admission, generation reservation, route integration, live verification | 28–36    | #75–#78            |
| 3.6.1       | Pricing and integer nano-USD cost estimates (`pricing.ts`)                                                       | 39       | #80                |
| 3.6.2       | Redis emergency switch in both quota scripts, live-verified                                                      | 40–42    | #81                |

Earlier PR numbers for Phase 1–2 and Task 3.1.1 were not recorded in the log.

## What the chat does today

Summary only; see [ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md) for the full lifecycle and values.

- Streaming multi-turn chat on `gemini-3.5-flash-lite` (pinned, minimal thinking), via the Vercel AI SDK and `useChat`; Stop, Retry, Clear, Markdown rendering.
- Server-controlled model settings and instructions; strict request validation; provider metadata and reasoning never reach the browser.
- Anonymous and authenticated visitors (Supabase token verified server-side with `getUser`).
- Limits, all in Redis and fail closed: emergency switch (both scripts) → per-IP limiter → advisory count admission → Gemini `countTokens` with per-tier input budget (413) → atomic visitor + global generation + daily estimated-cost reservation ($0.25 per environment) → tier output cap.
- Structured, metadata-only logs, including input, output and reasoning token usage.
- Unit/integration tests without network; opt-in live suites for Redis, Supabase and (billable, budgeted) Gemini. Network protections differ per suite ([ARCHITECTURE H](docs/ai-chat/ARCHITECTURE.md#h-testing-strategy)).

## Outstanding work

### Task 3.6 (in progress)

Spend control and the emergency disable switch (roadmap Phase 3, item 10). **Approved direction** (Session 39; each sub-task is reviewed before the next):

- Reserve estimated cost = preflight input tokens × input price + tier max output × output price, in **integer nano-USD**, atomically inside `reserveGeneration` (visitor + global generation + money together).
- Advisory spending check before token counting (in `admitTokenCount`), like ADR-12.
- Redis emergency switch checked in **both** scripts; a **missing switch means disabled**; emergency shutdown → generic 503 (no Retry-After); spent budget → existing 503 `capacity_exhausted`.
- No refunds (success, failure, cancellation, timeout); provider-reported usage for observability only; typed server-side policy constants.
- Daily budget **$0.25 per environment** (250,000,000 nano-USD) — approved and implemented in 3.6.3a (`CHAT_SPEND_POLICY`).

Sub-tasks: 3.6.1 pricing (merged, PR #80) → 3.6.2 emergency switch (merged, PR #81) → **3.6.3a atomic spending reservation (implemented, pending review)** → 3.6.3b advisory spending check in count admission → 3.6.4 cost observability → 3.6.5 verification and runbook.

To evaluate in later sub-tasks (not implemented):

1. ~~3.6.3: missing spending counter vs existing generation counter~~ — resolved in 3.6.3a by strict consistency, fail closed, no backfill ([ADR-20](docs/ai-chat/DECISIONS.md#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency)); first deployment follows the [rollout runbook](docs/ai-chat/ARCHITECTURE.md#spending-ledger-rollout-and-recovery).
2. The switch blocks new reservations only; already-admitted requests may still start or finish generating (streams ≤ 60 s).
3. Monetary reservations enforce an internal **estimated**-cost budget; they do not guarantee actual Google billing ([ARCHITECTURE G](docs/ai-chat/ARCHITECTURE.md#cost-and-billing): failed requests unbilled, cancellations after the first chunk may be billed, reported usage ≠ billed usage, missing usage establishes nothing).
4. Provider-side billing configuration (prepay balance without auto-reload, the experimental project spend cap, separate projects per environment) remains an operator decision before launch.
5. ~~Stale comments~~ — fixed in Session 40 (`chat.ts` abort/billing and retry comments, `tokenCount.ts`, `chatContract.ts`).
6. `maxDuration` for `/api/chat` must exceed the 60 s stream timeout, or a killed function writes no completion log.
7. **Upstash guarantees behind the switch** — now a launch blocker (below); the Session 42 live run did not establish them. An environment-variable kill switch at launch remains a separate decision (ADR-19).

### Launch blockers (before `/api/chat` leaves development)

- [ ] Task 3.6: application-level spend limit and emergency disable switch (3.6.3b–3.6.5 remain).
- [ ] Roll out the spending ledger per deployed environment: disable, drain old versions, deploy, verify both accounting keys, preferably start on a fresh UTC day, re-enable ([runbook](docs/ai-chat/ARCHITECTURE.md#spending-ledger-rollout-and-recovery)).
- [ ] Confirm the Upstash guarantees the emergency switch relies on, from documentation or Upstash support (ordinary live tests cannot establish them): (1) write-capable Lua scripts (EVAL/EVALSHA) run on the primary, so a switch write is seen immediately — inferred, not documented; (2) an acknowledged write survives failover; (3) behaviour across regions if read regions are added (replication is asynchronous).
- [ ] Initialize each deployed environment's control key with `SET … enabled NX` and verify `TYPE` string / `TTL` −1 ([runbook](docs/ai-chat/ARCHITECTURE.md#emergency-switch-operator-runbook)); a missing key keeps the chat disabled.
- [ ] Read the Gemini project's actual RPM / TPM / RPD (AI Studio) and keep the global limits below them (daily global ≤ half of RPD: Google resets at midnight Pacific, we reset at 00:00 UTC).
- [ ] Check the Upstash plan's monthly command allowance: an admitted request was estimated at ~28–29 commands (3 round trips) before the ledger. The reservation script already read the generation day counter, so the ledger adds **one GET and one SET** to its successful path (inner commands 14 → 16, plus the EVALSHA call itself; refusals after the accounting step add the one GET only), with no round trip. Whether Upstash bills a script's inner commands individually is not confirmed by its documentation.
- [ ] Switch to the paid Gemini tier (free-tier content is used to improve Google's products).
- [ ] Deployment configuration: Vercel env vars for Production (Sensitive) — Gemini key, Upstash URL/token, `RATE_LIMIT_IP_HMAC_SECRET` per environment; "Enable access to System Environment Variables" on (`VERCEL` / `VERCEL_ENV` gate the trusted IP header); `maxDuration` for `/api/chat`.
- [ ] Manual browser authentication smoke tests (pending since Task 3.2).
- [ ] Decide on additional bot protection (roadmap Phase 3, item 7). Required before launch; no CAPTCHA or other technology is approved. Rate limiting and quotas remain in place.
- [ ] Lift the development-only guard — an explicit decision after the items above.

### Verification gaps

- **Spending reservation Lua (3.6.3a) not yet run on real Redis:** the PR #82 reviewer executed the exact production `RESERVE_SCRIPT` with a local Lua runtime and **simulated** Redis commands (spending boundaries, malformed state, sequential key loss, injected partial-write failures: passed). No real Redis or Upstash execution yet; this repository has no Lua runtime, so its offline tests use a TypeScript model plus static checks. The updated live suite sources await an approved Redis-only run.
- **Switch disabled between count admission and generation reservation within one request:** covered only offline (`emergencySwitch.route.test.ts`, both visitor tiers, deterministic flip inside the token count: one counting attempt and one `countTokens` kept, no reservation, no stream). No live end-to-end request exercises it: `chatRoute.live` only sets the switch before a request. The live script suites show each script refuses on its own and that both read the same key.

- No genuine signed-in session in live tests: authenticated route scenarios use a simulated identity; the live Auth suite skips its test-account case. Needs a dedicated Supabase test account (`SUPABASE_TEST_EMAIL` / `SUPABASE_TEST_PASSWORD`).
- Manual visual check of the chat UI in a real browser (Markdown styling, Stop/Retry flows, scrolling) was left for the user in Session 5; no later session records it as done.
- The across-midnight consumption path of the live Gemini suite is unit-tested only; its ZCOUNT snapshot (Session 36) has not yet run against Gemini.

### Known limitations and technical debt

- **ESLint is broken (pre-existing):** ESLint 8 with legacy `.eslintrc.json` crashes on `eslint-config-next@16`, and `yarn lint` calls `next lint`, removed in Next 16. Needs flat config / ESLint 9.
- **Prettier:** `scripts/jobscout/seen.json` fails `prettier --check .` (pre-existing, unrelated).
- **Client-controlled history:** the browser sends (and could fabricate) the whole conversation; server-held history with RLS is Phase 4.
- **Shared capacity:** a flood from many IPs can exhaust the global limits for everyone (accepted: bounded cost over availability); anonymous-only global caps deferred.
- **Character caps vs token budget:** the 24,000-character total can stop ordinary English conversations (~4.4k tokens) before the authenticated 8,000-token budget; raising it is a later, measured decision.
- **No correlation IDs** in logs; no per-request cost logging or aggregation yet (Task 3.6.4).
- **Accounting failures are day-long:** an inconsistent ledger refuses every generation in that environment until 00:00 UTC or a manual conservative fix; losing both accounting keys at once looks like a fresh day ([ADR-20](docs/ai-chat/DECISIONS.md#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency)).
- **Live-suite network guards are not fully standardized:** the Gemini suites, the two script suites and `chatQuota.live` use the shared Upstash guard; `chatRoute.live` uses the shared command validation but still matches Upstash by URL string prefix and lets other destinations through. Two pre-existing read-only probes (`GET` of a non-existent `nicode:development:…` key in `chatAdmission.live` and `chatRoute.live`) still exercise the guard against the real transport; they cannot write. Standardizing is future work.
- A Redis clock jumping backwards is not detected (minute Retry-After capped at one window).
- `resume-stream` is rejected; don't enable `useChat` `resume` before server-side stream storage exists.
- Phase 5 (tool calling with thinking) must revisit `thoughtSignature`, today stripped from the browser stream.
- Optional: `getClaims()` local verification could save ~80 ms per signed-in request at the cost of revocation lag and extra claim checks ([ADR-06](docs/ai-chat/DECISIONS.md#adr-06--server-side-identity-via-supabase-getuser)).
- Optional: the `/chat` bundle includes the full Prism `react-syntax-highlighter` build; `PrismLight` would be smaller.
- `src/pages/api/hello.ts` (Next.js scaffold) is still present.

---

## Recent sessions

Full reports for Sessions 1–36 are in the archives; Sessions 37–44 live here in full.

- **Session 33 (2026-12-17, Task 3.5.4, PR #77):** both global protections integrated into `/api/chat`; 503 `capacity_exhausted`; compatibility path removed. [Report](docs/ai-chat/archive/phase-3.md#2026-12-17--session-33-task-354-global-abuse-protection-integrated-into-apichat)
- **Session 34 (2026-12-18, PR #77 follow-ups):** per-execution Redis scope for the Gemini live suite; NOSCRIPT-tolerant stage assertions. [Report](docs/ai-chat/archive/phase-3.md#2026-12-18--session-34-pr-77-review-follow-ups)
- **Session 35 (2026-12-18, Task 3.5.5, PR #78):** frontend keeps the generic capacity message; one budgeted live Gemini run verified order, budgets and 4 / 2 / 2 counting/generation/visitor consumption. [Report](docs/ai-chat/archive/phase-3.md#2026-12-18--session-35-task-355-final-frontend-and-live-gemini-verification)
- **Session 36 (2026-12-18, PR #78 follow-ups):** active (ZCOUNT) vs stored minute-log entries; fallback EVAL must follow its EVALSHA. [Report](docs/ai-chat/archive/phase-3.md#2026-12-18--session-36-pr-78-review-follow-ups)

### 2026-12-18 — Session 37 (documentation restructure)

Documentation only; no code, test, dependency or configuration change.

- **Restructure:** this file was reduced from a 2,768-line log to a status document. Sessions 1–36 moved verbatim into the [archives](docs/ai-chat/archive/phase-3.md) (Phase 1: 1–2, Phase 2: 3–6, Phase 3: 7–36); the old "Current status" and "Next session / open items" sections are preserved verbatim at the end of the Phase 3 archive.
- **New:** [ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md) (current lifecycle, policies, Redis, errors, privacy, testing) and [DECISIONS.md](docs/ai-chat/DECISIONS.md) (18 decision records).
- **Updated:** `CLAUDE.md` (stale "UI only" and "begin Phase 1" text replaced; documentation reading order and maintenance rules) and `AI_CHAT_ROADMAP.md` (first-assignment text replaced with a status pointer; links).
- **Reconciled open items:** removed as done — per-user limits, server-side Supabase verification, rate limiting, the counting-before-reservation gap, the Redis failure policy, the `checkCanSend` token-budget note (budgets are enforced server-side with a 413 the UI handles), the `/api/ai-smoke` endpoint (deleted). Kept above — everything else, plus bot protection (roadmap item never implemented).
- **Validation:** every original session is present exactly once and byte-identical in the archives; internal links resolve; documented policy values match the source; Prettier passes.

### 2026-12-18 — Session 38 (PR #79 review follow-ups)

Documentation only; historical session reports untouched.

- **Billing accuracy:** checked [Gemini billing](https://ai.google.dev/gemini-api/docs/billing) on 2026-12-18. Removed the claims that aborted/timed-out generations "were billed" and that aborting "stops billing"; added _Cost and billing_ to [ARCHITECTURE G](docs/ai-chat/ARCHITECTURE.md#cost-and-billing), which separates quota reservations, estimated cost, reported usage and actual billing; ADR-05, ADR-14 and ADR-15 and the Task 3.6 inputs updated. Task 3.6 stays undecided.
- **413 contract:** the Next.js body-parser 413 (above 64 KB, before our handler, not our schema) and our `input_budget_exceeded` 413 are listed separately; the browser treats both the same.
- **Live-test isolation:** ARCHITECTURE H now lists each live suite's actual protections instead of implying one standard; standardizing the guards is recorded as tech debt.
- **Accuracy:** ADR-10 (only requests that pass count admission are counted) and ADR-16 (one schema and message; `retryAfterSeconds` varies; no stage field); the same wording fixed in ARCHITECTURE F. Bot protection stays a pre-launch decision, with nothing approved.
- **Validation:** 36/36 sessions byte-identical; links and anchors resolve; statements checked against the source; Prettier passes; only Markdown files changed.

### 2026-12-23 — Session 39 (Task 3.6 approach; Task 3.6.1 pricing and cost estimates)

Branch `feature/ai-chat-pricing` (from `dev` at `0c5393f`). Not committed; pending review.

- **Approach:** the Task 3.6 proposal (research, cost model, architecture) was reviewed and approved for incremental delivery; the direction and the points deferred to later sub-tasks are under [Outstanding work](#task-36-in-progress).
- **Pricing verified 2026-12-23** ([pricing](https://aistudio.google.com/docs/pricing), [model page](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite); `ai.google.dev` now redirects there): Standard paid tier `gemini-3.5-flash-lite` input $0.30 / 1M, cached input $0.03 / 1M, output $2.50 / 1M "including thinking tokens"; no context tiers; no announced price change. Billing rules re-read ([billing](https://aistudio.google.com/docs/billing)): unchanged from Session 38; the page names only "GetTokens" as unbilled, so `countTokens` stays unpriced. Prepay at $0 → HTTP 402 (≈10 min latency); project spend cap is experimental (≈10 min latency).
- **New [`pricing.ts`](src/library/ai/pricing.ts)** (pure, server-only, no I/O or logging): `CHAT_MODEL_PRICING` in **nano-USD per token** (300 / 30 / 2,500), whose `model` must `satisfies typeof CHAT_MODEL_ID` — changing the pinned model fails type checking until prices are reviewed. `estimateReservedCostNanoUsd(inputTokens, maxOutputTokens)` (positive safe integers, standard input rate, no cache discount), `maxReservedCostNanoUsd(limits)` (anonymous 2,450,000; authenticated 4,900,000), `estimateUsageCostNanoUsd(usage)` (an estimate from reported usage, not billing).
- **Calculation decisions:** every invalid or unavailable input → `undefined`, never 0. Ceiling `MAX_COST_NANO_USD` = 10^13 (exact under Lua's `%.14g`), checked before each multiplication and on the sum, so all arithmetic is exact. Usage: uncached = `inputTokens − cacheReadTokens` (cached priced once, at the cached rate); `outputTokens` already includes reasoning, so `reasoningTokens` is never added; missing cache-read metadata → standard rate (conservative); cached > total, or any negative / fractional / non-finite / unsafe count → `undefined`; reported zeros → 0. Nonzero `cacheWriteTokens` → `undefined`: no write price exists for this model and `@ai-sdk/google` 4.0.125 never reports writes (`cacheWrite: undefined`), so an estimate would silently omit an unknown charge.
- **No behaviour change:** nothing imports the module yet; route, scripts, policies and frontend untouched.
- **Validation:** `pricing.test.ts` 48/48 (hand-computed expectations, ceiling boundaries, overflow, invalid values, a compile-time model check, and a grid invariant that a usage estimate never exceeds its reservation); `yarn test` 31 files, 902/902 (854 before + 48); `npx tsc --noEmit` clean; Prettier on the two new files and this document passes; `git diff --check` clean. `yarn lint` fails as before (`next lint` removed in Next 16; known debt). `yarn build` **not run**: static generation of `/ai-news` calls `newsdata.io` with the local `NEWSDATA_API_KEY`, and `postbuild` regenerates sitemap files; the new module is imported by no page, and `tsc` covers its types. No live tests, no Gemini requests.
- **Correction (added 2026-12-23, Session 40):** the build explanation above is wrong. `/ai-news` and `/ai-news/[slug]` use `getServerSideProps`, so `yarn build` does not call NewsData.io; static generation covers only `/blogs`, `/blogs/[id]` and `/jobs`, which read local files. The build's only outbound request is Next.js telemetry (off with `NEXT_TELEMETRY_DISABLED=1`), and `postbuild` (`next-sitemap`) writes gitignored files. PR #80 was merged after review; the report above is otherwise left as written.

### 2026-12-23 — Session 40 (Task 3.6.2 Redis emergency switch)

Branch `feature/ai-chat-emergency-switch` (from `dev` at `6fb8e2c`, PR #80 merged). Not committed at the time of this report; since committed as `74434b9` and opened as PR #81 (noted in Session 41).

- **Switch** ([ADR-19](docs/ai-chat/DECISIONS.md#adr-19--redis-emergency-switch-checked-inside-both-quota-scripts), [runbook](docs/ai-chat/ARCHITECTURE.md#emergency-switch-operator-runbook)): `{ns}:control:chat` (`getChatControlKey()` in `chatQuota.ts`, next to the global generation key, so live suites' mocked namespace applies) is `KEYS[9]` of both scripts; after argument validation and before `TIME`/quota keys: `enabled` continues, `disabled` `{7}`, missing `{8}`, anything else `{14}`; WRONGTYPE stays a script error (no `pcall`). Code 6 kept free for 3.6.3. Scripts never write the key; no TTL, cache, init or endpoint.
- **TypeScript / route:** shared `switchReply()` validates the exact reply length; both decision unions gain `{ outcome: 'disabled', reason: 'switch-off' | 'switch-missing' }`; `invalid-switch` joins the unavailable kinds. The route answers 503 `{ "error": "Service unavailable" }` (no `Retry-After`, no code) at either stage; logs warn for `switch-off`, error for `switch-missing` / `invalid-switch`. Lifecycle: disabled before admission → 0 counts / 0 `countTokens` / 0 reservations / 0 streams; disabled during counting → 1 counting attempt kept, 1 `countTokens`, 0 reservations, 0 streams; already reserved → may still stream. 413 unchanged. Frontend unchanged (any 503 → generic message, draft restored, no retry), now covered by a test.
- **Stale comments fixed:** `chat.ts` abort/billing and `maxRetries` comments, `tokenCount.ts`, `chatContract.ts`.
- **Test infrastructure:** `fakeUpstash.ts` parses the declared key count (`parseScriptCall`), routes by key content, validates the 9-key layout and that `KEYS[9]` matches the namespace of the quota keys, models the switch (missing by default; `setChatSwitch(namespace, value | WRONG_TYPE | undefined)`); every suite enables the switch with `getKeyNamespace()` **after** its env stubs (several suites run as `nicode:preview`). Fixed-eight-key assertions updated; counting and generation still share no counter, and all three call sites share exactly one control key at index 8.
- **Live safety (source only, not run):** the shared `checkControlKeyCommand` rule refuses, before sending, any control key except the current test's exact random scope (`nicode:test:<label><12 hex>:control:chat`), commands other than set/get/del/exists/ttl/pttl/eval/evalsha, and any `SET` without an expiry ≤ 6 h. Applied in `chatAdmission.live`, `reserveGeneration.live`, `chatRouteGemini.live` (via `createUpstashLiveFetch({ controlScope })`), and in `chatRoute.live` / `chatQuota.live` at their existing fetch hooks. Per-test suites delete their control key in `afterEach` and leave control keys out of end-of-suite cleanup. Direct EVAL calls pass 9 keys; zero-write checks exclude the control key and assert its value separately. New live scenarios: disabled / missing / invalid, precedence over exhausted quotas, concurrent disabled, re-enable continuity, route-level 503. Gemini budget unchanged.
- **Upstash (docs, 2026-12-23):** scripts are atomic; writes go to the primary with asynchronous replication; only `EVAL_RO` is documented for replicas, so EVAL/EVALSHA on the primary is inferred, not documented; failover durability is not documented. Both are recorded for live verification; no latency claim without measurement (the switch adds one `GET` inside an existing script and no round trip).
- **Validation:** new `emergencySwitch.test.ts` 58, `emergencySwitch.route.test.ts` 31; `chat.test.ts` +6, `useChatSession.test.tsx` +1, `liveNetworkGuard.test.ts` +29; `yarn test` 33 files, **1027/1027** (902 before); `npx tsc --noEmit` clean (live sources included); Prettier on changed files passes; `git diff --check` clean; `NEXT_TELEMETRY_DISABLED=1 yarn build` passes (only gitignored sitemap/`.next` output changed). `yarn lint` still fails (known debt). No live Redis, Gemini or Supabase requests; no real control key touched.

### 2026-12-23 — Session 41 (PR #81 review follow-ups)

PR #81 (`74434b9`) was reviewed independently: production switch approved (both Lua scripts executed offline: 16 refusal/error scenarios, switch transitions, counting-reservation retention). Three test-side findings fixed on the same branch; production code unchanged. Not yet committed.

- **Finding 1 — live mutation probes:** `chatRoute.live` tried `SET` on `nicode:production:control:chat`, `nicode:test:control:chat` and another scope's key, expecting the guard to refuse; a guard regression would have written a real key. Removed. Those negative cases now exist only offline (mocked transport, `liveNetworkGuard.test.ts`), and `chatRoute.live` validates commands with the shared `validateUpstashCommand` instead of its own parser, so its rules are the tested ones. Live suites write only their own validated random scope (`testControlKey` throws for anything else).
- **Finding 2 — SDK deserialization (confirmed in `@upstash/redis` 1.41.1, `parseResponse`):** default GET JSON-decodes replies (`"true"` → `true`, `"1"` → `1`; `"enabled"`, `" enabled"`, `"Enabled"` unchanged); SET sends strings unchanged; Lua compares the stored string, so production is unaffected. The invalid-value live tests keep `'true'` and `'1'`, assert explicit decoded values, and also read the exact stored string with a test-only raw client (`automaticDeserialization: false`, auto-pipelining off as in `redis/client.ts`); the production client is unchanged. New offline test runs the real SDK through the guard against a mocked store. (It also caught that the raw client first defaulted to auto-pipelining, which the guard refuses.)
- **Finding 3 — multi-key validation:** `chatQuota.live` checked only the first key of non-EVAL commands, so a foreign control key in a later DEL/EXISTS position passed. The suite now uses the shared `createUpstashLiveFetch` guard (allowlist, every key, declared EVAL key count, malformed-payload refusal, exact-scope control rule, bounded test expiry). Offline tests: foreign keys (production, preview, development, bare test, other scope) in first / middle / last position of DEL and EXISTS and at KEYS[1]/[5]/[9] of EVAL/EVALSHA are refused with nothing forwarded and nothing recorded for cleanup; invalid key counts, malformed bodies and unexpected commands (FLUSHALL, SCAN, KEYS, …) refused.
- **Cleanup:** `chatQuota.live` previously deleted keys in `afterAll` after `afterEach` had restored the real `fetch`, and asserted nothing. Cleanup now re-installs the guard, deletes only recorded owned keys (no pattern, SCAN or FLUSH), and asserts 0 remaining quota keys, 0 remaining control keys and 0 violations, like the other suites. `chatAdmission`, `reserveGeneration`, `chatRoute` and `chatRouteGemini` already cleaned up through their guards with these assertions.
- **Verification status:** everything above is **offline**. No live Upstash run has happened for Task 3.6.2. Upstash primary routing of write-capable scripts and failover durability remain unconfirmed provider guarantees; a successful live run would not establish them.
- **Validation:** `liveNetworkGuard.test.ts` 148 (+49); `yarn test` 33 files, **1076/1076**; `npx tsc --noEmit` clean; Prettier on changed files passes; `git diff --check` clean. `yarn build` not re-run (no production or build configuration change). No live requests; no real control key touched.

### 2026-12-23 — Session 42 (Task 3.6.2 live Redis verification; PR #81 closeout)

PR #81 at commit `2ad7daa` (the Session 41 follow-ups, one commit after the reviewed `74434b9`). Task 3.6.2 approved: implementation and verification complete, ready for merge (not yet merged). Documentation only in this session after the run; no code or test changes.

- **Before the run:** branch head matched `origin/feature/ai-chat-emergency-switch`; the configured Upstash database (`nicode-ai-chat`) confirmed by the user as the intended non-production database; `RUN_GEMINI_LIVE_TESTS` unset; no credentials or URLs printed (the run log was checked for them).
- **Command (run once):** `yarn test:live src/__tests__/live/chatAdmission.live.test.ts src/__tests__/live/reserveGeneration.live.test.ts src/__tests__/live/chatQuota.live.test.ts` (with `RUN_GEMINI_LIVE_TESTS` unset). **109 passed, 0 failed, 0 skipped**, 3/3 files; 31.39 s inside Vitest (started 2026-12-23T18:54:03Z). Only the Upstash origin was contacted: no Gemini, no Supabase; all writes inside random `nicode:test:<label><hex>` scopes; no environment control key touched.
- **Cleanup:** `chatAdmission.live` 1,120 keys recorded, `reserveGeneration.live` 918, `chatQuota.live` 284 — **0 remaining test keys, 0 remaining control keys, 0 isolation violations** in every suite. Remaining keys and violations were logged and asserted in all three; control keys remaining were logged and asserted in `chatQuota.live`, asserted (not logged) in the other two.
- **Verified live, at both script stages:** enabled (every other test runs with its scope enabled), disabled, missing and invalid values (`Enabled`, `enabled `, `true`; `ENABLED`, ` enabled`, `1`) refused with no visitor or global counter written; the switch wins over an exhausted visitor day and global day; 10 concurrent disabled requests per stage refused with nothing written, and after re-enabling 12 concurrent reservations gave exactly 10 reserved / 2 minute-limited; re-enabling continues from stored counts; both scripts read the same control key (`KEYS[9]`) while counting and generation counters stay separate; the raw client reads the exact stored string while the default client returns the decoded value (`true`, `1`).
- **Not verified live:** disabling the switch between admission and reservation within one request (offline only; see [Verification gaps](#verification-gaps)); route-level 503, logs and frontend handling (offline; `chatRoute.live` not run by decision).
- **Not established by this run:** Upstash primary routing for write-capable scripts, acknowledged-write durability on failover, cross-region consistency — kept as a launch blocker.
- **Observed:** a Node `DEP0205` deprecation warning from the test tooling (`module.register()`), unrelated.

### 2026-12-23 — Session 43 (Task 3.6.3a atomic spending reservation)

Branch `feature/ai-chat-spend-reservation` (from `dev` at `0221dc1`; PR #81 merged with the Session 42 documentation). Not committed; pending review. Task 3.6.3b not started.

- **Approved design, with the review correction:** the proposal's automatic backfill of a missing ledger was rejected (a sequential loss — counter lost, ledger "reset", ledger lost, backfill from the small new counter — can overspend). Implemented strict consistency instead ([ADR-20](docs/ai-chat/DECISIONS.md#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency)).
- **Policy:** `CHAT_SPEND_POLICY.dailyBudgetNanoUsd = 250_000_000` in `policy.ts` (stale "one tier, per IP" header fixed). Cost = preflight input × 300 + tier max output × 2,500 nano-USD via `estimateReservedCostNanoUsd` (no cache discount); bounds 1,250,300 (anonymous, 1 token) and 4,900,000 (`maxReservedCostNanoUsd`, authenticated) via `reservationCostBounds()`.
- **TypeScript:** `reserveGeneration(subject, preflightInputTokens, options?)` — the count is mandatory and the cost is computed inside from the verified tier (`reservationCostNanoUsd`), so no caller passes money; count outside `[1, maxInputTokens]` or non-integer → `unavailable: 'invalid-cost'` with no Redis call. Replies: `{6, nowMs}` → `capacity-limited` with `limit: 'spend'` and Retry-After to 00:00 UTC (`dailyRetryAfterSeconds`, Redis clock), exact length 2; `{15}` → `unavailable: 'invalid-accounting'`. Route passes `preflight.inputTokens`; mapping unchanged (spend → 503 `capacity_exhausted`; accounting → generic 503). No new response fields, no frontend change.
- **Lua (`RESERVE_SCRIPT`):** `KEYS[10..12]` = `{ns}:quota:chat:global:spend:day:` for app day −1/0/+1; `ARGV[10..13]` = cost, budget, min, max (all validated: `min ≥ 1`, `max ≤ 10^13`, `min ≤ cost ≤ max`, `1 ≤ budget ≤ 10^13`, else `{10}`). Order: args → switch → clock/skew → visitor day → visitor minute → **accounting** (raw GET of counter and ledger, presence first) → global day → **budget** → global minute → writes. Consistency: both absent = fresh; one present → `{15}`; counter non-canonical → `{11}`; ledger not `^\d+:\d+$` canonical, `accounted ≠ counter`, `counter < 1`, `spent > 10^13`, or `spent ∉ [accounted × min, accounted × max]` → `{15}`. Writes: visitor day, generation day, ledger (all `SET … EXAT` next midnight), then the two minute logs. The script formats counter and ledger with `%.0f` (exact below 2^53; never `%d` or the engine's number conversion). No DEL, reset, backfill or refund.
- **Partial writes:** any non-`{1}` reply refuses the generation; a stop after the counter and before the ledger leaves the counter one ahead → every later call `{15}`; a stop after the ledger (duplicate ID) is over-counted but consistent; a spending refusal writes nothing; the ledger never exceeds the budget (≤ 10^13).
- **Tests:** new `spendReservation.test.ts` (80): costs for both tiers and boundaries; invalid counts make no Redis call; reply mapping; fresh day, exact fit, one nano-USD over, large refused while small fits, refusals write nothing; 23 inconsistent/malformed states incl. zero states and the review's sequential-loss scenario; both-lost limitation; partial-write and duplicate-ID consistency; concurrency at the last of the budget and mixed tiers; money-before-cap and cap-before-money; switch, visitor daily, global daily, global minute precedence; midnight; Retry-After on the Redis clock; skew; one command per call; static Lua ordering. `globalQuota.route.test.ts` +7 (cost from the provider count, spend 503 after counting with no reservation write or provider call, small-fits, generic 503 for inconsistent accounting, no refund after provider failure, 413 never reaches the ledger, no money/budget/ledger/key in bodies or logs). `emergencySwitch.test.ts` +1. `fakeUpstash.ts` validates the admission (9) and reservation (12) layouts separately, checks `KEYS[10..12]` pair with `KEYS[6..8]`, models the ledger (`quota.spend`, `seedGenerationAccounting`). Generation-counter seeds now carry a consistent ledger; every existing assertion kept. Mutation check: breaking the consistency, budget or lower-bound rule in the model fails the new tests.
- **Live sources updated, not run:** `reserveGeneration.live` (12 keys / 13 args, `seedGen` consistent fixtures, raw ledger reads, integrity matrix, spending exact-fit and concurrency, ledger TTL = counter TTL, wrong-type ledger, new `{10}` cases), `chatRoute.live` (generation seed with ledger; new seeded spending-exhaustion case), `liveNetworkGuard.test.ts` (spend keys disjoint across scopes). Ledger keys are recorded by the guards and removed by the existing exact-key cleanup.
- **`countTokens` billing:** a [forum reply](https://discuss.ai.google.dev/t/gemini-api-counttokens/188451) links the billing FAQ's "GetTokens" to `models.countTokens` — a clarification, not formal documentation. Counting stays outside the ledger, bounded by the counting limits; no guarantee claimed. The provider count runs before our 413, so oversized conversations are counted too.
- **Validation:** `yarn test` 34 files, **1164/1164** (1076 + 80 + 7 + 1); `npx tsc --noEmit` clean (live sources included); Prettier on changed files passes; `git diff --check` clean; `NEXT_TELEMETRY_DISABLED=1 yarn build` passes (Node `DEP0205` / `localStorage` warnings from tooling only). `yarn lint` fails as before (known debt). No live Upstash, Gemini or Supabase requests; no Lua executed; no real control key or environment touched.

### 2026-12-23 — Session 44 (PR #82 review follow-ups)

PR #82 is open at commit `c8eb3f1` (Session 43's work). Independent review approved the core monetary reservation architecture. The reviewer executed the exact production `RESERVE_SCRIPT` with a local Lua runtime and **simulated** Redis commands: spending boundaries, malformed state, sequential key-loss protection and financial behaviour under injected partial-write failures passed. This was not real Redis or Upstash execution; live verification is still pending. Follow-ups below are on the same branch, uncommitted. Task 3.6.3b not started.

- **Finding 1 — minute-log TTL (confirmed):** the claim that every written key keeps a TTL when a script stops part-way was wrong. In both scripts an error after a successful `ZADD` but before `PEXPIRE` (with the trim in between) could leave a newly created minute log persistent. Minimal change in `RESERVE_SCRIPT` and `ADMIT_SCRIPT`: `ZADD NX` → `PEXPIRE` → trim. No command now sits between the ZADD and its PEXPIRE. Rolling-window semantics are unchanged: the TTL is still the window from `nowMs`, and the trim cannot delete the just-added member. The monetary write order is unchanged. This is **not** a full guarantee, and the comments and ARCHITECTURE E now say so. Residual risk: an error raised by that PEXPIRE, or an interruption between the two commands, can leave one small sorted set without a TTL. It does not affect the limits, and the next successful insert into the same key gives it a TTL again. The docs separate ordinary rejections, the duplicate-ID case, exceptional runtime errors, money integrity and TTL guarantees. Static tests pin the adjacency in both scripts (a reorder fails them).
- **Finding 2 — live fixtures (confirmed):** all eight manual `ZADD` fixtures in `reserveGeneration.live` could stay persistent if a run was interrupted. That includes the two wrong-type keys (ledger, generation day) and the six seeded minute logs, each followed only by refusals or reads. They now use one atomic test-only EVAL (`SEED_ZSET_SCRIPT`): ZADD the pairs, then `EXPIRE 3600` only if the key has no TTL, so logs the script already PEXPIREd keep their real TTL. Because EVAL is already allowed and the shared guard validates its declared key, there is no second HTTP request that an interruption could miss. `zadd` was **removed** from the suite's allowlist. Random scopes, exact-key cleanup, guards and the deliberately wrong types are preserved. Remaining window: only inside that one script, between its ZADD and EXPIRE (the same residual class as Finding 1). New offline guard tests (+8): fixture EVAL in the own scope forwards and records exactly one key, and a member that looks like a production key is an argument, not a key; production, development, bare-test and foreign control keys are refused with nothing forwarded; a plain `ZADD` is refused by an allowlist without it. The same pre-existing pattern in `chatAdmission.live` and `chatQuota.live` is recorded as tech debt.
- **Finding 3 — no-refund tests:** `globalQuota.route.test.ts` +2, against the real route, the real SDK and the fake ledger (`reserveGeneration` not mocked). (A) Client disconnect mid-stream: reservation logged as `reserved` and ledger `1280000:1` before the abort; afterwards completion `aborted`, provider signal aborted, still one reservation call, generation counter 1, ledger exactly `1280000:1`, visitor count 1. (B) First-chunk timeout (50 ms test budget via a mutable `CHAT_TIMEOUT`, production values restored per test; a stalled provider so only the timeout can end it): completion `timed-out` with `TimeoutError`, generic error chunk, one reservation, counter 1, ledger exactly `2450000:1` (4,000 tokens). Both stable over 5 repeated runs.
- **Documentation:** (A) the ledger adds one GET and one SET, not "2 GETs" (inner commands 14 → 16 on success; billing of inner commands unconfirmed). (B) Price or cap changes mid-day **can** (not must) fail today's ledger, in `policy.ts`, ARCHITECTURE and ADR-20. (C) Rollback keeps the chat disabled; re-enabling a version without spending enforcement is a separate explicit operator risk decision. (D) Consistency checks detect the supported inconsistencies, not every corruption, nor a coordinated loss or rollback of both keys. (E) This status, and an accurate record of how the Lua was verified.
- **Production behaviour change:** command order only (PEXPIRE before the trim) in both scripts; replies, limits, money and API unchanged.
- **Validation:** `yarn test` 34 files, **1176/1176** (1164 + 2 + 2 + 8); `npx tsc --noEmit` clean; Prettier on changed files passes; `git diff --check` clean; `NEXT_TELEMETRY_DISABLED=1 yarn build` passes. `yarn lint` fails as before. No live Redis, Gemini or Supabase requests; no real keys touched.

### 2026-12-24 — Session 45 (PR #82 fixture follow-up, test-only)

Review of `208281f` (Session 44, pushed) approved the production changes, TTL ordering, no-refund tests and documentation. Independent testing showed the fixture EVAL plus the shared guard still accepted an ordinary key of **another** random test scope and the **current** scope's own control key. The guard must keep allowing production-script EVALs that name the current control key, so the stricter checks went into the fixture helper, not the guard.

- **Shared helper** `src/__tests__/helpers/liveFixtures.ts`: `seedZsetFixture(redis, { scope, key, entries, ttlMs })`. Before sending anything it requires a valid random test scope (`isRandomLiveTestScope`, now exported by the guard), a key starting with exactly `<scope>:`, no control key (the own scope's included), exactly one declared key, 1–100 integer-scored, non-empty members and a TTL of 1 ms – 6 h. One EVAL ZADDs the pairs, then `PEXPIRE`s only if the key has no TTL (existing minute-log TTLs kept), and returns `{ZCARD, PTTL}`. The helper throws unless `0 < PTTL ≤ ttlMs`, and each suite also asserts it.
- **All manual sorted-set fixtures** now use it: `reserveGeneration.live` (8, 1 h), `chatAdmission.live` (4, 1 h, including the wrong-type day key) and `chatQuota.live` (1, the existing 300 s). Raw `zadd` was removed from both remaining allowlists, and the now-unused `pexpire` from `chatQuota.live`'s. The previous "older live suites" debt item is resolved.
- **Offline tests:** `liveFixtures.test.ts` (+43) drives the real helper through the real `@upstash/redis` client and the real guard to a mocked transport. Covered: accepted fixtures (one EVAL, one recorded key, 300 s TTL kept, an existing shorter TTL accepted); 26 refusals (scope, foreign-scope key, string-prefix sibling, own control key and near-misses, TTL, entries) with nothing forwarded or recorded; proof that the guard alone forwards both reviewer cases; reply validation (no expiry, missing key, TTL above request, empty set, malformed reply). Mutation check: dropping the scope or control-key check fails 7 tests. The guard tests' fixture block now imports the real script instead of a copy.
- **Remaining:** the window inside the one EVAL (between ZADD and PEXPIRE) remains. `chatQuota.live`'s wrong-type **list** fixture (LPUSH, then EXPIRE) is two requests: it is not a sorted set and is out of scope. The client JSON-decodes numeric strings, so a string PTTL reply is indistinguishable from a number. None of this is verified on real Redis yet.
- **Validation:** `yarn test` 35 files, **1219/1219**; `npx tsc --noEmit` clean; Prettier on changed files; `git diff --check` clean. No production code changed (build not rerun). No live Redis, Gemini or Supabase requests.

---

## Next session — exact starting point

1. **Review the Session 45 fixture follow-up** on PR #82 (`feature/ai-chat-spend-reservation`, pushed). Do not merge without approval.
2. With approval, a **Redis-only live run** of `reserveGeneration.live` (plus `chatAdmission.live` and `chatQuota.live`) — the first execution of the spending script on real Redis/Upstash (the review ran it against simulated commands). No Gemini, no Supabase, no `chatRoute.live`.
3. Then **Task 3.6.3b** (advisory spending check during count admission): proposal first. Do not start it before 3.6.3a is approved.

## Maintaining this document

- Keep it short (target ≤ 250 lines): current status, outstanding work, the last few session summaries, the next step.
- Each session: add a full report under "Recent sessions"; when a phase or milestone closes, move older full reports **verbatim** to the matching `docs/ai-chat/archive/phase-N.md` and leave a one-line summary with a link.
- Update [ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md) when behaviour or structure changes, and [DECISIONS.md](docs/ai-chat/DECISIONS.md) when a significant decision is made or reversed.
- Record detailed test output once (in the session report), not in several documents.
- Remove items from "Outstanding work" only when they are done (say so in the session report), never silently.
