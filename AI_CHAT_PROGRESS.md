# AI Chat — Progress Log

Tracks progress against `AI_CHAT_ROADMAP.md`. Update at the end of each session.

---

## Current status

- **Phase:** 3 — Security, Rate Limiting, and Cost Control (in progress). Phases 1 and 2 are done.
- **Done:** 3.1.1 Redis client, 3.1.2 distributed IP rate limiting (PR #63), 3.2 authentication and identity (PR #64; browser smoke tests pending), **3.3.1 atomic tier quota store (Sessions 13–14; reviewed, approved and merged into `dev` through PR #65)**, **3.3.2 quota integration into `/api/chat` (Sessions 15–16; reviewed, approved and merged into `dev` through PR #67)**, **3.3.3 frontend quota handling (Session 17; reviewed, approved and merged into `dev` through PR #68)**, **3.3.4 live end-to-end quota verification (Sessions 18–19; reviewed, approved and merged into `dev` through PR #69)**. Task 3.3 is complete. **3.4.1 token-counting research and calibration (Sessions 20–21; reviewed, approved and merged into `dev` through PR #70)**, **3.4.2 token policy and Gemini count-request builder (Session 22; reviewed, approved and merged into `dev` through PR #71)**, **3.4.3 Gemini `countTokens` client (Sessions 23–24; reviewed, approved and merged into `dev` through PR #72)**, **3.4.4 token-budget enforcement in `/api/chat` (Session 25; reviewed, approved and merged into `dev` through PR #73)**, **3.4.5 frontend token-budget verification and opt-in live Gemini verification (Sessions 26–27; reviewed, approved and merged into `dev` through PR #74)**. Task 3.4 is complete. **3.5.1 aggregate abuse protection research and architecture (Session 28; reviewed and approved with adjustments)**, **3.5.2 global counting policy and atomic pre-count admission (Sessions 29–30; reviewed, approved and merged into `dev` through PR #75)**, **3.5.3 atomic global generation quota reservation (Sessions 31–32; reviewed, approved and merged into `dev` through PR #76)**, **3.5.4 global abuse protection integrated into `/api/chat` (Sessions 33–34; reviewed, approved and merged into `dev` through PR #77)**.
- **In review:** Task 3.5.5, final frontend and live Gemini verification of global abuse protection (Session 35), is in **PR #78** (branch `feature/ai-chat-global-quota-verification`). The review approved it subject to two test findings, fixed in Session 36 and awaiting follow-up review. Task 3.5 is not marked complete until then.
- **Next:** follow-up review of PR #78. Task 3.6 waits for approval. `/api/chat` stays **development only**.
- **Still pending:** manual browser authentication smoke tests (Task 3.2), and live coverage of a genuine signed-in session (no dedicated Supabase test account is configured; the live Auth suite's one skip).

---

## 2026-12-18 — Session 36 (PR #78 review follow-ups)

The review approved Task 3.5.5 subject to two test findings. Test and documentation changes only; no production change; no Gemini requests (the authorized budget was used in Session 35).

1. **Active vs stored minute-log entries.**
   - ZCARD counts _stored_ entries. Expired entries stay stored until a script next trims the log (reservations at 0 s and 25 s, read at 65 s: ZCARD 2, active 1).
   - The Gemini suite now measures _active_ entries with ZCOUNT. It uses the production rule (score > now − window, i.e. `(now − window` to `+inf`) at the snapshot's Redis TIME (TIME → ms as in the scripts); the midnight retake is unchanged.
   - The visitor check `quotaState` uses the same rule.
   - The suite's allowlist swaps `zcard` for `zcount`. The guard needed no change: ZCOUNT's only key is its first argument.
   - New helpers `activeWindowBounds` and `countActive` (a reference model).
   - Coverage:
     - Deterministic tests: the 0 s / 25 s / 65 s example, and the exact boundary (one window old = expired; 1 ms younger = active).
     - Guard tests: an in-scope ZCOUNT is forwarded and only its key recorded; a foreign scope is refused; ZCOUNT is refused where it isn't allowlisted, and ZCARD where only ZCOUNT is.
     - A real-Redis test (`reserveGeneration.live`): 4 stored entries including one exactly a window old → ZCOUNT 3, equal to the reference model.
2. **Fallback ordering.**
   - `checkLifecycle` now requires a stage's EVAL to start no earlier than its EVALSHA ended. Overlapping calls are reported as `<stage>: overlapping-fallback`. This applies to the IP limiter, the admission and the reservation.
   - Tests cover overlap, sequential fallback and end = start for all three stages, plus unchanged duplicate and unexpected-command reporting.
3. **Validation:**
   - `yarn test` 854/854.
   - `yarn test:live` (Gemini disabled): 119 passed, 9 skipped; 0 keys left, 0 isolation violations.
   - App and research `tsc` pass; Prettier (changed files) passes.
   - Mutations: 7/7 caught (overlap check removed; equal end/start rejected; start-vs-start comparison; inclusive lower bound; stored count via `-inf`; inclusive reference model; bound off by one window).
4. **Limitation:** the Gemini suite's ZCOUNT snapshot hasn't run against Gemini, because no further Gemini requests were authorized. Its pieces are verified separately (helpers, guard, a real-Redis ZCOUNT, the TypeScript build).

---

## 2026-12-18 — Session 35 (Task 3.5.5: final frontend and live Gemini verification)

Verification task. Test-only changes; no production code, policy, model, budget or dependency change.

### Frontend decision

`capacity_exhausted` keeps the generic 503 text ("The chat is temporarily unavailable. Your message is back in the box — please try again shortly."). Reviewed, no change needed: `describeChatError` returns a fixed string for any 503 and never reads the body. The existing real-route test (`useChatSession.test.tsx`, "shared capacity") covers: the message returns to the composer once, merged with a draft typed meanwhile; earlier turns are kept; no Retry; no automatic resend (backend requests and provider calls unchanged after 200 ms); recovery once capacity returns. The 429/413/401 tests are unchanged and pass.

### Test changes

- New `src/__tests__/helpers/liveLifecycle.ts` (pure, 21 network-free tests):
  - `checkLifecycle` checks one request's wire calls. Order: IP limiter → admission → countTokens → reservation → stream. Each reached Redis stage is one logical operation (`checkScriptOperation`: EVALSHA plus at most one EVAL). Each reached Gemini stage is one call. Unreached stages make no calls, and nothing else is allowed.
  - `dayCounterDelta` / `checkConsumption`: an exact delta on the same Redis UTC day; only an upper bound across 00:00 UTC (the old day's key has expired).
- Gemini suite:
  - The order and count assertions now use `checkLifecycle`.
  - Each scenario snapshots, outside the request path, the global counting and generation day counters, the visitor day counter and both global minute logs. It uses the production key builders and Redis TIME before and after the reads (a snapshot straddling midnight is retaken).
  - It asserts each scenario's consumption, plus a suite total of 4 / 2 / 2.
  - Cumulative reservations (day counters) are kept separate from minute-log entries. The minute-log figure must equal the cumulative count only when the suite spans less than one rolling window; otherwise it is a bound. (As run here it used ZCARD, i.e. _stored_ entries; Session 36 switched to ZCOUNT _active_ entries.)
- `chatRoute.live` seeded capacity tests use `checkLifecycle`, so the IP limiter must be reached exactly once.

### Live Gemini run (once, authorized; 13:59 UTC; no midnight crossing, suite span < 60 s)

| Scenario                           | Status | Preflight = reported input | Output cap sent | Counting / generation / visitor |
| ---------------------------------- | ------ | -------------------------- | --------------- | ------------------------------- |
| anonymous · SMALL                  | 200    | 129 = 129                  | 500             | 1 / 1 / 1                       |
| anonymous · MEDIUM                 | 413    | 6,593 (count only)         | —               | 1 / 0 / 0                       |
| authenticated (simulated) · MEDIUM | 200    | 6,593 = 6,593              | 1,000           | 1 / 1 / 1                       |
| authenticated (simulated) · LARGE  | 413    | 12,555 (count only)        | —               | 1 / 0 / 0                       |

- Totals: 4 / 2 / 2 as expected (exact). The minute logs held 4 counting and 2 generation entries at the end (ZCARD, stored entries; with the suite spanning < 60 s, all of them were also active).
- Gemini: 4 `countTokens` + 2 streams + 0 non-streaming (= budget). Output tokens 1 each, reasoning 0, finish `stop`.
- Upstash: 10 request-path HTTP calls (3 per admitted request, 2 per 413), 0 EVAL fallbacks, 70 setup calls; 32 keys recorded, 0 left after exact deletion, 0 isolation violations. Privacy checks passed.
- Latency (one sample each, not a benchmark):
  - IP limiter 19–22 ms; admission 18–24 ms; reservation 20–23 ms.
  - `countTokens` 79–154 ms (the first includes connection setup).
  - Total for an admitted request 540–635 ms; for a 413, ≈ 134 ms.
- Authentication was SIMULATED (mocked `verifyIdentity`); a genuine Supabase session is still not covered.
- After the run, the per-scenario table's print moved from the test to `afterAll` (the console spy had captured it); this reporting-only change was not re-run against Gemini.

### Validation

| Check                                                             | Result                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                                                       | 841/841 (30 files)                                                                                                                                                                                                                                               |
| `yarn test:live` (Gemini disabled)                                | 118 passed, 9 skipped; 0 keys left, 0 isolation violations                                                                                                                                                                                                       |
| Zero-budget dry run of the Gemini suite (temporary copy, deleted) | 0 Gemini calls forwarded; snapshots read real Upstash; 0 keys left                                                                                                                                                                                               |
| app / research `tsc`                                              | pass / pass                                                                                                                                                                                                                                                      |
| `next build`                                                      | pass                                                                                                                                                                                                                                                             |
| Prettier (changed files)                                          | pass                                                                                                                                                                                                                                                             |
| Mutations                                                         | 11/11 caught: missing IP limiter, missing / duplicate admission, missing / duplicate reservation, reservation before the input budget, foreign namespace, over-consumption accepted, midnight delta treated as exact, duplicate EVALSHA ignored, limiter ignored |

### Remaining limitations

- Simulated authentication only (no dedicated Supabase test account); manual browser auth smoke tests still pending.
- The across-midnight consumption path is covered by unit tests, not a live crossing.
- One live sample per scenario; latency figures are indicative.

---

## 2026-12-18 — Session 34 (PR #77 review follow-ups)

The review approved the production implementation and architecture of Task 3.5.4 subject to two live-test reliability findings. Test and documentation changes only: no production behaviour, policy or dependency change; no Gemini traffic (`RUN_GEMINI_LIVE_TESTS` unset throughout).

### 1. The opt-in Gemini suite gets its own key scope per execution

`chatRouteGemini.live.test.ts` still pinned `getKeyNamespace()` to `nicode:test`. Since Task 3.5.4 the route's global counting and generation counters live under the namespace, so two concurrent executions would have shared them (and either one's exact-key cleanup could have deleted counters the other was using); random identities and HMAC secrets alone no longer isolate runs.

- New test helper `createLiveTestScope(label)` (`liveNetworkGuard.ts`): `nicode:test:<label><12 random hex>`, fixed length, so no scope is a string prefix of another.
- The suite creates ONE scope per execution (`nicode:test:gem…`), shared by all its scenarios; the mocked `getKeyNamespace` returns it (and throws if read before it is set), and the Upstash guard is created with it, so a key of any other scope — or of the bare `nicode:test:` namespace — is refused before sending. Exact-key cleanup, the Gemini budget (4 counts, 2 streams, 0 non-streaming), destination checks, the ≤ 1,000 output cap and the privacy checks (including detection of any `nicode:test:` string in logs and responses) are unchanged.
- **Network-free regression tests** (`liveNetworkGuard.test.ts`, run by `yarn test`): 50 scopes are distinct, well-formed and never prefixes of each other; two executions' global counting and generation keys (derived from the production `getGlobalCountKeyBase` / `getGlobalGenerationKeyBase`) are disjoint; a guard for scope A refuses — never forwards — an EVALSHA, a GET and a DEL on scope B's global keys (even one foreign key in a multi-key DEL), records only its own keys for cleanup, and refuses bare-namespace keys.
- The suite still loads and skips cleanly with Gemini disabled; it was not run against Gemini.

### 2. NOSCRIPT-tolerant stage assertions in the live capacity tests

The two seeded 503 tests in `chatRoute.live.test.ts` required exactly one HTTP request per quota stage, but a cold Redis script cache legitimately produces EVALSHA → NOSCRIPT → EVAL for one logical operation.

- New pure helper `checkScriptOperation(commands, reached)` (`liveNetworkGuard.ts`): a reached stage must be exactly one EVALSHA optionally followed by exactly one EVAL; a stage that must not run must send nothing. Verdicts: `ok`, `missing`, `not-expected`, `unexpected-command`, `eval-without-evalsha`, `duplicate-evalsha`, `too-many-eval`.
- `expectQuotaStages(sample, { admission, reservation })` in the live suite applies it per stage, rejects any other Redis command in the request path, and asserts the order IP limiter → admission → reservation. The counting-capacity test requires the reservation to send nothing; the generation-capacity test requires both stages.
- **Deterministic regression tests** (`yarn test`, no shared script cache touched): 12 table cases (warm `[evalsha]`, cold `[evalsha, eval]`, not reached, missing, a call or fallback from a stage that must not run, duplicate EVALSHA, duplicate after a fallback, two fallbacks, EVAL alone, EVAL before EVALSHA, an unexpected command), plus the real SDK's sequences through the fake Upstash: a forced NOSCRIPT gives `[evalsha, eval]` (ok), the next call `[evalsha]` (ok).
- Mutation check on the live assertions: declaring the generation test's reservation "not reached" fails (`not-expected`); declaring the counting test's reservation "reached" fails (`missing`).

### 3. Documentation

- `chatContract.ts`: the per-visitor Retry-After comment now says _blocking entry_ (the oldest unless the log holds more entries than the limit), not "the oldest admitted request"; the capacity comment states one schema and message for every stage and window, byte-identical bodies when `retryAfterSeconds` match, with only the retry timing differing by window. The route's handler comment says the same.
- Session 33's claim that the 503 body is "identical whichever stage or window ran out" is corrected accordingly.

### Results

| Check                                           | Result                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `liveNetworkGuard.test.ts`                      | 67/67 (17 new)                                                               |
| `chatRoute.live` + Gemini suite (disabled)      | 18 passed, Gemini suite skipped (loads with its scope)                       |
| `yarn test`                                     | **820/820** (29 files)                                                       |
| `yarn test:live` (Gemini disabled)              | **118 passed, 8 skipped**; every cleanup 0 remaining, 0 isolation violations |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                  |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                   |

### Remaining limitations

- The Gemini suite's scope change is verified by the network-free tests and by loading the suite, not by a live Gemini run (deferred to Task 3.5.5, within its existing budget).
- `expectAdmitted` in the live route suite still counts EVALSHA per stage without the full duplicate/unexpected-command check; it already tolerates a fallback EVAL, so it is not flaky, and was left unchanged to keep this follow-up focused.

---

## 2026-12-17 — Session 33 (Task 3.5.4: global abuse protection integrated into `/api/chat`)

### Scope

Both global mechanisms now run in the real request lifecycle, and the temporary visitor-only path from Task 3.5.3 is gone. No policy values, Redis namespaces, key formats, identity semantics, streaming protocol, provider settings or dependencies changed. No frontend redesign; no Gemini requests. `/api/chat` stays development only.

### 1. Request lifecycle (`src/pages/api/chat.ts`)

dev guard (404) → method (405) → close listener → **IP limiter** (429) → validate (400) → `verifyIdentity` (401 / 503) → disconnect check → tier and token limits → **quota subject built once** (verified user ID, or the canonical IP subject) → resolve model + convert messages (500) → disconnect check → **`admitTokenCount()`** → **`countChatTokens()`** (route signal) → input budget (413) → **`reserveGeneration()`** → `streamText` (`maxRetries: 0`, tier output cap).

- Exactly one count admission and one generation reservation per successful request; only `admitted` reaches the provider count, and only `reserved` reaches `streamText`.
- The admission's visitor check is advisory (read-only): concurrent requests can all pass it; the reservation alone decides (the live route batch of 6 parallel anonymous requests passed admission 6 times, reserved exactly 2).

### 2. Response mapping (one handler, `handleQuotaStage`, for both stages)

| Decision (either stage)      | Response                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `visitor-limited`, minute    | 429 `rate_limited`, Retry-After (header + body)                                                                              |
| `visitor-limited`, daily     | 429 `daily_quota_exceeded`, Retry-After                                                                                      |
| `capacity-limited` (any)     | **503 `capacity_exhausted`**, `{ error: 'The assistant is temporarily unavailable', code, retryAfterSeconds }` + Retry-After |
| `unavailable`, configuration | 500 `Server configuration error`                                                                                             |
| `unavailable`, anything else | 503 `Service unavailable` (no Retry-After)                                                                                   |

- `chatContract.ts`: `CAPACITY_EXHAUSTED_CODE`, `CAPACITY_EXHAUSTED_MESSAGE`, `CapacityExhaustedResponse` (added to `ChatErrorResponse`). `CHAT_ERROR_CODES` (the browser's 429 allowlist) is unchanged: `rate_limited`, `daily_quota_exceeded` only.
- Every capacity rejection has the same schema and message whichever stage or window ran out, with no counter, limit, key, stage or provider detail; two bodies are byte-identical when their `retryAfterSeconds` match (asserted). Only the retry timing differs by window (wording corrected in Session 34).
- Browser: no code change. Any 503 already returns the message to the composer with the generic "temporarily unavailable" text and ignores the body; a real-route UI test now covers `capacity_exhausted`. Dedicated copy is optional work for 3.5.5.

### 3. Cancellation and consumption (no refunds)

| Disconnect / failure                             | Effect                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| Before the admission (during auth or conversion) | nothing used; no Redis quota call                                         |
| During the admission                             | the counting attempt stays used; no provider count; no response sent      |
| During the count / count failure / 413           | counting attempt used; no generation reservation                          |
| After counting, before the reservation           | no reservation (existing `after token count` check)                       |
| During the reservation                           | visitor + global generation attempts stay used; no stream; nothing sent   |
| Generation refused (visitor or capacity)         | the counting attempt stays used; the visitor's message quota is untouched |
| Provider failure / disconnect while streaming    | all three attempts stay used                                              |

After each quota stage the route checks the abort signal before sending anything (`client disconnected after count admission` / `after generation reservation`).

### 4. Compatibility path removed

`reserveChatQuota()`, `QuotaDecision`, `toQuotaDecision()`, `toLegacyDecision()` and the script's `enforceGlobal` argument are deleted; the global checks and writes are unconditional (ARGV is now 9 values). Key formats, rolling windows, expiry, the partial-failure write order (Session 32), precedence and the 1 s deadline are unchanged. A unit test asserts the legacy exports and the switch are gone. The fake's reservation model always enforces the global limits.

### 5. Logging

One label per stage, `[chat] count admission` and `[chat] generation reservation`, with `outcome` telling visitor limits, shared capacity and infrastructure failures apart: `admitted` (tier, globalUsedToday, clockSkewMs, durationMs) / `reserved` (tier, clockSkewMs, durationMs) at info; `visitor-limited` at info and `capacity-limited` at **warn** (limit, retryAfterSeconds, clockSkewMs, durationMs); `unavailable` at error (errorKind, durationMs). Allowlisted fields only: no IPs, user IDs, pseudonyms, keys, messages or raw errors (asserted). The old `[chat] quota reserved / limited / unavailable` labels are replaced.

### 6. Tests

- **New `globalQuota.route.test.ts` (21, fake Upstash, real handler):** lifecycle order and one-of-each counts; counting minute / day exhausted → 503 with exact Retry-After, nothing counted, reset at 00:00; visitor reasons before capacity; generation minute / day exhausted → 503, counted once, visitor quota untouched; 413 and count failures use counting only; provider failure keeps all attempts; admission store failures (network, 500, out-of-contract, hang ≈1 s) → 503 without a count; disconnect during an admitted and a rejected admission; 30 concurrent distinct visitors → 20 counted, exactly 10 generated, 20 × 503; mixed tiers share one pool; identical 503 bodies and no leaks; NODE_ENV production / preview / test → 404 with no Redis, count or provider call.
- **`chat.test.ts` (mocked stores):** order admission → count → reservation → model; the full mapping matrix at both stages (2 visitor, 2 capacity, 6 unavailable kinds) with what each stage must prevent; the log shapes.
- **Updated:** `quota.route` (admission keys and limits equal the reservation's; visitor limits now refused before counting; disconnect labels; privacy), `tokenBudget.route` (the documented "counted then refused" abuse case now asserts **no** count; counting attempt per failure path), `rateLimit.route` (three round trips in order), the three frontend suites' mocks (+1 `capacity_exhausted` UI case), the unit suites (no compatibility tests).
- **Live (real Upstash):** `chatQuota.live` now runs `reserveGeneration` under a random scope per test (global counters fresh per test); `reserveGeneration.live` and `chatAdmission.live` dropped their compatibility cases; `chatRoute.live` uses a random scope per test, classifies admission vs reservation traffic, asserts the four-step order on the wire, and gains two seeded 503 checks (counting day, generation day; Retry-After within Redis-timed bounds). The opt-in Gemini suite's classifier and order assertions are updated but it was **not run** (deferred to 3.5.5).

### 7. Measured (live route, local machine; not a benchmark)

| Category                              |     n | total ms (median [range]) | IP limiter | admission | reservation | Upstash HTTP |
| ------------------------------------- | ----: | ------------------------- | ---------: | --------: | ----------: | -----------: |
| anonymous admitted                    |     6 | 73.5 [67.8–78.8]          |       20.1 |      19.2 |        21.1 |            3 |
| authenticated admitted (simulated)    |     6 | 74.8 [73.3–76.4]          |       20.8 |      21.1 |        21.1 |            3 |
| minute-limited (refused at admission) |     5 | 42.9 [39.8–52.8]          |       19.7 |      19.9 |           — |            2 |
| daily-limited (seeded)                |     6 | 45.3 [41.4–47.1]          |       19.8 |      21.4 |           — |            2 |
| IP-limited by Redis / block cache     | 1 / 3 | 22.3 / 1.4                |   19.4 / — |         — |           — |        1 / 0 |

Token counting is simulated here (≈0 ms; real `countTokens` latency was measured in Task 3.4.5). Estimated Redis commands for an admitted request: IP limiter ≈4–5 + admission ≈10 + reservation ≈14 ≈ **28–29** in 3 round trips (inferred from the scripts); a visitor refused at admission ≈ 4–5 + 3–5 in 2 round trips, with no `countTokens` call.

### 8. Mutation checks: 16 of 16 caught

Route: admission decision ignored; reservation decision ignored; an extra reservation before counting; limited decisions passing; the disconnect check moved after the response; no disconnect check; capacity without Retry-After; capacity as 429; the capacity body exposing the window; configuration not 500; a daily visitor limit as `rate_limited`; capacity logged at info. Script (live): global minute check removed; global daily check removed; global day not written. Fake: the reservation model's global daily check removed.

### Results

| Check                                           | Result                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `yarn test`                                     | **803/803** (29 files)                                                               |
| `yarn test:live` (Gemini disabled)              | **118 passed, 8 skipped**; every suite's cleanup 0 remaining, 0 isolation violations |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                          |
| `next build`                                    | pass                                                                                 |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                           |
| ESLint                                          | not run (pre-existing breakage)                                                      |

(118 = 120 before − 4 removed compatibility live cases + 2 new seeded route checks.)

### Limitations and recommendations

- Shared capacity is a deliberate availability trade: a flood of distinct IPs can exhaust the 20 / 200 counting and 10 / 100 generation limits for everyone (bounded cost instead). Anonymous-only caps remain deferred.
- The admission's visitor check is advisory; a burst from one visitor can still pass it concurrently and cost up to that many counting attempts (bounded by the IP limiter and the global counting limits) before the reservation refuses all but the allowed number.
- ≈28–29 Redis commands per admitted request: check the Upstash plan's monthly allowance before launch.
- The browser shows the generic 503 text for `capacity_exhausted` (no countdown) until 3.5.5 decides on copy.
- The opt-in Gemini route suite was updated but not run in this session.
- Still pending: monetary spend control and the emergency switch (Task 3.6), manual browser auth smoke tests, a dedicated Supabase test account.

---

## 2026-12-17 — Session 32 (PR #76 review follow-ups)

The review approved the Task 3.5.3 architecture subject to two findings. No route, policy-value or dependency change; no Gemini requests.

### 1. Minute-log expiry on a partial failure (`chatQuota.ts`)

**Problem:** both ZADDs ran before either minute log got its trim and PEXPIRE. When the visitor ZADD succeeded and the global ZADD then hit a duplicate reservation ID (`{13}`), the script returned before the visitor log's PEXPIRE. A minute log the script had just created was left **without a TTL** (PTTL −1), a key that would never expire.

**Fix:** a local `insert(key)` helper runs ZADD NX and, only if that succeeded, ZREMRANGEBYSCORE and PEXPIRE on the same log. The visitor log goes through it first, then (global mode) the global log. A failed ZADD inserted nothing into a log that already existed with its own TTL, so it needs no expiry. Unchanged: all four checks before any write, precedence, day counters written first (SET … EXAT), fail closed on every non-`{1}` reply, conservative over-counting, compatibility mode, 14 / 8 commands and 1 HTTP request per call. The fake already inserted and trimmed one log at a time (it does not model TTLs); a comment now says so.

**Regression test** (`reserveGeneration.live.test.ts`, duplicate ID in the global log, real Redis): it now also asserts the visitor minute key did not exist beforehand, the reply is `{13}`, the counters are over-counted exactly as before (visitor day 1, visitor log 1 entry, global day 1, global log only the seed), and the new visitor log has 0 < PTTL ≤ 60,000 ms.

- Against the previous script: **fails** (`expected -1 to be greater than 0`).
- With the fix: **passes**.

### 2. Documentation cleanup

- Status: Task 3.5.3 is in PR #76 awaiting follow-up review (was "local and uncommitted"). The repeated 3.5.3 line in Current status and the duplicated 3.5.4/3.5.5/3.6 items in Next session are removed.
- `fakeUpstash.ts`: the duplicated reservation-model doc comment is removed.
- `chatQuota.ts`: the legacy `QuotaDecision` Retry-After comment now says "the blocking entry" (the oldest unless a lowered limit leaves more entries than the limit), not "the oldest entry".

### Results

| Check                                           | Result                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `reserveGeneration.live` (3 consecutive runs)   | **33/33** each; 821 keys recorded, 0 remaining, 0 isolation violations; still 1 HTTP per call |
| `yarn test`                                     | **770/770**                                                                                   |
| `yarn test:live` (Gemini disabled)              | **120 passed, 8 skipped** (the Auth test-account skip and 7 opt-in Gemini tests)              |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                   |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                    |

### Remaining limitations

Those of Session 31. A global log _seeded without a TTL_ by something other than this script would still have none after a failed global ZADD; the script never creates such a key, and the live suite's seeds are removed by exact-key cleanup.

---

## 2026-12-17 — Session 31 (Task 3.5.3: atomic global generation quota reservation)

### Scope

The visitor reservation script now also checks and reserves the application-wide generation limits (`CHAT_GLOBAL_POLICY.generation`: 10 per rolling 60 s, 100 per UTC day), in the same atomic step. **The route does not enforce them yet** (compatibility path below). No route, frontend, auth, policy-value or dependency change; no Gemini requests.

### 1. One script, two entry points (`src/library/rateLimit/chatQuota.ts`)

- **`reserveGeneration(subject)`** (new): all four limits. Not called by `/api/chat` yet.
- **`reserveChatQuota(subject)`** (the route's existing call): a **temporary compatibility wrapper** over the same implementation with `enforceGlobal = '0'`: the global keys are declared but never read or written, and the original `QuotaDecision` shape (`reserved | limited | unavailable`) is returned. So the route behaves exactly as before, while the visitor Retry-After fix below applies to it too.
- **Removal (Task 3.5.4):** switch the route to `reserveGeneration()`; then delete `reserveChatQuota`, `QuotaDecision`, `toQuotaDecision`, `toLegacyDecision` and the script's `enforceGlobal` argument (the global steps become unconditional). One script throughout: no second quota script to maintain.

### 2. Script contract and keys

- **KEYS (8):** the visitor's minute log and three candidate day keys (unchanged formats, so `admitTokenCount()` still reads exactly this state), then `{ns}:quota:chat:global:gen:min` and three `…:global:gen:day:{YYYY-MM-DD}` keys. Separate from the counting keys (`…:global:count:…`); one set per environment, shared by every instance.
- **ARGV (10):** the existing seven (perMinute, perDay, windowMs, appStartMs, reservationId, timeOverride, maxSkew) unchanged in position, then globalPerMinute, globalPerDay, enforceGlobal (`'1' | '0'`, validated).
- **Replies:** the same codes as the admission script: `{1, now, visitorUsed}` reserved; `{2}` / `{3}` visitor minute / daily; `{4}` / `{5}` global minute / daily; `{10}` arguments, `{11}` corrupt state, `{12}` clock skew, `{13}` duplicate ID.
- **Precedence:** visitor daily → visitor minute → global daily → global minute.
- **Retry-After:** both minute logs use the blocking entry from Session 30 (`ZCOUNT`, then the entry at offset n − L), so a lowered limit still gives an exact wait. The arithmetic (`minuteRetryAfterSeconds`, `dailyRetryAfterSeconds`) is now shared with `chatAdmission.ts`, removing the duplication noted in Session 29.
- **Time:** Redis `TIME`, the 24 h skew cutoff in ms, candidate-day keys and UTC midnight `EXAT` are unchanged. A Redis clock that steps back is not detected; entries then stay in the window longer, and the minute Retry-After is capped at one window (documented in the script).

### 3. Atomicity and failure handling

- All reads and validation for all four limits come before the first write (GET / ZCOUNT / ZRANGEBYSCORE raise WRONGTYPE before any write). An ordinary rejection writes nothing to either quota.
- Writes: both day counters first (SET … EXAT), then the visitor's ZADD NX with its trim and PEXPIRE, then the global ZADD NX with its trim and PEXPIRE (order corrected in Session 32). Lua does not roll back, so a later failure (a duplicate reservation ID → `{13}`) leaves only over-counts, and every non-`{1}` reply is a refusal: a generation is never admitted without both reservations (verified live with a seeded duplicate ID in the global log).
- Unchanged: the 1 s operation deadline, no automatic retries, no refunds, server-generated UUIDs, the test clock refused outside `NODE_ENV=test`, strict reply validation (in compatibility mode the global codes are out of contract), sanitized error kinds.

### 4. TypeScript contract

`GenerationReservation`: `reserved { dailyUsed, dailyLimit, clockSkewMs }` | `visitor-limited { limit, retryAfterSeconds }` | `capacity-limited { limit, retryAfterSeconds }` | `unavailable { errorKind }`. Global counters are never part of the result.

### 5. Fake Upstash

Both quota scripts declare 8 keys, so the fake now routes by what KEYS[5] is: `…:global:count:min` → the admission model, `…:global:gen:min` → the reservation model. The reservation model mirrors the combined contract (including `enforceGlobal`, the blocking entry and both reservations), and shares visitor state with the admission model while keeping the counting and generation counters separate. `quotaCalls()` slices keys and arguments by the declared count.

### 6. Tests

- **Unit (`reserveGeneration.test.ts`, 28):** the 8 keys and 10 arguments; compatibility mode sends the same keys and script with `enforceGlobal = '0'`; one global key set across tiers, disjoint from the counting keys; capacity mapping (and out of contract in compatibility mode); NOSCRIPT fallback; network, WRONGTYPE, `{10}`/`{11}`/`{13}`, unknown and null replies (one HTTP call, no retry); the deadline; the test clock and invalid subjects; every reply code and its validation; and the fake model (10 then capacity-limited, untouched rejected visitors, visitor rejection leaving global state, compatibility mode not reading the global keys, counting and generation independent, routing by key, blocking entry on both logs).
- **Existing unit tests:** 4 assertions updated for the 8 declared keys (the visitor-key checks are unchanged and still exact).
- **Route (`quota.route.test.ts`, +1):** with the global generation day exhausted, `/api/chat` still answers 200, sends `enforceGlobal = '0'`, and never writes the global keys; the admission is not wired in. All other route tests pass unchanged.
- **Live, real Redis (`reserveGeneration.live.test.ts`, 33; per-test random scope, guarded fetch, exact-key cleanup):**

| Scenario                                                              | Result                                                                                            |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 30 distinct visitors at once (Redis clock)                            | exactly 10 reserved, 20 `capacity-limited:minute`; each counted once, rejected visitors untouched |
| 16 mixed anonymous and authenticated visitors at once                 | 10 reserved from one pool, both tiers among them                                                  |
| Global day at 97, 20 visitors at once                                 | exactly 3 reserved, 17 `capacity-limited:daily`; day = 100                                        |
| One authenticated visitor ×10 at once                                 | exactly 5 reserved (its own limit), global +5                                                     |
| 24 at once across 23:59:59.990 / 00:00:00.000                         | 10 reserved (one rolling minute); each day counter = its own admissions                           |
| Success / global rejection / visitor rejection                        | both +1 / visitor state unchanged / global state unchanged                                        |
| Precedence                                                            | all four rules                                                                                    |
| Rolling minute across :00; exclusive at 60 s; log trimmed             | exact                                                                                             |
| 23:59:59.999 → 00:00                                                  | Retry-After 1 s, then a new day key                                                               |
| Lowered limits (15 global vs 10; 4 visitor vs 2), both entry points   | the blocking entry decides (50 s, where the oldest would say 45 s)                                |
| TTLs (Redis clock)                                                    | day keys EXAT next 00:00 UTC; minute logs ≤ 60 s                                                  |
| Counting vs generation; compatibility mode                            | independent; compatibility never touches the global keys                                          |
| Corrupt / wrong-type keys; 7 bad arguments; skew                      | nothing written; `{10}` with no key created; inclusive cutoff                                     |
| Duplicate ID in the global log (partial failure) / in the visitor log | `{13}`, refused; only over-counts remain                                                          |

3 consecutive runs of the new suite: **33/33**, 821 keys recorded, **0 remaining**, **0 isolation violations**. The existing `chatQuota.live` suite (compatibility path through the new script) and `chatAdmission.live` pass unchanged (63/63).

### 7. Measured cost (live, 5 samples per outcome, local machine; not a benchmark)

| Outcome                                 | Median (min–max) ms | HTTP | Commands (estimated)                                                              |
| --------------------------------------- | ------------------- | ---: | --------------------------------------------------------------------------------- |
| Reserved, all four limits (Redis clock) | 20.7 (17.8–22.2)    |    1 | 14 (EVALSHA, TIME, GET×2, ZCOUNT×2, SET×2, ZADD×2, ZREMRANGEBYSCORE×2, PEXPIRE×2) |
| Compatibility reserved (Redis clock)    | 22.0 (20.2–26.7)    |    1 | 8 (as before; ZCOUNT replaces ZRANGEBYSCORE)                                      |
| Visitor daily / minute limited          | 21.9 / 21.7         |    1 | 3 / 5                                                                             |
| Global daily / minute limited           | 22.1 / 22.2         |    1 | 5 / 7                                                                             |

HTTP requests are measured; command counts are inferred from the script. The limited rows used the test clock, which skips `TIME` (one fewer). After route integration an admitted request is estimated at 3 round trips and about 28–29 commands (IP limiter 4–5, admission 10, reservation 14).

### 8. Mutation checks: 16 of 16 caught

Lua (live): global daily off by one; global minute check removed; global day never written; global minute never written; compatibility flag ignored (always global); global never enforced; blocking entry = oldest; global checked before the visitor; global day key ignoring Redis's day; visitor written before the global checks; global minute log without expiry; global day without expiry. TypeScript and fake (unit and route): `reserveGeneration` not enforcing; the route path enforcing the global limits; a global code accepted in compatibility mode; the fake ignoring the compatibility flag.

### Results

| Check                                           | Result                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `yarn test`                                     | **770/770** (741 + 28 new + 1 route)                                                          |
| `yarn test:live` (Gemini disabled)              | **120 passed, 8 skipped** (87 + 33 new; the Auth test-account skip and 7 opt-in Gemini tests) |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                   |
| `next build`                                    | pass                                                                                          |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                    |
| ESLint                                          | not run (pre-existing breakage)                                                               |

**Infrastructure note:** the first full live run had 2 failures, both forged-token checks against the real Supabase Auth server (`auth.live` and `chatRoute.live`, about 1.5 s each, consistent with Auth being slow or unavailable). Neither suite touches the changed code paths; both passed on an immediate re-run of those two files and in a second full run (120 passed).

### Limitations and recommendations

- The global generation limits are not enforced by the route until Task 3.5.4, which must remove the compatibility path in the same change.
- Global limits are a shared resource: a flood can exhaust them for everyone (bounded cost preferred over availability). Anonymous-only caps remain deferred.
- After 3.5.4, an admitted request costs about 28–29 commands; check the Upstash plan's monthly command allowance before launch.
- A Redis clock stepping backwards is not detected (documented; the minute Retry-After is capped at one window).

---

## 2026-12-15 — Session 30 (PR #75 review follow-ups)

### Scope

The two PR #75 findings. Script, fake model, tests and docs only: no route integration, no change to the approved limits, the visitor reservation script or any dependency. No Gemini requests.

### 1. The concurrency test across UTC midnight

- **Before:** the 30-visitor live test protected its day-counter assertion against a straddled 00:00 UTC, but asserted unconditionally that all 20 admissions reported distinct `globalUsedToday` values. Across midnight two day counters each start at 1, so equal values are valid.
- **Now:** the uniqueness check runs only when the burst stayed within one Redis UTC day, and is stricter there (exactly 1..20). The rolling-minute assertions (20 admitted, 10 rejected, 20 log entries) stay unconditional, because the minute log does not reset at midnight.
- **Deterministic regression (simulated time):** 24 concurrent admissions alternating between 23:59:59.990 and 00:00:00.000. Exactly 20 admitted and 4 minute-limited; each day's values are distinct 1..n; at least one value repeats across the two days; each day counter equals its own admissions.

### 2. Minute Retry-After after a policy reduction

- **Problem:** the minute rejection returned the oldest active entry. That is exact when the log holds exactly the limit, but if the limit is lowered while entries are live (n active > limit L), n − L + 1 entries must expire before one more fits. Example: 25 live against 20 → the 6th oldest decides; the oldest under-reports the wait.
- **Fix (exact, no extra round trip):** inside the same script, `ZCOUNT` the active entries; when n ≥ L, read the entry at offset n − L (`ZRANGEBYSCORE … LIMIT n−L 1`). Applied to both the visitor and the global minute logs. Admission enforcement is unchanged (n ≥ L still rejects); precedence, atomicity and the no-write rejection are unchanged. Commands: admitted path unchanged (ZCOUNT replaces ZRANGEBYSCORE: still 10); a minute rejection costs one more command (visitor 5, global 7).
- The fake model mirrors it. Reply contract: codes 2 and 4 now carry "the entry whose expiry frees a slot" (the oldest in the normal case).
- **Regression tests:** live, 25 global entries 1 s apart against 20 → Retry-After 40 s (the oldest would say 35 s), still limited at +64.999 s, admitted at +65 s; live, 4 visitor entries against the anonymous limit of 2 → 50 s, limited at +79.999 s, admitted at +80 s; unit, the same 25-entry case on the fake model. Reverting to the oldest entry fails the live suite (Lua) and the unit suite (fake): **2 of 2 caught**.
- **For Task 3.5.3:** the existing visitor reservation script (`chatQuota.ts`) still returns the oldest entry, so its minute Retry-After under-reports after a lowered visitor limit. The global generation limit must use the same blocking-entry calculation, and 3.5.3 should apply it to the visitor log in that script too.

### Results

| Check                                           | Result                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `yarn test`                                     | **741/741** (740 + 1)                                                                    |
| Admission live suite alone                      | **37/37** on 3 consecutive runs (34 + 3); 1,004 keys recorded, 0 remaining, 0 violations |
| `yarn test:live` (Gemini disabled)              | **87 passed, 8 skipped** (the Auth test-account skip and 7 opt-in Gemini tests)          |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                              |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                               |

`next build` was not re-run (no route or page change).

---

## 2026-12-15 — Session 29 (Task 3.5.2: global counting policy and atomic pre-count admission)

### Scope

A global policy and a new server-side function, `admitTokenCount()`, that runs before `countTokens`. **Not integrated into `/api/chat`**: no route, reservation-script, frontend, auth or dependency change. `/api/chat` stays development-only. No Gemini requests.

### 1. Global policy (`src/library/rateLimit/policy.ts`)

`CHAT_GLOBAL_POLICY` (typed with `satisfies Record<'counting' | 'generation', ChatGlobalLimits>`):

| Limit      | Per rolling 60 s | Per UTC day | Enforced                         |
| ---------- | ---------------: | ----------: | -------------------------------- |
| Counting   |               20 |         200 | by `admitTokenCount` (this task) |
| Generation |               10 |         100 | Task 3.5.3 (defined only)        |

Conservative application defaults, **not verified provider quotas**. The window, operation deadline (1 s) and 24 h skew cutoff are reused from `CHAT_QUOTA_POLICY`. Worst case at the confirmed standard price ($0.30 / 1M input, $2.50 / 1M output incl. thinking): an authenticated attempt (8,000 + 1,000 tokens) ≈ $0.0049, so 100 generations ≈ $0.49 per day. Before launch: check against the project's actual RPM / TPM / RPD; our daily value must be at most half of Google's RPD (Pacific-midnight reset vs our UTC reset).

### 2. `admitTokenCount(subject)` (`src/library/rateLimit/chatAdmission.ts`)

One Lua script (`ADMIT_SCRIPT`), one EVALSHA:

1. Time from Redis `TIME` (a test-only `scriptTimeMs` override is refused outside `NODE_ENV=test`); argument validation; 24 h skew cutoff in ms; candidate-day keys from the app clock.
2. **Visitor check, read only:** the same keys and limits as `reserveChatQuota` (its minute log and day counter). Limited → `visitor-limited` with the visitor's reason and exact Retry-After.
3. **Global counting:** `{ns}:quota:chat:global:count:min` (exact sliding log, sorted set) and `…:count:day:{YYYY-MM-DD}`. Limited → `capacity-limited`.
4. Otherwise **reserve one counting attempt**: SET the day counter with EXAT next 00:00 UTC, ZADD the reservation ID (random UUID, server-generated), trim entries older than 60 s, PEXPIRE 60 s.

- **Precedence (deterministic):** visitor daily → visitor minute → global daily → global minute. The visitor's own reasons come first: such a request would fail at reservation anyway, so it gets its own Retry-After and uses no shared capacity.
- **Result:** `admitted { globalUsedToday, globalDailyLimit, clockSkewMs }` | `visitor-limited { limit, retryAfterSeconds }` | `capacity-limited { limit, retryAfterSeconds }` | `unavailable { errorKind }`. Never throws. Reply codes `{1..5}`, errors `{10}` arguments, `{11}` corrupt state, `{12}` clock skew, `{13}` duplicate ID; the reply is re-validated in TypeScript (skew, candidate day, value ranges); anything else is `invalid-result`.
- **Advisory pre-check:** it writes nothing to the visitor's keys, so concurrent requests from one visitor can all pass it. It never replaces `reserveChatQuota`, which stays the only decision that admits a generation.
- **No refunds:** a counting reservation stays used after cancellation, a 413 or a provider failure.
- **Keys:** global keys depend only on the environment namespace, so every runtime instance of an environment shares them; environments never share them. `…:global:` cannot collide with visitor bases (`…:anon:` / `…:user:`).

### 3. Atomicity and failure handling

- Redis runs the script without interleaving other commands: concurrent admissions can never exceed either global limit (verified live below). Atomic execution is **not** rollback: a Lua runtime error keeps earlier writes. So all reads and validation come first (GET/ZRANGEBYSCORE raise WRONGTYPE before any write), an ordinary rejection writes nothing, and the first write is the day counter, so a later failure can only over-count, never under-count.
- A duplicate reservation ID (`{13}`, practically impossible with UUIDs) fails closed after the day counter was written: one over-count, documented and tested.
- Fail closed: every non-validated path is `unavailable` (route integration will map it to 503). The 1 s operation deadline covers EVALSHA plus the NOSCRIPT EVAL fallback; a script that completes after the deadline may still have reserved (over-count). No automatic retries (`redis/client.ts`).

### 4. Tests

- **Unit, network-free (`chatAdmission.test.ts`, 42):** the 8 declared keys and arguments per tier; the visitor keys equal `reserveChatQuota`'s; one global key set shared by all visitors and tiers, per environment; no raw identifiers; fresh UUIDs; candidate days at 00:00 UTC; invalid subjects (no Redis call); NOSCRIPT fallback; network/WRONGTYPE/auth failures (one HTTP call, no retry); invalid replies; the 1 s deadline; configuration errors; the test clock refused in development and production; every reply code and its validation, Retry-After boundaries (1 s, 60 s, 43,200 s, 86,400 s), skew re-check.
- **Fake Upstash model (`helpers/fakeUpstash.ts`):** a TypeScript model of the script's contract (8 keys), sharing state with the reservation model, for the route tests of Task 3.5.4. Two contract tests here; correctness is verified on real Redis, not on the fake.
- **Live, real Redis (`__tests__/live/chatAdmission.live.test.ts`, 34):** each test under its own random key scope (`nicode:test:adm<hex>`, test-only mock of `getKeyNamespace`), all traffic through `createUpstashLiveFetch` (exact origin and path, command allowlist, `nicode:test:` keys only, no redirects), exact-key cleanup.

| Scenario                                                                   | Result                                                     |
| -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 30 distinct visitors at once (Redis clock)                                 | exactly 20 admitted, 10 `capacity-limited:minute`; log 20  |
| One visitor ×10 at once                                                    | 10 admitted (advisory check); visitor keys never created   |
| Global day 195/200, 20 concurrent visitors                                 | exactly 5 admitted, 15 `capacity-limited:daily`            |
| Visitor with 1 of 2 left, ×6 at once                                       | admission passes 6; reservation admits exactly 1           |
| Visitor minute / day exhausted (anonymous and authenticated)               | `visitor-limited`, exact Retry-After; nothing written      |
| Visitor with quota left, 3 admissions                                      | admitted; visitor state byte-for-byte unchanged            |
| Precedence                                                                 | visitor daily → visitor minute → global daily → minute     |
| Rolling minute: 20 admitted, then at +59.999 s / +60 s / +60.001 s / +61 s | limited (1 s) / admitted / limited / admitted; log ≤ 20    |
| Across a fixed-minute boundary (20 at 12:00:59, then 12:01:00.5)           | still limited (59 s): no reset at :00                      |
| Daily: 199 → 200 admitted, 201st rejected                                  | rejection wrote nothing                                    |
| 23:59:59.999 → 00:00:00.000                                                | Retry-After 1 s, then a new day key; minute spans midnight |
| TTLs (Redis clock)                                                         | day key EXAT next 00:00 UTC; minute log ≤ 60 s             |
| Corrupt or wrong-type day / minute keys; counter above the limit           | `invalid-state` / `response`, nothing written / exhausted  |
| Bad script arguments (7 cases, via EVAL)                                   | `{10}`, no key created                                     |
| Duplicate reservation ID; ±24 h skew; app clock 25 h ahead (Redis clock)   | `{13}` with one over-count; inclusive cutoff; no write     |
| A command outside `nicode:test:`                                           | refused before sending                                     |

The suite passed **3 runs in a row**, and again inside the full `yarn test:live`; each run recorded 880 keys and left **0**, with **0 isolation violations**.

### 5. Measured cost (live, 5 samples per outcome, local machine; not a benchmark)

| Outcome                | Median (min–max) ms | HTTP requests | Commands (estimated from the script)                                                            |
| ---------------------- | ------------------- | ------------: | ----------------------------------------------------------------------------------------------- |
| Admitted (Redis clock) | 21.0 (19.8–22.4)    |             1 | 10: EVALSHA, TIME, GET, ZRANGEBYSCORE, GET, ZRANGEBYSCORE, SET, ZADD, ZREMRANGEBYSCORE, PEXPIRE |
| Visitor daily-limited  | 21.8 (17.7–22.6)    |             1 | 3 (EVALSHA, TIME, GET)                                                                          |
| Visitor minute-limited | 20.1 (19.4–23.8)    |             1 | 4                                                                                               |
| Global daily-limited   | 21.9 (19.7–23.9)    |             1 | 5                                                                                               |
| Global minute-limited  | 21.8 (19.6–22.4)    |             1 | 6                                                                                               |

HTTP requests are measured at the fetch boundary; command counts are inferred from the script (Upstash `INFO` was unreliable in Session 8). The limited rows ran with the test clock, which skips `TIME` (one command fewer); the production path adds it. A NOSCRIPT miss (first call after a script change) adds one HTTP request (EVAL). After integration (3.5.4), an admitted request is estimated at about 4–5 (IP) + 10 (admission) + 8 (reservation, more after 3.5.3) commands and 3 round trips; an already-limited visitor costs about 4–5 + 3–4 and no `countTokens` call.

### 6. Mutation checks: 15 of 15 caught

Lua (live suite): the visitor check writing, visitor daily check removed, visitor minute check removed, global daily off by one, rolling window inclusive at 60 s, old entries never trimmed, day counter without expiry, minute log without expiry, global day key ignoring Redis's day, skew cutoff removed, corrupt counters accepted, global checked before the visitor. TypeScript (unit suite): the test clock accepted outside tests, a global minute limit reported as the visitor's, the admitted count not validated.

### Results

| Check                                           | Result                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `yarn test`                                     | **740/740** (698 + 42)                                                                       |
| `yarn test:live` (Gemini disabled)              | **84 passed, 8 skipped** (50 + 34 new; the Auth test-account skip and 7 opt-in Gemini tests) |
| New live suite alone                            | **34/34** on 3 consecutive runs                                                              |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                  |
| `next build`                                    | pass                                                                                         |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                   |
| ESLint                                          | not run (pre-existing breakage)                                                              |

### Limitations and open decisions

- Not called by the route yet: counting before quota reservation is still open in `/api/chat` until Task 3.5.4.
- The pre-check bounds, but does not close, the race for one visitor: N concurrent requests from a visitor with one attempt left can make N counts (bounded by the IP limiter and the global counting limit); only one can reserve.
- The global limits are a shared resource: a flood can exhaust them and deny service to legitimate visitors (by design: a bounded cost is preferred over availability). Anonymous-only global caps are deferred.
- The retry and duration helpers duplicate about 10 lines of `toQuotaDecision`'s arithmetic rather than refactoring the reviewed reservation module; they can be shared when 3.5.3 touches it.
- Before launch: compare the global values with the project's real Gemini limits in AI Studio; check Upstash command usage against the plan.

---

## 2026-12-15 — Session 28 (Task 3.5.1: aggregate abuse protection, research and architecture)

Research only; no code. Approved by review with adjustments (recorded below).

### Risks found

- **Counting before the quota check:** an exhausted visitor can still trigger `countTokens` on every request the IP limiter admits (up to 10 per minute per IP).
- **No global ceiling:** per-IP and per-account quotas multiply with the number of IPs or throwaway accounts.
- **One provider project for everyone:** Google applies rate limits per project, so one abuser can exhaust it for all visitors; failed requests still count against Google's quota.
- **No daily cost bound**, and Redis commands are themselves a metered resource.

### Provider facts (official docs, read 2026-12-15; pages redirect to `aistudio.google.com/docs/...`)

- [Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits): per project, not per API key; RPM, input TPM, RPD (some models TPD); **RPD resets at midnight Pacific**; tiers Free, 1 (billing + $5 prepay), 2, 3; "not guaranteed and actual capacity may vary"; per-model numbers for text models only in AI Studio; a spend-based limit over a rolling 10 minutes (Tier 1: $10) returns 429 `RESOURCE_EXHAUSTED`.
- [Billing](https://ai.google.dev/gemini-api/docs/billing): failed 4xx/5xx requests are not billed but count against quota; monthly tier caps (Tier 1: $250; service pauses until the 1st); an **experimental** per-project spend cap with about 10 minutes of overage; a $0 prepay balance stops all keys with 402.
- [Tokens](https://ai.google.dev/gemini-api/docs/tokens), [API reference](https://ai.google.dev/api/tokens): `countTokens` counts input only; no cost or limits stated. The billing FAQ says "`GetTokens`" is not billed and does not count against inference quota; it is not stated that this is `countTokens`, so counting's cost and quota remain unconfirmed.
- Pricing: standard Gemini 3.5 Flash-Lite **$0.30 / 1M input, $2.50 / 1M output including thinking** (confirmed by the reviewer).

### Approved architecture

- One atomic script before counting: a read-only visitor pre-check plus a global counting reservation (Task 3.5.2).
- The global generation limits added to the existing visitor reservation script, reserved together (Task 3.5.3).
- **Exact rolling 60 s sliding logs** (not fixed minute windows), Redis server time, UTC daily resets, typed server-side policy constants.
- Global capacity exhaustion → **HTTP 503 with a separate `capacity_exhausted` code** at route integration.
- Deferred: anonymous-only global caps. Task 3.6: monetary spend control and the emergency disable switch.
- Initial policy: counting 20 / min, 200 / day; generation 10 / min, 100 / day.

### Before launch (operator actions)

- Read the project's actual RPM / TPM / RPD in AI Studio and keep the global values below them (daily ≤ half of RPD).
- Consider prepay with a small balance and the experimental project spend cap as provider-side backstops; separate Gemini projects per environment so development traffic does not share production's quota.

---

## 2026-12-15 — Session 27 (PR #74 review follow-ups)

### Scope

The four findings from the PR #74 review. Test code and documentation only: no production behaviour, policy, model setting, dependency or frontend change. `/api/chat` stays development-only.

### 1. Live network isolation (`src/__tests__/helpers/liveNetworkGuard.ts`, new, test-only)

- **Before:** the live suite routed requests by string prefix (`url.startsWith(UPSTASH_REDIS_REST_URL)`), accepted any Upstash path, forwarded Upstash calls with the caller's redirect mode, and converted a `Request` into its URL string before handing it to the Gemini helper.
- **`classifyLiveDestination`** routes by **exact parsed origin**: Gemini, the configured Upstash database, or the local test server (`/api/chat` only, no query). Only URL strings and `URL` objects are accepted; a `Request` is refused, not converted, and the Gemini helper's own `unsupported-input` check still stands behind it. User info and fragments are refused.
- **`createUpstashLiveFetch`** forwards only single REST commands: exact origin, and exactly the client's command path (`@upstash/redis` 1.41.1 posts single commands to its base URL with the trailing slash removed; `/pipeline` and `/multi-exec` are refused, and auto-pipelining is off in `redis/client.ts`); POST; a JSON array command; the existing allowlist (`evalsha`, `eval`, `time`, `get`, `zcard`, `del`, `exists`); every key inside `nicode:test:`; EVAL/EVALSHA key counts validated. **Redirects are forced to `'error'`**, so the token header can't follow a 3xx. Keys are recorded before forwarding, and cleanup still deletes exactly those keys.
- Local test-server requests also go out with `redirect: 'error'`. Every refusal (either helper) counts as an isolation violation, and `afterAll` requires 0.
- **Tests:** `liveNetworkGuard.test.ts`, network-free (fake `forward`): look-alike, suffix, subdomain, path-prefix, HTTP, port and user-info hosts for Upstash and Gemini; another local port or `localhost`; `/pipeline`, `/multi-exec`, path-style commands, subscribe and queries; a base URL with its own path; `Request` objects; non-POST, malformed and non-array bodies; disallowed commands (`FLUSHDB`, `FLUSHALL`, `KEYS`, `SET`); keys outside or look-alike to the namespace; malformed EVALSHA key counts. Each refusal checks that nothing was forwarded or recorded and that the message contains no token, URL or key (boolean assertions).

### 2. Output cap enforced before sending (`src/__tests__/helpers/geminiLiveFetch.ts`)

- Generation requests (`:generateContent` and `:streamGenerateContent`) must have a JSON string body whose `generationConfig.maxOutputTokens` is a positive safe integer **≤ 1,000** (`MAX_LIVE_OUTPUT_TOKENS`, the largest tier cap). Anything else is refused as `invalid-output-limit` **before forwarding and without using budget**. `countTokens` needs no cap.
- The request-count budgets are unchanged and independent. The scenario assertions for the exact 500 and 1,000 caps are kept (they check the value actually sent).
- **Tests:** 18 refused bodies (none, non-string, invalid JSON, array, null, no or null or array `generationConfig`, missing, null, string, 0, negative, fractional, `1e400`, 2^53, 1,001, 65,536) on both generation endpoints with `forward` never called; caps 1, 16, 500 and 1,000 forwarded. Existing generation tests now send a valid cap (16, the 3.4.3 suite's value).
- No production model setting or token policy changed.

### 3. Privacy check covers responses

- The suite now keeps every response's headers and body (never printed). "logged and returned nothing sensitive" checks logs **and** responses for: credentials (Google key, Upstash token, HMAC secret in base64 and hex); IPs, user IDs, bearer tokens and **HMAC pseudonyms** (new); every Redis key the suite sent and the key namespace; the Upstash host. Responses are also checked for provider internals (`providerMetadata`, `usageMetadata`, `thoughtSignature`, `modelVersion`, `responseId`, Google API hostnames, `x-goog` headers) and the model ID. Logs are still checked for conversation snippets and instructions; **responses are not checked for fixture words**, since the model may legitimately write anything.
- All results are booleans with fixed labels. The admitted-stream check and the exact 413-body check were also converted to booleans, so a failure can't print a response body.

### 4. Documentation

- `tokenPolicy.ts`: the header now says the policy is enforced by `/api/chat` since Task 3.4.4.
- This log: PR #74 status corrected; the English token-density statements in Sessions 20 and 26 now read as empirical measurements of our test passages, not universal upper bounds.

### Results

| Check                                           | Result                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Guard tests (`src/__tests__/helpers/`)          | **102/102**                                                                                                                                                                                                              |
| `yarn test`                                     | **698/698** (628 + 70 new guard tests)                                                                                                                                                                                   |
| Guard mutation checks                           | **11/11 caught** (prefix origin ×2, path check removed, redirect not forced, `Request` converted, namespace check removed, local path check removed, cap check removed, no upper bound, fractional caps, budget removed) |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                                                                                                                                              |
| Opt-in Gemini route suite, **one run**          | **5/5**; Gemini forwarded exactly 4 counts + 2 streams + 0 generate (the budget)                                                                                                                                         |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                                                                                                                                               |

Live run (one sample per scenario, local machine; not a benchmark): counts 129 / 6,593 / 6,593 / 12,555, identical to Session 26; preflight = reported input for both admitted requests (129 = 129, 6,593 = 6,593; output 1 token, reasoning 0, finish `stop`). Counting 93–191 ms; 413 rejections 120–133 ms total; anonymous SMALL first text 3,498 ms (first request of the run; Gemini stream headers 2,830 ms), authenticated MEDIUM 889 ms. Upstash: 8 request-path calls (2 EVAL fallbacks on a script-cache miss), 14 setup and cleanup calls; 20 keys recorded, **0 remaining**, **0 isolation violations**.

The default `yarn test:live` and `next build` were not re-run: no production code changed, and the opt-in suites stay skipped without the flag.

### Limitations

- The guards are test infrastructure; they bound this suite's traffic, not production traffic. Aggregate counting and spend protection is still mandatory before public deployment.
- Authenticated coverage is still simulated (no Supabase test account). Manual browser auth smoke tests are still pending.

---

## 2026-12-15 — Session 26 (Task 3.4.5: frontend token-budget handling and live end-to-end verification)

### Scope

Task 3.4.4 was reviewed, approved and merged into `dev` through **PR #73**. This session verifies the integrated token budgets with **real Gemini counting**, measures the counting step's latency, and reviews the frontend's 413 handling. **No production code changed**: route, admission order, quotas, token budgets, model settings, frontend, Redis and auth are untouched. No new dependency. `/api/chat` stays development only.

### 1. Frontend review: no change needed

- **Behaviour (already in `messages.ts` / `useChatSession.ts`):** any 413 is a "rejected" request. The message is removed from the conversation and restored to the composer, earlier turns stay, nothing is resent, and no Retry is offered. The banner is fixed text: "Your message could not be sent because it or the conversation is too long. Shorten it or clear the chat." The 413 body is never read, so nothing the server or an attacker puts in it is shown.
- **Decision: no code-specific copy for `input_budget_exceeded`.** The existing message already gives the right action for both causes of a 413 (the 64 KB body limit and the token budget). A token number would mean nothing to a visitor, and "sign in for a longer conversation" is a product decision (like the daily-quota wording, still deferred). No client-side estimation, no duplicated enforcement.
- **Tests:** a new `ModelChat` component test sends a real-route 413 (`input_budget_exceeded`, from a SIMULATED count of 4,001) after a successful turn. It checks the banner text, the message back in the composer and out of the conversation, earlier turns intact, no Retry, no resend, and no provider call. This adds to the hook-level test from Session 25.

### 2. Live suite: `src/__tests__/live/chatRouteGemini.live.test.ts` (opt-in)

Run with: `RUN_GEMINI_LIVE_TESTS=1 yarn test:live src/__tests__/live/chatRouteGemini.live.test.ts`. Skipped otherwise, so `yarn test` and the default `yarn test:live` still make **no Gemini calls** (the existing route suite still refuses any Gemini URL as an isolation violation).

|               |                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Real**      | the route handler and its order of checks (on the local `node:http` adapter, not Next.js or Vercel); `countChatTokens` → Gemini `countTokens`; `streamText` → Gemini `streamGenerateContent` with the route's own settings (tier output cap, minimal thinking, `maxRetries: 0`); the IP limiter and quota script on real Upstash                 |
| **Simulated** | the client IP (`x-real-ip`, VERCEL env stubbed in-process); the **authenticated identity** (a sentinel bearer token → random user ID). No Supabase test account is configured, so **genuine signed-in sessions are not covered**. Anonymous requests run the real `verifyIdentity`, which makes no network call without an Authorization header. |
| **Pinned**    | Redis namespace `nicode:test`; a random HMAC secret per run                                                                                                                                                                                                                                                                                      |

**Cost bound, enforced before sending:** at most **4 `countTokens` + 2 streaming generations, 0 non-streaming generations** per run. Every outgoing request is classified: Gemini goes through `createGeminiLiveFetch`, Upstash commands must stay in `nicode:test:`, and anything else except the local test server is refused.

**Fixtures (`src/__tests__/helpers/tokenBudgetFixtures.ts`):** deterministic, synthetic printable ASCII from a fixed-seed generator (no personal data), sized from Session 20's measured density (~0.71 tokens/char for random ASCII; our English test passages measured ~0.17–0.21 tokens/char, at which 24,000 characters is about 4,400 tokens — well short of 8,000. That is an empirical measurement of those passages, not an upper bound for all English text). The last user turn asks for a one-word answer. A network-free test (`tokenBudgetFixtures.test.ts`, in `yarn test`) checks that every fixture passes `parseChatRequest`, the 24,000-character limit and the 64 KB body limit, so no Gemini call can be wasted on a 400.

**Scenarios (all passed, 2 runs):**

| Scenario                           | Preflight count | Result                          | Verified                                                                                                                                                                                                              |
| ---------------------------------- | --------------: | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| anonymous · SMALL                  |             129 | 200, streamed                   | order on the wire: IP limiter → `countTokens` → one quota EVALSHA → Gemini stream; one minute-log entry; `maxOutputTokens: 500` in the request sent to Gemini; completion log `preflightInputTokens` = reported input |
| anonymous · MEDIUM                 |           6,593 | **413**, `maxInputTokens: 4000` | no quota command, no generation; minute log and day counter both 0                                                                                                                                                    |
| authenticated (simulated) · MEDIUM |           6,593 | 200, streamed                   | **the same content that was rejected for anonymous is admitted**, with an identical count; `maxOutputTokens: 1000` sent to Gemini; one reservation; preflight = reported                                              |
| authenticated (simulated) · LARGE  |          12,555 | **413**, `maxInputTokens: 8000` | no quota command, no generation, counters 0                                                                                                                                                                           |
| privacy                            |               — | pass                            | no IPs, user IDs, tokens, Google key, Upstash token, HMAC secret, fixture content, instructions or key namespace in the captured logs (boolean checks with fixed labels)                                              |

Counts were identical in both runs.

### 3. Preflight vs reported input (measured)

| Scenario               | `countTokens` | Reported input | Difference | Output (incl. reasoning) | Reasoning | Finish |
| ---------------------- | ------------: | -------------: | ---------: | -----------------------: | --------: | ------ |
| anonymous · SMALL      |           129 |            129 |          0 |                        1 |         0 | stop   |
| authenticated · MEDIUM |         6,593 |          6,593 |          0 |                        1 |         0 | stop   |

Same in both runs. Together with Sessions 20, 23 and 24 this is consistent evidence for the current text-only shape, **not a billing guarantee**.

### 4. Latency (ms; one sample per scenario per run, local machine → Gemini and Upstash; not a benchmark)

| Scenario                    | Run                  | `countTokens` (route log) | IP limiter |   Quota | Admission (request start → Gemini stream request) | Gemini stream headers |  First text |       Total |
| --------------------------- | -------------------- | ------------------------: | ---------: | ------: | ------------------------------------------------: | --------------------: | ----------: | ----------: |
| anonymous · SMALL           | 1 (first of the run) |                       170 |        318 |      44 |                                               578 |                 4,683 |       5,284 |       5,285 |
| anonymous · SMALL           | 2                    |                       130 |         80 |      19 |                                               264 |                   604 |         893 |         893 |
| anonymous · MEDIUM (413)    | 1 / 2                |                  100 / 80 |    21 / 20 |       — |                                                 — |                     — |           — |   128 / 106 |
| authenticated · MEDIUM      | 1 / 2                |                   83 / 79 |    18 / 18 | 19 / 21 |                                         124 / 125 |           1,052 / 788 | 1,183 / 920 | 1,183 / 920 |
| authenticated · LARGE (413) | 1 / 2                |                  101 / 85 |    20 / 20 |       — |                                                 — |                     — |           — |   125 / 110 |

- **Counting adds ~80–130 ms** per request once connections are warm (170 ms on the first call of run 1). That is roughly 4× the IP limiter or the quota reservation, and it sits on every admitted request's path before generation starts.
- **A 413 costs ~105–130 ms end to end**: one limiter call plus one count, no reservation, no generation.
- **The first request of run 1 was much slower** (limiter 318 ms, Gemini stream headers 4.7 s). It came first in a new process, so it plausibly includes connection setup, but that isn't established. It wasn't repeated in run 2.
- Time to first text is dominated by Gemini's generation (0.6–1.1 s warm), not by admission (~125–265 ms).

### 5. Network usage (measured at the fetch boundary)

|                                                           |  Run 1 |  Run 2 |
| --------------------------------------------------------- | -----: | -----: |
| Gemini `countTokens` forwarded                            |      4 |      4 |
| Gemini streaming generations forwarded                    |      2 |      2 |
| Gemini non-streaming generations                          |      0 |      0 |
| Upstash HTTP on the request path                          |      8 |      6 |
| — of which EVAL fallbacks (NOSCRIPT)                      |      2 |      0 |
| Upstash HTTP for the suite's own verification and cleanup |     14 |     14 |
| Keys recorded / remaining after exact delete              | 20 / 0 | 20 / 0 |
| Isolation violations                                      |      0 |      0 |

Per request: an admitted request made 1 limiter + 1 quota Upstash call (+1 each on a script-cache miss), 1 `countTokens` and 1 stream. A 413 made 1 limiter call and 1 `countTokens`. Billable Redis commands per request are still the Session 18 estimates, not measured.

### 6. Guard change (`src/__tests__/helpers/geminiLiveFetch.ts`)

- New endpoint kind `stream`: `/v1beta/models/<CHAT_MODEL_ID>:streamGenerateContent` (what `@ai-sdk/google` 4.0.125 calls for `streamText`), with its own budget.
- **The query must be exactly `?alt=sse` for `stream`, and empty for the other two endpoints**, so `?alt=sse` on `countTokens`, `?alt=json`, an extra `&key=` or a repeated parameter are all refused. Host, method, redirect and budget rules are unchanged.
- The 3.4.3 suite now states `stream: 0` in its budget. One existing guard-test case changed intentionally: streaming without `?alt=sse` used to be refused as an unknown endpoint and is now refused as a wrong destination. 8 new guard tests; **mutation checks 4/4 caught** (query check removed, prefix-only query match, `?alt=sse` allowed everywhere, stream sharing the generate budget).

### Results

| Check                                           | Result                                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                                     | **628/628** (614 + 1 ModelChat + 8 guard + 5 fixture)                                                                 |
| Opt-in Gemini route suite                       | **5/5** on 2 runs (4 counts + 2 streams each)                                                                         |
| `yarn test:live` (default, Gemini disabled)     | **50 passed, 8 skipped** (Auth test-account skip, 2 opt-in 3.4.3 tests, 5 opt-in 3.4.5 tests); 0 isolation violations |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                                           |
| `next build`                                    | pass                                                                                                                  |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                                            |
| ESLint                                          | not run (pre-existing breakage)                                                                                       |

### Limitations

- Two runs, one sample per scenario per run, from a local machine: orders of magnitude, not production latency. A Vercel function in Upstash's region would see different numbers.
- Authenticated coverage is a **simulated** identity; a genuine Supabase session still needs a dedicated test account.
- The equality of preflight and reported input is evidence for the current text-only shape, not a billing guarantee.
- **Still mandatory before public deployment:** aggregate protection for counting, which precedes quota reservation, and a global spend limit.
- Still pending: manual browser auth smoke tests.

---

## 2026-12-14 — Session 25 (Task 3.4.4: token-budget enforcement in `/api/chat`)

### Scope

`/api/chat` now counts every admitted request with `countChatTokens` and enforces the tier's input budget before reserving quota, and generates with the tier's output cap and no SDK retries. Still **development only**. No frontend, Redis, Lua, auth, quota-policy, character-limit or body-limit change; no new dependency. Also fixed: the intermittent `auth.route.test.ts` failure from Session 24 (root cause below).

### 1. Request lifecycle (`src/pages/api/chat.ts`)

1. Development-only guard (404) → 2. method guard (405) → 3. disconnect listener (`res.on('close')` → route `AbortController`)
2. IP limiter (429 `rate_limited` / 500 / 503)
3. Validation (400; character limits and the 64 KB body limit unchanged)
4. `verifyIdentity` (401 / 500 / 503) → disconnect check ("before generation")
5. **Tier = `identity.outcome`** (a Supabase anonymous sign-in is `anonymous`); **token limits = `CHAT_TOKEN_POLICY.tiers[tier]`**
6. `getChatModel()` + `convertToModelMessages()` (500 on failure) → disconnect check ("before generation")
7. **`countChatTokens(messages, { signal })` — exactly once**, with the route's abort signal
8. **Result and connection check:** aborted → stop silently; unavailable → 500/503 (unless the client already left); counted → log, then disconnect check ("after token count")
9. **Budget:** `inputTokens <= maxInputTokens` passes (exactly equal is allowed); more → **413**
10. Quota reservation (`identity.outcome` keys the subject — the same source as the tier) → 429 / 500 / 503
11. Disconnect check ("after quota reservation"; the attempt stays consumed — no refunds)
12. `streamText` with the tier's `maxOutputTokens` and `maxRetries: 0` → unchanged SSE handling and completion log

Nothing billable happens for a request rejected earlier: no count before identity and conversion, no reservation before a successful budget check, no provider call for any rejection, and no count or generation after a known disconnect.

### 2. Policy enforcement

| Tier                                          | Max input tokens (preflight) | Max output tokens (`streamText`) |
| --------------------------------------------- | ---------------------------: | -------------------------------: |
| anonymous (incl. Supabase anonymous sign-ins) |                        4,000 |                              500 |
| authenticated                                 |                        8,000 |                            1,000 |

- The tier comes only from `verifyIdentity`; body fields (`tier`, `maxInputTokens`, `maxOutputTokens`, `model`, `system`, `userId`) and headers are ignored (validation strips them; a test sends them).
- Counted and generated messages are the same `ModelMessage[]` array; no trimming or summarizing.
- `maxOutputTokens: tokenLimits.maxOutputTokens` is set **after** `...CHAT_CALL_SETTINGS`, so the default (500) can't overwrite it.
- The input limit is a **provider-calculated preflight limit**, not a guaranteed billing cap.

### 3. Error contract (`src/library/ai/chatContract.ts`)

- `CHAT_ERROR_CODES` / `ChatErrorCode` stay **429-only** (the browser's rate-limit parser and the route's 429 messages are unchanged).
- New: `INPUT_BUDGET_EXCEEDED_CODE` and `InputBudgetExceededResponse`; `ChatErrorResponse` is now a union of the existing shape and the 413 shape.
- **413:** `{ "error": "Conversation too long", "code": "input_budget_exceeded", "maxInputTokens": 4000 | 8000 }` — the server-selected budget only; never the count, provider reply or content; no `Retry-After`.
- **Counting failures** (`{ error }` only, no `code`, no `Retry-After`):

| `errorKind`                                                            | Status                          | Why                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `timeout`, `network`, `redirect`, `provider-error`, `invalid-response` | **503** `Service unavailable`   | provider or network trouble                                                                              |
| `rate-limited` (Gemini's 429)                                          | **503**                         | the project's provider limit, not the visitor's quota                                                    |
| `configuration`                                                        | **500** `Internal server error` | our key is missing (in practice `getChatModel()` already returns 500 "Server configuration error" first) |
| `unsupported-request`, `unexpected`                                    | **500** `Internal server error` | a defect: validated messages should always be countable; retrying won't help                             |

- Existing 400, 401, 404, 405 and 429 responses are unchanged. The browser already treats any 413 as "too long" (message restored, removed from history, no Retry) — now covered by a hook test against the real route.

### 4. Generation retries

`maxRetries: 0` (was 1): one reservation → one provider call from our side. A test with a retryable `APICallError` (503, `isRetryable: true`) sees exactly one provider call. This does not guarantee the provider never bills a failed call, and is not a hard billing cap.

### 5. Cancellation

- A disconnect before counting (e.g. during conversion) → no count.
- During counting → the route's signal aborts the count (`aborted`) → stop, nothing written.
- A count (or failure) that completes after the disconnect → ignored: no response, no reservation, no generation.
- During reservation / generation → unchanged (Sessions 15–16).

### 6. Observability and privacy

New log lines (allowlisted fields only):

- `[chat] token count` (info): `tier`, `inputTokens`, `maxInputTokens`, `durationMs`
- `[chat] input budget exceeded` (info): same fields
- `[chat] token count unavailable` (error): `tier`, `errorKind`, `httpStatus` (when present), `durationMs`
- `[chat] client disconnected during token count` (info): `tier`, `durationMs`; and `[chat] client disconnected after token count`
- `[chat] completion` gains `preflightInputTokens` and `maxOutputTokens`, next to the reported `inputTokens`, for later cost accounting (not implemented).

Never logged or returned: content, instructions, keys, user IDs, IPs, tokens, provider bodies, raw exceptions or abort reasons (sentinel test).

### 7. Tests

- **Existing suites that run the route** (`chat.test.ts`, `auth.route`, `rateLimit.route`, `quota.route`, `chatClient`, `ModelChat`, `useChatSession`, and the live `chatRoute` suite): token counting is replaced by `helpers/fakeTokenCount.ts` (SIMULATED: a fixed in-budget count, no Gemini traffic; state on `globalThis` so suites using `vi.resetModules()` share it). **No existing assertion was changed.** The live route suite's fetch guard still refuses any Gemini URL as an isolation violation, and its timings now explicitly exclude real counting latency.
- **New `tokenBudget.route.test.ts` (36):** admission order (count after identity + conversion, before quota and provider; no count on 404, 405, IP 429, 400, 401, Auth 503, model-configuration 500, conversion 500; a quota-limited request is still counted — the documented abuse surface); boundaries 3,999 / 4,000 / 4,001 and 7,999 / 8,000 / 8,001; output caps 500 / 1,000; Supabase anonymous sign-in → anonymous policy; spoofed body and headers ignored; all 9 counting failure kinds (10 cases); cancellation before, during and after counting; same messages counted and generated; no retry; completion log fields; privacy sentinels.
- **New hook test:** a real-route 413 restores the message, keeps earlier turns, offers no Retry, no resend, no provider call.
- **Mutation checks (route): 16/16 caught** — counting skipped; counting before authentication; quota reserved before counting; `<` instead of `<=`; budget off by one; always-authenticated policy; always-anonymous policy; counting failure ignored; cancellation during count ignored; disconnect after count ignored; signal not passed; output cap not tier-specific; retries restored; generation after a 413; count leaked in the 413 body; Gemini 429 mapped to 500.

### 8. Intermittent `auth.route.test.ts` failure — root cause and fix

- **Failing assertion (Session 24):** `expected 401 to be 429` — the 11th request in "checks the rate limit first and validation second" was admitted by the IP limiter, reached Auth (fake token → 401).
- **Root cause:** `@upstash/ratelimit`'s sliding window keys each request by the fixed bucket `Math.floor(Date.now() / 60_000)`. The test reads the real wall clock, so when its 11 sequential requests straddle a minute boundary the count starts over: `fakeUpstash` ignores the previous window entirely, and even the real script would admit extra requests right after a boundary (it floors the previous window's weighted count). Machine load only changes how long the sequence takes, i.e. how often it crosses.
- **Reproduced deterministically on the unchanged code:** moving the clock forward one window after the 6th request fails the test with exactly `expected 401 to be 429`; without the move it passes.
- **Fix (test-only, assertions unchanged):** `pinClockToWindowMiddle()` in `fakeUpstash.ts` freezes `Date` (only; real timers keep running) in the middle of the current window. Applied in `auth.route`, `rateLimit.route` and `quota.route` (the suites that count sequential limiter requests; `quota.route`'s "one IP, 10 users" test had the same exposure) and the new suite. The fake's documentation now states the limitation.
- **After the fix:** the three suites passed 15 consecutive runs, and the full suite passed 3 consecutive runs.

### Results

| Check                                           | Result                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `yarn test`                                     | **614/614** (577 + 36 + 1)                                                                        |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                                       |
| `next build`                                    | pass                                                                                              |
| `yarn test:live` (Gemini disabled)              | **50 passed, 3 skipped** (Auth test-account skip + 2 opt-in Gemini tests); 0 isolation violations |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                                        |
| ESLint                                          | not run (pre-existing breakage)                                                                   |

### Limitations

- Real counting latency in the route is not measured yet (the live route suite simulates counting) — Task 3.4.5. (Measured in Session 26.)
- **Still mandatory before public deployment:** aggregate protection for counting, which precedes quota reservation (a quota-exhausted client can still cause counts, bounded per IP by the limiter only).
- Still pending: manual browser auth smoke tests; no dedicated Supabase test account.

---

## 2026-12-14 — Session 24 (Task 3.4.3: PR #72 review follow-ups)

The review of PR #72 approved the production client (`tokenCount.ts`, unchanged in this session). Two findings in the opt-in live test were fixed. Only test code and this log changed.

### 1. The empty-turn live test can no longer pass on unrelated failures

- **Before:** test B passed whenever counting and generation _agreed_, so if both failed for an unrelated reason (e.g. an invalid key giving HTTP 400 twice) it would still pass.
- **Now:** both must succeed. The count must be `counted`, the generation must return a valid `promptTokenCount`, and the two must be equal. The check that the generation request really contained `{ role: 'model', parts: [] }` is kept.
- **Failures are diagnosed, sanitized:** 401/403 → authentication; 429 → transient rate limit; 5xx → transient provider infrastructure; 400 → request rejected (e.g. invalid key); timeout and network → transient; plus the client's fixed `errorKind`. Error names are printed only from an allowlist; provider messages and bodies never are. Test A's generation and reference counts use the same rules.
- **Verified with no network:** with an empty API key, both tests fail with `count failed: configuration` and the request counter shows 0 calls.

### 2. Hardened live-test network wrapper (`src/__tests__/helpers/geminiLiveFetch.ts`)

`createGeminiLiveFetch(budget, forward)` replaces the inline counting `fetch`. It forwards a call unchanged only if:

- it is a URL string (or `URL`), not a `Request`
- the origin is exactly `https://generativelanguage.googleapis.com`, with no user name, password, query (so no `?key=`) or fragment
- the path is exactly `/v1beta/models/gemini-3.5-flash-lite:countTokens` or `:generateContent`
- the method is POST
- the per-endpoint budget (4 counts, 2 generations) is not used up.

Redirects are never followed: the production client's `redirect: 'manual'` is kept, and anything else (the reference counts, the SDK's generation calls) becomes `redirect: 'error'`. Refused calls are never sent, don't use budget, and throw `LiveFetchRefusedError` with a fixed reason, never the URL, headers, body or key.

**Network-free tests** (`geminiLiveFetch.test.ts`, 19): allowed calls forwarded with the right redirect mode; plain HTTP, other hosts, a look-alike host, a subdomain, another port, a user name, user info, `?key=`, a fragment; other models, a `-latest` alias, streaming, other methods, another API version, path traversal, the model list; non-POST, `Request` objects, invalid URLs; separate budgets, refusals not counted. **Mutation checks: 8/8 caught** (following redirects; any host; query, user name, path, method allowed; no budget; budget off by one). The first run missed "user name allowed" (the user-info case also failed on its password), so a user-name-only case was added.

### Live re-run (opted in, within the same budget)

Repeated once, to prove the real SDK's request URLs pass the new allowlist: **4 `countTokens` + 2 generations, both tests passed**, same answers as Session 23.

| Measurement                                                                | Session 23            | Session 24            |
| -------------------------------------------------------------------------- | --------------------- | --------------------- |
| A: production count / with `generationConfig` 500 / 1,000 / reported input | 178 / 178 / 178 / 178 | 178 / 178 / 178 / 178 |
| B: empty-turn count / reported input                                       | 128 / 128             | 128 / 128             |
| Production `countChatTokens`                                               | 238 ms                | 207 ms                |
| Reference counts (500 / 1,000)                                             | not captured          | 87 / 87 ms            |
| Empty-turn `countChatTokens`                                               | not captured          | 84 ms                 |
| 16-token generations (A / B)                                               | 502 / 465 ms          | 593 / 4,196 ms        |

### Results

| Check                                           | Result                                                     |
| ----------------------------------------------- | ---------------------------------------------------------- |
| `yarn test`                                     | **577/577** (558 + 19), in 9 of 10 full runs; see below    |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                |
| Gemini live check (opted in)                    | 2/2, 4 counts + 2 generations                              |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json` |

**Intermittent existing test (not changed here; root cause found and fixed in Session 25):** `auth.route.test.ts` › "checks the rate limit first and validation second" failed once in 10 full runs and passed alone and in the other 9. It sends 10 sequential requests through the local HTTP adapter; neither it nor the route was touched, and the new tests share no state with it. Recorded for a later look; not investigated further here.

### Limitations

- Live evidence is still two runs on two synthetic conversations.
- Still open: aggregate protection for counting before public deployment, manual browser auth smoke tests, and a dedicated Supabase test account.

---

## 2026-12-14 — Session 23 (Task 3.4.3: Gemini token-counting HTTP client)

### Scope

A server-only `countTokens` client, its unit tests, and an opt-in live check. **Not used by `/api/chat` yet**: no route, frontend, Redis, auth, quota, budget or retry change, no dependency. Also:

- `model.ts`: a small `getGoogleApiKey()` accessor (call-time read, trimmed, `ModelConfigurationError` naming the variable, never the value). `getChatModel()` now uses it; its behaviour is unchanged.
- `tokenPolicy.ts`: the comment no longer calls counting "exact"; it is the provider-calculated preflight count.

### 1. Client contract (`src/library/ai/tokenCount.ts`)

```ts
countChatTokens(messages: readonly ModelMessage[], options?: { signal?: AbortSignal }): Promise<TokenCountResult>

type TokenCountResult =
  | { outcome: 'counted'; inputTokens: number; durationMs: number }
  | { outcome: 'unavailable'; errorKind: TokenCountUnavailableKind; httpStatus?: number; durationMs: number }
  | { outcome: 'aborted'; durationMs: number }; // the caller's signal (e.g. client disconnect)
```

- **Request:** `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens` (official reference: https://ai.google.dev/api/tokens), body `JSON.stringify(buildGeminiCountRequest(messages))`, headers `content-type: application/json` and `x-goog-api-key` (never in the URL). Model and endpoint are server constants.
- **Exactly one request, never retried.** `redirect: 'manual'`: a 3xx is a failure, so the key header can't be forwarded and no second request is made. `cache: 'no-store'`.
- **Never throws, never logs.** Results contain only fixed kinds and numbers; the route decides how to log. Tier budgets are not applied here.

### 2. Deadline and cancellation

- **One overall deadline, `TOKEN_COUNT_TIMEOUT_MS` = 1,500 ms**, covering the request, reading the body and validation.
- One `AbortController` per call is aborted by the deadline timer or by the caller's signal; it cancels the real `fetch` (and its body). A separate promise settles the moment it aborts, and the result is decided by racing it against the exchange, so a fetch or body read that ignores the abort still can't hold the result past the deadline.
- **Caller vs timeout:** whichever fires first is recorded (`aborted` vs `unavailable: timeout`); later events don't change it. The abort **reason** is never read.
- An already-aborted caller signal returns `aborted` with no request. Local failures (`unsupported-request`, `configuration`) also make no request.
- A late success or failure after the result is ignored, and a late rejection is caught (never unhandled). The timer is cleared and the caller listener removed on every path. Each call has its own controller and timer, so concurrent counts are independent.
- `withDeadline()` was not reused: it bounds waiting but can't cancel. `AbortSignal.timeout()` was not used: its internal timer can't be controlled by fake timers, and a plain `setTimeout` gives the same behaviour with deterministic tests.

### 3. Response validation

A 2xx body must parse as JSON and be an object (not null, not an array) whose `totalTokens` is a **positive safe integer**; other fields are ignored. Rejected as `invalid-response`: missing, numeric string, negative, **zero**, fractional, `1e400` (Infinity), unsafe integers, null/boolean/object values, null/array/primitive bodies, invalid, truncated or empty JSON.

**Zero is rejected:** every request includes the non-empty system instructions (118 tokens with "Hi"), so zero means a broken reply, and accepting it would let any conversation pass a budget check. Nothing is defaulted to zero. **Non-2xx bodies are never read**, even if they contain a valid-looking `totalTokens`.

### 4. Error classification (`TokenCountUnavailableKind`)

| Kind                  | When                                                    | Request made |
| --------------------- | ------------------------------------------------------- | ------------ |
| `configuration`       | API key missing, empty or whitespace                    | no           |
| `unsupported-request` | the builder rejects the messages (`GeminiRequestError`) | no           |
| `timeout`             | the 1.5 s deadline elapsed (request cancelled)          | yes          |
| `network`             | `fetch` rejected, or the body stream failed             | yes          |
| `redirect`            | any 3xx (or an opaque redirect)                         | yes          |
| `rate-limited`        | HTTP 429 (`httpStatus` 429)                             | yes          |
| `provider-error`      | any other non-2xx (`httpStatus` 100–599)                | yes          |
| `invalid-response`    | 2xx whose body fails validation                         | yes          |
| `unexpected`          | a bug in the module                                     | maybe        |

Exception messages, provider bodies, abort reasons, URLs, keys and content never appear in a result.

### 5. Unit tests (`tokenCount.test.ts`, 57) and mutation checks

- **Success:** exact URL, method, headers and `redirect: 'manual'`; the body equals the builder output (instructions + full conversation, no `generationConfig`); the key is only in the header; counts returned unchanged (1 … `MAX_SAFE_INTEGER`); the key is read at call time; one request.
- **Failures:** missing/empty/whitespace key; unsupported shapes (no request); HTTP 400/401/403/404/429/500/503 (body never read, even with a valid-looking count); 301/302/307/308 and opaque redirects; fetch exceptions; failing body stream; a bug while handling the response; all 19 malformed-body cases. Every failure: exactly one request.
- **Deadline and cancellation (fake timers, deferred promises, no real waiting):** timeout before headers (not at 1,499 ms, yes at 1,500 ms, fetch signal aborted, late success ignored); timeout while the body stalls; late rejection after timeout; caller already aborted; caller aborts during fetch and during the body; caller abort after a timeout changes nothing; listeners and timers cleaned up on every path; concurrent counts independent; each call has its own deadline.
- **Privacy:** sentinel key, visitor text, provider body, exception message and abort reason must not appear in any result; assertions compare booleans with fixed labels, so a failure never prints them.
- **Mutation checks: 19/19 caught**: no timeout; deadline not covering the body; fetch not cancelled; caller cancellation ignored; already-aborted caller ignored; timeout reported as aborted and vice versa; accepting zero, fractional/unsafe, numeric strings, arrays; retry on network failure; retry on 5xx; counting from an HTTP error body; following redirects; key in the URL; timer not cleared; caller listener not removed; unsupported requests sent anyway.

### 6. Live verification (`src/__tests__/live/tokenCount.live.test.ts`, opt-in)

Run with `RUN_GEMINI_LIVE_TESTS=1 yarn test:live src/__tests__/live/tokenCount.live.test.ts`; skipped otherwise (so `yarn test:live` doesn't call Gemini). A forwarding `fetch` counts Gemini calls and refuses to exceed 4 counts / 2 generations. Generations: 16 output tokens, minimal thinking, `maxRetries: 0`. Synthetic content only; only counts, statuses and timings are printed.

**Measured (one run, 4 `countTokens` + 2 generations, all succeeded):**

| Question                                                                                                        | Result                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Omitting `generationConfig`** (3-turn multipart conversation, Serbian Cyrillic, Spanish, CJK, emoji, code) | production client **178**; reference counts with `generationConfig` (500 and 1,000 output tokens, minimal thinking) **178** and **178**; reported `promptTokenCount` of a real generation **178**. **Resolved: no difference** for this shape. |
| **B. A turn with `parts: []`** (an earlier empty assistant reply)                                               | `countTokens` **accepted** (128); generation **accepted** (reported 128), and the generation request really contained `{ role: 'model', parts: [] }`. **Resolved: consistent; no validation or normalization fix needed.**                     |

Timings (informational): production `countChatTokens` 238 ms; 16-token generations 502 ms and 465 ms. The reference-count and empty-turn count timings were recorded but filtered out of my output; I did not re-run Gemini only for them (captured in Session 24's re-run). Equal counts here are evidence for this text-only shape, not a billing guarantee.

### Results

| Check                                           | Result                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------- |
| `yarn test`                                     | **558/558** (501 + 57)                                                            |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                       |
| `next build`                                    | pass                                                                              |
| Research `SHAPE_ONLY=1`                         | 26/26 identical, `RESULT: OK`                                                     |
| `yarn test:live` (infrastructure)               | **50 passed, 3 skipped** (the Auth test-account skip + the 2 opt-in Gemini tests) |
| Gemini live check (opted in)                    | **2/2 passed**, 4 counts + 2 generations                                          |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                        |
| ESLint                                          | not run (pre-existing breakage)                                                   |

### Limitations

- The live answers come from one run on two synthetic conversations.
- `countTokens` pricing and rate limits remain undocumented; count failures will be visible as 503s once integrated.
- **Still open before public deployment:** aggregate protection for counting (it precedes quota reservation). Also still pending: manual browser auth smoke tests and a dedicated Supabase test account.

---

## 2026-12-14 — Session 22 (Task 3.4.2: token policy and Gemini count-request builder)

### Scope

Two pure, server-only modules and their tests. **Neither is imported by `/api/chat` yet**: no route, validation, frontend, Redis, auth, quota, retry or model change, no network client, no new dependency. Installed versions (unchanged): `ai` 7.0.181, `@ai-sdk/google` 4.0.125.

### 1. Token policy (`src/library/ai/tokenPolicy.ts`)

| Tier          | `maxInputTokens` (instructions + full conversation) | `maxOutputTokens` (reasoning + answer) |
| ------------- | --------------------------------------------------- | -------------------------------------- |
| anonymous     | 4,000                                               | 500                                    |
| authenticated | 8,000                                               | 1,000                                  |

- `CHAT_TOKEN_POLICY` uses `as const satisfies { tiers: Record<ChatQuotaTier, ChatTokenLimits> }`, reusing the quota module's `ChatQuotaTier`. A missing or extra tier fails `tsc` (covered by a `@ts-expect-error` test).
- Separate from `CHAT_QUOTA_POLICY`: the quotas count attempts, this bounds one attempt's size.
- The tier must come from `verifyIdentity`, never the request (documented in the module; enforced when the route integrates it).
- `maxInputTokens` is a **provider preflight limit** (Gemini `countTokens` before generation), **not a guaranteed billing cap**. No local estimates, margins or fast path.
- The anonymous output cap equals today's `DEFAULT_MAX_OUTPUT_TOKENS` (500), asserted by a test; current generation behaviour is unchanged.

### 2. Count-request builder (`src/library/ai/geminiRequest.ts`)

`buildGeminiCountRequest(messages: readonly ModelMessage[])` returns the `countTokens` body. Example, for one user message "Hi":

```json
{
  "generateContentRequest": {
    "model": "models/gemini-3.5-flash-lite",
    "systemInstruction": { "parts": [{ "text": "<CHAT_INSTRUCTIONS>" }] },
    "contents": [{ "role": "user", "parts": [{ "text": "Hi" }] }]
  }
}
```

**Transformation, derived from the installed code** (`ai`'s `convertToLanguageModelPrompt` / `convertToLanguageModelMessage`, then `@ai-sdk/google`'s `convertToGoogleMessages`), not assumed:

- Instructions → `systemInstruction: { parts: [{ text }] }`. Model → `models/${CHAT_MODEL_ID}` (generation puts it in the URL).
- **One message → one content**, in order; `user` → `user`, `assistant` → `model`. The SDK merges only consecutive `tool` messages, so **same-role turns are never merged**.
- Each text part → one `{ text }` part, keeping multipart boundaries.
- **Empty text parts are dropped** from content arrays (the SDK filters them). String content becomes one part; an empty **assistant** string is dropped by the provider, an empty **user** string is kept as `{ text: '' }`.
- A message can end with **no parts** (e.g. an earlier user message `''`, or an assistant reply whose only text is `''`; both pass today's validation). It is sent as `parts: []`, exactly as generation sends it. Whether Gemini accepts that is not verified (no calls in this task); if it doesn't, generation already fails the same way today.
- **On the route path**, `parseChatRequest` keeps only text parts, so `step-start` never reaches `convertToModelMessages`, and a multi-step assistant reply stays **one** `model` turn. (Without validation, `convertToModelMessages` splits it into consecutive assistant messages; the builder also handles that.)
- **Rejected with `GeminiRequestError`** (a fixed `reason`, no content in the message): `empty-conversation`, `unsupported-role` (system, tool, unknown), `unsupported-content` (image, file, reasoning, tool call, unknown, non-string text), `unsupported-provider-options` (message or part; e.g. a thought signature would add input the count must not miss).
- Pure: no network, no credentials, inputs not mutated, output shares no objects with the input. `generationConfig` is not included: it carries no input tokens.

### 3. Provider compatibility tests (`geminiRequest.test.ts`)

- The real SDK path runs: `streamText` with the route's settings (`CHAT_CALL_SETTINGS`, `CHAT_INSTRUCTIONS`, `CHAT_TIMEOUT`) and a `createGoogle` provider with a dummy key and a fake `fetch` that records the request and throws. Global `fetch` is stubbed to throw and asserted **never called**: zero external requests.
- For 8 route-shaped fixtures (through `parseChatRequest` → `convertToModelMessages`) and 2 direct `ModelMessage` cases (string contents, empty parts): `contents` and `systemInstruction` must **deep-equal** the captured request; the URL must be `…/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse`.
- **Unexpected fields fail:** the request's top-level fields must be exactly `contents`, `generationConfig`, `systemInstruction`. A new one (`tools`, `cachedContent`, `safetySettings`, …) after an SDK upgrade fails the test instead of being ignored.
- **Non-input settings, both tiers:** `generationConfig` must equal `{ maxOutputTokens: 500 | 1000, thinkingConfig: { thinkingLevel: 'minimal' } }`; apart from it (and the count body's `model`), the two bodies are identical.
- ~~**Assumption to verify in 3.4.3:**~~ **Resolved in Session 23 (no difference).** Session 20's live calibration counted a body that also contained `generationConfig`. The builder omits it, because the output settings carry no input tokens. The live opt-in check in 3.4.3 should confirm the count is unchanged.

### 4. Tests and mutation checks

- `tokenPolicy.test.ts` (4): exact values, both tiers only, anonymous = current default, positive safe integers, compile-time tier completeness.
- `geminiRequest.test.ts` (33): exact payload, model and instructions, role mapping and order, multipart boundaries, same-role turns, empty parts, Unicode/emoji/Serbian/CJK/code/control characters, non-mutation (deep-frozen input), determinism, all rejection reasons (error messages contain no content), client extras stripped by validation, and the provider compatibility tests.
- **Mutation checks (builder): 10/10 caught**: system instructions omitted, a text part dropped, assistant mapped to `user`, empty parts kept, empty assistant string kept, unsupported parts skipped silently, part provider options ignored, system messages accepted, wrong model name, message order reversed.

### 5. Documentation correction

`CHAT_LIMITS` (`chatContract.ts`) said "~4 characters per token, so maxTotalChars ≈ 6k input tokens". Corrected to say the limits are infrastructure safeguards, not token bounds (24k characters measured from about 4.4k to 18.5k tokens). Enforcement unchanged: 4,000 / 8,000 / 24,000 characters, 40 messages, 20 parts, 64 KB body.

### Limitations and assumptions

- Text-only shapes only; tools, files, reasoning parts and thought signatures throw until a later phase supports them.
- Compatibility is proven against the **installed** SDK versions; an upgrade that changes serialization fails these tests, which is the intent.
- ~~`parts: []` contents and counting without `generationConfig` are unverified against the live API (no calls in this task).~~ **Both resolved in Session 23:** Gemini accepts them, and the counts are unchanged.
- Still open: aggregate protection for counting before public deployment (Open items), the manual browser auth smoke tests, and no dedicated Supabase test account.

### Results

| Check                                           | Result                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `yarn test`                                     | **501/501** (464 before + 37 new)                                                        |
| `yarn tsc --noEmit` / `tsc -p scripts/research` | pass / pass                                                                              |
| `next build`                                    | pass                                                                                     |
| Research `SHAPE_ONLY=1`                         | 26/26 identical, `RESULT: OK`                                                            |
| Prettier                                        | pass, except the pre-existing `scripts/jobscout/seen.json`                               |
| ESLint                                          | not run (pre-existing breakage)                                                          |
| Live suites                                     | not run: pure modules, no route or infrastructure change (baseline 50 passed, 1 skipped) |

---

## 2026-12-14 — Session 21 (Task 3.4.1: PR #70 review follow-ups)

The review of PR #70 accepted the research and its scope, and asked for a revised recommendation and a hardened research script. **Research and documentation only:** no route, frontend, Redis, auth, quota or dependency change. Where this session revises Session 20, Session 20's text is struck through and marked.

### 1. Revised counting strategy: `countTokens` for every valid generation request

- **First release:** every request that passes the IP limiter, validation and identity is counted with Gemini's `countTokens` on the exact request body before quota reservation. **No local fast path.**
- **Why not the hybrid (now a possible future optimization):** the fast path relied on "a UTF-8 byte never becomes more than one token". That held in every sample (max 0.77 tokens/byte), but it is an observation on 20 synthetic cases, not a documented property of Gemini's tokenizer. **There is no established upper bound on how far a local estimate can undercount**, so Session 20's claim that the excess would be small is withdrawn. If counting latency or the count quota becomes a problem, the hybrid can be revisited with that risk stated.
- **What the count is, and isn't:**
  - Measured: `countTokens` on the exact body equalled the reported `promptTokenCount` in 20/20 cases (Session 20) and again in this session's 2 live cases.
  - It is a **provider preflight count** of the request we are about to send. Google does not document it as equal to billed usage, and it is not a hard billing limit. The tokens actually billed are what the generation reports (`usageMetadata`), plus every retry.
  - The **input budget** therefore limits what we send, as measured by the provider before sending; the **output limit** (`maxOutputTokens`) is enforced by the provider during generation and includes reasoning tokens.

### 2. Policy (retained)

| Tier          | Max input tokens (instructions + history + new message) | Max output tokens (reasoning + answer) |
| ------------- | ------------------------------------------------------- | -------------------------------------- |
| Anonymous     | 4,000                                                   | 500 (today's default)                  |
| Authenticated | 8,000                                                   | 1,000                                  |

- **Existing character limits are retained initially** (4,000 per user message, 8,000 per assistant message, 24,000 total, 40 messages, 20 parts per message), together with the **64 KB request-body limit**. Session 20's proposal to raise them is withdrawn for the first release.
- **Known consequence:** these infrastructure limits can stop ordinary English conversations before they reach the authenticated 8,000-token budget. Measured: 24k characters of English is about 4.4k tokens, and 32k characters about 5.5k. Dense content (code, JSON, CJK, random strings) can still reach or exceed the budget within the character limits (24k characters of random ASCII was 18,460 tokens), which is exactly what the token budget rejects. Raising the character limits can be decided later, with measurements.
- **Oversized conversations are rejected, not trimmed or summarized.**

### 3. Failure and retry policy

- **Counting unavailable → fail closed with HTTP 503** (timeout, network error, non-2xx, or a reply that fails validation). No generation, no quota reservation.
- **The future counting client (Task 3.4.3) must:**
  - use a bounded timeout (proposed 1.5 s, to be confirmed with route measurements) and **no automatic retries**
  - validate the reply strictly: a JSON object whose `totalTokens` is a non-negative safe integer; anything else is a failure
  - sanitize errors: log only a fixed failure kind and HTTP status, never the provider's message, the request body or the key.
- **Generation retries:** recommend **`maxRetries: 0`** for `streamText` in the route-integration task (3.4.4). Today `maxRetries: 1` lets one reservation cause up to two billable provider calls, and a retried request is no longer bounded by a single count. **Not changed now.**
- **Remaining abuse risk (must be addressed before public deployment):** counting runs **before** quota reservation, so that an over-budget request never uses up an attempt. The consequence is that a client whose generation quota is exhausted can still cause a `countTokens` call on every request that passes the IP limiter (10/min per IP). Counting appears to be free, but it consumes the project's count rate limit, and many IPs together are bounded only by aggregate limits that don't exist yet. Aggregate protection (a global request/spend limit, or a cheap quota pre-check before counting) belongs to the global spending-control work.

### 4. Research script hardening (`scripts/research/geminiTokenCalibration.mts`)

- **Timeouts:** `countTokens` uses `AbortSignal.timeout` (default 10 s, `COUNT_TIMEOUT_MS`, also covering reading the reply); generation uses `timeout: { totalMs: 30_000 }`. Both already used `maxRetries: 0` / no retries.
- **Strict validation:** `countTokens` replies must be JSON objects; `totalTokens` and the generation's raw `promptTokenCount` must be non-negative safe integers. Missing, non-numeric, negative, fractional or unsafe values fail the case with a fixed message.
- **Exit status:** `0` = every case measured and matched; `1` = refused or incomplete (any case failed); `2` = completed, but `countTokens` ≠ reported usage or the request shapes differ. The run ends with a `RESULT:` line saying which.
- **Guard:** the opt-in and production checks run before **and again after** `.env.local` loads (in case it sets `NODE_ENV`). A missing `.env.local` is no longer an exception; the key check reports it.
- **Request shape vs the route:** every case's body is captured twice without sending anything, from the script's `generateText` call and from a `streamText` call with the route's exact settings (`CHAT_CALL_SETTINGS`, `CHAT_INSTRUCTIONS`, `CHAT_TIMEOUT`). The token-bearing fields (`contents`, `systemInstruction`, `tools`, `toolConfig`, `cachedContent`) must be identical; any other unexpected top-level field fails the case. Only `generationConfig` differs (16 vs 500 output tokens), which carries no input tokens.
- **Representative requests:** 6 extra `useChat`-style bodies go through the route's own `parseChatRequest` and `convertToModelMessages`: a single message, a **multipart** user message (3 text parts), an assistant reply with `step-start` and two text parts, an aborted (empty) reply that the route drops, client extras (`metadata`, `system`, `model`, part `state`) that the route strips, and a mixed 9-message history. To load `validation.ts`, which uses the app's `@/` alias, the script registers a Node resolve hook (`module.registerHooks`, built into Node; no dependency).
- **`SHAPE_ONLY=1`** runs the request-shape check with no network calls and no key.

### Verification (measured this session)

| Run                                                        | Provider requests                    | Result                                                                                             |
| ---------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `SHAPE_ONLY=1` (all 26 cases)                              | 0                                    | token-bearing fields identical in 26/26; `RESULT: OK`, exit 0                                      |
| Mutation: route call with altered instructions (temp copy) | 0                                    | `NO: systemInstruction` on every case; exit 2                                                      |
| Forced timeout (`COUNT_TIMEOUT_MS=1`, 1 case)              | 1 count, aborted                     | case error `TimeoutError`, no generation; `RESULT: INCOMPLETE`, exit 1                             |
| Guard: no opt-in / `NODE_ENV=production` / invalid timeout | 0                                    | refused, exit 1                                                                                    |
| Live: "Instructions + Hi" and the 13-turn conversation     | 4 counts + 2 generations (16 tokens) | `countTokens` 118 and 914 = reported usage = Session 20's values; strict validation passed; exit 0 |

Latency samples in these runs (informational, n = 4 counts): `countTokens` 79–232 ms. No new full calibration run was made; Session 20's table stands.

### Unresolved decisions and uncertainties

- Counting timeout value (1.5 s proposed) and the 503 retry guidance for the browser.
- Whether and when to raise the character limits.
- The aggregate protection for counting (above), before public deployment.
- **Not documented by Google (still uncertain):** `countTokens` pricing and its rate limit, and whether its result always equals billed input. Check the billing console and the AI Studio rate-limit page after the first enforced week.
- Node prints a harmless "Reparsing as ES module" warning when the script loads the app's `.ts` modules (the repo's `package.json` has no `"type": "module"`); not changed.

### Results

- `tsc -p scripts/research` 0 errors; app `yarn tsc --noEmit` passes.
- `yarn test` 464/464; Prettier only flags the pre-existing `scripts/jobscout/seen.json`.
- No route code changed, so the live suite and build were not re-run.

---

## 2026-12-14 — Session 20 (Task 3.4.1: token-counting research and calibration)

### Scope

Research, a bounded live experiment and an architecture proposal. **No route, quota, Redis, auth or frontend behaviour changed.** The only new file is a temporary, opt-in research script, `scripts/research/geminiTokenCalibration.mts`:

- It lives outside `src/`, is not imported anywhere, and is excluded from `tsc` (`.mts`) and from the Next build.
- It refuses to run unless `RUN_GEMINI_TOKEN_CALIBRATION=1` is set and `NODE_ENV` is not `production`.
- It can be deleted once this proposal is decided. (Hardened in Session 21.)
- **Type checking:** the script loads the app's `prompts.ts` and `model.ts` dynamically, typed through extension-less type-only imports. Node needs the `.ts` extension, which TypeScript rejects without `allowImportingTsExtensions`. `scripts/research/tsconfig.json` extends the root config, so editors and `tsc -p scripts/research` check it with the project's strict settings (0 errors). A `/// <reference types="node" />` line also loads Node's types when an editor checks the file without any tsconfig. The app's `tsconfig` is unchanged.

Installed versions: `ai` 7.0.181, `@ai-sdk/google` 4.0.125, `@ai-sdk/provider` 4.0.39. Model: `gemini-3.5-flash-lite`.

### 1. What is sent to Gemini today

`streamText` receives:

- `instructions: CHAT_INSTRUCTIONS`, which becomes the request's `systemInstruction` (526 characters).
- `messages: convertToModelMessages(parsed.messages)`, which becomes `contents[]`: the role is `user`/`model`, with one text part per UI text part, and the full client-held history is sent on every turn.
- `generationConfig`, with `maxOutputTokens` 500 and minimal thinking.

The client can't add a system role, tools or files (validation allows text parts only). The only message-format overhead is the role and turn framing, which Gemini's own count includes.

### 2. Counting options (verified)

| Option                      | Status                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Characters (÷ 4)            | Google's guide: "a token is equivalent to about 4 characters". Approximation only; see the measured error below.                                                                                                                                                                                                                                                                                                                            |
| UTF-8 bytes                 | Local and free. ÷ 4 is still unsafe. Bytes ÷ 1 (one token per byte at most) held in every sample (max observed 0.77 tokens/byte), but that is **an empirical observation, not a documented guarantee**.                                                                                                                                                                                                                                     |
| Local Gemini tokenizer      | **Not available for Node/TypeScript.** Google ships `LocalTokenizer` only in the Python Gen AI SDK (plus an older Go Vertex package). For Gemini 3.x it needs the Gemma tokenizer with Transformers and PyTorch, and it downloads its data on first use. Not viable here without a Python service.                                                                                                                                          |
| Gemini `countTokens` (REST) | `POST /v1beta/models/{model}:countTokens`. It accepts `generateContentRequest` (the full request, including `systemInstruction`) or bare `contents`, never both. It returns `totalTokens`. **Not exposed by the installed AI SDK** (no `countTokens` in `ai` or `@ai-sdk/google`), so it means a direct `fetch` (no new dependency) or adopting `@google/genai` (a new dependency; not recommended). It worked for `gemini-3.5-flash-lite`. |

Not stated in the official pages read: countTokens pricing and rate limits, and whether its result equals billed usage. Forum answers (unofficial) say it is free and limited only by requests per minute. **Measured instead (below).**

### 3. Experiment

For each synthetic case, the script works with the exact request body the AI SDK would send:

1. It **captures** that body with a `fetch` that throws before sending, so nothing leaves the process.
2. It calls `countTokens` on it twice, as `generateContentRequest`.
3. It runs **one** real `generateText` with the same body: 16 output tokens, minimal thinking, `maxRetries: 0`.

It compares Gemini's raw `usageMetadata.promptTokenCount`, the SDK's `usage.inputTokens` and the local estimates. Characters are counted as UTF-16 code units, as the server's validation counts them, and include the instructions.

**Provider requests:** 46 `countTokens` (all succeeded) and 23 generations. Three generations failed:

- 2 hit the project's current-tier rate limit after about 17 quick generations (429; the `countTokens` calls in the same window succeeded)
- 1 was my invalid test conversation, which ended on an assistant turn (400). The app's validation forbids that shape. `countTokens` accepted it.

Both re-run successfully. Synthetic content only, and the estimated cost is under $0.05 at paid-tier prices. Raw provider error text is never printed (an early run printed the start of a quota message; fixed).

| Case                                | Chars  | Bytes  | countTokens | Reported input | chars ÷ 4 error | bytes ÷ 4 error | Tokens per char | Tokens per byte |
| ----------------------------------- | ------ | ------ | ----------- | -------------- | --------------- | --------------- | --------------- | --------------- |
| Instructions + "Hi"                 | 528    | 528    | 118         | 118            | +12%            | +12%            | 0.22            | 0.22            |
| Short English question              | 596    | 596    | 128         | 128            | +16%            | +16%            | 0.21            | 0.21            |
| English, 3,900 chars                | 4,426  | 4,426  | 776         | 776            | +43%            | +43%            | 0.18            | 0.18            |
| Serbian (Latin)                     | 4,426  | 4,536  | 1,186       | 1,186          | −7%             | −4%             | 0.27            | 0.26            |
| Serbian (Cyrillic)                  | 4,426  | 7,678  | 1,496       | 1,496          | −26%            | +28%            | 0.34            | 0.19            |
| Spanish                             | 4,426  | 4,494  | 885         | 885            | +25%            | +27%            | 0.20            | 0.20            |
| Chinese                             | 4,426  | 12,226 | 2,337       | 2,337          | −53%            | +31%            | 0.53            | 0.19            |
| Japanese                            | 4,426  | 12,226 | 2,156       | 2,156          | −49%            | +42%            | 0.49            | 0.18            |
| Emoji + symbols                     | 4,426  | 6,286  | 1,793       | 1,793          | −38%            | −12%            | 0.41            | 0.29            |
| TypeScript                          | 4,426  | 4,426  | 1,480       | 1,480          | −25%            | −25%            | 0.33            | 0.33            |
| JSON                                | 3,320  | 3,320  | 1,212       | 1,212          | −32%            | −32%            | 0.37            | 0.37            |
| Markdown                            | 4,426  | 4,426  | 1,510       | 1,510          | −27%            | −27%            | 0.34            | 0.34            |
| Unbroken "x" ×3,900                 | 4,426  | 4,426  | 605         | 605            | +83%            | +83%            | 0.14            | 0.14            |
| Random base64                       | 4,426  | 4,426  | 2,872       | 2,872          | −61%            | −61%            | 0.65            | 0.65            |
| Random printable ASCII              | 4,426  | 4,426  | 3,137       | 3,137          | −65%            | −65%            | 0.71            | 0.71            |
| Random Unicode mix                  | 4,426  | 10,505 | 6,308       | 6,308          | **−82%**        | −58%            | **1.43**        | 0.60            |
| Multi-turn, 13 short turns          | 4,166  | 4,214  | 914         | 914            | +14%            | +15%            | 0.22            | 0.22            |
| Multi-turn, 24k chars (current max) | 24,026 | 24,238 | 4,429       | 4,429          | +36%            | +37%            | 0.18            | 0.18            |
| Multi-turn random ASCII, 24k chars  | 24,026 | 24,026 | **18,460**  | 18,460         | −67%            | −67%            | 0.77            | **0.77**        |
| English, 32k chars                  | 32,562 | 32,562 | 5,544       | 5,544          | +47%            | +47%            | 0.17            | 0.17            |

**Findings:**

- **`countTokens` on the exact request body equalled the reported input usage in 20 of 20 cases**, including the system instruction and multi-turn history, and was identical on repeat. The SDK's `inputTokens` equalled the raw `promptTokenCount` too. This is observed, not a documented guarantee, but it is exact for this text-only shape.
- **Character estimates aren't safe in either direction.** chars ÷ 4 overestimates English by up to 47%, and **underestimates by up to 82%** (random Unicode), 67% (random ASCII), 53% (Chinese), and 25–38% for code, JSON, Markdown and emoji. bytes ÷ 4 underestimates by up to 67%.
- **Worst observed ratios:** 1.43 tokens per UTF-16 code unit and **0.77 tokens per UTF-8 byte**. With byte fallback, a byte can't become more than one token, but Google doesn't document that for Gemini 3.x, so it's **plausible, not established**.
- **Security finding (existing behaviour):** the current limits do **not** bound tokens the way the docs assumed ("24k chars ≈ 6k tokens"). 24k characters of random ASCII is **18,460 input tokens (3×)**, and random Unicode extrapolates to about 34k. This is the cost-amplification case token budgets must close.
- **Instruction overhead:** 118 tokens with "Hi" (the Phase 1 note said about 120).
- **Latency:** `countTokens` median **80 ms** (n = 46, 56–203 ms, local machine). A 16-token generation took a median of about 3 s in the burst run (442–4,338 ms).

### 4. Recommended counting strategy

> **Superseded by Session 21:** the first release counts every valid request with `countTokens`; the hybrid is only a possible future optimization.

~~**Hybrid: a local conservative bound first, an exact provider count only when needed.**~~

1. **Fast path (no network):** `bound = INSTRUCTION_TOKENS + utf8Bytes(conversation) + 8 × messages`.
   - `INSTRUCTION_TOKENS` is the instructions' own count, measured once and pinned with a test.
   - If `bound ≤ budget`, the request is accepted with no count. On all evidence this overestimates (≥ 1.3× here), but it rests on the unproven one-token-per-byte property, so it is called a **conservative estimate**, not a guarantee.
   - ~~The consequence of being wrong is bounded: at most the budget plus the small excess the bound missed, and never more than the infrastructure caps below.~~ (Withdrawn in Session 21: no established bound limits how far a local estimate can undercount.)
2. **Otherwise, the exact path:** call `countTokens` on the request body we are about to send and reject if `totalTokens > budget`.
3. **countTokens unavailable** (timeout 1.5 s, no retries, non-2xx, malformed reply): **fail closed, 503**. Requests that passed the fast path don't depend on it.

**Why not the alternatives:**

- **Local estimation only:** under-counts by up to 82%, or must use bytes ÷ 1, which would reject ordinary English 5× too early.
- **Count every request:** exact and simplest, but every request then depends on a second provider call (+≈ 80 ms, and its per-minute quota). The hybrid keeps short, ordinary chats off that path. **If you prefer simplicity, "count every request" is an acceptable alternative.**

**Building the body:** don't capture it through a throwing `fetch` in production (that's a research technique). For text-only chats, a small pure function maps the `ModelMessage[]` (already produced for `streamText`) plus the instructions to `{ systemInstruction, contents }`. A unit test proves it equals the body the SDK sends, captured through a fake `fetch`; that equality is what makes the count exact. Revisit this when tools or files arrive. It uses a direct REST call with the existing API key, server-side only, and no new dependency.

**Abuse protection for the count call:**

- It runs only after the IP limiter, validation and identity, and only for requests whose bound exceeds the budget.
- The IP limiter (10/min) bounds count calls per IP. The payload is bounded by the body limit (64 KB) and the character caps.
- Counting doesn't consume a generation attempt. That's deliberate (a rejected request shouldn't cost quota), and the IP limiter is the guard.
- A spike that exhausts the project's count quota degrades only near-limit requests (503), never the fast path.

### 5. Proposed policy

| Tier          | Max input tokens (instructions + history + new message) | Max output tokens (reasoning + answer) |
| ------------- | ------------------------------------------------------- | -------------------------------------- |
| Anonymous     | 4,000                                                   | 500 (today's default)                  |
| Authenticated | 8,000                                                   | 1,000                                  |

**Evaluation:**

- The values are reasonable. At paid Standard prices, the worst case per request is about $0.0025 anonymous and $0.0049 authenticated, so with the daily quotas about **$0.012/day per anonymous subject** and **$0.15/day per user**.
- `maxRetries: 1` can double a failing request's provider cost (see Open items).
- Today an anonymous request can already cost 18k+ input tokens; the budget cuts that to 4k.

**Character limits:**

- **Today's 24k total characters will usually stop authenticated users from reaching 8,000 tokens with ordinary English.** Measured on our English test passages: about 32k characters was 5.5k tokens, so 8k tokens would take roughly 45k characters. These are empirical densities (~0.17–0.21 tokens/char) for those passages, not an upper bound: other English text, such as text with many numbers, names or rare words, can be denser.
- ~~**Proposal:** keep character limits as **infrastructure safeguards only**, sized to bound work and payload, not cost: per user message 8,000; per assistant message 16,000; total 48,000; messages 40.~~ (Superseded in Session 21: the existing limits are retained initially.) The 64 KB body limit stays the outer cap, and the token budget becomes the semantic limit.
- The values are open for review. The client-side `checkCanSend` mirror changes with them.

**No trimming or summarizing in the first release:** over-budget conversations are rejected, and the user clears the chat or shortens the message.

### 6. Proposed lifecycle and error contract

**Lifecycle:**

1. Development-only and method guards; disconnect listener.
2. IP limiter.
3. Validation (infrastructure character caps).
4. Verified identity.
5. **Server-selected policy** (tier → input and output budgets).
6. Model resolution and `convertToModelMessages`.
7. **Token check:** the fast-path bound, else `countTokens`. Reject over budget; 503 if counting is unavailable.
8. Disconnect check.
9. Quota reservation.
10. Disconnect check.
11. `streamText` with the tier's `maxOutputTokens`.

Counting happens before reservation, so an over-budget request never uses up a daily attempt.

**Error contract:**

- **Status:** HTTP **413**.
- **Body:** `{ error: 'Conversation too long', code: 'input_budget_exceeded', maxInputTokens }`.
- **`CHAT_ERROR_CODES`** gains `input_budget_exceeded`.
- **Frontend:** 413 is already in `REJECTED_STATUS_CODES`, so the existing composer recovery (message restored, removed from history, no Retry) and the "too long… shorten it or clear the chat" copy work **without frontend changes**. Code-specific copy can follow later.
- **Privacy:** the actual token count is not returned (no need, and less to probe).
- **Logs:** `tier`, `path` (`bound` | `counted`), `inputTokens` (counted path only), `budget`, `durationMs`. Never content.

### 7. Trade-offs

- **Security:** the budget closes the token-amplification gap above.
  - The fast path's correctness rests on an empirical property; the counted path is exact for this shape.
  - The count call adds a provider dependency that fails closed only for near-limit requests.
  - Client-held history is still client-controlled (Phase 4), so the budget limits size, not authenticity.
- **Cost:** `countTokens` appears free (unofficial; to confirm in the billing console after the first enforced week).
- **Reliability:** +≈ 80 ms only on the counted path. Its own per-minute quota is not documented, so monitor 503s caused by counting.

### 8. Proposed implementation phases (each to be approved separately)

- **3.4.2 — Policy and body builder.**
  - `CHAT_TOKEN_POLICY` (tiers, budgets, overhead constants) and the pure `ModelMessage[]` → `generateContentRequest` builder.
  - A test proving it equals the SDK's captured body, the fast-path bound, and the infrastructure character caps.
  - No route change.
- **3.4.3 — Count client:** `countChatTokens()` with a direct REST call, deadline, no retries, a validated reply and classified failures. Unit tests with a fake `fetch`, plus one opt-in live check.
- **3.4.4 — Route integration:** the lifecycle above, a tier-specific `maxOutputTokens`, the 413 contract, logs, route tests and mutation checks.
- **3.4.5 — Frontend copy and live measurement:** optional code-specific copy, plus live route measurements of both paths.

### Unresolved decisions (for review)

> **Resolved in Session 21 (PR #70 review):** count every request; 503 when counting is unavailable; keep the existing character limits; recommend `maxRetries: 0` at route integration. Decision 4 no longer applies (no local bound).

1. Hybrid or count every request.
2. On count failure: 503 (proposed) or accept when the byte bound passes (it already does by definition) and reject otherwise.
3. The new infrastructure character caps.
4. The per-message overhead constant (8 is a margin, not measured per turn).
5. Whether to keep `maxRetries: 1`, given the doubling in worst-case cost.

### Official references

- Gemini API, "Understand and count tokens": https://ai.google.dev/gemini-api/docs/tokens (served from `aistudio.google.com/docs/tokens`)
- Gemini API reference, `models.countTokens`: https://ai.google.dev/api/tokens (served from `aistudio.google.com/api-reference/tokens/count-tokens`)
- Google Cloud, "List and count tokens" (the local tokenizer is in the Python SDK): https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/list-token
- Google Cloud generative-ai sample, local token counting (needs a first-run download): https://github.com/GoogleCloudPlatform/generative-ai/blob/main/gemini/token-counting/local_token_counting.ipynb

### Results

`yarn test` 464/464; `tsc` passed; Prettier only flags the pre-existing `scripts/jobscout/seen.json`. No route code changed, so the live and build suites were not re-run for this research-only session.

---

## 2026-12-14 — Session 19 (Task 3.3.4: PR #69 review follow-ups)

The PR #69 review found the architecture, Redis isolation, quota verification and measurement approach sound, and asked for five focused fixes. Only `src/__tests__/live/chatRoute.live.test.ts` and this log changed. No production code, policy or dependency changed.

### 1. The daily test no longer misjudges UTC midnight

- **Before:** the expected Retry-After came from the seeding timestamp with a fixed ±5 s tolerance. A correct reply after a real midnight (≈ 86,400 s) would have failed against an expectation of ≈ 2 s.
- **Now:** Redis `TIME` is read just before and just after **each** measured request (tagged `setup`, so excluded from metrics). The reply must lie in `dailyRetryRanges(before, after)`:
  - **Same UTC day:** one exact interval, `[ceil((M − after)/1000), ceil((M − before)/1000)]`, where M is the next 00:00 UTC.
  - **Across a midnight:** one interval per side (≈ 1 s before it, ≈ 86,400 s after it), with nothing in between. The crossing is logged.
- Both seeded counters (today and tomorrow, 300 s TTL, so they survive 00:00) must still equal the limit, and the minute log must be empty.

### 2. The admission count handles a midnight rollover

- The counter and the minute log are read **between** two Redis `TIME` reads.
- **Same day:** the daily count is exactly 1.
- **Rollover:** the old day's key may already have expired at 00:00 (`EXAT`), so only `old + new ≤ 1` is asserted and the event is logged. This follows `chatQuota.live.test.ts`.
- **Always:** the minute log `ZCARD` is exactly 1 (it doesn't depend on midnight).
- The route path still uses Redis's own clock; nothing is simulated.

### 3. Terminology

The row is now **"first measured chat request (anonymous)"**. Redis setup calls (TIME) precede it, so it does not measure connection, DNS or TLS establishment. Session 18's wording is corrected above. Simulated authenticated identity and genuine Supabase verification are still reported separately.

### 4. No credential exposure on failure

- **Privacy test:** every sensitive value (IPs, `/64` subjects, IP and user pseudonyms, user IDs, tokens, the test key prefix, both HMAC secrets, the Upstash token and URL) gets a fixed label. The assertion compares only the list of leaked **labels**, so a failure prints `user ID #3`, never the value or the captured logs.
- **Isolation test:** key-prefix and secret checks are now booleans with fixed messages.
- **`afterAll`:** `vi.unstubAllGlobals()` now runs in `finally`, so the network instrumentation is removed even if cleanup or reporting throws. The final assertions use fixed messages.

### 5. Concurrent measurements are aggregate only

`send()` attributes network calls and the provider start by array offset, which is only valid for **sequential** requests. Concurrent requests now pass `{ concurrent: true }`, which leaves per-request calls empty and the provider start unset. The batch table reports only aggregate Upstash HTTP counts, EVAL fallbacks, provider calls (= the limit) and client-measured totals. Per-request network attribution under concurrency is a documented non-goal.

### Deterministic boundary coverage (no network, no waiting for midnight)

There are 4 new tests of `dailyRetryRanges` in the same file:

- same-day intervals, including exactly 00:00 and 1 ms before it
- a crossing of midnight that accepts 1 s and 86,400 s but rejects 0, 2, 43,200, 86,399 and 86,401
- a wider crossing
- a reproduction showing that the old ±5 s rule would reject a correct post-midnight reply
- invalid intervals.

### Results

| Check                          | Result                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `chatRoute.live.test.ts` alone | **16/16**, 3 consecutive runs, plus the full live run; 162 keys recorded, **0 remaining**, **0 isolation violations** each time |
| `yarn test:live`               | **50 passed, 1 skipped** (34 + 16; the skip is the existing Auth test-account case)                                             |
| `yarn test`                    | **464/464**                                                                                                                     |
| `yarn tsc --noEmit`            | Passed                                                                                                                          |
| `prettier --check .`           | Only the pre-existing, untouched `scripts/jobscout/seen.json`                                                                   |

**Corrected and current measurements:**

- **First measured chat request:** run medians 81 / 70 / 67 / 66 ms total (the 3 standalone runs plus the full live run).
- **Full category table, captured for the full live run only** (medians, n as in Session 18):
  - anonymous admitted 55 ms (IP limiter 22, quota 21)
  - authenticated admitted (simulated) 56 ms
  - minute-limited 46 ms, daily-limited 45 ms
  - IP-limited by Redis 24 ms, block cache 1 ms
  - forged token → 401 with real Supabase 68 ms (Supabase 47 ms).
- **Concurrent batches** (aggregate only): anonymous ×6 in 52–61 ms wall time, authenticated ×8 in 56–77 ms, across 4 runs.
- All within the Session 18 ranges. Upstash HTTP per request, EVAL fallbacks (0) and the billable-command **estimates** are unchanged.

**Remaining limitations** are unchanged from Session 18: a local adapter rather than Vercel, no genuine-session measurement without a Supabase test account, and small samples.

---

## 2026-12-14 — Session 18 (Task 3.3.4: live end-to-end quota verification and measurement)

### Scope

Testing and measurement only. No production code changed: the route, its development-only guard, the limiter, the quota store, Lua, the policy, authentication and the frontend are untouched. No new dependencies. New file: `src/__tests__/live/chatRoute.live.test.ts` (12 tests, part of `yarn test:live`; 16 after the Session 19 review fixes).

### Test architecture

The suite runs the real `/api/chat` handler on the local `node:http` adapter (`helpers/apiServer.ts`). That is **not** Next.js or a Vercel deployment: no Next middleware, body-parser limits or Vercel edge/network hops.

| Dependency                                                          | Status                                                                                                         |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Route handler, its order of checks, error contract                  | **Real**                                                                                                       |
| IP limiter (`@upstash/ratelimit`) and its in-memory block cache     | **Real**                                                                                                       |
| Quota store and Lua script, `@upstash/redis` over HTTPS, Redis time | **Real** (live Upstash, us-east-1)                                                                             |
| `verifyIdentity` → Supabase Auth                                    | **Real** for anonymous requests and forged tokens                                                              |
| Authenticated identity                                              | **Simulated:** a sentinel bearer token maps to a random user ID (no Supabase test account is configured)       |
| Client IP                                                           | **Simulated:** `x-real-ip` with `VERCEL=1` / `VERCEL_ENV=preview` stubbed in-process, restored after each test |
| Model                                                               | **Mocked:** a deterministic AI SDK `MockLanguageModelV4`. No Gemini call; requests to Google are blocked       |
| Key namespace                                                       | **Mocked:** `getKeyNamespace` pinned to `nicode:test` (see Isolation)                                          |

**Authenticated coverage:** the authenticated _tier_ is exercised end to end against real Redis, but genuine Supabase sessions are not. Real Supabase coverage here is the 401 for well-formed forged tokens. The existing live Auth suite (and its documented skip) is unchanged.

### Isolation and cleanup

- **Namespace:** the route must run with `NODE_ENV=development` (its guard is kept), which would normally key everything under `nicode:development:`, where real development counters live. A test-only `vi.mock` of `getKeyNamespace` pins it to `nicode:test`.
- **Temporary secret:** a random 32-byte HMAC secret for each run. No pseudonym can match a real visitor's, and the first test asserts that it is in use and differs from the configured one.
- **Fetch guard, asserted before any route traffic:** every Upstash command passes a guard that **throws instead of forwarding** if:
  - any key falls outside `nicode:test:`
  - the command is not on a small allowlist
  - a non-`TIME` command has no key.

  A deliberate `nicode:development:` probe is refused with no request sent.

- **Recording and cleanup:** only keys this suite actually sent are recorded. `afterAll` deletes exactly those (`DEL` in chunks; no SCAN, FLUSH or patterns), then checks `EXISTS` = 0. It runs even when a test failed. The guard's own violation counter must be 0.
- **Measured traffic:** seeding, verification reads and cleanup are tagged `setup` and excluded from all measurements.
- **Logs:** route logs are captured, and the last test checks that none contains an IP, `/64` subject, user ID, token, pseudonym, `nicode:test:` key, the temporary secret or the Upstash token. The suite prints only counts and timings.
- **Results:** 162 keys recorded per run, **0 remaining** after cleanup, **0 isolation violations**, on all 4 runs (and the full live run).
- **Bounded traffic:** about 75 route requests per run, about 135 request-path Upstash HTTP calls, and 29 setup commands.

### Functional verification (all against live Redis, real Redis time)

- **Admitted, anonymous (7) and authenticated (6):**
  - 200 with streamed text.
  - Exactly one IP-limiter `EVALSHA` and one quota `EVALSHA`, in that order, with both finished **before the provider started** (timestamps at the fetch boundary versus the mock's `doStream`).
  - Exactly one reservation: the day counter equals 1, read on Redis's day; a real midnight in between is handled.
  - Anonymous requests went through the real `verifyIdentity` path (no credentials).
- **Minute limits:** anonymous → exactly 2, then `rate_limited` (minute log ZCARD = 2); authenticated → exactly 5, then `rate_limited` (ZCARD = 5). Retry-After header equals the body, within (0, 60].
- **Daily quota:** Redis's current and next day were seeded at 5 (anonymous) or 30 (authenticated) with a 300 s TTL.
  - The result is `daily_quota_exceeded`, with Retry-After equal to the body and within 5 s of Redis's next midnight.
  - The counter is unchanged and the minute log is empty, so the rejections wrote nothing.
- **Outer IP limiter:** 10 fresh simulated users from one IP → 10 admitted. The 11th gets `rate_limited` from the IP limiter: one limiter call, **no quota call**, no provider call. 3 more are served from the block cache with **0 Upstash calls**. The test waits if fewer than 15 s remain in the limiter's fixed window, so the window boundary can't blur the count.
- **Concurrency:**
  - 6 parallel anonymous requests → exactly 2 admitted, 4 `rate_limited`.
  - 8 parallel requests from one user → exactly 5.
  - In both, the minute ZCARD and the provider-call count equal the limit.
- **Real Supabase:** a well-formed forged token → **401** with one Auth call and no reservation.
- **No rejected request reached the provider.**

### Latency (informational; no thresholds asserted)

Local machine → Upstash us-east-1 and Supabase; local HTTP server, mock model with no artificial delay. The values below are **medians across 4 runs**; each cell gives the spread of the run medians, and within a run n per category is 1–7. **p95 isn't reported:** with n ≤ 7 per run it would just be the maximum.

| Category (n per run)                       | Total HTTP ms | First text ms | IP limiter ms | Quota ms | Supabase ms | Upstash HTTP / request |
| ------------------------------------------ | ------------- | ------------- | ------------- | -------- | ----------- | ---------------------- |
| First measured chat request, anonymous (1) | 66–145        | 60–139        | 17–99         | 15–19    | —           | 2                      |
| Anonymous admitted (6)                     | 46–54         | 43–51         | 16–21         | 20–22    | —           | 2                      |
| Authenticated admitted, simulated (6)      | 51–58         | 48–56         | 20–23         | 20–23    | —           | 2                      |
| Minute-limited (5)                         | 42–46         | —             | 18–21         | 21       | —           | 2                      |
| Daily-limited, seeded (6)                  | 43–45         | —             | 19–20         | 19–21    | —           | 2                      |
| IP-limited by Redis (1)                    | 22–28         | —             | 19–25         | —        | —           | 1                      |
| IP-limited from block cache (3)            | 0.4–1.3       | —             | —             | —        | —           | **0**                  |
| Forged token → 401, real Supabase (3)      | 76–178        | —             | 18–21         | —        | 54–154      | 1                      |
| Concurrent anonymous ×6 (wall)             | 61–65         |               |               |          |             | 12 total               |
| Concurrent authenticated ×8 (wall)         | 58–87         |               |               |          |             | 16 total               |

- ~~**First vs. warm:** the first request in the process opens the Upstash connection…~~ **Corrected in Session 19:** this row is the _first measured chat request_. Redis setup calls (TIME) run before it, so it does **not** capture connection establishment, DNS or TLS. Its 99 ms IP-limiter outlier in one run is unexplained network variance.
- **Overhead of admission:** two sequential Upstash round trips of about 20 ms each, so **≈ 40 ms** of the ≈ 50 ms admitted total, before the provider starts. Signed-in users will add a real Supabase `getUser` (≈ 35–230 ms observed for the forged-token rejections, which are network bound and highly variable).
- **Concurrency:** parallel requests complete in about one request's time: the round trips overlap, and the script's atomicity gives exact counts without serializing the client.

### Redis traffic: measured HTTP vs. estimated billing

**Measured:** Upstash HTTP requests, at the fetch boundary, request path only.

- 2 per admitted, minute-limited or daily-limited request.
- 1 per Redis IP rejection or Auth rejection.
- **0 for block-cache rejections.**
- **EVAL fallbacks observed: 0** (both scripts were already cached on the server). A NOSCRIPT miss would add one HTTP request; it isn't forced, because that needs `SCRIPT FLUSH`, which would affect the shared database.

**Estimated:** billable Redis commands. These are inferred from the scripts and **not measured**: Upstash's `INFO` counters were found unreliable in Session 8.

| Outcome                     | IP limiter                                                                       | Quota                                 | Total (estimate) |
| --------------------------- | -------------------------------------------------------------------------------- | ------------------------------------- | ---------------- |
| Admitted                    | 4 (EVALSHA, GET, GET, INCRBY), +1 PEXPIRE on the first request of an IP's window | 8                                     | **12–13**        |
| Minute-limited              | 4–5                                                                              | 4 (EVALSHA, TIME, GET, ZRANGEBYSCORE) | 8–9              |
| Daily-limited               | 4–5                                                                              | 3 (EVALSHA, TIME, GET)                | 7–8              |
| IP-limited by Redis         | 3 (EVALSHA, GET, GET)                                                            | —                                     | 3                |
| IP-limited from block cache | 0                                                                                | —                                     | 0                |
| 401 / invalid body          | 4–5                                                                              | —                                     | 4–5              |

This confirms the earlier "~12 per admitted request" (13 for an IP's first request in a 60 s window).

**To check real billing:** note the "Commands" counter on the Upstash database page, run `yarn test:live` with no other traffic, then read it again. Divide by the per-run counts above (about 75 route requests, 29 setup commands, plus the other live suites). Dashboard counters can lag by minutes.

### Results

| Check                          | Result                                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `yarn test`                    | **464/464** (unchanged; the new suite is live-only)                                 |
| `chatRoute.live.test.ts` alone | **12/12**, 4 consecutive runs; 0 keys left; 0 isolation violations                  |
| `yarn test:live`               | **46 passed, 1 skipped** (34 + 12; the skip is the existing Auth test-account case) |
| `yarn tsc --noEmit`            | Passed                                                                              |
| `next build`                   | Passed                                                                              |
| `prettier --check .`           | Only the pre-existing, untouched `scripts/jobscout/seen.json`                       |
| ESLint                         | Not run: still broken (pre-existing, see Tooling)                                   |

No implementation defect was found.

### Limitations and observations

- **The local adapter isn't production:** no Vercel network hops, no cold serverless starts, no co-location. Deployed latency depends on Vercel-to-Upstash region placement. Choose the same region (us-east-1) for the function.
- **Real-session authenticated latency isn't measured**, because there's no test account. The forged-token numbers show Supabase's cost (35–230 ms), which a signed-in request pays on top of the anonymous path. The deferred `getClaims()` idea (local JWT verification, Session 11) would remove most of it.
- **Bottleneck:** two sequential Upstash round trips. They can't be merged: the identity is verified between them, and the outer limiter is meant to protect Auth. Overlapping the IP check with Auth would save about 20 ms for signed-in users, at the cost of an Auth call per IP-limited request. Not recommended now.
- Timings are a handful of samples from one machine; treat them as orders of magnitude.

---

## 2026-12-14 — Session 17 (Task 3.3.3: frontend quota handling)

### Scope

Only the browser's handling of the structured 429s from Session 15. Nothing changed in the route, Redis, Lua, the quota policy, authentication or token limits. No new components, state, timers, counters or dependencies. **`useChatSession.ts` is unchanged:** its recovery already keys off the 429 status through `isRejectedRequest`, whatever the code, and the new tests confirm it.

### Parsing (`src/library/chat/messages.ts`)

- `readRetryAfterSeconds` is replaced by **`readRateLimitDetails(responseBody)`**, which `describeRateLimit` calls once per error. It returns `{ code?, retryAfterSeconds? }`, each field present only when valid:
  - **Body:** malformed JSON, `null`, primitives and arrays → `{}`.
  - **`code`:** kept only if it is one of `CHAT_ERROR_CODES` (imported from the shared contract, matched exactly, so `DAILY_QUOTA_EXCEEDED` is unknown). Anything else is dropped.
  - **`retryAfterSeconds`:** a number, an integer, > 0, and ≤ the maximum for the code. The maximum is **86,400 only for an allowlisted `daily_quota_exceeded`**; otherwise it is 3,600, as before. A missing or unknown code can't unlock the daily range.
  - The server's `error` text and any other field are never read.
- **Older bodies without a code** still work: they get the short-term message and the 3,600 s cap.
- The explicit array check is a no-op for behaviour (an array has no own `code` or `retryAfterSeconds`); it is kept because it states the intent.

### Messages

| 429 body                                            | Banner                                                                                                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `rate_limited`, missing or unknown code, valid wait | `You're sending messages too quickly. Your message is back in the box — try again in about 17 seconds.` (unchanged)                             |
| Same, no valid wait                                 | `… try again in a moment.` (unchanged)                                                                                                          |
| `daily_quota_exceeded`, valid wait                  | `You've reached your daily message limit. Your quota resets at midnight UTC, in about 6 hours and 20 minutes. Your message is back in the box.` |
| `daily_quota_exceeded`, missing or invalid wait     | `You've reached your daily message limit. Your quota resets at midnight UTC. Your message is back in the box.` (no invented duration)           |

**`formatWaitDuration(seconds)`** is used for the daily message only; the short-term message keeps its seconds:

- Under 60 s → seconds.
- Otherwise the wait is **rounded up** to the minute and shown as minutes, hours, or "H hours and M minutes". So 61 s → "2 minutes", 3,541 s → "1 hour", and 86,341–86,400 s → "24 hours". The wait is never understated.

### Recovery (unchanged code, now covered for both quota codes)

On a quota 429 the effect in `useChatSession` removes the rejected user turn from history and keeps the earlier turns. It merges the text back into the composer ahead of any newer draft, once per error object, and offers no Retry. Nothing is resent automatically. Sending again after the server admits requests clears the banner and continues the conversation.

### Tests

- **`messages.test.ts`:**
  - Every earlier `readRetryAfterSeconds` case kept, now via `readRateLimitDetails(...).retryAfterSeconds`.
  - The full-object parser cases: malformed or partial JSON, `null`, numbers, strings, arrays, `{}`, error-only bodies, each code alone, unknown, numeric and array codes, and string, negative, boolean and `1e400` waits.
  - Boundaries 1 / 60 / 3,600 / 3,601 / 86,400 / 86,401 for `rate_limited`, `daily_quota_exceeded` and no code.
  - Daily message with a valid wait, a missing or invalid wait, `rate_limited` / missing / unknown / wrong-case codes, and a hostile body (HTML, `SECRET`, extra fields) never shown.
  - `formatWaitDuration`: 15 cases from 1 s to 86,400 s.
- **`useChatSession.test.tsx`, `ModelChat.test.tsx`:**
  - The quota-store mock now takes a per-test decision (reserved by default), so **the real route** sends a genuine minute or daily 429.
  - **Hook** (both codes): exact banner text; history back to the earlier turns; draft `Second question\n\nTyped meanwhile` restored once; `canRetry` false; no resend after 200 ms (still 2 requests); no provider call; then recovery with an empty draft and no error.
  - **Component** (both codes): banner, composer restored, the message gone from the conversation, no Retry button, no resend, no provider call, then a successful send that clears the banner.
  - Existing assertions were not changed.
- **Mutation checks** on `messages.ts`, 9 applied one at a time, **8 caught**:
  - Caught: an unknown code unlocking the daily range; any string accepted as a code; minutes rounded down; daily message ignored; fractional waits accepted; no upper bound; server body shown; duration invented.
  - Not caught: the array check (equivalent, see above).

### Results

| Check                | Result                                                          |
| -------------------- | --------------------------------------------------------------- |
| `yarn test`          | **464/464** (19 files; up from 410)                             |
| `yarn test:live`     | **34 passed, 1 skipped** (unchanged baseline; Supabase healthy) |
| `yarn tsc --noEmit`  | Passed                                                          |
| `next build`         | Passed                                                          |
| `prettier --check .` | Only the pre-existing, untouched `scripts/jobscout/seen.json`   |
| ESLint               | Not run: still broken (pre-existing, see Tooling)               |

### Remaining limitations

- **The wait isn't updated while the banner is open** (no countdown, by design). It reflects the moment of rejection.
- **Daily copy is generic for both tiers.** It doesn't suggest signing in for a higher allowance; that's a product decision for later.
- **A 429 from the IP limiter** shows the short-term message. It can't be told apart from the tier minute limit (both are `rate_limited`), which is intended.
- The manual browser auth smoke tests from 3.2 are still pending.

---

## 2026-12-14 — Session 16 (Task 3.3.2 final review verification, PR #67)

The independent review of PR #67 found no blocking defects. The architecture, lifecycle, quota enforcement, error contract and cancellation handling are approved. Before merging, this session checked the outstanding live Supabase failures.

### Live Supabase verification

- **`yarn test:live` on the feature branch: 34 passed, 1 skipped** (the skip was already there), with 4 of 4 files passing. The quota live run admitted 2 of 20 concurrent anonymous requests.
- **The 526 has cleared.** `/auth/v1/user` with a bad token now returns a normal **403** (it returned 526 in Session 15), and `/auth/v1/.well-known/jwks.json` returns **200**. A separate run of `auth.live.test.ts` also passed: 2 passed, 1 skipped.
- **The clean `dev` baseline (7069c39) passes the same unchanged suite:** 2 passed, 1 skipped. It ran in a temporary `git worktree` (removed afterwards, along with its copied env files), so local changes were untouched.
- **Conclusion:** the Session 15 failures came from Supabase (an upstream 526 SSL error), not from this PR. Both the baseline and the feature branch pass now. Nothing was disabled, skipped or worked around: no SSL verification change, no auth change, no test change.

### Optional test: disconnect during message conversion

- **Deterministic, test-only:** `quota.route.test.ts` wraps the real `convertToModelMessages` in a `vi.mock('ai')` that can be held open (`conversion.gate`). The test holds conversion, disconnects the client, waits for the server to see the close, then releases it.
- **Asserts:** model resolved, **no quota call**, nothing counted, no provider call, and the "before generation" log line.
- **Mutation checks:** removing the step-9 guard now fails exactly this test, and removing the post-reservation guard fails only its own test. Route mutations caught: **11 of 11** (up from 10).
- No production code changed.

### Results

| Check                | Result                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `yarn test`          | **410/410** (409 + the conversion-disconnect test)                                                           |
| `yarn test:live`     | **34 passed, 1 skipped** (feature branch); live Auth suite: 2 passed, 1 skipped on both `dev` and the branch |
| `yarn tsc --noEmit`  | Passed                                                                                                       |
| `prettier --check .` | Only the pre-existing, untouched `scripts/jobscout/seen.json`                                                |

Also recorded: provider retries as a consideration for the future global spend limit (see Open items → Phase 3).

---

## 2026-12-14 — Session 15 (Task 3.3.2: quota integration into `/api/chat`)

### Scope

Route integration only. No frontend changes, no changes to the Lua script or `CHAT_QUOTA_POLICY` (no integration defect was found), no token budgets or spend controls, and no new dependencies. `/api/chat` is still development-only.

### Request lifecycle (`src/pages/api/chat.ts`)

1. Development-only (404) and method (405) guards.
2. Disconnect listener registered before the first `await`.
3. **The canonical IP subject is resolved once** (`resolveRateLimitSubject`) and reused for the IP limiter and the anonymous quota. `enforceRateLimit` now takes the subject instead of the request.
4. Per-IP limiter, unchanged (10/min, fail closed).
5. Request validation (400).
6. `verifyIdentity` (401 / 503 / 500).
7. Disconnect check (the existing one, kept so a disconnect during Auth still skips everything after it).
8. **Non-billable preparation:** `getChatModel()` and `convertToModelMessages()` (moved out of the `streamText` call). A failure here returns 500 and **reserves nothing**.
9. Disconnect check.
10. **`reserveChatQuota`**, exactly once. Anonymous visitors: `{ tier: 'anonymous', ipSubject }`. Authenticated visitors: `{ tier: 'authenticated', userId }`, where `userId` comes only from `verifyIdentity`. Nothing in the request body or headers selects the tier, the subject or the limits.
11. Disconnect check: a client that left **during** the reservation gets no generation. The attempt stays consumed (no refunds), and the route logs `[chat] client disconnected after quota reservation`.
12. `streamText` as before. A provider failure, timeout or Stop after this point still counts as an attempt.

Step 9's check (between conversion and reservation) ~~has no test that can pin a disconnect inside that short async window~~. **Covered in Session 16** with a deferred mock of `convertToModelMessages` (test-only, no production change).

### HTTP error contract (`src/library/ai/chatContract.ts`, browser-safe)

- `ChatErrorResponse` is `{ error, code?, retryAfterSeconds? }`, and `CHAT_ERROR_CODES = ['rate_limited', 'daily_quota_exceeded']` is the allowlist the frontend will use in 3.3.3.

| Rejection                         | Status | `code`                 | `error`                       | Retry-After (header = body)                 |
| --------------------------------- | ------ | ---------------------- | ----------------------------- | ------------------------------------------- |
| Per-IP limiter                    | 429    | `rate_limited`         | `Too many requests`           | Estimate: end of the limiter's fixed window |
| Tier minute limit                 | 429    | `rate_limited`         | `Too many requests`           | Exact (Redis clock): oldest entry leaves    |
| Tier daily quota (takes priority) | 429    | `daily_quota_exceeded` | `Daily message limit reached` | Exact (Redis clock): seconds to 00:00 UTC   |
| Quota `configuration` error       | 500    | —                      | `Server configuration error`  | —                                           |
| Any other quota unavailability    | 503    | —                      | `Service unavailable`         | —                                           |

- Every 429 goes through one helper (`sendTooManyRequests`), so the header, `code` and `retryAfterSeconds` can't drift apart.
- The `ChatErrorResponse` doc now separates the IP limiter's estimate from the quota store's exact values. An exact value can still be rejected by the other limit or lose to a concurrent request.
- No Redis error text, key, pseudonym, identifier or configuration detail reaches a response.

### Observability

Each reservation decision is logged with allowlisted fields only:

- `[chat] quota reserved` (info): `tier`, `clockSkewMs`, `durationMs`.
- `[chat] quota limited` (info): `tier`, `limit` (`minute` | `daily`), `retryAfterSeconds`, `clockSkewMs`, `durationMs`.
- `[chat] quota unavailable` (error): `tier`, `errorKind`, `durationMs`.

There's never an IP, user ID, HMAC, Redis key, token or message content. The completion log is unchanged. `dailyUsed` is left out of the logs for now; it isn't identifying and could be added for monitoring.

### Tests

- **`fakeUpstash`:**
  - The default handler now routes script calls by their first key: `…:quota:chat:…` goes to `quotaScript`, a deterministic TypeScript model of the reservation script's contract, and everything else goes to the IP limiter counter as before.
  - The model mirrors the script in its order of checks: argument validation `{10}`, the ms skew cutoff and candidate day `{12}`, daily first `{3}`, then the exact sliding minute log `{2}`, the write, duplicate `{13}`, and reserved `{1}`.
  - Its clock is `quota.nowMs` and its state (`days`, `minutes`) is inspectable. New helpers: `quotaCalls()`, and `quotaModel` (the unmodified model, for wrapping).
  - `scriptKeys()` now returns IP-limiter calls only, which matches its doc.
- **New `src/__tests__/api/quota.route.test.ts` (27 tests):**
  - **Setup:** the real handler, the real Upstash SDK and quota code, real supabase-js against the fake Auth, a provider-call counter, a simulated Vercel deployment (`x-real-ip`) so IPs can change, and the Redis clock fixed at 12:00 UTC so Retry-After values are exact.
  - **Identity and tier:** anonymous keys, pseudonym and limits `2/5`; authenticated keys, pseudonym and limits `5/30`; forged body identity, tier and quota ignored; a user's quota carries across an IP change and stays separate from both IPs' anonymous quotas; signing in starts the user's own count.
  - **Limits:** anonymous 2/min (Retry-After 45 s at +15 s, admitted again after the window); authenticated 5/min; anonymous 5/day, then reset at 00:00 UTC; authenticated 30/day; daily takes priority over a full minute.
  - **Concurrency:** 10 parallel anonymous requests → exactly 2 admitted; 10 parallel requests from one user → exactly 5; one daily slot left with 5 in parallel → exactly 1.
  - **IP limiter independence:** 11 users with fresh quotas from one IP → the 11th gets the IP limiter's 429, with no reservation and no Auth call.
  - **Fail closed:** network failure, Upstash 500, a reply outside the contract, `invalid-state` and `clock-skew` → 503 with the logged `errorKind`; a hang → 503 within ~1 s.
  - **No refunds:** a provider failure still consumes the attempt.
  - **No reservation** for an invalid body, invalid credentials or a missing model configuration.
  - **Disconnects:** before the reservation (during Auth), nothing is reserved; during the reservation, no generation starts but the attempt is consumed.
  - **Privacy:** no IP, user ID, token, pseudonym, `nicode:` or `quota:chat` key, secret or Redis error text in any response body or log.
- **`chat.test.ts`:** `reserveChatQuota` is mocked (reserved by default). New tests:
  - Exactly one reservation, after `getChatModel`, with the anonymous IP subject.
  - Minute and daily decisions → 429, code, header and body.
  - `configuration` → 500 for both tiers; `timeout`, `invalid-subject` and `duplicate-reservation` → 503 with no Retry-After and no provider call.
- **Updated without weakening:**
  - `rateLimit.route.test.ts` makes every quota reservation succeed, because the anonymous 2/min would otherwise reject before the 10/min IP limit. It now also asserts `code: 'rate_limited'`, one limiter call plus one quota call per request, and no reservation for IP-limited requests.
  - The frontend suites (`chatClient`, `useChatSession`, `ModelChat`) mock the quota store as reserved, the same way they already mock the IP limiter.
  - `auth.route.test.ts` passes unchanged against the real quota model.

### Mutation checks (route)

Each mutation was applied alone; the API and chat suites were run, and the file was then restored.

| Mutation                                                   | Caught                              |
| ---------------------------------------------------------- | ----------------------------------- |
| Remove the post-reservation disconnect check               | yes (1 test)                        |
| Use the IP subject for authenticated users                 | yes (9)                             |
| Report a daily rejection as `rate_limited`                 | yes (5)                             |
| Drop the `Retry-After` header on 429                       | yes (13)                            |
| Fail open on `unavailable`                                 | yes (12)                            |
| Return 503 for a quota configuration error                 | yes (2)                             |
| Reserve before model resolution                            | yes (3)                             |
| Reserve twice per request                                  | yes (21)                            |
| Log the quota subject                                      | yes (4)                             |
| Skip the IP limiter for requests with credentials          | yes (2)                             |
| Remove the disconnect check between conversion and reserve | ~~no~~ **yes (1) since Session 16** |

### Results

| Check                | Result                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`          | **409/409** passed (19 files; up from 374)                                                                                                                                                                                                                                                                                                                                                   |
| `yarn test:live`     | **32 passed, 2 failed, 1 skipped.** The quota (26), IP rate-limit and Redis live suites all passed. The 2 failures are in `auth.live.test.ts`, and **the cause is external**: Supabase's Cloudflare front returns **526 Invalid SSL certificate** on `/auth/v1/user` and `/auth/v1/.well-known/jwks.json`, while `/auth/v1/health` answers normally. Reproduced twice; no auth code changed. |
| Live key cleanup     | 0 quota keys left. 3 `rl:chat:ip` keys from the IP-limiter live suite expire by TTL (~60 s), as before.                                                                                                                                                                                                                                                                                      |
| `yarn tsc --noEmit`  | Passed                                                                                                                                                                                                                                                                                                                                                                                       |
| `next build`         | Passed                                                                                                                                                                                                                                                                                                                                                                                       |
| `prettier --check .` | Only the pre-existing, untouched `scripts/jobscout/seen.json`                                                                                                                                                                                                                                                                                                                                |
| ESLint               | Not run: still broken (pre-existing, see Tooling)                                                                                                                                                                                                                                                                                                                                            |

Redis command counts are unchanged and still **estimates** from the script (8 billable commands when reserved, 4 when minute-limited, 3 when daily-limited). Each admitted request now costs the IP limiter's ~4 plus the quota's 8, so about 12 billable commands. Route-level end-to-end latency hasn't been measured yet; that is Task 3.3.4.

### Known limitations

- **Frontend (3.3.3):** the browser doesn't read `code` yet. `parseRetryAfter` in `src/library/chat/messages.ts` rejects values over 3,600 s, so a daily 429 (up to 86,400 s) currently shows the generic rate-limit text with no time. 3.3.3 must allowlist `code`, raise the cap for `daily_quota_exceeded`, and keep restoring the composer.
- **Two Redis round trips per admitted request** (IP limiter, then quota). They can't share one script: the identity has to be verified in between.
- **A quota reservation that completes after its 1 s deadline** still counts (over-count, never under-count), the same accepted trade as in 3.3.1.
- ~~**The live Auth suite** needs re-running once Supabase's 526 clears.~~ **Done in Session 16: it passes.**

---

## 2026-11-30 — Session 14 (Task 3.3.1 review fixes, PR #65)

### 1. The 24 h skew cutoff is now enforced in milliseconds

- **Finding:** the script only compared Redis's UTC date with the app's (±1 day). For example, app 00:00:00.000 against Redis 23:59:59.999 the next day (≈ 48 h) was accepted, although the docs said "more than a day → rejected".
- **Fix:** the app sends its **start timestamp in ms** (`appStartMs`, read just before the call). Policy also sends `maxClockSkewMs = 86_400_000`, and the script rejects any value above one day as `invalid-arguments`.
- **Order inside the script:** after argument validation and reading Redis `TIME`, it checks `|Redis now − appStartMs| > maxClockSkewMs` → `{12}`. That comes **before any read or write**.
- **Inclusive:** exactly 24 h is accepted, and 24 h + 1 ms is rejected.
- **The candidate-day check is kept, after the cutoff.** Its job: the app passes keys for its day −1, its day and its day +1, and any other Redis date → `{12}`.
  - With a cutoff of at most 1 day it can't fire. The mutation that removes it is therefore not caught, which is expected.
  - It is kept only as a second line of defence.
- **Redis time is still the only authority** for the rolling minute window, the UTC day, the key choice, the `EXAT` and both Retry-After values.
- **`toQuotaDecision` re-checks the same two guards on the reply** (ms cutoff and candidate day). It returns `invalid-result` if they don't hold.
- **Exact clock behaviour:**

  | Input                                                | Used for                                                                                |
  | ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
  | Redis `TIME` (or test-only `scriptTimeMs`)           | Every enforcement decision: minute window, UTC day, day key, `EXAT`, Retry-After        |
  | `appStartMs` (app `Date.now()` just before the call) | Only: choosing the 3 candidate day keys, the 24 h cutoff, and its re-check on the reply |
  | App call midpoint                                    | Only the reported `clockSkewMs` (approximate, for monitoring)                           |

- **Latency effect:** `appStartMs` is read before the request goes out, so the measured skew also includes the one-way latency (tens of ms). This shifts the effective cutoff by that much, which is negligible against 24 h.

### 2. The live tests no longer depend on the time of day

- **Simulated tests** freeze both clocks: the app `Date` (fake timers, `Date` only) and `scriptTimeMs`.
  - **The fixed time is SIM_DAY = Redis's date + 2, at 12:00 UTC.** Its start and end (23:59:59.999) are used for the boundary cases.
  - **A test that assumes one day stays inside it.** Its keys (EXAT at the end of SIM_DAY or later) can't expire during the run, whatever the real time.
  - **Converted:** both limits at once (anonymous and authenticated), exact window, daily exhaustion, the dedicated midnight rollover test (now at SIM_DAY's midnight), straddled-instance clocks, state validation, isolation, and the limited phases of the measurement test.
- **Real-clock tests** use Redis `TIME`, the production path. They are 20-way concurrency (anonymous and authenticated), app ±3 h, app +25 h, and TTL. Each reads Redis time before and after the call, and handles a crossed midnight explicitly:
  - **Concurrency and ±3 h:** the minute log is checked exactly (a rolling window isn't affected by midnight). The day counter is exact on one date. Across midnight, it's an upper bound on the new date's count, because the old key has just expired at 00:00. This is logged.
  - **TTL:** the day TTL must fall between the values implied at the before and after times. Across midnight: the old key is gone, and the new one either doesn't exist or has about 86,400 s left.
  - **+25 h:** `EXISTS` is checked over a range of dates (±2), so a midnight passing can't hide a write.
- **Cleanup tracks the exact keys.** A `fetch` wrapper records every `nicode:test:quota:` key sent to Redis: the script's declared keys and seeded keys. `afterAll` deletes them (168 per run).
  - **Found while doing this:** the old suite leaked 2 day keys. The isolation test created two fresh subjects without registering them for cleanup. A Session 13 mutation run ("no day key expiry") had written them with **no TTL**.
  - Both were found with SCAN and deleted. Every run since has left 0 quota test keys (scanned after each run).

### Tests added or changed

- **Unit (+8):**
  - The argument order now includes `appStartMs` and `maxClockSkewMs`.
  - The cutoff on the reply in both directions: ±24 h accepted (including 23:59:59.999 → +24 h and 00:00 → −24 h, onto adjacent dates); ±(24 h + 1 ms) rejected; ±(48 h − 1 ms) across adjacent dates rejected.
- **Live (+8, now 26):** the same 8 cutoff cases on the real script.
  - **Accepted cases:** the count goes on Redis's date, and the app's date key isn't created.
  - **Rejected cases:** both quota keys are seeded first (a minute entry with PTTL 300 s, the counter for Redis's date with PTTL 300 s). After the rejection, the members and scores, the value and both PTTLs (> 250 s, so not reset to 60 s or midnight) are unchanged, and no other candidate date key exists.
- **Mutation checks (15; the Lua ones run against the live suite):**

  | Mutation                            |                             Failures |
  | ----------------------------------- | -----------------------------------: |
  | ms cutoff removed                   |                                    5 |
  | cutoff made exclusive (`>=`)        |                                    4 |
  | cutoff moved after the writes       |                                    5 |
  | TS reply cutoff removed             |                                    4 |
  | daily check removed                 |                                    6 |
  | day counted before the minute check |                                    4 |
  | inclusive window                    |                                    3 |
  | always the app's day key            |                                    6 |
  | no day expiry                       |                                    2 |
  | corrupt counter → 0                 |                                    1 |
  | override allowed in any env         |                                    1 |
  | constant reservation ID             |                                    1 |
  | reserved count unchecked            |                                    3 |
  | Retry-After floor                   |                                    3 |
  | candidate-day check removed         | **not caught (expected; see above)** |

### Results

| Check                                    | Result                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                              | **374/374** (366 → 374)                                                                                             |
| `yarn test:live`                         | **34 passed, 1 skipped** (quota 26, plus the existing 8 and 1 skip), 3 consecutive runs, 0 leftover keys after each |
| `tsc --noEmit` / Prettier / `next build` | Pass / pass (only the untouched `scripts/jobscout/seen.json`) / pass                                                |
| `/api/chat`, UI                          | Untouched; still development-only                                                                                   |

- **Real midnight crossed:** the first live run happened just after a real 00:00 UTC (day TTL 86,251 s) and passed.
- **Latency (one run):** reserved 44.4 ms, minute-limited 42.9 ms, daily-limited 45.0 ms (medians, 1 HTTP request each).
- **Billable commands are still estimates from the script** (reserved 8, minute-limited 4, daily-limited 3). The ms comparison adds no Redis command.

---

## 2026-11-29 — Session 13 (Task 3.3.1: atomic tier quotas — store only)

### Scope (as approved)

- Tier policy, pseudonymization, the atomic reservation script, unit tests and live tests.
- **Not done in this task:** route or UI integration, releases or refunds, token budgets.
- The per-IP limiter's behaviour is unchanged.

### Policy (`rateLimit/policy.ts` → `CHAT_QUOTA_POLICY`)

| Tier          | Per minute (exact sliding log) | Per UTC day |
| ------------- | -----------------------------: | ----------: |
| Anonymous     |                              2 |           5 |
| Authenticated |                              5 |          30 |

- A 1 s operation budget applies, as for the IP limiter.
- **Daily quota = admitted generation attempts.** A successful reservation is never refunded: not for cancellation, provider failures, timeouts or Stop, because no visible text doesn't mean nothing was billed. A retry or regenerate is a new attempt.
- Because there are no refunds, model configuration and client cancellation must be checked **before** reserving. That happens in 3.3.2.

### Files

- **New: `rateLimit/keys.ts`.** The secret, the pseudonyms and the key namespace, moved out of `chatRateLimit.ts`. It also adds `pseudonymizeUserId`.
- **Changed: `chatRateLimit.ts`.** It now imports these and re-exports the old names. Behaviour is identical: the existing 87 limiter tests are unchanged and pass.
- **New: `rateLimit/chatQuota.ts`.** The Lua script, `reserveChatQuota` and `toQuotaDecision`.
- **New tests:**
  - `keys.test.ts` (12)
  - `chatQuota.test.ts` (55; real SDK, fake Upstash)
  - `__tests__/live/chatQuota.live.test.ts` (18; the **real script on real Upstash**)

### Identity and keys

- **Anonymous:** `nicode:{env}:quota:chat:anon:{HMAC(ip subject)}`. This is the same pseudonym as the IP limiter.
- **Authenticated:** `nicode:{env}:quota:chat:user:{HMAC("user:" + lowercased UUID)}`.
  - The subject type for this tier has **no IP field**, so changing IP can't reset the quota.
  - Non-UUID IDs and empty IP subjects → `invalid-subject`, with no Redis call.
- **Key suffixes:** `:min` (a sorted set) and `:day:YYYY-MM-DD` (a counter).
- **What this means:**
  - Anonymous and user counters are separate namespaces.
  - Signing in starts the user's own count.
  - Signing out returns to that IP's anonymous count. This is tested live.

### Script design (verified live on Upstash before writing it)

- **Atomicity:** one script checks both limits and reserves only if both allow. Redis doesn't interleave other commands with a script, so concurrent requests can't jointly exceed a limit, and a request rejected by one limit consumes neither.
- **Order:** daily is checked first, so an exhausted day is reported as such, not as "wait N seconds".
- **No rollback on a runtime error (confirmed live).** A `SET` followed by a failing `INCR` kept the `SET`. So:
  - All reads and validation come first: arguments, a stored counter that isn't an integer (→ `invalid-state`), and WRONGTYPE errors raised by `GET`/`ZRANGEBYSCORE`.
  - The first write is the day counter: `SET … EXAT` sets the value and its midnight expiry in one command. Any later failure can only over-count, never under-count.
- **Reservation IDs:** a `randomUUID()` per call, generated in `reserveChatQuota`. Callers can't supply one. `ZADD NX` turns a duplicate into a fail-closed `duplicate-reservation`.
- **Clock: Redis `TIME` is the single authority** (it works inside Upstash scripts):
  - **Why not the app clock:** a skewed app clock could prune the minute log early (letting extra requests through) or count against the wrong day.
  - **Redis needs keys declared up front,** so the app passes the day keys for its day −1, its day and its day +1, and the script picks the one for Redis's day.
  - ~~**More than a day of skew → `clock-skew`,** and nothing is written.~~ **Superseded by Session 14.** This check only compared dates, so up to ~48 h of skew across adjacent dates was accepted. The cutoff is now 24 h, measured in ms.
  - **`Retry-After` is computed on the Redis clock,** and each decision reports `clockSkewMs` (approximate) for monitoring.
  - Measured: Redis was about 21 ms ahead of this machine, and that figure includes network latency.
- **Test-only `scriptTimeMs`:** lets live tests cross minute windows and midnight without waiting. It's rejected as a configuration error outside `NODE_ENV=test`, and the route will never pass it.
- **Returns integers only,** so the SDK's automatic deserialization can't change a reply. `toQuotaDecision` validates codes, lengths, safe integers, ranges and the day.
- **Fail closed:**
  - network, response and timeout errors (1 s for the whole EVALSHA→EVAL)
  - invalid replies
  - script error codes
  - missing secret or Redis configuration → `configuration`
- **Retry-After:** the minute value is exact (oldest entry + 60 s − now, exclusive). The daily value counts down to 00:00 UTC.

### Tests

- **Unit (67 new):**
  - keys, arguments and tier limits
  - no raw IP or user ID in any command
  - UUID uniqueness (50 calls)
  - day-key choice at 23:59:59.999 and 00:00 UTC
  - NOSCRIPT fallback, deadline (including 600 + 600 ms), network/WRONGTYPE/auth errors, configuration
  - override guard
  - exact Retry-After values around midnight and at the window edges
  - 14 malformed replies
- **Live (18), against real Redis:**
  - **Concurrency:** 20 concurrent anonymous requests → exactly 2 admitted, and the counter is 2. 20 concurrent authenticated → exactly 5.
  - **Both limits at once:** with 4 of 5 used, 20 concurrent → exactly 1. With 28 of 30 used → exactly 2.
  - **Exact rolling window:** 59.999 s → limited, 60.000 s → admitted.
  - **Rejected requests consume nothing:** after the day is used up, the day counter and the minute log are unchanged.
  - **UTC midnight:** reset onto a new key, with Retry-After 1 s at 23:59:59.999.
  - **Clock skew:**
    - an app clock off by ±3 h still uses Redis's day
    - two instances on either side of midnight → one count
    - more than 1 day off → fail closed with nothing written
  - **Expiry:** the day TTL equals the time to midnight (±2 s), the minute log's PTTL is ≤ 60 s, and a day key whose midnight has passed disappears immediately.
  - **Corrupt or wrong-type keys:** they fail closed **with nothing written**. A counter above the limit is treated as exhausted.
  - **Isolation:** identity isolation and sign-in transitions.
- **Mutation checks (12), all caught:**

  | Mutation                                 | Failures |
  | ---------------------------------------- | -------: |
  | Lua: daily check removed                 |        6 |
  | Lua: day counted before the minute check |        4 |
  | Lua: inclusive window start              |        3 |
  | Lua: Redis day ignored                   |        3 |
  | Lua: no day key expiry                   |        2 |
  | Lua: corrupt counter treated as 0        |        1 |
  | Lua: skew check removed                  |        1 |
  | TS: override allowed in any environment  |        1 |
  | TS: constant reservation ID              |        1 |
  | TS: reserved count not range-checked     |        3 |
  | TS: day sanity check removed             |        1 |
  | TS: Retry-After uses floor               |        3 |

  The Lua mutations ran against the live suite.

### Measurements (live, local machine → us-east-1, 5 runs, 9 calls per phase)

| Outcome                                      | Median latency | HTTP requests | Billable commands (from the script, not measured)                          |
| -------------------------------------------- | -------------: | ------------: | -------------------------------------------------------------------------- |
| Reserved, warm                               |   36.0–44.2 ms |             1 | 8: EVALSHA, TIME, GET, ZRANGEBYSCORE, SET, ZADD, ZREMRANGEBYSCORE, PEXPIRE |
| Minute-limited                               |   40.1–44.6 ms |             1 | 4: EVALSHA, TIME, GET, ZRANGEBYSCORE                                       |
| Daily-limited                                |   39.8–43.9 ms |             1 | 3: EVALSHA, TIME, GET                                                      |
| 20 concurrent                                | max 227–328 ms |            20 | —                                                                          |
| First run of the script on the DB (NOSCRIPT) |              — |             2 | +1 failed EVALSHA, once per DB/script                                      |

- **Commands aren't measured.** `INFO commandstats` returns an empty string on Upstash, and the INFO counters were already found unreliable (Session 8). Compare the Upstash console's counter before and after a `yarn test:live` run.
- **Projected cost per admitted message:**
  - **Redis time:** about +40 ms (1 more round trip).
  - **Commands:** 4 (IP limiter) + 8 (quota) = **~12**, up from 4.
  - **A full day per visitor:** anonymous ≈ 60 commands, authenticated ≈ 360.
  - **Repeated sends after the day is used up:** 3 commands each, capped by the IP limiter at 10/min.

### Results

| Check                                    | Result                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `yarn test`                              | **366/366** (299 → 366)                                              |
| `yarn test:live`                         | 26 passed, 1 skipped (3 consecutive runs)                            |
| `tsc --noEmit` / Prettier / `next build` | Pass / pass (only the untouched `scripts/jobscout/seen.json`) / pass |
| `/api/chat`, UI                          | Untouched                                                            |

### Known limitations (accepted for now)

- **A late success after the 1 s deadline still counts as a reservation:** it over-counts, never under-counts. The same applies to the very unlikely duplicate-ID case: the day counter is written before `ZADD NX` detects the duplicate.
- **The duplicate-ID path is unit-tested only.** The live tests can't inject an ID.
- **Anonymous quotas are shared behind one NAT** (an office, or a carrier NAT, or one IPv6 /64). Signing in is the way out.
- **Rotating `RATE_LIMIT_IP_HMAC_SECRET` resets all quotas.**
- **If the per-minute limit is lowered while entries are still in the log,** Retry-After may be underestimated once. The result is a cheap extra 429.
- ~~**A live test that runs exactly across a real UTC midnight could flake.**~~ **Fixed in Session 14.**

---

## 2026-11-28 — Session 12 (Task 3.2: remove 401 session recovery)

### Decision (review): no automatic session recovery after a 401

- `getSession()` → `refreshSession()` could still race with a newer session, and a refresh that had already started can't be cancelled by a deadline. The application doesn't need it.
- On a 401 the message goes back into the composer and the user is told: "Your sign-in is no longer valid… please sign in again". The same text is used for an unusable stored session. There's no Retry and no resend.
- **Supabase's normal automatic token refresh is unchanged.** auth-js keeps refreshing in the background, and `getSession()` refreshes an expiring token at send time.

### Removed

- From `chatAuth.ts`: `recoverAfterRejection`, `refreshIfStillCurrent`, the `abandoned` flag and the **`lastSentToken` tracking**.
- The `createChatAuth` factory. With no per-hook state left, it became a single stateless function, `getChatAuthHeaders(client)`. The hook passes `headers: () => getChatAuthHeaders(supabase)` and no longer keeps any `useState`.
- `isUnauthorized`, the 401 trigger in `useChatSession`, and the fake `refreshSession`/`refreshCalls` in the UI test utilities. With no fake `refreshSession` at all, any accidental call would now throw and fail the tests.
- The recovery tests: 7 unit tests, the late-lookup → recovery test and the 401-refresh hook test.
- Net change: **−183 lines** across 7 files.

### Kept (unchanged)

- The 5 s bound on the session lookup.
- Only `{ session: null, error: null }` is anonymous.
- Malformed sessions → `invalid`; temporary failures → `unavailable`. Nothing is ever sent as anonymous.
- Stop/Clear during a slow lookup and the over-bound lookup regressions.
- All server-side safeguards: `getUser()`, local pre-checks, the 1.5 s deadline, the error-code allowlist, rate limit → validation → auth ordering, and the disconnect guard.

### Fixed: `data: null` crashed the lookup

- `typeof null === 'object'` let `{ data: null }` past the shape check, so `data.session` threw an uncaught `TypeError`.
- It now uses an `isRecord` check, and `{ data: null }`, a missing `data`, a `null` result, a non-object result and a non-object session all become a controlled `ChatAuthSessionError`.
- Verified: putting the exact previous guard back makes the new `data: null` test fail with `TypeError: Cannot read properties of null`.

### Tests

- `chatAuth.test.ts` (17): no session → `{}`; the token is read per request; 7 malformed sessions → `invalid`; 4 malformed results (incl. `data: null`) → `unavailable`; temporary, definitive and thrown failures; the bounded lookup.
- Hook: "on 401 restores the message, asks to sign in again, and does nothing else". It checks that the server received 1 request, getSession was called once, the session object is untouched and the model was never called.
- Mutation checks (5), all caught: `data: null` guard removed (3 failures), lookup unbounded (2), malformed token sent anonymously (8), `undefined` session treated as signed out (1), session error treated as anonymous (4).

### Results

| Check                                    | Result                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `yarn test`                              | **299/299** (303 − 7 recovery tests − 1 replaced hook test + 4 new malformed-result cases), 3 consecutive runs |
| `yarn test:live`                         | 8 passed, 1 skipped                                                                                            |
| `tsc --noEmit` / deprecations / Prettier | Pass / 0 / pass (only the untouched `scripts/jobscout/seen.json` is flagged)                                   |
| `next build`                             | Pass                                                                                                           |

---

## 2026-11-28 — Session 11 (Task 3.2 review fixes + live verification)

### Live verification (Supabase restored; no env changes were needed)

- The earlier NXDOMAIN cleared once the restore finished.
- **JWT signing: asymmetric EC / ES256** (the JWKS has one key). `getClaims()` _could_ verify locally, but **`getUser()` stays** the strategy (decision: immediate revocation outweighs ~80 ms).
- `yarn test:live`: **8 passed, 0 failed, 1 skipped**. The skipped test is the optional test-account check; no dedicated test account is configured.
- **Auth latency** (`getUser` with a forged, well-formed token = one full Auth round trip from the local machine):

| Run |               User's run | Claude: cold, first call in the process | Claude: warm (5 calls each) |
| --- | -----------------------: | --------------------------------------: | --------------------------- |
| 1   |           117.6 ms first |                                     322 | 190, 82, 89, 75, 128        |
| 2   | warm 58–142.8, median 89 |                                     148 | 87, 70, 72, 63, 67          |
| 3   |                          |                                     273 | 81, 76, 84, 85, 83          |
| 4   |                          |                                     137 | 66, 59, 63, 58, 58          |
| 5   |                          |                                     247 | 305, 114, 108, 139, 127     |

- **Cold (new connection: DNS + TCP + TLS): 137–322 ms, median 247.**
- **Warm: 58–305 ms, median 82** (25 samples; one 305 ms outlier, otherwise ≤ 190). Agrees with the user's warm median of 89 ms.
- Measurement fix: the latency test now runs **before** the JWKS check. Before, the JWKS request warmed the pooled connection to the same host (undici pools per process), so "first" wasn't cold: one run measured cold 74 ms against warm 56–67 ms. The user's 117.6 ms "first" came from that ordering.
- Impact: anonymous +0 ms, signed-in +~80 ms warm (well under the 1.5 s bound). In production, Vercel and Supabase in the same region should be far lower; not measured yet.

### Review fixes

1. **Bounded browser session lookup.** `getSession()` in the header resolver could wait indefinitely, on auth-js's storage lock or on a token refresh that has no timeout of its own. It now has a `withDeadline` of **5 s (`SESSION_TIMEOUT_MS`)** → `ChatAuthSessionError('unavailable')`, and no request is sent.
   - Found while testing: `useChat`'s `stop()`/`clear()` **wait for the in-flight send job**, so pressing Stop during a slow lookup completes only when the lookup does. The bound also caps that wait.
2. **Simplified 401 recovery.** _(Superseded: removed entirely in Session 12.)_
   - `recoverAfterRejection()` is now fire-and-forget, returns `void` and never rejects. It does one bounded refresh, only if the rejected token is still current, and **never resends**.
   - Removed: the hook's `authRecovery` state (keyed by error object), the `SessionRecovery` outcomes and the four outcome-specific banners. There is **one 401 text** now.
   - Trade-off: if the refresh is definitively rejected, auth-js removes the session, so the user's next send is anonymous. The banner says "otherwise sign in first", and the site header shows the signed-out state.
3. **Malformed sessions can't become anonymous requests.**
   - Bug fixed: `data.session?.access_token` falsy → no header → the request went out anonymous.
   - Now **only `{ session: null, error: null }` is anonymous.** A session object without a JWT-shaped string token, `session: undefined`, a missing `data` or a non-object result → `ChatAuthSessionError` ('invalid' or 'unavailable').
   - The token pattern (`a.b.c` base64url) also stops header injection (`\r\n`).
   - Renamed error kind: `expired` → `invalid`. It covers a definitive refresh rejection and a malformed session ("Your sign-in is no longer valid… please sign in again").
4. **Late results.**
   - Bug fixed: if recovery's deadline fired while its own `getSession()` was pending, the abandoned `recover()` could still call `refreshSession()` later. Each step now checks an `abandoned` flag that is set in `finally`.
   - `lastSentToken` is assigned only after a lookup completes in time, so a late lookup result can never become "the token a 401 refers to".
   - A refresh that had already started before the deadline can't be cancelled from here. It is auth-js's own lock-protected operation.

### Regression tests (303 total, up from 291)

- `chatAuth.test.ts` (21):
  - 5 malformed sessions → `invalid`; 3 malformed results → not "signed out"
  - temporary, definitive and thrown failures
  - **the lookup times out at 5 s**
  - **a late lookup result can't make a later recovery act**
  - recovery: refresh once / once-only / newer session untouched / no token → no-op / never rejects / **bounded, and a late recovery lookup starts no refresh**
- Hook (7 auth tests):
  - the token is read per request
  - temporary failure **and** malformed session → nothing sent, draft kept
  - 401 → one background refresh, **no resend (server-side count = 1)**, explicit resend with the new token
  - **Stop during a slow lookup → 0 requests reach the server**, even when the session arrives later
  - **Clear during a slow lookup** → stays cleared, nothing sent, and the next conversation works
  - **a lookup over the 5 s bound** → error + draft restored, and the late session result sends nothing
- The UI tests' backend now counts requests that **reached the server** (`received`), separately from fetch attempts. Fake tokens are JWT-shaped (`<kind>.<name>.sig`), because the old `user:alice` format is now correctly rejected.
- Mutation checks (10), all caught:
  - lookup unbounded (3 failures)
  - malformed token sent anonymously (7)
  - token shape unchecked (4)
  - `undefined` session treated as signed out (1)
  - malformed result treated as signed out (2)
  - late recovery lookup refreshes (1)
  - recovery deadline removed (1)
  - not once-only (1)
  - newer session refreshed (1)
  - no recovery on 401 (1)

### Results

| Check                                    | Result                                                                                              |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `yarn test`                              | **303/303**, 3 consecutive runs                                                                     |
| `yarn test:live`                         | **8 passed, 1 skipped**, 5 runs (Claude) plus the user's run                                        |
| `tsc --noEmit` / deprecations / Prettier | Pass / 0 / pass (only the untouched `scripts/jobscout/seen.json` is flagged)                        |
| `next build` + client bundle scan        | Pass. No server auth code, `service_role` or secrets. The UI 401 text is present (positive control) |

---

## 2026-11-28 — Session 10 (Phase 3, Task 3.2: authentication and identity)

### Blocker: the Supabase project is still unreachable (resolved in Session 11)

- `NEXT_PUBLIC_SUPABASE_URL` (in `.env`; `.env.local` has no Supabase entries) points at a host that returns **NXDOMAIN** on 1.1.1.1 and 8.8.8.8. `supabase.co` itself resolves, and so does Upstash.
- Likely cause: the restored project has a **new project ref**, or the restore hasn't finished. Copy the URL and anon key again from **Project Settings → API**.
- **Not done until then:** the JWKS/signing-key check (informational, because `getUser()` was chosen and doesn't depend on it), real auth latency (cold/warm), and the live forged-token and test-account checks. `yarn test:live` now fails clearly with this DNS message instead of skipping silently.

### Design (as approved)

- **Server:** `src/library/auth/verifyIdentity.ts` (server-only) → `anonymous | authenticated { userId } | invalid { reason } | unavailable { errorKind }`.
  - Its own stateless Supabase client: public URL + anon key, `persistSession`/`autoRefreshToken`/`detectSessionInUrl` off. **No service-role key.**
  - **`getUser(jwt)`**, not `getClaims()`, because:
    - it rejects revoked sessions immediately;
    - `getClaims` checks only the signature and `exp` (not `iss`/`aud`/`role`), falls back to `getUser` on HS256 anyway, and throws plain `Error`s for expired or malformed tokens.
  - **Local checks before any network call:** exactly one `Bearer <3-part base64url>` up to 8 KB, and an unverified `exp` that is present and in the future. Rejecting on an unverified claim is safe, because it can never grant access.
  - **Supabase response checks:** a UUID `id`, `aud === 'authenticated'`, not banned. `is_anonymous` → treated as anonymous.
- **Route order in `chat.ts`:** dev gate → method → disconnect listener → IP rate limit → Zod validation → **identity** → disconnect guard → model.
  - Rate limiting and validation come first, so neither a flood nor a malformed body costs an Auth round trip. Tested.
  - Invalid → **401** with `WWW-Authenticate: Bearer error="invalid_token"`. Auth outage, timeout or Supabase 429 → **503**. Missing configuration → 500. Generation never starts in any of these cases.
- **Logging:** `[chat] auth rejected { reason, durationMs }` and `[chat] auth unavailable { errorKind, durationMs }`.
  - `reason` comes from an **explicit allowlist** (`bad_jwt`, `no_authorization`, `session_not_found`, `session_expired`, `user_not_found`, `user_banned`, `over_request_rate_limit`, plus our local reasons). Any other code is logged as `other`.
  - The completion log adds `identity: anonymous | authenticated`, never the ID.

### SDK facts verified in `@supabase/supabase-js`/`auth-js` 2.95.3

| Fact                                                                                                                                                                                                                          | Consequence                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getUser(jwt)` makes **exactly one** `fetch`: there's no retry in `_request`, and the auth client gets `global.fetch` directly                                                                                                | A per-request `AbortSignal.timeout(1600)` in our fetch actually cancels the call. The **1500 ms `withDeadline`** caps the total and labels it a timeout, even if a future SDK adds retries. Tested: 503 at ~1.5 s, then the HTTP request is aborted |
| Errors: network → `AuthRetryableFetchError` (status 0); 502–504 → same, with status; other 4xx/5xx → `AuthApiError` (with `code` when `X-Supabase-Api-Version ≥ 2024-01-01`); `session_not_found` → `AuthSessionMissingError` | 4xx except 429 → 401. 429, 5xx and network → 503                                                                                                                                                                                                    |
| `_getUser` **removes the client's current session on `session_not_found`, even when given an explicit JWT**                                                                                                                   | Harmless on the session-less server client. In the browser, recovery therefore must **not** use `getUser()`, since that could wipe a newer session                                                                                                  |
| Browser `getSession()`: `{session: null, error: null}` only when genuinely signed out. If an expired session's refresh fails, it returns an error; a retryable failure **keeps** the session, a definitive one removes it     | The client never treats an error as "anonymous"                                                                                                                                                                                                     |
| `DefaultChatTransport` calls `await resolve(this.headers)` on every `sendMessages`                                                                                                                                            | Token resolved per request; no transport re-creation needed                                                                                                                                                                                         |
| `createClient('')` throws                                                                                                                                                                                                     | UI tests mock `@/library/supabaseApi`                                                                                                                                                                                                               |

### Client (`src/library/chat/chatAuth.ts`, `messages.ts`, `useChatSession.ts`)

- **Sending:** `getHeaders()` is passed as the transport's `headers`, so it runs on every request.
  - No session → no header (anonymous).
  - A session → `Authorization: Bearer <token>`.
  - A `getSession()` error or throw → `ChatAuthSessionError` (`unavailable` for a retryable failure, `expired` for a definitive one). It is thrown **before any request is sent**, so nothing goes out as anonymous. The message returns to the composer with a banner.
- **401 recovery** (per adjustment 4):
  - At most **one attempt per rejected request**, bounded at **5 s**, and it **never resends**.
  - It refreshes only if the rejected token is **still the current one**. A newer session is never touched.
  - `refreshSession()` runs without arguments, so it acts on whatever session is current inside auth-js's lock. A sign-in landing mid-recovery is refreshed, not removed.
  - The banner depends on the result: renewed → "send it again"; signed out → "sign in again, or send to continue as a guest"; failed or skipped → "couldn't verify your sign-in". The message is back in the composer in every case.
- 401 and `ChatAuthSessionError` join the "not processed" set (message to composer, no Retry). No visual changes.
- Shared helper: `src/library/async/deadline.ts` (`withDeadline`), moved out of the rate limiter and now used by the limiter, server auth and client recovery.

### Tests (291 total, up from 236)

- `verifyIdentity.test.ts` (24, real supabase-js against the fake GoTrue in `__tests__/helpers/fakeSupabaseAuth.ts`):
  - anonymous; valid user (anon key only)
  - 6 malformed headers and 2 malformed tokens, plus an expired token, all rejected **with 0 Auth calls**
  - a forged payload swap → `bad_jwt`; logout → `session_not_found`; bad `id`/`aud`; banned; anonymous sign-in
  - code allowlist → `other`
  - network, 500, 503 and 429 → unavailable with **1 call (no retry)**; missing configuration
  - **timeout at 1500 ms with the HTTP request aborted**
  - **30 concurrent users with scrambled response order, each getting its own ID**
- `auth.route.test.ts` (13):
  - anonymous and valid requests (identity in the completion log)
  - 401 for invalid and expired tokens, with no generation
  - **identity fields in the body are ignored**
  - 503 on network failure, 500 and 429; 503 within 1.5 s when Auth hangs
  - rate limit and validation run before Auth
  - **a disconnect while Auth is pending stops generation**
  - **8 concurrent users** are all served as authenticated, with each token verified once
  - logs never contain tokens, IDs, emails, keys or Supabase messages
- `chatAuth.test.ts` (12):
  - absent session vs retryable, definitive and thrown failures
  - the token is read at request time
  - recovery: refreshed / once-only / newer session untouched / signed-out / failed keeps the session / bounded / skipped without a token
- Hook (4) and component (2):
  - sign-in, refresh and sign-out apply to the next send (`backend.authorizations`)
  - a temporary session failure sends **nothing** and restores the draft
  - 401 → message restored, **one** refresh, **no resend**, then an explicit guest send
  - 401 with a successful refresh → "renewed", and the user resends with the new token
- Live (`auth.live.test.ts`, written but blocked by DNS):
  - JWKS signing mode (informational)
  - forged tokens → 401 with cold vs warm latency
  - optional: `SUPABASE_TEST_EMAIL`/`SUPABASE_TEST_PASSWORD` (**dedicated test account only**; it never creates users) → valid → authenticated, then the same token is rejected after sign-out (the revocation `getClaims` would miss)
- `live/loadEnv.ts` now also loads `.env` (after `.env.local`, matching Next's precedence), because the Supabase variables live there.

### Results

| Check                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                              | **291/291**, 3 consecutive runs                                                                                                                                                                                                                                                                                                                                                                             |
| Mutation checks (15)                     | All caught: identity skipped (11 failures), invalid → anonymous (6), outage fails open (4), auth before rate limit/validation (2), disconnect guard (2), local expiry check (2), outer deadline (1), request abort (1), raw codes logged (1), anonymous sign-in counted as authenticated (1), `aud` unchecked (1), session error → anonymous (4), recovery: newer session (1), once-only (1), unbounded (1) |
| `tsc --noEmit` / deprecations / Prettier | Pass / 0 / pass (only the untouched `scripts/jobscout/seen.json` is flagged)                                                                                                                                                                                                                                                                                                                                |
| `next build`                             | Pass                                                                                                                                                                                                                                                                                                                                                                                                        |
| Client bundle scan                       | 0 hits for server auth code, log labels, timeouts, `service_role`, Redis/HMAC secrets. The UI auth text and `Bearer` header code are present (positive control)                                                                                                                                                                                                                                             |
| `yarn test:live`                         | Redis/rate-limit 6/6 pass. **Auth suite fails at the DNS pre-check** (expected until the URL is fixed)                                                                                                                                                                                                                                                                                                      |

### Expected latency (to be measured)

- Anonymous: +0 ms.
- Malformed or expired token: ~0 ms (rejected locally).
- Valid or forged token: +1 Auth round trip. The cold call also pays DNS + TLS. Bounded at 1.5 s.

---

## 2026-11-28 — Session 9 (Task 3.1.2 review follow-ups)

### 1. Client-disconnect race in `/api/chat`: confirmed and fixed

- **Bug:** `res.on('close')` was registered after `await enforceRateLimit(...)`. `close` fires once, so a client that disconnected while Redis was answering went unnoticed. The request then went on to `getChatModel()` + `streamText`, a billable generation for nobody.
- **Reproduced first:** the new regression test failed on the old code (`getChatModel` called once).
- **Fix:** the abort listener is registered before the first `await`. A guard right before model resolution returns early (`[chat] client disconnected before generation`, info) if the signal has already aborted. The rate-limit token is spent, which is intended. Any disconnect after that point goes through the existing `abortSignal` into `streamText`.
- **Test:** `rateLimit.route.test.ts`, "does not start generation if the client disconnects while the limiter is pending".
  - The fake Upstash holds the EVALSHA response.
  - The client aborts, and the test waits until the server has observed `close`.
  - Only then does Redis answer "allowed".
  - The test asserts that the model is never resolved and that no completion log is written.
  - Deterministic (no sleeps): 10/10 runs.

### 2. `toDecision`: validated against the SDK's actual result contract

Contract of ratelimit@2.2.3's single-region sliding window, read from the source:

| Field       | Allowed                                                                                  | Limited (Redis or cache)                       |
| ----------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `limit`     | configured limit (dynamic limits off)                                                    | same                                           |
| `remaining` | `limit − (current + weighted previous)` after the increment → integer **[0, limit − 1]** | **exactly 0** (the SDK clamps the script's −1) |
| `reset`     | `(currentWindow + 1) × windowMs`: an integer multiple of the window, ≤ one window ahead  | same                                           |
| `reason`    | undefined                                                                                | undefined or `cacheBlock`                      |

- **Now rejected (503):** negative remaining, remaining ≥ limit, fractional remaining, non-zero remaining on a limited result, a NaN/∞/fractional reset, a reset that isn't on a window boundary, a reset more than one window ahead or behind, a zero reset, `cacheBlock` on an allowed result, plus the existing timeout/deny-list/limit/shape checks.
- **Still valid:** a reset up to one window behind `now`. It covers a window that rolls over while the call is in flight. Without it, a valid answer near a boundary would become a false 503. Tested.
- `policy.ts` now stores `windowSeconds: 60`, and the limiter's duration string is derived from it, so the window length has one source.

### 3. Retry-After is an estimate

- `Retry-After` is documented as an estimate in the route, `ChatErrorResponse`, `RateLimitDecision` and `toDecision`. It is the end of the current fixed window, and the previous window's weight can still reject a request sent at that moment.
- The UI text now says "try again in **about** N seconds".

### 4. Sliding-window wording corrected

- `policy.ts` previously said "at most `requests` POSTs … per `window`". That is wrong for a rolling interval.
- I simulated the script's admission rule (`floor(prev × (1 − p)) + cur < 10`) to check:
  - Steady traffic: ≤ 10 per rolling 60 s.
  - A burst at the very end of one window followed by steady traffic: **20 within one rolling 60 s interval**.
- Guaranteed: never more than 10 per **fixed** window (atomic script), so the long-run average is ≤ 10/min.
- Comments, the two concurrency test titles ("within one fixed window") and the Session 8 notes were updated to match.

### Results

| Check                                    | Result                                                                                                                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `yarn test`                              | **236/236** (214 → 236), 3 consecutive runs                                                                                                                                                                                          |
| `yarn test:live`                         | 6/6                                                                                                                                                                                                                                  |
| Mutation checks (8 new)                  | All caught: disconnect guard removed (1 failure), listener back after the `await` (1), `remaining < limit` (2), `remaining ≥ 0` (1), limited `remaining === 0` (2), window-boundary reset (1), reset range (3), integer → finite (1) |
| `tsc --noEmit` / deprecations / Prettier | Pass / 0 / pass (`check-format` flags only the untouched `scripts/jobscout/seen.json`)                                                                                                                                               |
| `next build`                             | Pass                                                                                                                                                                                                                                 |

---

## 2026-11-28 — Session 8 (Phase 3, Task 3.1.2: distributed rate limiting)

### Policy

`src/library/rateLimit/policy.ts` is the single source: **10 requests per 60 s window per IP, sliding-window approximation** (not a hard cap per rolling 60 s; see Session 9), a 1 s operation budget, and at most 1,000 block-cache entries. Tiers (anonymous/authenticated) come later.

Route order: dev-only gate → method → **rate limit** → Zod validation → model → `streamText`. Every POST consumes a token, including invalid ones, so the check always runs before anything billable.

| Outcome                                                  | Response                                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| Allowed                                                  | Continues                                                                   |
| Limited (Redis or block cache)                           | **429**, `Retry-After: <s>`, body `{ error, retryAfterSeconds }`            |
| Redis network/response error, timeout, or invalid result | **503** `{ error: 'Service unavailable' }`                                  |
| No valid client IP                                       | **503**                                                                     |
| Missing/invalid HMAC secret or Redis env vars            | **500** `Server configuration error` (the existing pattern). Never a bypass |

### Files

- New: `rateLimit/policy.ts`, `rateLimit/clientIp.ts`, `rateLimit/chatRateLimit.ts`.
- Changed: `pages/api/chat.ts` (`enforceRateLimit`), `redis/client.ts` (`retry: false`), `ai/chatContract.ts` (`ChatErrorResponse`), `chat/messages.ts`, `useChatSession.ts` (comment only).
- Tests: `__tests__/helpers/fakeUpstash.ts` (a fake Upstash at the `fetch` boundary, used under the **real** ratelimit and redis SDKs), `rateLimit/*.test.ts`, `__tests__/api/rateLimit.route.test.ts`, `__tests__/live/rateLimit.live.test.ts`. The four existing route/UI test files stub the limiter to "allowed", or to a per-test decision in the UI tests.

### SDK behaviour verified in `@upstash/ratelimit@2.2.3` source, and the decisions it drove

| Finding                                                                                                                                                                                              | Decision                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`timeout` option (default 5000 ms) fails open:** `applyTimeout` races Redis and _resolves_ `{ success: true, reason: 'timeout' }`                                                                  | `timeout: 0` (disables the race). Our own deadline _rejects_. `toDecision` also rejects any `reason` other than `cacheBlock`, and any result whose shape or `limit` is unexpected                                                       |
| One `limit()` can be **two HTTP commands**: EVALSHA, then EVAL after `NOSCRIPT`. Each gets its own 3 s per-command signal, so the per-command bound alone allows ~6 s                                | `withDeadline` puts a **1 s budget on the whole operation**. Tested: 600 ms EVALSHA→NOSCRIPT + 600 ms EVAL → 503 at 1.0 s. The late "allowed" result is ignored. Seen live: the first script call on this DB really did NOSCRIPT → EVAL |
| The single-region sliding window script is `GET`, `GET`, then `INCRBY` + `PEXPIRE` (first write) only when allowed. A rejected request does not increment                                            | Key expiry is automatic: `PEXPIRE window×2 + 1 s`. Live TTL: **120,964 ms**                                                                                                                                                             |
| **Retries double-count:** `INCRBY` isn't idempotent, and `@upstash/redis` retries on any `fetch` rejection, including when the script already ran but the response was lost                          | **`retry: false`** on the shared client (approved). A transient failure → 503, and the visitor retries explicitly                                                                                                                       |
| Residual: a request that times out after Upstash executed it still used a token                                                                                                                      | Accepted. It over-counts, never under-counts                                                                                                                                                                                            |
| `ephemeralCache` (default on): blocked identifiers are rejected from memory with 0 commands. **Expired entries are only deleted when the same identifier returns**, so growth is unbounded otherwise | `BoundedBlockCache` (a `Map` subclass, max 1,000). On insert at capacity it prunes expired entries, then drops the oldest. Eviction is safe: that identifier is just checked against Redis again                                        |
| `analytics` and `enableProtection` cost extra commands                                                                                                                                               | Both `false`                                                                                                                                                                                                                            |
| `@ai-sdk`'s chat transport builds `APICallError` from status + body only; **response headers are dropped**                                                                                           | `retryAfterSeconds` goes in the JSON body as well as `Retry-After`. The client accepts only an integer in (0, 3600]                                                                                                                     |

### Client IP (anti-spoofing)

- Vercel documents that it **overwrites** `X-Forwarded-For` ("do not forward external IPs… to prevent IP spoofing"), and that `x-real-ip` is identical to it.
- **Trusted only on a real Vercel deployment:** `VERCEL === '1'` **and** `VERCEL_ENV ∈ {production, preview}`. The second check is there because `vercel env pull` writes `VERCEL=1` into local env files.
- There it reads `x-real-ip` (single value, `net.isIP`-checked). A list, a repeated header or an invalid value → `undefined` → 503.
- **Everywhere else**, every forwarding header is ignored and the TCP peer (`req.socket.remoteAddress`) is used. Only this path runs today, because the route is dev-only.
- **Canonicalization (`toRateLimitSubject`):**
  - IPv4 is kept as-is. Node accepts only canonical dotted decimal (`01.2.3.4` is rejected).
  - IPv4-mapped IPv6 in any notation → the IPv4.
  - Other IPv6 → the **/64** prefix as four unpadded lowercase hextets + `::/64`, after expanding `::`, embedded IPv4 and case, and stripping zone IDs.
  - Tested: 8 spellings of `2001:db8::/64` → one subject, and 5 spellings of `1.2.3.4` → one subject.

### Keys and secret

- Key: `nicode:{env}:rl:chat:ip:{HMAC-SHA256(secret, subject) base64url}:{window}`. `{env}` is the trusted `VERCEL_ENV`, else `NODE_ENV` (`[a-z]+` only, otherwise `unknown`). Live tests use `nicode:test:`.
- **`RATE_LIMIT_IP_HMAC_SECRET`:** **standard base64 of ≥ 32 random bytes**. It is validated, and decoded bytes are used as the HMAC key. Generate with `openssl rand -base64 32`. Generated into `.env.local` this session (never printed, never committed; the file is ignored). Needs a separate value per Vercel environment at deploy time. Rotating it resets all counters, which is harmless.
- Why HMAC rather than a hash: the IPv4 space is 2³², so a plain SHA-256 of an IP is reversible by brute force.

### Logging

- `[chat] rate limited { source, durationMs }` (info).
- `[chat] rate limit unavailable { errorKind, reason?, durationMs }` (error).
- Never logged: IP, HMAC, key, credentials, error messages. A route test asserts this over every log call.

### Frontend

429 and 503 join 400/413 as "not processed". The message is removed from history and put back into the composer ahead of any newer draft, with no Retry button. Banner texts:

- 429: "You're sending messages too quickly… try again in N seconds."
- 503: "temporarily unavailable…"

No visual changes.

### Measurements (live, local machine → us-east-1, 5 runs)

| Outcome                              | Median latency                                                    | HTTP requests | Billable Redis commands (SDK `docs/costs.mdx`) |
| ------------------------------------ | ----------------------------------------------------------------- | ------------: | ---------------------------------------------- |
| First call, new connection           | 155–178 ms (TLS setup)                                            |             1 | 5 (EVALSHA, GET, GET, INCRBY, PEXPIRE)         |
| First call ever on the DB (NOSCRIPT) | 80 ms on a warm connection, seen once                             |             2 | + 1 failed EVALSHA                             |
| Allowed, warm                        | 35.5–39.8 ms (max 45.9)                                           |             1 | 4 (EVALSHA, GET, GET, INCRBY)                  |
| Rejected by Redis                    | 35.4–36.2 ms                                                      |             1 | 3 (EVALSHA, GET, GET)                          |
| Rejected by block cache              | 0.0–0.1 ms                                                        |         **0** | **0**                                          |
| 15 concurrent, same IP               | max 75–84 ms; **exactly 10 allowed** in every run (atomic script) |            15 | —                                              |

- **HTTP requests ≠ billable commands.** We measured HTTP requests exactly, by counting at `fetch`. Upstash bills the Redis commands a script executes, so one allowed request costs **1 HTTP request but ~4 commands**.
- The billable column comes from the SDK's cost table. It is not measured: Upstash's `INFO total_commands_processed` was tried and **rejected as a measure**. Consecutive reads gave inconsistent deltas, including negative ones (replica/aggregation effects).
- To confirm, compare the Upstash console's command counter before and after a `yarn test:live` run.
- Budget (by the table): a visitor at the full limit costs ~40 commands per window (long-run ≤ 10 allowed per minute). Spam beyond the limit costs 3 commands once per window, then 0 while the instance is warm.

### Results

| Check                                    | Result                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                              | **214/214** (122 → 214), 3 consecutive runs, no network                                                                                                                                                                                                                                                              |
| `yarn test:live`                         | 6/6, 5 consecutive runs (PING, cost/latency, 15-way concurrency, TTL, reset after window + key expiry on a 2 s window)                                                                                                                                                                                               |
| Mutation checks (12)                     | All caught: SDK timeout re-enabled (1 failure), deadline removed (4), timeout reason accepted (1), retries on (3), trust XFF locally (3), per-address IPv6 (10), raw IP key (2), limit after validation (1), 503 fails open (8), 429/503 not restored (5), cache never evicts (1), default unbounded cache wired (1) |
| `tsc --noEmit` / deprecations / Prettier | Pass / 0 / pass (`check-format` flags only the untouched `scripts/jobscout/seen.json`)                                                                                                                                                                                                                               |
| `next build` + client bundle scan        | Pass. 0 hits for secret/env names, the Upstash host, `@upstash/ratelimit`, limiter code or log labels. `x-real-ip` appears only in `@ai-sdk/provider-utils`'s own header denylist (pre-existing, not our code). Positive control found                                                                               |

### Known limitations (accepted for now)

- `Retry-After` is the end of the current fixed sub-window. With a sliding window, the previous window's weight can still reject a retry made right after it, which gives another 429 that is cheap (served from the cache or 3 commands).
- A malformed Redis reply that makes the SDK throw a `TypeError` (e.g. `result: null`) is logged as `network`. It still fails closed with 503.
- The block cache is per instance. Other instances still ask Redis, which remains the source of truth.
- Behind a non-Vercel proxy or CDN in front of Vercel, all traffic would share the proxy's IP. Revisit before adding one.

---

## 2026-11-28 — Session 7 (Phase 3, Task 3.1.1: Redis client + connectivity)

### Setup (by the user)

Upstash database `nicode-ai-chat` (us-east-1, Free, eviction disabled). `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` in `.env.local`. Installed `@upstash/redis@1.41.1` and `@upstash/ratelimit@2.2.3` (its peer range is `^1.41.1`, so the two versions match).

### Completed

- `src/library/redis/client.ts`: `getRedisClient()` is a lazy, module-level singleton (one client per warm runtime instance), plus `RedisConfigurationError`. It reads the env vars on first call, trims them, requires both, and requires an `https:` URL. Errors name the variable, never the value. A failed attempt isn't cached.
- `src/library/redis/errors.ts`: `classifyRedisError` (`configuration | timeout | response | network | unexpected`), `toSafeRedisErrorLog` (kind + name only), `logRedisError`. Same pattern as `ai/errors.ts`.
- Live suite, opt-in: `yarn test:live` (`vitest.live.config.mts`, `*.live.test.ts`, excluded from `yarn test`). Loads `.env.local` with Node's built-in `process.loadEnvFile` (no dotenv). No HTTP endpoint was added.
- `.env.local` is ignored (`.gitignore:28`, `.env*.local`) and has never been committed. The only env file in history (`.env`, 2024) held the three public `NEXT_PUBLIC_EMAILJS_*` IDs.

### SDK facts verified in installed `node_modules` (v1.41.1), and the decisions they drove

| Fact                                                                                                                                                                    | Decision                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `Redis.fromEnv()` only `console.warn`s on missing variables, then fails on the first command. It also silently falls back to `KV_REST_API_*`                            | Explicit `new Redis({ url, token })` with our own validation that throws                                    |
| **No timeout by default.** `signal` can be an `AbortSignal` or a factory. With a **static** signal, an aborted command **resolves to `null`** instead of throwing       | `signal: () => AbortSignal.timeout(3000)`: a fresh signal per command, which throws `TimeoutError` on abort |
| Default retry: 5 retries, `e^n·50` ms backoff (~11.7 s of sleeping). Only `fetch` failures are retried, never HTTP error responses                                      | `retries: 2`, 50/100 ms backoff. The 3 s timeout covers all attempts                                        |
| **Auto-pipelining is on by default.** Commands in the same tick, even from different concurrent requests, are batched into one `/pipeline` call with one shared failure | `enableAutoPipelining: false`: one command per HTTP call, failing independently                             |
| `UpstashError.message` appends `command was: [...]` (keys = future user IDs/IPs). `UrlError` echoes the URL. JSON-parse errors embed the body                           | Log only `{ kind, name }`, never `message` or `cause`                                                       |
| Telemetry headers (SDK/runtime/platform) are on by default                                                                                                              | `enableTelemetry: false` (not needed)                                                                       |

### Tests

- `client.test.ts` (14, SDK constructor mocked): lazy creation, singleton reuse, trimmed credentials and settings, backoff bound, signal factory gives distinct fresh signals, missing/blank variables, non-https URL rejected without echoing it, failed attempt not cached.
- `client.sdk.test.ts` (4, **real SDK**, `fetch` stubbed): PING request shape (URL, body, bearer, no telemetry headers); network failure → 3 attempts → `network`; 401 → 1 attempt → `UpstashError`/`response`; timeout → throws (not `null`), no retry → `timeout`. These pin the SDK behaviour above against future upgrades. The first run caught the auto-pipelining default: PING went to `/pipeline`.
- `errors.test.ts` (12): classification, and keys, URLs and hostnames never reach log entries.
- `redis.live.test.ts` (2, live): 6 sequential PINGs → `PONG`. A deliberately invalid token → `response`.

### Live PING latency (local dev machine → us-east-1, 6 sequential PINGs per run, 5 runs)

| Run | First (ms) | Subsequent min / median / max (ms) |
| --: | ---------: | ---------------------------------: |
|   1 |        167 |                 30.1 / 35.9 / 43.2 |
|   2 |        153 |                 31.3 / 36.2 / 36.6 |
|   3 |        158 |                 33.6 / 36.1 / 36.7 |
|   4 |        152 |                 32.5 / 36.1 / 41.9 |
|   5 |        289 |                 34.2 / 37.0 / 38.3 |

The first command pays for DNS + TCP + TLS before the request itself, about 4–5× a warm request. Later commands reuse undici's pooled keep-alive connection, so each costs about one round trip (~35 ms from here). In production, a warm Vercel instance near us-east-1 should see single-digit ms. Each cold start pays the handshake once. This is why the client is a module-level singleton, and why the rate-limit check should be one command per chat request. These numbers are from a local machine; production latency is not measured yet.

### Results

| Check                                               | Result                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `yarn test`                                         | **122/122 pass** (92 → 122), 3 consecutive runs, no network                                                              |
| `yarn test:live`                                    | 2/2 pass, 6 runs                                                                                                         |
| `tsc --noEmit` / deprecation diagnostics / Prettier | Pass / 0 / pass for all changed files (`check-format` flags only the existing `scripts/jobscout/seen.json`, not touched) |
| `/api/chat`                                         | Unchanged, still development only, no rate limiting yet                                                                  |

---

## 2026-11-27 — Session 6 (Task 2.2 review follow-ups: edge cases + hook/component tests)

### Hook tests first: 4 real bugs reproduced

`useChatSession` and `ModelChat` tests were written against the existing code before any fix:

| Concern                                  | Before the fix               | Root cause (verified in ai@7.0.181)                                                                                                             |
| ---------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Rapid duplicate submit                | ❌ 2 requests                | `sendMessage` sets `status: 'submitted'` only after an internal `await`, and React re-renders later still, so both calls saw `isBusy === false` |
| 2. Stop before the first token           | ❌ no feedback, no retry     | `onFinish` reports an assistant message that was never added to `messages`, so the ending was recorded for an invisible message                 |
| 3. Rejected-message restoration          | ❌ rejected text lost        | `current \|\| rejected` dropped it whenever a new draft existed                                                                                 |
| 4a. Clear during active streaming        | ✅ already safe              | `stop()` awaits the response's completion promise and the job queue                                                                             |
| 4b. Clear right after Send (same render) | ❌ cleared message came back | `clear()` only stopped `if (isBusy)`, which lagged, so `stop()` was skipped                                                                     |

### Fixes (`src/library/chat/useChatSession.ts`, `messages.ts`, `ModelChat`)

1. **Synchronous guard:** `inFlightRef` + `runExclusive` for `send` and `retry`. One request at a time, enforced without waiting for a re-render.
2. **`getEndingTargetId`:** if the reply never became visible, the ending (e.g. `stopped`) is attached to the user turn it answered. `ModelChat` shows the note under that turn while it is still the last message, with Retry. Retry resends it via `regenerate()`.
3. **`mergeRejectedIntoDraft`:** the rejected text goes back into the composer **before** any draft typed meanwhile (`rejected\n\ndraft`), without duplicating it.
4. **`clear()` always calls `stop()`.** One call covers every phase. Before the request is active, `stop()` aborts the SDK's `pendingMessagePreparations` and `sendMessage` bails (the only `await` before that point is guarded). Afterwards it aborts the request and waits for in-flight writes and `onFinish`, so nothing can re-add messages or endings.

**Simplified after mutation testing.** I first also added a stop-retry loop in `clear()`, an `isRequestPending` state, an epoch guard for late `onFinish`, and a `clearingRef`. Mutation tests plus reading the SDK showed none of them were needed: no test failed without them, and the SDK sequencing above covers each case. All four were removed rather than kept as untested complexity.

**`thoughtSignature` (decision: strip):** `sanitizeClientStream` in `src/pages/api/chat.ts` (formerly `rewriteAbortChunks`) now also removes `providerMetadata` from every browser-facing chunk; 19 chunk types can carry it. Revisit when tool calling needs signatures preserved (Phase 5).

### Tests added

- Dev dependencies, exact pins, all at least two weeks old: `@testing-library/react@16.3.3`, `@testing-library/dom@10.4.2`, `jsdom@31.0.0`. Per-file `// @vitest-environment jsdom`.
- `src/__tests__/chat/testUtils.ts`: real `/api/chat` handler + scripted mock model + a fetch stub that resolves the app's relative `/api/chat` URL and counts requests.
- `useChatSession.test.tsx` (7): streaming; same-render double send → 1 request; stop before first token → `stopped` on the user turn + retry works; rejected message restored alongside a newer draft; clear mid-stream stays cleared + new conversation clean; clear before the request is active; send during clear is a no-op and keeps the draft.
- `ModelChat.test.tsx` (5): fixed model label with no selector; double Enter → 1 request + Markdown rendered; Stop before first token → "Response stopped." + Retry → reply; rejected 400 → alert + composer has both texts + no Retry; Clear during streaming → empty state, no alert.
- Route: provider metadata (`thoughtSignature`) stripped, text and chunk order unchanged.
- `messages.test.ts`: `getEndingTargetId`, `mergeRejectedIntoDraft`.

**Test-design lesson:** the first "stop before first token" component test was flaky. It passed alone and failed after any other test. Instrumentation showed the stop could land while the request body was still uploading, so the handler never ran and the Retry consumed the stalling script. The test now waits until the model has been called (`doStreamCalls`) before pressing Stop.

### Results

| Check                                               | Result                                                                                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                                         | **92/92 pass**, 5 consecutive runs                                                                                                                                           |
| Mutation checks (final code)                        | Each remaining fix reverted → caught: duplicate guard (1 failure), ending target (2), draft merge (2), unconditional stop (4), metadata stripping (1)                        |
| `tsc --noEmit` / deprecation diagnostics / Prettier | Pass / 0 / pass                                                                                                                                                              |
| `next build`                                        | Pass                                                                                                                                                                         |
| Client bundle scan                                  | 0 hits: key, env var name, system prompt, Google endpoint, server validation text, server log label, `@testing-library` (test-only code not bundled). Positive control found |
| Live Gemini via dev server                          | Stream has **0** `thoughtSignature` / `providerMetadata`; text and `finish: stop` intact                                                                                     |

---

## 2026-11-27 — Session 5 (Phase 2, Task 2.2: frontend integration)

### Completed

**Dependency**

- `@ai-sdk/react@4.0.186`, pinned exactly. Each `@ai-sdk/react` release depends on one exact `ai` version, and 4.0.186 is the one paired with our `ai@7.0.181`. Older versions would add a second copy of `ai` to the client bundle (verified: 0 nested copies). It was 4 days old, an approved exception to the two-week rule, because it was published within a minute of the `ai@7.0.181` already adopted. It adds `swr`, `throttleit` and `@ai-sdk/mcp` as transitive dependencies.

**Server: timeouts reach the client as errors** (`src/pages/api/chat.ts`)

- Finding: the browser's chat client (`processUIMessageStream`) has **no case for `abort` chunks**, so a server timeout looked like a normal completion (`isAbort: false`, `isError: false`, status `ready`). The SDK also put `"TimeoutError: Chunk timeout of 50ms exceeded"` (our budgets) in the chunk's `reason`.
- Fix: `rewriteAbortChunks` turns a timeout `abort` into `{ type: 'error', errorText: CHAT_TIMEOUT_MESSAGE }` and forwards other aborts without the reason. It relies on `onAbort` running before the chunk is emitted (verified).

**Shared contract** (`src/library/ai/chatContract.ts`, browser-safe)

- `CHAT_LIMITS` (moved from `validation.ts`, which re-exports it), `CHAT_STREAM_ERROR_MESSAGE`, `CHAT_TIMEOUT_MESSAGE`. The browser imports limits and error texts without pulling in Zod or server code.

**Client logic** (`src/library/chat/`)

- `messages.ts` (pure functions):
  - `getMessageText`, `getConversationChars`
  - `checkCanSend` (mirrors the server limits)
  - `classifyReplyEnding`: completed / stopped (user stop: `isAbort` is only set by the client's own abort) / interrupted (no `finish` chunk and not user-stopped) / truncated (`finishReason: length`) / failed
  - `describeChatError`: fixed user-facing texts, never the raw `error.message`, which for HTTP errors is the response body
  - `isRejectedRequest` (400/413)
- `useChatSession.ts`: wraps `useChat` with `DefaultChatTransport({ api: '/api/chat' })` and `throttle: 50`.
  - Tracks how each reply ended.
  - Guarded `send`: blocked while busy or over the limits.
  - `stop`; `retry` via `regenerate()` (resends the last user turn, compatible with validation); `clear` (stops first).
  - On a 400/413 it removes the rejected user message from history and puts it back in the composer. Otherwise every later request would resend it and fail again.

**UI** (`src/components/layout/modelChat/`, existing design kept)

- Model selector removed; the header shows a static "Gemini 3.5 Flash-Lite" label and a "Clear chat" button.
- Renders `UIMessage.parts`: assistant replies as Markdown, user messages as plain text. Typing dots while `submitted`, cursor while `streaming`.
- Send becomes Stop while busy (prevents duplicate submissions; Enter is ignored during IME composition).
- Notes under replies ("Response stopped.", "The response was interrupted.", "…cut off at the length limit.") with Retry. Error banner (`role="alert"`) with Retry. Partial text is always kept.
- Composer: `maxLength` from the limits, a counter at 80% of the limit, and a notice when the conversation is too long.
- `ChatMarkdown.tsx`: `react-markdown` + Prism, the same setup as the blog.
  - `skipHtml`; the default URL transform drops `javascript:`.
  - **Images are not loaded** (alt text shown), because an injected image URL could leak data and our CSP allows `img-src https:`.
  - Links get `target="_blank" rel="noopener noreferrer nofollow"`.
- Copy: the page description and empty state no longer mention model choice.
- Fixed a deprecation: `React.FormEvent` → `React.SubmitEvent<HTMLFormElement>`.

**Tests**

- `src/__tests__/helpers/apiServer.ts`: the shared node:http adapter for API routes, extracted from the route tests.
- `src/library/chat/messages.test.ts`: limits at their exact boundaries, ending classification, error mapping, no raw error content.
- `ChatMarkdown.test.tsx`: renders to static HTML, so no DOM library is needed. Covers Markdown, code blocks (no nested `<pre>`), no raw HTML/script/onerror, no images, `javascript:` stripped, safe link attributes. Vitest now also includes `*.test.tsx`.
- `src/__tests__/chat/chatClient.test.ts`: **the real `Chat` (what `useChat` wraps) + `DefaultChatTransport` → the real `/api/chat` handler over HTTP**, with only the model mocked. Covers: multi-turn; user stop → `stopped` with the partial reply kept; **server timeout → `error` status + timeout message with the partial reply kept**; mid-stream failure → regenerate recovers; regenerate after completion; length → `truncated`; 400 → friendly message, model never called; clear.
- Route timeout tests updated: they expect an `error` chunk, no `abort` chunk, and no `TimeoutError` / budget text.

### Results

| Check                                               | Result                                                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn test`                                         | **73/73 pass** (5 consecutive runs, all green)                                                                                                                                        |
| Mutation checks                                     | Removing the timeout rewrite → 4 failures (client + route); rendering images → 1 failure                                                                                              |
| `tsc --noEmit` / deprecation diagnostics / Prettier | Pass / 0 / pass                                                                                                                                                                       |
| `next build`                                        | Pass. Warnings (DEP0205, localStorage) are pre-existing Node 26 / Next internals, also on the pre-change tree                                                                         |
| Client bundle scan (`.next/static`)                 | 0 hits each for: real key, `GOOGLE_GENERATIVE_AI_API_KEY`, system prompt, Google API endpoint, server validation text, server log label. Positive control (client timeout copy) found |
| Dev server                                          | `/chat` 200; new header present; no old model names or mock text. A real Gemini reply streamed a fenced TypeScript block                                                              |

### Not verified by Claude

- **Visual check in a real browser**: Markdown styling, the Stop and Retry flows, scrolling. Needs a manual pass by the user.
- React component tests (Testing Library + jsdom) were deliberately not added (approved); the component is a thin layer over the tested hook logic.

---

## 2026-11-27 — Session 4 (Task 2.1 review follow-ups, PR #60)

### 1. Can `onEnd` log `completed` after a failure? Yes, so it was fixed

Measured with `MockLanguageModelV4` against installed `ai@7.0.181`:

| Scenario                                       | `streamText` callbacks                                                    | UI stream `onEnd` outcome | Old log      | New log                  |
| ---------------------------------------------- | ------------------------------------------------------------------------- | ------------------------- | ------------ | ------------------------ |
| Normal                                         | `onEnd(stop)`                                                             | completed                 | completed    | **completed**            |
| Error mid-stream                               | `onError`, `onEnd(finishReason: error)`                                   | completed                 | ❌ completed | **failed**               |
| Error, then provider sends `finish`            | `onError`, `onEnd(finishReason: stop)`                                    | completed                 | ❌ completed | **failed**               |
| Provider throws before streaming               | `onError` only (no `onEnd` / `onAbort`)                                   | failed                    | ❌ no record | **failed** + `errorKind` |
| `firstChunkMs` / `chunkMs` / `totalMs` timeout | `onAbort(reason: TimeoutError)` only, no `onError`                        | aborted                   | ❌ aborted   | **timed-out**            |
| Client disconnect                              | `onAbort(reason: AbortError)`; UI `onEnd(isCancelled)` may fire **first** | unknown / aborted         | aborted      | **aborted**              |

- Fix (`src/pages/api/chat.ts`): the `streamText` callbacks only record state (first error, end event, abort reason). The UI stream's `onEnd`, which fires exactly once in every scenario, writes one completion log via `resolveOutcome`: `isCancelled` → aborted; abort with `TimeoutError` → timed-out; other abort → aborted; any error, no end event, or `finishReason: error` → failed; otherwise completed.
- `failed` and `timed-out` are logged at warn level; `completed` and `aborted` at info. `failed` includes `errorKind` (classification only, no message).
- `CHAT_TIMEOUT` moved from `chat.ts` to `model.ts`, next to the other server-controlled call settings, so tests can override it. Values are unchanged (60 s / 15 s / 15 s).

### 2. Deterministic timeout tests (no live requests)

- The tests replace `CHAT_TIMEOUT` with millisecond budgets via a hoisted mutable object. Mock providers either stall forever or stream forever, so only the configured timeout can end the request.
- Covered: `firstChunkMs` (no data), `chunkMs` (stall mid-response), `totalMs` (endless stream). For each: HTTP 200, the model's `abortSignal` is aborted with `TimeoutError` (so the provider request stops), exactly one `timed-out` warn log, and the stream ends with an `abort` chunk.
- Also: production budgets are unchanged; outcome tests for completed, failed (mid-stream, error then `stop`, failure before streaming) and aborted.
- Regenerate-shaped requests are accepted, and `resume-stream` is rejected (validation tests).

### Results

| Check                                             | Result                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `yarn test`                                       | **42/42 pass** (23 validation, 19 route)                                        |
| Flakiness                                         | 10 consecutive full runs: 40/40 each (before the 2 validation tests were added) |
| Mutation checks                                   | "Trust `onEnd` alone" → 2 failures; "timeouts reported as aborted" → 3 failures |
| `tsc --noEmit`, deprecation diagnostics, Prettier | Pass, 0, pass                                                                   |
| Real Gemini e2e (two turns + a disconnect)        | `completed` ×2 with usage, `aborted` ×1                                         |

### New finding

- **On timeout the client receives an `abort` chunk, not an `error` chunk.** The UI would show a silently truncated reply. Task 2.2 must handle it: either show a timeout notice in the UI when the stream ends with `abort` and the user didn't press stop, or have the server replace the final `abort` with an `error` chunk when the abort reason was a timeout.

---

## 2026-11-27 — Session 3 (Phase 2, Task 2.1)

### Completed

**New and changed files**

- `src/pages/api/chat.ts`: the streaming endpoint, development only (404 otherwise), POST only (405 with `Allow`), body limit `bodyParser.sizeLimit: '64kb'` (413).
  - Flow: validate → `getChatModel()` → `streamText` → `toUIMessageStream` → `pipeUIMessageStreamToResponse` (SSE, the format `useChat` consumes).
  - Server-controlled settings: `...CHAT_CALL_SETTINGS` (reasoning `minimal`, `maxOutputTokens` 500), `instructions: CHAT_INSTRUCTIONS`, `maxRetries: 1`, `timeout: { totalMs: 60s, firstChunkMs: 15s, chunkMs: 15s }`.
  - Disconnect: an `AbortController` is aborted on `res` `'close'` (if `!writableFinished`) and passed as `abortSignal`.
  - Callbacks: `onError` → sanitized `logAiError`; `onEnd` / `onAbort` → metadata-only completion log (outcome, finishReason, duration, input/output/reasoning tokens, warning types).
  - `toUIMessageStream`: `sendReasoning: false`, `sendSources: false`, `onError` → fixed message `CHAT_STREAM_ERROR_MESSAGE`.
- `src/library/ai/validation.ts`: Zod policy for the `useChat` body `{ id, messages, trigger, messageId }`.
  - Unknown keys are stripped.
  - Roles: `user` and `assistant` only (`system` rejected). Parts: `text` only, plus `step-start` on assistant messages, which is dropped. File, tool, reasoning and data parts are rejected.
  - Limits: 40 messages; 4,000 characters per user message and 8,000 per assistant message; 24,000 characters total; the last message must be a non-blank user message.
  - Over-limit requests are **rejected, not trimmed**; trimming is a Phase 3 context-management decision.
  - Validation errors return issue codes and paths only, never values.
- `src/library/ai/prompts.ts`: `CHAT_INSTRUCTIONS`, a minimal system prompt.
- `src/library/ai/errors.ts`: `classifyAiError` (configuration, timeout, aborted, provider, unexpected), `toSafeErrorLog` (allowlisted fields, plus Google's `data.error.status` only when it matches `^[A-Z_]+$`) and `logAiError` (aborts logged at info level).
- Removed `src/pages/api/ai-smoke.ts` (Phase 1 smoke test), as planned.
- Testing: added `vitest@5.1.0` and its required peer dependency `vite@8.3.8`, both pinned exactly and both at least two weeks old (5.1.2 was two days old). Added `vitest.config.mts` (`@/` alias, Node environment, tests excluded from `src/pages`) and `yarn test` / `yarn test:watch`.

**v7 API findings (installed `ai@7.0.181`)**

- `result.pipeUIMessageStreamToResponse()` is **deprecated**. Use the standalone `toUIMessageStream({ stream: result.stream })` + `pipeUIMessageStreamToResponse({ response, stream })`.
- `system` is deprecated in favor of `instructions`; `onFinish` in favor of `onEnd`. `convertToModelMessages` is async. `allowSystemInMessages` defaults to `false`.
- **The default `streamText` `onError` is `console.error(error)`.** It would log the raw provider error, including the full conversation, so it must always be overridden.
- `toUIMessageStream` defaults to `sendReasoning: true`, so it's set to `false` explicitly.
- The SDK's own disconnect handling cancels its stream reader but does **not** abort the provider request (confirmed by the test that fails without it). Our `abortSignal` is required to stop generation and billing.

**Test results (actual)**

| Check                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsc --noEmit`                                           | Pass                                                                                                                                                                                                                                                                                                                                                                                                        |
| Deprecation diagnostics on all new files, tests included | 0                                                                                                                                                                                                                                                                                                                                                                                                           |
| Prettier                                                 | Pass                                                                                                                                                                                                                                                                                                                                                                                                        |
| `yarn test`                                              | **31/31 pass**: 21 validation unit tests and 10 route integration tests (real handler on node:http, `MockLanguageModelV4`)                                                                                                                                                                                                                                                                                  |
| Integration coverage                                     | 404 outside dev; 405; 400 with no logged content; 500 configuration error; SSE text deltas + finish; server settings enforced (500 tokens, `minimal`, system prompt) despite client overrides; multi-turn role order; mid-stream error → generic message only; `APICallError` log allowlist incl. `providerStatus: RESOURCE_EXHAUSTED` with no leaks; disconnect aborts the model signal and logs `aborted` |
| Mutation checks                                          | Removing `abortSignal`, the `onError` override, or the generic client error each made the matching test fail                                                                                                                                                                                                                                                                                                |
| Real Gemini, single turn (dev server)                    | 200; headers in 43 ms; first token ≈0.5 s; incremental `text-delta` chunks; `finish: stop`                                                                                                                                                                                                                                                                                                                  |
| Real Gemini, multi-turn                                  | Turn 2 answered "Rust" from turn 1's context                                                                                                                                                                                                                                                                                                                                                                |
| Real Gemini, disconnect                                  | Client aborted at 507 ms → `[chat] completion { outcome: 'aborted' }`                                                                                                                                                                                                                                                                                                                                       |
| Request guards (real Next)                               | GET 405; system role 400; malformed JSON 400 (rejected by Next); text/plain 400; 5,000-char message 400; 70 KB body 413                                                                                                                                                                                                                                                                                     |
| `next build` + `next start`                              | `/api/chat` 404                                                                                                                                                                                                                                                                                                                                                                                             |
| Real key or system prompt in `.next/static`              | 0 files                                                                                                                                                                                                                                                                                                                                                                                                     |

### Findings for later phases

- **Mid-stream failures return HTTP 200 plus an `error` chunk** (headers are sent before the model responds). Accepted tradeoff; the server log records the real cause.
- **The system prompt costs about 120 input tokens per turn** (a 10-word question used 130 input tokens). Count it in Phase 3 cost estimates.
- **Aborted streams report no usage** (no final `finish` part), yet the tokens generated before the abort are billed. Phase 3 cost tracking must estimate them.
- **Gemini's `providerMetadata.google.thoughtSignature`** (an opaque, encrypted reasoning-state blob) reaches the client inside a `text-delta` chunk. Validation strips it when the client sends it back, so it can't be injected. It's low risk for text-only chat. Revisit in Phase 5: tool calling with thinking needs signatures round-tripped, which argues for server-side history (Phase 4).
- The client can fabricate assistant turns, since history is client-held. That's unavoidable until server-side persistence (Phase 4). Validation limits the shape and size.
- Node 26 prints a `DEP0205` deprecation warning from Vite/Vitest internals. It's harmless.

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

## Next session — exact starting point

1. Follow-up review of PR #78 (Task 3.5.5, Sessions 35–36). On approval, Task 3.5 is complete.
2. **After approval only:** Task 3.6 — spend control and the emergency disable switch.
3. Still pending from 3.2: the manual browser auth smoke tests.
4. Optional: a dedicated Supabase test account (`SUPABASE_TEST_EMAIL` / `SUPABASE_TEST_PASSWORD`). It would enable the skipped live Auth test and a genuine-session authenticated route measurement.

### Open items / decisions deferred

**Phase 2 follow-ups**

- ~~**Timeout UX**~~: **resolved in Session 5.** The server rewrites timeout aborts into a generic `error` chunk; the client shows the error and keeps the partial reply.
- **Regeneration:** implemented (Retry → `regenerate()`) and tested end to end. Compatible with the last-user-message rule. `regenerate()` slices history to just before the regenerated assistant message and sends `trigger: 'regenerate-message'` (verified in the SDK; covered by a test). `trigger: 'resume-stream'` is rejected with 400; don't enable `resume` in `useChat` until server-side stream storage exists.
- ~~**`thoughtSignature` in the public stream**~~: **resolved in Session 6.** It is stripped from all browser-facing chunks. Phase 5 (tool calling) must revisit preserving signatures, ideally from server-held history. Original note: decide whether to strip `providerMetadata` (Gemini's encrypted reasoning-state blob) from outgoing chunks. Today it's harmless for text-only chat, and inbound copies are already stripped by validation. Stripping saves payload and exposes less provider internals, but tool calling with thinking (Phase 5) needs signatures round-tripped, ideally from server-held history (Phase 4).

**Phase 3**

- ~~**Token-based context budgets:** replace character limits (24k chars ≈ 6k tokens) with token budgets per tier, and decide between trimming history and rejecting. Account for the system prompt overhead (~120 input tokens per turn).~~ **Researched in Sessions 20–21:** count every request with `countTokens` and reject over budget (no trimming); the character limits stay as infrastructure safeguards; 24k characters can be 18k+ tokens, not 6k. Implementation: Task 3.4.2 onward, after approval.
- ~~**Counting before quota reservation**~~ **resolved in Session 33 (Task 3.5.4):** the count admission now runs before `countTokens` (a visitor at their limit is refused without a count; counting is bounded application-wide at 20 / minute and 200 / day). Original note (Session 25; `admitTokenCount` built in Session 29): a client with an exhausted generation quota can still cause one `countTokens` call per request that passes the IP limiter (a route test documents this). Needs aggregate protection (global limits, or a cheap quota pre-check before counting). See Session 21 §3.
- **Provider retries in the future global spend limit:** ~~`streamText` runs with `maxRetries: 1`~~ (Session 25: now `maxRetries: 0`; the points below still apply to provider-side billing of failed calls), so one admitted attempt (one quota reservation) can make **up to 2 billable provider calls** when the first call fails with a retryable error. The tier quotas count attempts, not provider calls. A global spend limit must count, or bound, each provider call and its tokens, including failed calls billed before they error, and must not assume one call per reservation. Session 21 recommends `maxRetries: 0` at route integration (Task 3.4.4).
- **Cost accounting for aborted and timed-out generations:** no usage is reported (the provider never sends a final `finish`), yet generated tokens are billed. Estimate them, e.g. from streamed text length plus input size, and flag the entries as estimates.
- Supabase server-side verification (Bearer token planned), rate limiting, spend cap, correlation IDs in logs.
- ~~**Redis failure policy**~~: **resolved in Session 8.** Fail closed (503) with a 1 s operation budget. Keys use HMAC-SHA256 pseudonyms.
- **Upstash Free tier** has a monthly command quota. The rate limit costs ~4 billable commands per allowed request (Session 8 table), plus future spend tracking. Check usage against the quota before launch.
- **Revisit `getClaims()`** only if Auth latency matters. Asymmetric ES256 keys **are** enabled (Session 11), so local verification would cut ~80 ms per signed-in request. Accepting up to `exp` (default 1 h) of revocation lag would then be a deliberate trade, and `iss`/`aud`/`role` checks must be added.
- **Per-user limits (next Phase 3 tasks):** the identity is resolved after the IP limiter. Tiered limits will add a per-user check after identity.
- **Deployment:** set `RATE_LIMIT_IP_HMAC_SECRET` per Vercel environment (Sensitive). Confirm "Enable access to System Environment Variables" is on, because `VERCEL`/`VERCEL_ENV` gate the trusted-header path.

**Phase 4**

- **Server-controlled conversation history:** today the client sends and can fabricate the whole history, including assistant turns. Persisting conversations server-side (Supabase, with RLS) and loading history by conversation ID removes that and enables signature round-tripping.

**Tooling and deployment**

- **ESLint is broken (pre-existing):** ESLint 8 with the legacy `.eslintrc.json` crashes loading `eslint-config-next@16`, and `yarn lint` calls `next lint`, which Next 16 removed. Needs a migration to flat config and ESLint 9.
- Vercel: Production env var (Preview excluded until rate limiting exists); `maxDuration` for `/api/chat` at deploy time.
- Switch to the paid Gemini tier before public launch.
- `/chat` bundle includes the full Prism `react-syntax-highlighter` build, the same as the blog. A possible later optimization is `PrismLight` with registered languages.
- Client-side limits mirror the server's character limits. When Phase 3 moves to token budgets, update `checkCanSend` (or return structured 400 codes).
