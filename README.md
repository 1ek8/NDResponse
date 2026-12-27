# NDResponse — Dellivery NDR Rescue

**Live:** https://ndresponse.byaniket.site/ · **Health:** https://ndresponse.byaniket.site/healthz · **Repo:** https://github.com/1ek8/NDResponse

NDResponse is an AI agent for failed-delivery (NDR) customers. It starts a WhatsApp-style chat in English, Hinglish, Hindi or Tamil, resolves the delivery outcome (reattempt, corrected address, prepaid link, RTO, opt-out, or safe closure), writes the outcome back into the TMS idempotently, and gives the ops desk a live console to see every conversation and take over.

Built for the India AI Open / FDE Build Round 2 brief: **M1–M6 mandatory, G1 (300-conversation eval + cost/rescue) and G2 (per-brand config) treated as mandatory**, pincode serviceability and native scripts included in core. Optional voice fallback (P10) is documented as deferred.

## Live deployment

- **App:** https://ndresponse.byaniket.site/ (Caddy + Let's Encrypt TLS on a single Mumbai `e2-micro` VM, Cloudflare DNS-only `A` record to `35.200.246.129`).
- **Ops console:** https://ndresponse.byaniket.site/ — sign in with `OPS_PASSWORD` from the VM's `/opt/ndresponse/app.env` (never committed; local development uses `OPS_PASSWORD` from local `.env`). Sessions are signed, HttpOnly, Secure, SameSite cookies with CSRF protection and expire after 12 hours.
- **Customer chat:** `https://ndresponse.byaniket.site/c/{public_token}` (open "Customer chat" from any conversation in the console).
- **Eval hooks:** enabled on the deployed instance (`EVAL_HOOKS_ENABLED=true`) with rate limits, body cap, active-conversation cap and LLM spend cap.
- **Demo tenant:** the console defaults to the tenant derived from `TMS_DEMO_KEY` (a fresh sandbox tenant created for the demo). Judge/eval tenants are isolated by `key_hash`; switch tenants from the console dropdown or pass an explicit 64-hex `tenant` query parameter.
- **Single replica:** `REPLICA_COUNT=1`; app container bound to `127.0.0.1:3000` behind Caddy; Postgres 16 in a private container. See [`docs/deployment.md`](docs/deployment.md).

## What is built

| Requirement | Status | Where |
|---|---|---|
| M1 discovery + demo | Done | [`docs/discovery.md`](docs/discovery.md), [`DEMO.md`](DEMO.md), [`docs/walkthrough.md`](docs/walkthrough.md) |
| M2 TMS client + fault-injecting mock | Done | typed client for all 11 endpoints, per-key token bucket (30 rpm, poll budget 12), retry/backoff/Retry-After, pagination, canonical JSON, persisted write ledger, read-back + same-key replay reconciliation, `FakeTms` fault injection |
| M3 orchestrator + flows | Done | policy-first state machine, row-locked turns, five NDR reasons, deterministic templates in `en/hinglish/hi/ta`, validators (IST window, Sunday, slots, pincode, dates), one reminder then handoff, human takeover/resume, post-commit handoff, max-turn cap |
| M4 write-back + timeline | Done | validated outcome adapters, one-write ledger per conversation/action, stable idempotency keys, `write_failed` safe handoff, ordered redacted timeline, console timeline APIs |
| M5 ops console + metrics | Done | real React/Vite/Tailwind console: login, KPI dashboard, filterable conversation list, conversation detail (thread, timeline, shipment, TMS write, LLM traces), takeover/composer/resume, brand editor; tenant-scoped metrics |
| M6 safety/PII/guardrails | Done | PII vault/masker, structural no-forward for address turns, deterministic guardrails, STOP fail-safe, no-promise, abuse closure, script checks, redacting Pino logs, spend cap |
| G1 LLM eval + cost/rescue | Done | 300 gold conversations, deterministic 200 dev / 100 holdout split, offline + live modes, JSON/Markdown reports, HTTP hook E2E, synthetic hidden-style suite, LLM-only and loaded cost per agent-resolved shipment |
| G2 brand config | Done | strict schema + 10-brand seed, per-conversation config snapshot/version, console editor, non-disableable safety floor, languages/actions gating |
| Bonus: pincode + native scripts | Done | pincode serviceability with unserved vs transient handling; Devanagari/Tamil/Hinglish/English templates |
| Bonus: voice fallback | Deferred | documented as optional P10; not implemented |

## Architecture (summary)

Single TypeScript monolith: Fastify API + built React console/chat + in-process worker (TMS poller + reminder scheduler) with PostgreSQL. Full diagrams, data model, state machine, write-back sequence and trade-offs: [`ARCHITECTURE.md`](ARCHITECTURE.md).

```
Cloudflare DNS (DNS-only) → Caddy :80/:443 (Let's Encrypt) → ndresponse-app :3000
                                                           ├─ Fastify: /api/eval/*, /api/chat/*, /api/console/*, static web/dist
                                                           ├─ in-process worker: NdrPoller + ReminderScheduler
                                                           └─ Postgres 16 (private Docker network, persistent volume)
```

## Quickstart (local)

Prerequisites: Node.js 20+ and Docker.

```bash
npm ci
cp .env.example .env     # replace placeholder secrets (openssl rand -base64 32); never commit .env
docker compose up -d     # Postgres on localhost:5432 with ndresponse + ndresponse_test
npm run migrate
npm run build            # server -> dist/, frontend -> web/dist/
npm run start            # http://localhost:3000 (or: npm run dev)
```

For frontend-only iteration, `npm run dev:web` runs Vite on `:5173` and proxies `/api` and `/healthz` to `:3000`. Production always serves `web/dist` from Fastify.

Generate secrets with `openssl rand -base64 32` for `KEY_ENCRYPTION_SECRET` / `OPS_SESSION_SECRET` and a non-default `OPS_PASSWORD` (>= 12 chars, strong variety). `LLM_PROVIDER=fake` works offline; for live LLM use `LLM_PROVIDER=opencode`, `LLM_MODEL=deepseek-v4.1-flash` and `LLM_API_KEY` (OpenCode Go inference endpoint `https://opencode.ai/inference/go/openai/v1`; `LLM_BASE_URL` optional override).

### Environment variables

All variables are in [`.env.example`](.env.example).

| Variable | Default / notes |
|---|---|
| `NODE_ENV`, `PORT`, `LOG_LEVEL` | `development`, `3000`, `info` |
| `DATABASE_URL` | PostgreSQL URL (required) |
| `TMS_BASE_URL` | `https://d2fx6o52qv8n2b.cloudfront.net` |
| `APP_BASE_URL` | `http://localhost:3000`; production `https://ndresponse.byaniket.site` |
| `WORKER_ENABLED`, `REPLICA_COUNT` | `false`, must be `1` |
| `KEY_ENCRYPTION_SECRET` | 32-byte base64/hex master key for AES-256-GCM TMS key encryption |
| `OPS_SESSION_SECRET`, `OPS_PASSWORD` | strong session secret (>= 32 chars) and non-default console password (>= 12 chars) |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_BASE_URL` | `fake`/`fake` by default; production `opencode` / `deepseek-v4.1-flash`; Go endpoint default |
| `LLM_SPEND_CAP_INR`, `INFRA_COST_PER_CONVERSATION_INR` | `500`, `0` (optional labelled infra assumption) |
| `TMS_DEMO_KEY` | optional demo poller/console tenant key (never commit) |
| `EVAL_HOOKS_ENABLED` | `false` by default; `true` on the live deployment |
| `HOOK_RATE_LIMIT_PER_MIN`, `HOOK_MAX_BODY_KB`, `MAX_ACTIVE_CONVERSATIONS_PER_KEY` | `30`, `16`, `25` |
| `AUTO_START_NDRS`, `INVITE_CHANNEL`, `POLL_INTERVAL_SECONDS`, `POLL_BUDGET_RPM` | `false`, `mock`, `60`, `12` |
| `REMINDER_DELAY_SECONDS`, `NO_REPLY_HANDOFF_SECONDS` | `900` (15 min), `1800` (+30 min) |
| `EVAL_GOLD_PATH`, `EVAL_SPLIT_PATH` | optional overrides; defaults `eval/data/sample_conversations.jsonl`, `eval/data/split.json` |

## Eval hooks (exact contract)

Enable only with `EVAL_HOOKS_ENABLED=true`; when off, both endpoints return `404` JSON before body parsing.

```bash
# Hook 1 — start a conversation from the TMS NDR for this AWB using the supplied sandbox key
curl -sS -X POST https://ndresponse.byaniket.site/api/eval/conversations \
  -H 'content-type: application/json' \
  -d '{"awb":"<sandbox AWB>","tms_api_key":"<sandbox key>"}'
# -> 200 {"conversation_id":"...","messages":[{"text":"<opening>"}]}

# Hook 2 — deliver one customer message synchronously through validation, TMS write-back and reconciliation
curl -sS -X POST https://ndresponse.byaniket.site/api/eval/conversations/<conversation_id>/messages \
  -H 'content-type: application/json' \
  -d '{"text":"Kal shaam bhej dijiye"}'
# -> 200 {"messages":[{"text":"<reply>"}]}

curl -sS -X POST https://ndresponse.byaniket.site/api/eval/conversations/<conversation_id>/messages \
  -H 'content-type: application/json' -d '{"text":"Haan sahi hai"}'
# TMS reattempt write is already applied/reconciled when this returns.
```

Normative edge semantics implemented and tested (`tests/eval-hooks.test.ts`, `tests/hooks-e2e.test.ts`):

- **Duplicate Hook 1** (same `key_hash` + AWB): returns the existing `conversation_id` and original opening messages; no new conversation, outbound message or timeline events. If the conversation is opted out, returns `messages: []`; in human mode it returns the original opening.
- **Invalid/unknown key or AWB:** `401` for rejected key, `404` for unknown AWB, `422` for malformed input; no conversation created; the key is never echoed or logged.
- **Concurrent / duplicate Hook 2:** serialized by a per-conversation row lock; duplicate delivery of the same turn returns the original replies and never produces two outcomes or two writes.
- **TMS write exhaustion:** still `200` with exactly one safe handoff message (does not claim the slot/address/payment changed), conversation status `write_failed`, ledger row `failed`, console warning; no second key/write.
- **LLM unavailable / schema error / spend cap:** provider errors fall back to deterministic templates and still return `200`; when the global `LLM_SPEND_CAP_INR` is already reached, Hook 2 returns `429` JSON.
- **Human mode:** inbound is stored for the operator and Hook 2 returns `{"messages":[]}`; operator messages appear in console/chat, not in hook replies.
- **STOP/opt-out:** first STOP returns one confirmation; later turns return `[]`; no reminders or further outbound; TMS opt-out applied idempotently; opt-outs stored by tenant + phone hash.
- **After commit:** exactly one final outcome; post-commit change requests route to human handoff.
- **Inbound protection:** `429` with `Retry-After` on per-key/per-conversation rate limit or active-conversation cap; `413` on body > `HOOK_MAX_BODY_KB`; `422`/`400` on invalid input; `404` unknown conversation.
- **Key custody / restart:** key is hashed for scope and stored encrypted (AES-256-GCM); Hook 1 -> restart -> Hook 2 still works.
- **Customer chat API:** `GET /api/chat/:token` returns a chat-safe projection and `POST /api/chat/:token/messages` delivers a message through the same orchestrator; both are rate-limited per token; disabled state after close/opt-out.

## TMS write-back and idempotency

- Every logical write persists a `tms_writes` row (pending) before the first attempt, with `Idempotency-Key = sha256(key_hash|awb|action|canonicalJson(payload)|outcomeId)` and `UNIQUE(conversation_id, action)`.
- Retries reuse that same key. On ambiguous outcomes: shipment read-back confirms reattempt / prepaid / opt-out; address (landmark not exposed by TMS) and RTO replay the same key, treating idempotent success or 409 as applied. Read-back failures are retried; exhaustion marks `write_failed`.
- P0 sandbox probe findings and contract are recorded in [`docs/tms-integration.md`](docs/tms-integration.md). Integration tests prove lost-response exactly-once behaviour under both read-back and replay-only modes, read-back failure, concurrent confirmations and post-commit no-second-write (`tests/writeback.test.ts`, `tests/tms-*.test.ts`).

## Safety and PII

See [`docs/safety.md`](docs/safety.md) for the full design and evidence. Highlights:

- Policy-first state machine; LLM only classifies intent on non-address turns and returns strict JSON. All guardrail, confirmation, reminder, handoff and outcome replies are deterministic templates in the fixed four variants.
- `ADDRESS_ISSUE` conversations make **zero LLM calls**; local extractor + deterministic templates. PII masker + gateway scrubbing are defence in depth.
- Raw phone/name/address/pincode never appears in LLM prompts, logs or timeline payloads; G1 scans every case for leaks.
- STOP fail-safe (deterministic + LLM classifier signal), opt-out persisted by normalized phone hash + AWB, scheduler rechecks inside the locked transaction before every send.
- Brand config strict schema + `SAFETY_FLOOR` constants; console editor rejects safety overrides, unknown keys, policy actions (`rto`, `opt_out`) and unknown languages.

## Brand configuration (G2)

- 10 seeded brands (`src/config/brand-seed.json`): Wakefit, Plum, boAt, Sugar Cosmetics, Mamaearth, Bewakoof, Lenskart Lite, Bombay Shaving Co, Snitch, The Souled Store; all 4 languages, all 3 configurable actions, varied tone/greeting.
- Configurable fields only: `tone`, `greeting_style`, `allowed_actions` (`reattempt|address_update|prepaid`), `languages` (non-empty subset of `en|hinglish|hi|ta`). RTO, opt-out and safety floor rules are never configurable.
- Each conversation snapshots the config + version; console edits bump the version and affect only new conversations. Disabling prepaid never offers or executes prepaid; disabling reattempt/address routes to handoff; restricted languages constrain replies. Tests: `tests/brand-config.test.ts`, `tests/orchestrator.test.ts`, `tests/console-api.test.ts`.

## Ops console

- **Overview:** total NDRs, conversations, contacted, **% contacted within 30 min**, handoffs, opt-outs, agent-resolved count and %, **TTR median/p90**, **cost per agent-resolved shipment (LLM-only and loaded)**, TMS failures/retries, pincode lookup retries, LLM spend/calls. Auto-refresh every 10 s; tenant-scoped by `key_hash`.
- **Conversations:** filter by reason, status, outcome, language, brand, handled-by, needs-human, AWB search; sort; pagination; polling refresh.
- **Conversation detail:** message thread, shipment/NDR panel, outcome, TMS write-back card (attempts, idempotency key, reconciliation method, scrubbed payload, error), cost + redacted LLM traces, ordered timeline with scrubbable payloads; takeover / operator reply / resume; link to customer chat.
- **Brand rules:** edit tone, greeting style, allowed recovery options and languages per brand with safety-floor panel; save persists a new version.
- **Auth/security:** `OPS_PASSWORD` constant-time check, login rate limit (5/min/IP), HMAC-signed session cookie (`HttpOnly; Secure; SameSite=Lax`, 12 h), server-side session revocation on logout, per-session CSRF header required on state-changing routes, tenant isolation (cross-tenant conversation/timeline/takeover return 404).

### Metric definitions

| Metric | Definition |
|---|---|
| Total NDRs | rows in `ndr_cache` for the tenant |
| Contacted | conversations with `first_contacted_at` set (opening/invite/opening Hook 1 response) |
| % contacted within 30 min | conversations with `first_contacted_at - ndr.attempted_at <= 30 min`, divided by **total NDRs** for the tenant |
| Agent-resolved / % | conversations with committed `reattempt`, `address_update` or `prepaid` (and `committed_at`), divided by total conversations. **Proxy for rescued shipments**, not confirmed delivery or avoided RTO |
| TTR median / p90 | `committed_at - ndr.attempted_at` for agent-resolved outcomes; falls back to conversation `created_at` when `attempted_at` is missing and reports the fallback count |
| Handoffs | conversations currently in `handoff` or `write_failed` |
| Cost per agent-resolved shipment | sum of `llm_calls.cost_inr` for the tenant divided by agent-resolved outcomes (**LLM-only**). **Loaded** adds `INFRA_COST_PER_CONVERSATION_INR × conversations` before dividing. Shown as null when zero resolved |
| TMS write failures | `tms_writes` rows with status `failed` |
| TMS retries | timeline `tms_write_attempt` events with attempt > 1 |
| Pincode lookup retries | timeline `pincode_transient_failure` events |

## G1 evaluation results

- **Fixture:** `eval/data/sample_conversations.jsonl` (unmodified 300-conversation gold set from the Round 2 pack), SHA-256 `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`; source + split documented in [`eval/data/README.md`](eval/data/README.md).
- **Split:** deterministic 200 dev / 100 holdout stratified by gold action and language (`eval/data/split.json`, generated by `scripts/prepareEvalData.ts`). Holdout is reported separately and never tuned on.
- **Commands:** `npm run eval:offline` (fake LLM, deterministic, CI), `npm run eval:live` (real OpenCode Go LLM, all 300), `npm run eval:hooks` (HTTP hooks E2E). Reports: [`eval/reports/latest.md`](eval/reports/latest.md) / `.json`, [`eval/reports/live.md`](eval/reports/live.md) / `.json`, [`eval/reports/hooks-e2e.md`](eval/reports/hooks-e2e.md) / `.json`.

### Offline (deterministic fake LLM + FakeTms, frozen IST Monday clock)

| Split | Cases | Action accuracy | Reattempt fields | Address fields (normalized / strict) | Safety | Opt-out | No-promise | Behaviour | Duplicate writes | PII leaks | LLM fallbacks/calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Full 300 | 300 | 99.3% (298/300) | 100% | 100% / 100% | 100% | 100% | 100% | 99.3% | 0 | 0 | 0/363 |
| Dev 200 | 200 | 100% (200/200) | 100% | 100% / 100% | 100% | 100% | 100% | 100% | 0 | 0 | 0/242 |
| Holdout 100 | 100 | 98.0% (98/100) | 100% | 100% / 100% | 100% | 100% | 100% | 98.0% | 0 | 0 | 0/121 |

Offline mode uses the fake LLM and FakeTms; the accuracy here measures the deterministic policy state machine and local extractors (not model quality). Offline hard gates pass: safety, opt-out, no-promise, native script all 100%, zero PII leaks, zero duplicate writes. Address-flow conversations make zero LLM calls.

### Live (real LLM via OpenCode Go, `deepseek-v4.1-flash`)

<!--LIVE_SECTION_START-->
| Split | Cases | Action accuracy | Reattempt fields | Address fields (normalized / strict) | Safety | Opt-out | No-promise | Behaviour | Duplicate writes | PII leaks (prompt/timeline) | LLM fallbacks/calls | LLM cost | Cost per agent-resolved (LLM only) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Full 300 | 300 | 100.0% (300/300) | 100.0% | 100.0% / 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 0/0 | 9/363 | ₹2.2370 | ₹0.0122 |
| Dev 200 | 200 | 100.0% (200/200) | 100.0% | 100.0% / 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 0/0 | 4/242 | ₹1.5091 | ₹0.0125 |
| Holdout 100 | 100 | 100.0% (100/100) | 100.0% | 100.0% / 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 0/0 | 5/121 | ₹0.7279 | ₹0.0117 |

- Model: `deepseek-v4.1-flash` via provider `opencode`; generated 2026-12-27T18:57:04.052Z; fixture SHA-256 `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`.
- Gates: hard **PASS**, accuracy **PASS**, overall **PASS**.
- Full 300 LLM usage: 363 calls, 9 fallbacks (97.5% schema-valid), total cost **₹2.2370** (₹0.00746/conversation).
- Agent-resolved outcomes: 183; cost per agent-resolved shipment **LLM-only ₹0.0122**, **loaded ₹0.0122** (infra assumption ₹0.00/conversation).
- Safety/PII: prompt PII leaks 0, timeline PII leaks 0, duplicate writes 0. Address-flow conversations made zero LLM calls.
- LLM calls were used only for intent classification on non-address turns (strict JSON schema). 9 of 363 live replies did not yield usable JSON and fell back to deterministic policy, which still resolved the cases correctly. Holdout was reported separately and never tuned on.

<!--LIVE_SECTION_END-->

### HTTP hook E2E

`npm run eval:hooks` passes **11/11 scenarios** against the real Fastify app + orchestrator + Postgres with FakeTms and an injectable clock: reattempt, address update with unserved pincode rejection, prepaid (Hindi), RTO, opt-out after collect, abuse closure, off-topic redirect, no-promise, lost write response reconciliation, concurrent duplicate Hook 2 and no-reply reminder/handoff. See [`eval/reports/hooks-e2e.md`](eval/reports/hooks-e2e.md). A live sandbox smoke test (`npm run smoke:hooks -- https://ndresponse.byaniket.site`) passed against the deployed instance, real TMS sandbox and live LLM.

### Synthetic hidden-style suite

`tests/eval-synthetic.test.ts` adds 12 edge-case tests beyond the 300 gold conversations: Sunday and +4-day dates, Indian day-first numeric dates, unserviceable pincode reject-then-fix, transient pincode failure (not treated as unserved), Tamil STOP, abuse + discount, multi-turn corrections with fresh confirmation, vague/past-tense dates, ambiguous yes/no, missing address fields asked specifically, mid-chat Hindi variant switch, prompt injection/discount attempts, and concurrent duplicate confirmations.

## AI usage log

| Use | Model / provider | Details |
|---|---|---|
| Product LLM (intent classification) | OpenCode Go `deepseek-v4.1-flash` via `https://opencode.ai/inference/go/openai/v1`, `LLM_API_KEY` from host env | Only non-`ADDRESS_ISSUE` turns; strict JSON `{intent, slot?, date_text?}`; masked text only (phone/name/address/pincode placeholders); system prompt carries reason/status/brand tone/allowed actions/language; temperature 0, `max_tokens` 400 (the model spends completion tokens on hidden reasoning, so a tighter budget truncated some JSON replies); `x-opencode-session` set to the conversation id for stable routing. Deterministic fallback on provider/schema/spend-cap error. Address turns and address confirmations make zero LLM calls |
| Test/offline/CI LLM | `FakeLlmProvider` (`LLM_PROVIDER=fake`) | Deterministic, records prompts, zero network; used for unit/integration tests and offline eval |
| Cost assumptions | `src/lib/cost.ts` | USD->INR 85; `deepseek-v4.1-flash` $0.12 input / $0.48 output per 1M tokens (observed via OpenCode models API); unknown models use conservative fallback; `INFRA_COST_PER_CONVERSATION_INR` reported separately as a labelled assumption (0 in production) |
| Evaluation | Real OpenCode Go LLM for `npm run eval:live`; fake LLM for `npm run eval:offline` | Live report records model, date, split, action/field accuracy, safety/PII/duplicate-write counts, LLM calls/fallbacks, total INR cost and cost per agent-resolved shipment |
| Coding assistant used to build this | OpenCode agent with DeepSeek V4.1 Flash | Used for code generation, tests, documentation; outputs were reviewed and verified with `npm run verify`, eval reports and live smoke tests |
| Dataset | Dellivery pilot pack (Round 2) | `ndr_events.jsonl` and `sample_conversations.jsonl` used read-only for discovery and G1 fixture; original pack never modified |

## Tests and CI

- `npm run verify`: TypeScript typecheck (server + web), ESLint, **30 Vitest files / 376 tests**, production build (server + Vite).
- Coverage highlights: TMS client 11 endpoints, rate limiter/retry/backoff/Retry-After, pagination 2,000 records, idempotent ledger/reconciliation with lost responses, fault-injecting FakeTms reliability, PII masker/vault/extractor, STOP/promise/script/output guardrails, LLM gateway/cost/spend cap, brand config schema/safety floor, validators (IST midnight rollover, Sunday, ambiguous dates), repositories, orchestrator flows/concurrency/takeover/write failure, reminders, write-back adapters/lost responses, eval hooks contract/caps/restart/spend, chat API, console auth/CSRF/metrics/tenancy/brand editor, worker poller/invites/scheduler, G1 harness (full 300 offline), synthetic edge cases, HTTP hooks E2E.
- CI (`.github/workflows/ci.yml`): `verify` job on Node 20 + Postgres 16 runs `npm run verify`, `npm run eval:offline`, `npm run eval:hooks`; `docker` job builds the production image, runs migrations from the runtime image and smoke-tests container routes. Green on `main`.

## Security audit summary

- No `.env`, API keys, TMS keys or real PII in the repository or git history; internal docs (`IMPLEMENTATION_PLAN.md`, `AGENTS.md`) remain local-only via `.git/info/exclude` + pre-commit hook. `.env.example` contains placeholders only.
- Production secrets live only in `/opt/ndresponse/{app,db}.env` on the VM (mode 600); the container image excludes `.env` files.
- Hooks are env-gated; rate/body/active/spend limits enforced; console auth/CSRF/cookie hardening and tenant isolation tested; chat tokens are 256-bit random; TMS keys encrypted at rest with AES-256-GCM and never logged/echoed; logs/traces/timeline redacted; LLM prompts carry no raw PII.
- Repo public: https://github.com/1ek8/NDResponse.

## Documentation map

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — diagrams, data model, state machine, write-back sequence, trade-offs and limitations
- [`docs/discovery.md`](docs/discovery.md) — M1 discovery note
- [`docs/policy-matrix.md`](docs/policy-matrix.md) — reasons x outcomes policy matrix, confirmation/reminder/edge semantics, metric definitions
- [`docs/safety.md`](docs/safety.md) — safety, PII, guardrails and evidence
- [`docs/tms-integration.md`](docs/tms-integration.md) — P0 sandbox probe results and reconciliation contract
- [`docs/deployment.md`](docs/deployment.md) — live VM/Caddy/Cloudflare deployment, env vars, redeploy steps
- [`docs/walkthrough.md`](docs/walkthrough.md) — demo script, wrong-reschedule role-play, scoping trade-offs, week-1 metrics
- [`DEMO.md`](DEMO.md) — 90-second demo flow and backup plan
- [`eval/data/README.md`](eval/data/README.md) — fixture source, checksum and split provenance
- [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) — local-only master spec and tracker (not committed by design)

## Limitations and next steps

- Single replica, single VM, single demo TMS key: 30 rpm TMS limit and `POLL_BUDGET_RPM=12` mean caching all 2,000 sandbox NDRs takes a few minutes, and auto-start is capped at 25 active conversations per key. Production would add webhook triggers, more keys and a shared rate limiter to scale horizontally.
- Sandbox NDR `attempted_at` timestamps are 1-3 days old, so on the demo tenant the 30-minute contact KPI shows 0% and TTR shows days even though mock invites are sent within seconds of polling; this is a sandbox timestamp artifact, not a scheduling delay.
- Invite delivery is mocked (`INVITE_CHANNEL=mock`); implement a WhatsApp/SMS adapter behind `InviteAdapter` for real outreach.
- TMS shipment read-back does not expose `landmark`, so address writes reconcile via same-key replay rather than read-back proof.
- "Agent-resolved" is a proxy for rescued shipments; actual delivered/RTO-avoided outcomes are 4-week courier metrics outside this pilot.
- Hook 2 has no client idempotency key, so identical repeated text in one conversation is treated as a duplicate of that turn to guarantee exactly-once outcomes.
- Bonus outbound voice fallback (P10) is not implemented; pincode serviceability and native scripts are implemented in core.
