# AI Chat — Architecture

How the chat works **today** (after Task 3.5, PR #78, the Task 3.6.2 emergency switch, the Task 3.6.3a spending reservation and the Task 3.6.3b advisory spending check, PR #83). This describes the current implementation; for status and open work see [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md), for the reasons behind the design see [DECISIONS.md](DECISIONS.md), and for history see the [session archives](archive/phase-3.md).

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
  K -- switch off, missing or invalid --> R503s[503 Service unavailable]
  K -- visitor limit --> R429b[429 rate_limited / daily_quota_exceeded]
  K -- spending accounting inconsistent --> R503v[503 Service unavailable]
  K -- tier's smallest reservation does not fit, or global counting capacity --> R503c[503 capacity_exhausted]
  K -- admitted --> L{Gemini countTokens}
  L -- unavailable --> R503d[503 / 500]
  L -- over input budget --> R413[413 input_budget_exceeded]
  L -- within budget --> M{Generation reservation script}
  M -- switch off, missing or invalid --> R503t[503 Service unavailable]
  M -- visitor limit --> R429c[429 rate_limited / daily_quota_exceeded]
  M -- global generation capacity or daily spending budget --> R503e[503 capacity_exhausted]
  M -- spending accounting inconsistent --> R503u[503 Service unavailable]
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
| 8   | Count admission        | One atomic script: the emergency switch, read-only checks of the visitor's own quota and of today's spending (Task 3.6.3b), then a reservation of one global counting attempt. Advisory for both (see E).                 |
| 9   | Token count + budget   | Exactly one `countTokens` of the exact generation request (instructions + all messages), 1.5 s deadline, no retries, cancelled on disconnect. `inputTokens <= maxInputTokens` passes.                                     |
| 10  | Generation reservation | One atomic script: the emergency switch again, then visitor minute + day, global generation minute + day and the daily estimated-cost budget, checked and reserved together. The only decision that admits a generation.  |
| 11  | Generation             | `streamText` with server-controlled settings: `reasoning: 'minimal'`, the tier's `maxOutputTokens`, server instructions, `maxRetries: 0`, timeouts (60 s total, 15 s first chunk, 15 s between chunks), the abort signal. |
| 12  | Stream to browser      | `toUIMessageStream` (no reasoning, no sources) piped as SSE; provider metadata stripped from every chunk; a timeout becomes a generic `error` chunk.                                                                      |
| 13  | Completion log         | Exactly one per generation: `completed`, `failed`, `timed-out` or `aborted`, with token usage (see G).                                                                                                                    |

**Disconnects.** The route checks the signal before count admission, after each quota stage and after counting; it never sends a response to a client that has gone. A disconnect during counting aborts the `countTokens` call; during generation it aborts the provider request, which stops further generation. Whether, and for which tokens, the provider bills a cancelled request depends on when it was cancelled (see G, _Cost and billing_). Nothing already reserved is refunded (see E).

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

Daily **estimated-cost budget** (Task 3.6.3a, `CHAT_SPEND_POLICY`): **250,000,000 nano-USD ($0.25) per environment per UTC day.** Each generation reservation reserves `preflightInputTokens × 300 + tierMaxOutputTokens × 2,500` nano-USD (standard paid-tier prices from [`pricing.ts`](../../src/library/ai/pricing.ts), no cache discount): anonymous 1,250,300–2,450,000, authenticated 2,500,300–4,900,000. That allows at most 51 maximum-size authenticated (or 102 maximum-size anonymous) generations a day, so the budget binds before the 100-generation cap for large authenticated requests; one authenticated visitor's full daily quota reserves at most 59 %. A request that does not fit is refused even if a smaller one would. It limits **estimated** cost, not Google's bill (see G, _Cost and billing_); `countTokens` calls are outside it.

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
| `{ns}:quota:chat:global:spend:day:YYYY-MM-DD`          | spending ledger (`<spentNanoUsd>:<generations>`)   |
| `{ns}:control:chat`                                    | emergency switch (string; operator-written only)   |

**Scripts.** [`chatAdmission.ts`](../../src/library/rateLimit/chatAdmission.ts) and [`chatQuota.ts`](../../src/library/rateLimit/chatQuota.ts) each run one Lua script (EVALSHA, EVAL after NOSCRIPT) — atomic, so concurrent requests on any number of instances can never over-admit.

- **Emergency switch** (Task 3.6.2, [ADR-19](DECISIONS.md#adr-19--redis-emergency-switch-checked-inside-both-quota-scripts)): both scripts declare `{ns}:control:chat` as `KEYS[9]` ([`getChatControlKey()`](../../src/library/rateLimit/chatQuota.ts)) and, right after validating their arguments and before `TIME` or any quota key, `GET` it: exactly `enabled` continues; `disabled` → `{7}`; missing → `{8}`; anything else (case, whitespace, other text) → `{14}`. A key of the wrong type makes `GET` raise WRONGTYPE, which surfaces as a script error (`response`, fail closed). The switch therefore wins over every quota check inside the scripts and a refused decision writes nothing; earlier route stages (dev guard, IP limiter, validation, identity) run as before. Code 6 is the spending refusal (both scripts since Task 3.6.3b). The scripts never write the key.
- **Spending ledger** (Task 3.6.3a, [ADR-20](DECISIONS.md#adr-20--atomic-monetary-reservation-with-strict-accounting-consistency)): the reservation script declares the ledger for the app's day − 1 / day / day + 1 as `KEYS[10..12]` and takes the request's cost, the budget and the smallest/largest possible reservation as `ARGV[10..13]`. `reserveGeneration(subject, preflightInputTokens)` computes the cost itself from the provider count and the verified tier — there is no optional cost, default or bypass; an invalid count fails closed (`invalid-cost`) before Redis. The ledger value is one string `<spentNanoUsd>:<accountedGenerations>`, written in the same script as the global generation day counter, with the same `EXAT`. **Both must agree, or the request fails closed** (`{15}`, `invalid-accounting`, generic 503): both absent = a fresh day; exactly one present → refused; both present → the counter must be a canonical integer ≥ 1 and the ledger two canonical integers with `accounted = counter`, `spent ≤ 10^13` and `accounted × minReservation ≤ spent ≤ accounted × maxReservation`. Present zeros (`0`, `0:0`) are impossible states. Nothing is ever repaired, reset, deleted or reconstructed. These checks detect the **supported** inconsistencies — one key missing, a partial write between the two `SET`s, malformed or out-of-range values, a ledger implausible for its generation count — not every possible corruption: a wrong but plausible and mutually consistent pair passes, and a coordinated loss **or rollback** of both keys (e.g. both restored from an older snapshot) is indistinguishable from a real state; losing both at once looks like a fresh day. Accepted without other durable state. Then `spent + cost > budget` → `{6}` (`capacity-limited`, `limit: 'spend'`, Retry-After to 00:00 UTC on the Redis clock), nothing written.
- **Advisory spending check** (Task 3.6.3b, [ADR-21](DECISIONS.md#adr-21--advisory-spending-check-at-count-admission)): the admission script also declares, read only, the **generation** day counter (`KEYS[10..12]`, not its own counting counter) and the ledger (`KEYS[13..15]`) for the same three days, and takes the tier's smallest reservation (`reservationCostNanoUsd(tier, 1)`: 1,250,300 anonymous, 2,500,300 authenticated at today's prices), the budget and the reservation bounds as `ARGV[10..13]`. It validates the two keys with the **same Lua** as the reservation (the shared fragments `CANONICAL_INT_LUA` and `GENERATION_ACCOUNTING_LUA` in `chatQuota.ts`; `RESERVE_SCRIPT` stays byte-identical to its live-verified version, pinned by a test), so the error classes match exactly (`{15}` invalid-accounting, `{11}` a non-canonical counter, WRONGTYPE a Redis error). It refuses with `{6}` only if `spent + tierMinimum > budget` (an exact fit proceeds), before the counting limits, with nothing written. It never writes, initializes, repairs or expires a generation or ledger key and reserves no money: concurrent requests can all pass it, and the reservation re-checks the request's full cost. Missing pricing → `invalid-cost` before Redis; an invalid budget → configuration (500).
- **Clock:** Redis `TIME` is authoritative; the app's clock is only a sanity check (|skew| > 24 h → fail closed, nothing written).
- **Minute limits:** exact sliding logs. An entry is active while its score is greater than `now − 60 s`; Retry-After comes from the blocking entry. Expired entries are trimmed on the next write, so a log may physically hold expired entries.
- **Day limits:** counters for the UTC day, `EXAT` next 00:00 UTC.
- **Order inside a script:** validate state and check **all** limits before any write, in the order — admission: visitor day → visitor minute → accounting consistency → spending (tier minimum) → counting day → counting minute; reservation: visitor day → visitor minute → accounting consistency → generation day → spending (request cost) → generation minute (the first that fails decides the response); then write — day counters first (reservation: visitor day, global generation day, then the ledger), then each minute log: ZADD, PEXPIRE directly after it, then the trim.
- **Advisory vs authoritative:** count admission only _reads_ the visitor quota and the spending accounting (concurrent requests can all pass it) and _reserves_ a global counting attempt. The generation reservation is the authoritative visitor and money decision; each stage reads Redis's own clock and day, and nothing from admission is carried into the reservation. An admission refusal precedes the token count, so an over-budget input gets the 503, not a 413.
- **Redis commands inside the scripts** are not HTTP requests: each stage normally sends one EVALSHA (one HTTP round trip); only after NOSCRIPT does the client send a second request, EVAL. The Session 49 live run observed one HTTP request per measured admission outcome. The IP limiter is separate. Admission, inner commands with Redis `TIME`: arguments `{10}` 0; switch refusal 1; skew 2; visitor daily 3; visitor minute 5; accounting `{15}`/`{11}` or spending `{6}` 6 (no writes); counting daily 7; counting minute 9; admitted **12** (was 10: the two accounting `GET`s); duplicate ID 10. Reservation (unchanged by 3.6.3b): admitted 16.
- **Failures:** anything other than a validated success — timeout, network, malformed reply, corrupt state, skew — is `unavailable` and fails closed (503; 500 for configuration). The Redis client has no automatic retries (counters are not idempotent).
- **No refunds:** a counting attempt stays used after a count failure, a 413, a later rejection or a disconnect; a generation attempt **and its reserved estimated cost** stay used after a provider failure, timeout or disconnect. Reported usage never adjusts the ledger.
- **Partial writes:** a Lua runtime error does not roll back earlier writes. Three cases:
  - _Ordinary rejection_ (a limit, the switch, corrupt state, skew): returns before the first write; nothing written.
  - _Duplicate reservation ID_ (the one known failure after writes): `ZADD NX` adds nothing and the script returns `{13}`; earlier writes remain (over-count, counter and ledger consistent).
  - _Exceptional Redis runtime error_ between any two commands (e.g. a refused write): cannot be ruled out; the script stops there.
  - **Money:** any reply other than success refuses the generation, so nothing is admitted without all writes, and failures over-count rather than under-count. A stop between the generation counter `SET` and the ledger `SET` leaves the counter one ahead, which every later reservation that day detects and refuses (`invalid-accounting`) until an operator intervenes or the day ends; a stop after the ledger leaves both consistent (money reserved for a refused request).
  - **TTLs:** day counters and the ledger get value and expiry in one `SET … EXAT`, so they never lack a TTL. A minute log needs two commands (Redis has no `ZADD` with an expiry); both scripts run `PEXPIRE` directly after a `ZADD` that added a member, before the trim. That leaves no command between them but is **not a guarantee**: an error raised by that `PEXPIRE`, or an interruption between the two, can leave a newly created log without a TTL. Residual effect: one small sorted set, harmless to the limits (only active entries count) and given a TTL again by the next successful insert into the same key — the global logs on the next admission or reservation, a visitor's log only if that visitor returns. A duplicate adds no member, so it neither creates a log nor changes a TTL.

### Spending ledger: rollout and recovery

The ledger is new state. An app version without it (any version before Task 3.6.3a) writes the generation counter but no ledger, which the new version reads as inconsistent and refuses for the rest of that UTC day. Never run both versions against one environment's keys.

1. **Disable** the environment: `SET nicode:<env>:control:chat disabled` (runbook below).
2. **Drain:** wait until in-flight requests finish (streams ≤ 60 s; allow a few minutes) and make sure no old deployment can still serve `/api/chat` for that environment (previews included).
3. **Deploy** the new version.
4. **Verify** today's keys (`<day>` = current UTC date): `GET {ns}:quota:chat:global:gen:day:<day>` and `GET {ns}:quota:chat:global:spend:day:<day>` — both missing (fresh), or both present with the ledger's second number equal to the counter. If the old version reserved today, the counter exists and the ledger does not: **preferably wait for the next UTC day** (the counter expires at 00:00 UTC) and re-enable then. `/api/chat` is development-only today, so for local development this is the normal path.
5. **Re-enable:** `SET nicode:<env>:control:chat enabled`.

**Rollback** to a version without the ledger: disable, deploy the old version, and **keep the chat disabled**. The old version ignores the ledger and therefore the approved budget; re-enabling it would run the chat without spending enforcement, which requires a separate, explicit operator risk decision (not part of this runbook). A later roll-forward must follow the steps above again (if the old version was enabled, it will have advanced the counter alone).

**Recovery from `invalid-accounting`** (logged at `error`; visitors get the generic 503): the safe default is to leave the keys alone — the day fails closed and both keys expire at 00:00 UTC. Do **not** blindly delete the accounting keys: deleting both makes the day look fresh and forgets that day's reservations; deleting one keeps the day refused. If the chat must return the same day, an operator may write a **conservative** consistent pair from facts (e.g. counter `n` and ledger `<n × 4900000>:<n>`, the maximum per reservation) while the switch is disabled — a deliberate manual decision, never automated.

**Changing prices, token caps or the budget:** a lower budget applies from the next reservation. Prices and token caps also define the ledger's plausibility bounds, so changing them mid-day **can** make today's existing ledger fall outside the new bounds (fail closed for the rest of the day); whether it does depends on what was already reserved. Deploy those changes at the start of a UTC day.

### Emergency switch: operator runbook

One persistent string key per environment: `nicode:production:control:chat`, `nicode:preview:control:chat`, `nicode:development:control:chat` (and `nicode:test:…` for local test runs). Changing one never affects another. Values are exactly `enabled` or `disabled`. There is no endpoint, environment variable or deploy involved: an operator writes the key with the Upstash console's CLI (or `redis-cli` with the database credentials, which are admin credentials — keep them out of shared shells and logs). Changes take effect on the next script call; no redeploy.

| Step                    | Command                                    | Expected                                                                                                                                       |
| ----------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Initialize (first time) | `SET nicode:<env>:control:chat enabled NX` | `OK`; or `nil` if the key already exists — then **do not** overwrite blindly: inspect it (below), because it may have been disabled on purpose |
| Verify                  | `GET …` / `TYPE …` / `TTL …`               | `"enabled"` (or `"disabled"`) / `string` / `-1` (no expiry)                                                                                    |
| Disable                 | `SET nicode:<env>:control:chat disabled`   | `OK`; new reservations refused at once                                                                                                         |
| Re-enable               | `SET nicode:<env>:control:chat enabled`    | `OK` (plain SET on purpose: `NX` would not replace `disabled`); quotas continue from their stored counts                                       |

- **Never** add `EX`/`PX`/`KEEPTTL` or `EXPIRE` to a real control key: it must not expire (an expired switch is missing, i.e. disabled). A plain `SET` also clears any expiry.
- **Missing** (never initialized, deleted, data loss) → disabled, logged at `error` (`switch-missing`). Avoid `DEL` as a way to disable: it works, but is indistinguishable from data loss in the logs.
- **Invalid** value (`Enabled`, `enabled `, `true`, …) → refused, logged at `error` (`invalid-switch`). **Wrong type** (e.g. a list) → script error, logged as `response`. Fix with a plain `SET` (after `DEL` for a wrong type).
- **Fresh environments start disabled**, including local development: `/api/chat` answers 503 `{ "error": "Service unavailable" }` until `nicode:development:control:chat` is set to `enabled`. The application never creates or enables the key.
- **Guarantee:** once the write is acknowledged, every **new** reservation (count admission or generation reservation) is refused. A request that has already passed count admission is refused at its generation reservation. A request that already holds a generation reservation may still start and finish its stream (bounded by the 60 s stream timeout); nothing is cancelled, and no reservation is refunded.
- **Redis unavailable** → every request fails closed with the same generic 503, whatever the switch says.
- **Consistency (Upstash docs, verified 2026-12-23):** a Lua script runs as one atomic step on the database, so the switch read and the quota writes of one call are ordered. Writes go to the primary; replication to other replicas is asynchronous (eventual consistency). Only `EVAL_RO` is documented as servable by read replicas, so the write-capable EVAL/EVALSHA used here are inferred — **not documented** — to run on the primary, which would see a switch write immediately. Not documented either: whether an acknowledged write can be lost on failover. Both are open questions. An ordinary live test run can confirm the scripts' behaviour on the real database, but **not** failover durability or cross-region consistency; those remain provider guarantees to confirm from documentation or support. If the switch ever seems to lag, re-check after a few seconds and verify with `GET`. Eviction is off by default; if it is enabled, Upstash's policy targets keys with an expiry first, and the real switch has none.

## F. Error handling and frontend behaviour

Server responses ([`chatContract.ts`](../../src/library/ai/chatContract.ts)) and what the browser shows ([`messages.ts`](../../src/library/chat/messages.ts)):

| Status | Body                                                                                           | When                                                                                                                                | Browser                                                                      |
| ------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 400    | `{ error }`                                                                                    | validation                                                                                                                          | "too long" message; text back in the composer                                |
| 401    | `{ error }` + `WWW-Authenticate`                                                               | invalid token                                                                                                                       | asks to sign in again; text back                                             |
| 413    | Next.js body-parser error (not our JSON schema)                                                | body > 64 KB, rejected before our handler runs                                                                                      | "too long — shorten or clear"; text back                                     |
| 413    | `{ error: 'Conversation too long', code: 'input_budget_exceeded', maxInputTokens }`            | over the tier's input-token budget                                                                                                  | same generic 413 recovery (the body is not read)                             |
| 429    | `{ error, code: 'rate_limited' \| 'daily_quota_exceeded', retryAfterSeconds }` + `Retry-After` | IP limiter or visitor quota                                                                                                         | wait time from the allowlisted body; text back                               |
| 503    | `{ error, code: 'capacity_exhausted', retryAfterSeconds }` + `Retry-After`                     | global capacity at either stage, or the daily spending budget at either stage (advisory at admission, authoritative at reservation) | generic "temporarily unavailable"; text back (no countdown)                  |
| 503    | `{ error: 'Service unavailable' }`                                                             | Redis, Auth or counting unavailable; emergency switch off, missing or invalid; inconsistent spending accounting (no `Retry-After`)  | same generic message                                                         |
| 500    | `{ error }`                                                                                    | configuration or defect                                                                                                             | generic error                                                                |
| 200    | SSE UI message stream; failures become a fixed `error` chunk                                   | generation                                                                                                                          | streamed reply; on error/timeout the partial reply is kept and Retry offered |

Capacity responses share one schema and one fixed message; `retryAfterSeconds` (and `Retry-After`) can differ between requests and windows, and the body does not say which stage or limit was exhausted.

For every rejected request (400/401/413/429/503) the message returns to the composer once, merged with anything typed meanwhile; earlier turns are kept; nothing is resent automatically and no Retry is offered. The browser never shows server or provider text: only fixed messages, plus a validated `retryAfterSeconds` for the two 429 codes. Retry-After is an estimate for the IP limiter and exact on the Redis clock for quotas. The UI also supports Stop, Retry (regenerate) after a stopped or failed reply, and Clear.

## G. Observability and privacy

- **Logs** are structured `console` calls with allowlisted fields only: fixed labels (`[chat] rate limited`, `[chat] auth rejected`, `[chat] count admission`, `[chat] token count`, `[chat] input budget exceeded`, `[chat] generation reservation`, `[chat] completion`, …), outcomes, tiers, enum error kinds, counts and durations.
- **Never logged or returned:** message content, instructions, IPs, user IDs, tokens, HMAC pseudonyms, Redis keys and raw provider/Redis/Supabase errors. Responses also omit the model ID and provider metadata. `streamText`'s default `onError` (which would log the conversation) is overridden.
- **Spending decisions** use the stage label (`[chat] count admission` for the advisory check, `[chat] generation reservation` for the authoritative one), with the same fields: an exhausted budget is `{ outcome: 'capacity-limited', tier, limit: 'spend', retryAfterSeconds, clockSkewMs, durationMs }` at `warn`; inconsistent accounting is `{ outcome: 'unavailable', errorKind: 'invalid-accounting' }` and an invalid estimate `errorKind: 'invalid-cost'`, both at `error`. Never the cost, budget, ledger value or key. Per-request cost logging is Task 3.6.4.
- **Emergency switch decisions** are logged under the stage labels (`[chat] count admission` / `[chat] generation reservation`): `{ outcome: 'disabled', tier, reason: 'switch-off' }` at `warn`; `reason: 'switch-missing'` at `error`; an invalid value as `{ outcome: 'unavailable', errorKind: 'invalid-switch' }` at `error`. Never the key or the stored value.
- **Usage:** the completion log records `preflightInputTokens`, `inputTokens`, `outputTokens` (which **already include** reasoning tokens) and `reasoningTokens` (a breakdown, not an addition), finish reason and duration. Reasoning text is never sent to the browser.
- **Measurement limits:** aborted and timed-out generations end without final usage metadata, so the app does not know what they consumed; the preflight count equalled reported input in every measurement so far, but Google does not document it as the billed amount; there are no correlation IDs and no cost aggregation yet (Task 3.6).

### Cost and billing

Four different things, not to be conflated:

| Concept                        | What it is                                                                                                  | Where it lives                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Application quota reservations | Counting and generation **attempts** admitted by our Redis scripts; never refunded                          | Redis (section E)                       |
| Estimated / reserved cost      | Money reserved per generation by our own rules (Task 3.6.3a): input count + full output cap, never refunded | Redis spending ledger (section E)       |
| Provider-reported usage        | Token counts Gemini reports (`usageMetadata` → AI SDK usage), when it reports them                          | Completion log                          |
| Actual provider billing        | What Google charges, per its billing rules                                                                  | Google billing (not visible to the app) |

Gemini's [billing documentation](https://ai.google.dev/gemini-api/docs/billing) (verified 2026-12-18; it redirects to `aistudio.google.com/docs/billing`) says charges depend on how a request ends:

- HTTP 4xx/5xx errors are not billed, but still count against the provider quota.
- A blocked prompt is not billed. A response ending with `finishReason: SAFETY` bills input but not output (except tokens from earlier streamed chunks); other non-standard finish reasons bill nothing on a unary response or first chunk, and input plus earlier streamed output after that.
- A cancelled stream is not billed if cancelled before the first chunk; after one or more chunks, input and output up to the last delivered chunk (including thinking tokens) **may** be billed.
- `usageMetadata` can report prompt tokens that were not billed, with no field saying so: **provider-reported usage is not always billed usage**.
- `GetTokens` requests are not billed and do not count against inference quota; the page does not state this for `countTokens` explicitly. A Google AI Developers forum reply ([thread](https://discuss.ai.google.dev/t/gemini-api-counttokens/188451), read 2026-12-23) connects that FAQ wording to `models.countTokens`. That is a forum clarification, not formal documentation: the app does not price `countTokens` (it is bounded by the global counting limits instead) and makes no billing guarantee about it. Note that the provider count runs **before** our input-budget check, so oversized conversations are counted too.

So a missing final usage report (our aborted and timed-out generations) does not establish whether a request was billed or how much it cost, and an app-side timeout or disconnect is a cancellation whose billing depends on its timing.

## H. Testing strategy

| Suite                                     | Runs with                                                          | What is real                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit + route integration (`*.test.ts[x]`) | `yarn test` (no network)                                           | Real route, real Upstash/ratelimit SDKs and Lua script models over [`fakeUpstash.ts`](../../src/__tests__/helpers/fakeUpstash.ts); fake Supabase Auth and token counting; mocked model |
| Frontend                                  | `yarn test`                                                        | Real `useChat`/components against the real route in-process                                                                                                                            |
| Live Redis / Auth (`src/__tests__/live`)  | `yarn test:live`                                                   | Real Upstash and Supabase; Gemini suites skipped                                                                                                                                       |
| Live Gemini                               | `RUN_GEMINI_LIVE_TESTS=1 yarn test:live <file>` (billable, opt-in) | Real Gemini `countTokens` and streaming, with a fixed call budget                                                                                                                      |

Network protections differ per live suite; there is no single standard yet. **Control keys** (Task 3.6.2) have one shared rule in every Redis live suite (`validateUpstashCommand` → `checkControlKeyCommand`, and `testControlKey`, in `liveNetworkGuard.ts`; `validateUpstashCommand` checks **every** key — all keys of DEL/EXISTS and the declared EVAL/EVALSHA keys — and is the only command parser the guarded suites use): a command naming a control key is forwarded only for the **current test's exact random scope** (`nicode:test:<label><12 hex>:control:chat`, never the bare `nicode:test:control:chat`, a real environment's key or another test's), only for set/get/del/exists/ttl/pttl and the two scripts, and a `SET` only with a safety expiry of at most 6 h (`TEST_CONTROL_KEY_TTL_SECONDS`), so an interrupted run leaves nothing persistent. Suites enable their scope's switch in setup (never on the measured request path) and delete it while that scope is current. Refusals happen before anything is sent. Negative cases (foreign control keys in any position, real environments' keys, malformed bodies, unexpected commands) are tested **only offline**, against a mocked transport, never by probing a real database: a guard regression must not be able to write a real key. Exact stored switch values are read with a test-only raw client (`automaticDeserialization: false`), because the default `@upstash/redis` GET JSON-decodes replies (`"true"` → `true`, `"1"` → `1`). The shared guards are [`liveNetworkGuard.ts`](../../src/__tests__/helpers/liveNetworkGuard.ts) (`classifyLiveDestination`: exact parsed origins; `createUpstashLiveFetch`: exact Upstash origin and command path, POST only, allowlisted commands, keys under a given prefix, `redirect: 'error'`) and [`geminiLiveFetch.ts`](../../src/__tests__/helpers/geminiLiveFetch.ts) (exact Gemini endpoints of the pinned model, POST only, call budget and output cap checked **before** sending, no redirects).

| Suite                                          | Protection actually in place                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chatRouteGemini.live` (opt-in, billable)      | All shared guards: every request classified by exact origin (Gemini, Upstash, local server; anything else refused); Upstash keys restricted to **one random scope per run**; local requests with `redirect: 'error'`; exact-key cleanup.                                                                                                                                                                      |
| `tokenCount.live` (opt-in, billable)           | Gemini guard (endpoints, budget, no redirects). No Redis.                                                                                                                                                                                                                                                                                                                                                     |
| `chatAdmission.live`, `reserveGeneration.live` | Upstash guard with the `nicode:test:` prefix; each test also uses its own random scope (mocked namespace); exact-key cleanup. Sorted sets are seeded only through the shared `seedZsetFixture` (`liveFixtures.ts`): one EVAL with a bounded safety expiry, refused before sending unless the key is inside the current random scope and not a control key (no `zadd` in either allowlist).                    |
| `chatRoute.live`                               | Custom instrumentation: refuses the Gemini host by substring; Upstash matched by URL **string prefix**, commands checked by the shared `validateUpstashCommand` (allowlist, every key under `nicode:test:`, control-key rule; a random scope per test via the mocked namespace); no method or redirect checks; Supabase requests passed through and timed; other destinations not refused. Exact-key cleanup. |
| `chatQuota.live`                               | Upstash guard (`createUpstashLiveFetch`) with the `nicode:test:` prefix and the control-key rule; random scope per test; sorted-set fixtures via `seedZsetFixture` (no `zadd`); guarded exact-key cleanup, asserting zero remaining keys and zero violations.                                                                                                                                                 |
| `rateLimit.live`                               | Counts Upstash requests; random subjects under `nicode:test:`; keys left to expire (no guard).                                                                                                                                                                                                                                                                                                                |
| `redis.live`                                   | `PING` only; no guard.                                                                                                                                                                                                                                                                                                                                                                                        |
| `auth.live`                                    | Real Supabase Auth via `supabase-js`, no guard; never creates users.                                                                                                                                                                                                                                                                                                                                          |

Supabase requests are never guarded by the shared helpers. Authenticated route scenarios use a **simulated** identity; the genuine-session test needs a dedicated Supabase test account (`SUPABASE_TEST_EMAIL` / `SUPABASE_TEST_PASSWORD`) and is skipped without one.

## I. Current limitations

Implemented: everything above. **Not implemented** (tracked in [AI_CHAT_PROGRESS.md](../../AI_CHAT_PROGRESS.md)):

- Cost observability (3.6.4); `/api/chat` therefore stays development-only. The emergency switch (3.6.2), the atomic spending reservation (3.6.3a) and the advisory spending check at count admission (3.6.3b, PR #83, live-verified on Redis) exist; an environment-variable kill switch at launch is a separate, later decision.
- Cost estimates from reported usage, per-request cost logs and aggregation; correlation IDs. The budget limits **estimated** cost only and is not a provider billing cap.
- Deployment configuration (Vercel env vars, `maxDuration`), provider quota and Upstash allowance checks, paid Gemini tier.
- Additional bot protection beyond the rate limits and quotas (a decision required before launch; no CAPTCHA or other technology approved); anonymous-only global caps.
- Server-held conversation history: the client sends (and could fabricate) the whole history, bounded by validation and the token budget (Phase 4).
- Accepted trade-offs: a flood from many IPs can exhaust the shared global limits for everyone (bounded cost over availability); a Redis clock jumping backwards is not detected.
