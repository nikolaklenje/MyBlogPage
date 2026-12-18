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
- **Next task:** 3.6 — application-level spend limit and emergency disable switch. **Not started; needs a reviewed and approved approach first.**
- **`/api/chat` is development-only** (404 outside `NODE_ENV=development`) until Task 3.6 and the launch checklist below are done.
- **Latest validation** (Session 36, PR #78): `yarn test` 854/854; `yarn test:live` with Gemini disabled 119 passed, 9 skipped; the one authorized live Gemini run (Session 35) passed within its budget. Details in the [Phase 3 archive](docs/ai-chat/archive/phase-3.md).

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

Earlier PR numbers for Phase 1–2 and Task 3.1.1 were not recorded in the log.

## What the chat does today

Summary only; see [ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md) for the full lifecycle and values.

- Streaming multi-turn chat on `gemini-3.5-flash-lite` (pinned, minimal thinking), via the Vercel AI SDK and `useChat`; Stop, Retry, Clear, Markdown rendering.
- Server-controlled model settings and instructions; strict request validation; provider metadata and reasoning never reach the browser.
- Anonymous and authenticated visitors (Supabase token verified server-side with `getUser`).
- Limits, all in Redis and fail closed: per-IP limiter → advisory count admission → Gemini `countTokens` with per-tier input budget (413) → atomic visitor + global generation reservation → tier output cap.
- Structured, metadata-only logs, including input, output and reasoning token usage.
- Unit/integration tests without network; opt-in live suites for Redis, Supabase and (billable, budgeted) Gemini. Network protections differ per suite ([ARCHITECTURE H](docs/ai-chat/ARCHITECTURE.md#h-testing-strategy)).

## Outstanding work

### Next: Task 3.6 (pending approval)

Spend control and the emergency disable switch (roadmap Phase 3, item 10). Inputs already identified in earlier sessions — not decisions:

- Keep four things distinct: application quota reservations, estimated/reserved cost, provider-reported usage, and actual provider billing ([ARCHITECTURE G](docs/ai-chat/ARCHITECTURE.md#cost-and-billing)).
- Per [Gemini billing](https://ai.google.dev/gemini-api/docs/billing) (verified 2026-12-18), charges depend on how a request ends: 4xx/5xx errors are not billed but count against quota; a stream cancelled after its first chunk may be billed up to the last delivered chunk; reported usage can include unbilled prompt tokens.
- **Aborted and timed-out generations end without final usage**; that establishes neither whether nor how much they were billed. How to account for them is open.
- Price basis recorded in Session 28: $0.30 / 1M input, $2.50 / 1M output including thinking (re-verify).
- Provider-side backstops to consider: prepaid balance, Google's experimental project spend cap, separate Gemini projects per environment.

### Launch blockers (before `/api/chat` leaves development)

- [ ] Task 3.6: application-level spend limit and emergency disable switch.
- [ ] Read the Gemini project's actual RPM / TPM / RPD (AI Studio) and keep the global limits below them (daily global ≤ half of RPD: Google resets at midnight Pacific, we reset at 00:00 UTC).
- [ ] Check the Upstash plan's monthly command allowance: an admitted request is estimated at ~28–29 commands (3 round trips), plus spend tracking.
- [ ] Switch to the paid Gemini tier (free-tier content is used to improve Google's products).
- [ ] Deployment configuration: Vercel env vars for Production (Sensitive) — Gemini key, Upstash URL/token, `RATE_LIMIT_IP_HMAC_SECRET` per environment; "Enable access to System Environment Variables" on (`VERCEL` / `VERCEL_ENV` gate the trusted IP header); `maxDuration` for `/api/chat`.
- [ ] Manual browser authentication smoke tests (pending since Task 3.2).
- [ ] Decide on additional bot protection (roadmap Phase 3, item 7). Required before launch; no CAPTCHA or other technology is approved. Rate limiting and quotas remain in place.
- [ ] Lift the development-only guard — an explicit decision after the items above.

### Verification gaps

- No genuine signed-in session in live tests: authenticated route scenarios use a simulated identity; the live Auth suite skips its test-account case. Needs a dedicated Supabase test account (`SUPABASE_TEST_EMAIL` / `SUPABASE_TEST_PASSWORD`).
- Manual visual check of the chat UI in a real browser (Markdown styling, Stop/Retry flows, scrolling) was left for the user in Session 5; no later session records it as done.
- The across-midnight consumption path of the live Gemini suite is unit-tested only; its ZCOUNT snapshot (Session 36) has not yet run against Gemini.

### Known limitations and technical debt

- **ESLint is broken (pre-existing):** ESLint 8 with legacy `.eslintrc.json` crashes on `eslint-config-next@16`, and `yarn lint` calls `next lint`, removed in Next 16. Needs flat config / ESLint 9.
- **Prettier:** `scripts/jobscout/seen.json` fails `prettier --check .` (pre-existing, unrelated).
- **Client-controlled history:** the browser sends (and could fabricate) the whole conversation; server-held history with RLS is Phase 4.
- **Shared capacity:** a flood from many IPs can exhaust the global limits for everyone (accepted: bounded cost over availability); anonymous-only global caps deferred.
- **Character caps vs token budget:** the 24,000-character total can stop ordinary English conversations (~4.4k tokens) before the authenticated 8,000-token budget; raising it is a later, measured decision.
- **No correlation IDs** in logs; no cost aggregation yet (Task 3.6).
- **Live-suite network guards are not standardized:** only the Gemini suites and the two script suites use the shared guards; `chatRoute.live` uses string-prefix matching and lets other destinations through. Standardizing is future work.
- A Redis clock jumping backwards is not detected (minute Retry-After capped at one window).
- `resume-stream` is rejected; don't enable `useChat` `resume` before server-side stream storage exists.
- Phase 5 (tool calling with thinking) must revisit `thoughtSignature`, today stripped from the browser stream.
- Optional: `getClaims()` local verification could save ~80 ms per signed-in request at the cost of revocation lag and extra claim checks ([ADR-06](docs/ai-chat/DECISIONS.md#adr-06--server-side-identity-via-supabase-getuser)).
- Optional: the `/chat` bundle includes the full Prism `react-syntax-highlighter` build; `PrismLight` would be smaller.
- `src/pages/api/hello.ts` (Next.js scaffold) is still present.

---

## Recent sessions

Full reports for Sessions 1–36 are in the archives; only Session 37 lives here in full.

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

---

## Next session — exact starting point

1. Read this file, then roadmap Phase 3 item 10, then the relevant code (`src/pages/api/chat.ts`, `src/library/rateLimit/`, the completion log).
2. Propose an approach for **Task 3.6** (spend limit + emergency switch) for review. Do not implement before approval.

## Maintaining this document

- Keep it short (target ≤ 250 lines): current status, outstanding work, the last few session summaries, the next step.
- Each session: add a full report under "Recent sessions"; when a phase or milestone closes, move older full reports **verbatim** to the matching `docs/ai-chat/archive/phase-N.md` and leave a one-line summary with a link.
- Update [ARCHITECTURE.md](docs/ai-chat/ARCHITECTURE.md) when behaviour or structure changes, and [DECISIONS.md](docs/ai-chat/DECISIONS.md) when a significant decision is made or reversed.
- Record detailed test output once (in the session report), not in several documents.
- Remove items from "Outstanding work" only when they are done (say so in the session report), never silently.
