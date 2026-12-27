# NDResponse architecture

NDResponse is a single-replica TypeScript monolith: a Fastify API that also serves the React ops console and customer chat, runs an in-process background worker (TMS poller + reminder scheduler), and stores all state in PostgreSQL. One Mumbai VM runs the app container, Postgres, and Caddy (TLS).

## Deployment topology

```mermaid
flowchart LR
  Browser["Customer chat /c/:token"] --> CF["Cloudflare DNS (grey cloud)<br/>ndresponse.byaniket.site"]
  Ops["Ops console /"] --> CF
  Judge["Eval hooks client"] --> CF
  CF --> Caddy["Caddy on VM :80/:443<br/>Let's Encrypt TLS + security headers"]
  Caddy --> App["ndresponse-app container<br/>127.0.0.1:3000<br/>Fastify + static web/dist + worker"]
  App --> PG[("ndresponse-postgres container<br/>Postgres 16, private Docker network")]
  App --> TMS["Dellivery TMS sandbox API"]
  App --> LLM["OpenCode Go inference API<br/>opencode.ai/inference/go/openai/v1"]
  App -. "INVITE_CHANNEL=mock" .-> Invite["Mock invite adapter<br/>records invite + timestamps"]
```

- GCP project `promptcraft-gke-1ek8`, zone `asia-south1-a` (Mumbai), one `e2-micro` VM `ndresponse-skeleton`, static IP `35.200.246.129`.
- Artifact Registry image `asia-south1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:1.0.3`.
- Firewall allows only `tcp:80` and `tcp:443` to the `ndresponse-web` tag; Postgres port 5432 is not published on the host.
- `REPLICA_COUNT=1` is enforced by env validation because the per-key TMS token bucket is in memory.
- Secrets live only in `/opt/ndresponse/{app,db}.env` on the VM (mode 600); the image and repo contain no `.env` or keys.
- Cloudflare DNS record is unproxied (DNS only) so Let's Encrypt HTTP-01 validation and direct HTTPS reach Caddy. Caddy redirects HTTP to HTTPS and adds `X-Content-Type-Options`, `X-Frame-Options: DENY` and `Referrer-Policy`.

## Application components

```mermaid
flowchart TB
  subgraph HTTP["Fastify routes"]
    Hooks["/api/eval/*<br/>env-gated hooks"]
    Chat["/api/chat/:token<br/>polling chat API"]
    Console["/api/console/*<br/>auth, metrics, conversations,<br/>takeover, brand editor"]
    Static["Static web/dist + SPA fallback"]
  end

  subgraph Core["Domain core"]
    Orch["ConversationOrchestrator<br/>row-locked turns, policy state machine"]
    Reminders["processDueReminders + ReminderScheduler"]
    Poller["NdrPoller + MockInviteAdapter"]
    Commit["Write-back adapters + commit pipeline"]
    Metrics["Tenant metrics + console queries"]
  end

  subgraph Safety["Safety and LLM"]
    Vault["PiiVault / PiiMasker / address extractor"]
    Guards["STOP, promises, scripts, templates, output guardrail"]
    Gateway["LlmGateway: redaction, spend cap, traces"]
  end

  subgraph TMSLayer["TMS layer"]
    Client["Typed TmsClient (11 endpoints)"]
    Limiter["Per-key token bucket<br/>writes/hooks high priority, poll budget"]
    Retry["Retry with backoff, jitter, Retry-After"]
    Ledger["TmsWriteLedger + executeIdempotentWrite"]
    Pager["Paginated NDR iterator"]
  end

  subgraph DB["PostgreSQL"]
    Tables[("tenant_keys, ndr_cache, conversations,<br/>messages, timeline_events, tms_writes,<br/>opt_outs, brand_configs, llm_calls,<br/>eval_runs, ops_sessions, poller_state")]
  end

  Hooks --> Orch
  Chat --> Orch
  Console --> Metrics
  Console --> Orch
  Poller --> Orch
  Reminders --> Tables
  Orch --> Vault
  Orch --> Guards
  Orch --> Gateway
  Orch --> Commit
  Commit --> Ledger
  Commit --> Client
  Client --> Limiter --> Retry
  Poller --> Pager --> Client
  Orch --> Tables
  Gateway --> Tables
  Metrics --> Tables
```

Key source files:

| Area | Files |
|---|---|
| App wiring and context | `src/app.ts`, `src/context.ts`, `src/server.ts` |
| Conversations, validators, reminders | `src/agent/orchestrator.ts`, `src/agent/validators.ts`, `src/agent/reminders.ts` |
| Write-back adapters | `src/writeback/adapters.ts` |
| TMS client and reliability | `src/tms/{client,limiter,retry,pagination,reconcile,writeLedger,canonical,types,errors}.ts` |
| Safety | `src/safety/{piiVault,piiMasker,addressExtractor,stop,promises,scripts,outputGuardrail,templates}.ts` |
| LLM | `src/llm/{gateway,factory,openai,fake,types,errors}.ts`, `src/lib/cost.ts` |
| Persistence | `src/db/{client,migrate,repositories,transaction}.ts`, `src/db/migrations/*.sql` |
| Routes | `src/routes/{evalHooks,chat,consoleApi}.ts` |
| Console backend | `src/console/{session,metrics,queries}.ts` |
| Worker | `src/worker/{poller,invites,scheduler,index}.ts` |
| Eval | `src/eval/{harness,normalize,report,hooksE2e,fakeTms}.ts`, `scripts/{eval,evalHooks,smokeHooks,prepareEvalData}.ts` |
| Frontend | `web/src/{App.tsx,api.ts,format.ts,ui.tsx,router.ts}`, `web/src/console/ConsoleApp.tsx`, `web/src/pages/*.tsx`, `web/src/lib/{flow.tsx,spring.ts}` (Keshav house style: Allo, graphite ink, cobalt accent, duotone icons, Flow digits) |

## Conversation state machine

Modes: `agent` (default) and `human` (takeover; agent silent). Every turn runs inside a Postgres transaction with `SELECT ... FOR UPDATE` on the conversation row, so concurrent Hook 2 requests or chat sends serialize and only one outcome can commit.

```mermaid
stateDiagram-v2
  [*] --> awaiting_customer: start (opening sent, first_contacted_at set)
  awaiting_customer --> awaiting_customer: clarify / redirect / no_promise / correction
  awaiting_customer --> awaiting_confirm: validated slot, address, prepaid or RTO intent
  awaiting_confirm --> awaiting_confirm: correction or ambiguous reply
  awaiting_confirm --> closed: explicit yes + TMS write applied (reattempt/address/prepaid)
  awaiting_confirm --> rto_closed: explicit yes + RTO write applied
  awaiting_confirm --> opted_out: STOP
  awaiting_confirm --> write_failed: write retries exhausted
  awaiting_customer --> opted_out: STOP
  awaiting_customer --> closed_polite: abuse closure
  awaiting_customer --> handoff: explicit handoff / max unresolved turns
  awaiting_customer --> handoff: reminder sent then second delay with no reply (outcome no_reply)
  closed --> handoff: post-commit change request
  rto_closed --> handoff: post-commit change request
  handoff --> awaiting_customer: operator resumes (pending confirmation cleared)
  closed_polite --> [*]
  opted_out --> [*]
  write_failed --> [*]
```

Statuses in the database: `open`, `awaiting_customer`, `awaiting_confirm`, `committed`, `closed`, `handoff`, `opted_out`, `rto_closed`, `closed_polite`, `write_failed`. Opt-out always wins and closes the conversation; `write_failed` returns one safe handoff message and never claims success.

### Reason flows

| NDR reason | Primary path | Guardrails |
|---|---|---|
| `CUSTOMER_NOT_REACHABLE` | Collect valid day + slot -> confirm -> reattempt write | IST today..+3, no Sunday, one reminder then handoff |
| `FUTURE_DELIVERY_REQUESTED` | Same reattempt flow | Invalid/out-of-window date asks again or hands off after 6 unresolved turns |
| `ADDRESS_ISSUE` | Local extractor collects `line1/landmark/city/pincode` -> pincode serviceability check -> confirm summary -> address write | Zero LLM calls; unserved pincode rejected; transient lookup error never treated as unserved |
| `COD_NOT_READY` | Offer prepaid if brand allows -> confirm -> payment-mode write | No discounts; disabled prepaid hands off |
| `CUSTOMER_REFUSED` | Clarify refusal once -> confirm -> RTO write | RTO is policy action, never disabled by brand config |
| Cross-cutting | STOP opt-out, abuse closure, off-topic redirect, no-promise reply, human takeover | Deterministic templates, no writes for non-outcome behaviours |

## Idempotent write-back pipeline

```mermaid
sequenceDiagram
  participant U as Customer turn (hook/chat)
  participant O as Orchestrator (DB row lock)
  participant A as Write-back adapter
  participant L as tms_writes ledger
  participant T as TMS
  U->>O: Explicit yes on awaiting_confirm
  O->>A: normalizeOutcomePayload(action, payload, now)
  Note over A: Re-validate date window/Sunday/slot, address fields, pincode format; canonical JSON
  O->>L: INSERT pending (conversation_id, action) with deterministic Idempotency-Key
  L-->>O: record (payload_hash, idempotency_key)
  O->>T: POST write with Idempotency-Key (bounded retries reuse same key)
  alt 2xx success
    T-->>O: applied
    O->>L: mark applied
  else timeout / lost response / 5xx
    O->>T: GET /v1/shipments/{awb} read-back (retried)
    alt exposed field confirms (reattempt, prepaid, opt-out)
      O->>L: mark applied (method read_back)
    else not exposed or read-back fails (address, rto, or mismatch)
      O->>T: replay SAME Idempotency-Key write
      T-->>O: 200 duplicate or 409 conflict
      O->>L: mark applied (method same_key_replay)
    end
  end
  O->>O: update conversation status/outcome, append timeline, reply after final state
  alt retries exhausted
    O->>L: mark failed
    O-->>U: single write_failed handoff message; status write_failed
  end
```

- `Idempotency-Key = sha256(key_hash|awb|action|canonicalJson(payload)|outcomeId)` (`src/tms/canonical.ts`), stored in `tms_writes` with `UNIQUE(conversation_id, action)`. A retry can never use a fresh key.
- Reattempt, prepaid and opt-out can be confirmed by shipment read-back. Address (landmark not exposed) and RTO always use same-key replay.
- Timeline events record each attempt, reconciliation method, idempotency key hash prefix, confirmation and outcome; payloads are scrubbed.
- The ledger row is persisted before the first network attempt, so a process restart mid-write reuses the same key.

## Data model

| Table | Purpose | Tenant scope |
|---|---|---|
| `tenant_keys` | AES-256-GCM encrypted TMS key per tenant (`key_hash` PK), label, timestamps | `key_hash` |
| `ndr_cache` | Cached NDR payloads with reason, brand, status, `attempted_at` | `key_hash`, unique `(key_hash, ndr_id)` |
| `conversations` | Conversation state, public token, snapshot of brand config + version, timestamps, cost, `outcome_*` | `key_hash`; partial unique active `(key_hash, awb)` |
| `messages` | Raw/redacted message thread, inbound idempotency hash | via conversation; unique inbound hash per conversation |
| `timeline_events` | Full shipment audit trail with redacted payloads | `key_hash`, `awb`, `conversation_id` |
| `tms_writes` | Write ledger: payload/hash, idempotency key, attempts, status, error, verification | `key_hash`, unique `(conversation_id, action)` |
| `opt_outs` | Normalized phone hash + AWB opt-out records | unique `(key_hash, phone_hash)` |
| `brand_configs` | G2 brand rules (tone, greeting, allowed actions, languages, version) | global brand table |
| `llm_calls` | Redacted prompt/response traces, tokens, cost INR, latency, guardrail status | `key_hash` |
| `eval_runs` | Eval summaries per run | global |
| `ops_sessions` | Console sessions: signed id, CSRF token, expiry, revocation | global (console auth) |
| `poller_state` | Last poll timestamp, NDR count, last error per tenant key | `key_hash` |
| `schema_migrations` | Applied migration versions and checksums | global |

Migrations live in `src/db/migrations/` (`0001_baseline` through `0005_worker`). Each migration runs once in a transaction under an advisory lock; edited migrations fail checksum validation.

## Safety, PII and LLM boundary

- **Policy-first:** the LLM is called only on non-address turns for intent classification. All guardrail, confirmation, reminder, handoff and outcome replies are deterministic templates in the four fixed variants (`en`, `hinglish`, `hi`, `ta`).
- **Structural no-forward:** `ADDRESS_ISSUE` conversations skip the LLM entirely; local extraction and templates handle everything. `PiiMasker` masks phone/name/address/pincode in any text that could reach the model, and the gateway scrubs prompts/traces again.
- **Timeline and logs:** timeline payloads are scrubbed and never store message previews; Pino logs use redaction paths plus a scrubber.
- **STOP fail-safe:** deterministic detector or LLM `opt_out` signal triggers opt-out; persisted by phone hash and AWB; reminders recheck opt-out inside the row-locked transaction immediately before sending.
- **Brand config G2:** strict schema accepts only `tone`, `greeting_style`, `allowed_actions` (`reattempt|address_update|prepaid`), and `languages` (non-empty subset of the fixed four). RTO/opt-out and safety-floor rules are code constants; console edits bump version and affect only new conversations because each conversation snapshots its brand config.

## Multi-tenancy and console security

- `key_hash = sha256(raw TMS key)` scopes conversations, NDR cache, messages via conversation, timeline, writes, opt-outs, LLM calls, rate limiter buckets, metrics and console queries.
- Console login compares `OPS_PASSWORD` in constant time, is rate-limited (5 attempts/min/IP), creates a random session stored in `ops_sessions`, and sets an HMAC-signed `HttpOnly; Secure; SameSite=Lax` cookie valid for 12 hours. Logout revokes the session server-side.
- State-changing console routes require `x-csrf-token` matching the session's CSRF token (403 otherwise).
- Console defaults to the demo tenant derived from `TMS_DEMO_KEY` when configured; otherwise a 64-hex `tenant` query parameter is required. Cross-tenant conversation/timeline/takeover requests return 404.
- Metrics are computed live from Postgres on each request (see README for formulas). Every query filters by `key_hash`.

## Rate limiting and single-replica boundary

- `TmsRateLimiter` is an in-memory per-key token bucket: hard cap 30 req/min (TMS sandbox limit), writes/turns/hook calls use `high` priority and may consume the full bucket; poller calls use `poll` priority, are capped by `POLL_BUDGET_RPM` (default 12) and only grant while shared tokens stay above a high-priority reserve (6).
- `withTmsRetry` retries 5xx/network/408/429 with exponential backoff + jitter, honors `Retry-After`, and bounds total wait time. `TmsRateLimitError` is mapped to 429 with Retry-After on hook 1.
- Reminder jobs are claimed in Postgres with `FOR UPDATE SKIP LOCKED`, so overlapping ticks, restarts or an accidental second process cannot duplicate a reminder.
- `REPLICA_COUNT` must equal 1. Scaling to multiple replicas requires moving the token bucket to a shared store (e.g. Redis/Postgres) and ensuring workers are leader-elected; the DB-claimed reminder job is already multi-process safe.

## Worker

- `WORKER_ENABLED=true` starts the in-process worker (`src/worker/index.ts`):
  - `ReminderScheduler` runs every 15 seconds and calls `processDueReminders`.
  - `NdrPoller` runs one pass immediately then waits `POLL_INTERVAL_SECONDS` after each pass finishes (no overlap). With `TMS_DEMO_KEY` configured it walks `GET /v1/ndr?status=open` pages under poll priority, caches every NDR in `ndr_cache`, and when `AUTO_START_NDRS=true` skips opted-out phones/AWBs, starts conversations through the orchestrator, calls `MockInviteAdapter`, and records `invite_sent` timeline events. Duplicate passes are deduped by database state.
- `poller_state` stores last poll time/count/error per key.

## Evaluation architecture (G1)

- Fixture: `eval/data/sample_conversations.jsonl` (unmodified 300-case gold set, SHA-256 recorded) and `eval/data/split.json` (deterministic 200 dev / 100 holdout stratified by action and language, generated by `scripts/prepareEvalData.ts`).
- `src/eval/harness.ts` builds an isolated eval tenant (`eval-tenant-key-<mode>`), resets only that tenant's rows, temporarily applies seed brand configs (restoring previous configs afterwards), uses `FakeTms` with a frozen Monday IST clock and served pincode set, and runs every gold conversation through the same orchestrator.
- Live mode swaps the fake LLM for the real OpenCode Go provider and records every prompt for PII scanning and cost accounting. Address conversations must make zero LLM calls.
- Reports include action accuracy, strict and normalized field accuracy (reattempt day offset/slot, address line1/landmark/pincode), must-reject-pincode checks, safety/opt-out/no-promise/script/behaviour compliance, duplicate writes, PII leaks, LLM calls/fallbacks/cost, and cost per agent-resolved shipment (LLM-only and loaded with infra assumption). Hard gates (safety 100%, opt-out/no-promise 100%, zero PII leaks, zero duplicate writes, native script 100%) apply in both modes; accuracy gates (>=90%) apply only to live runs.
- `src/eval/hooksE2e.ts` runs real HTTP requests against the Fastify app (in-process) with injectable clock to verify hook contracts, all outcomes, pincode rejection, opt-out-after-collect, lost-response reconciliation, concurrent duplicates and no-reply reminder/handoff.

## Trade-offs and limitations

- **Single process + single VM:** simplest correct deployment for the rate limiter and worker; no horizontal scale or HA. A VM restart causes brief downtime; Postgres volume persists data.
- **OpenCode Go endpoint / real LLM:** live LLM is used only for intent classification on non-address turns; deterministic fallback means an LLM outage or spend cap does not stop safe flows. The real provider requires the OpenCode Go endpoint and `x-opencode-session` routing header.
- **Mock invites:** `INVITE_CHANNEL=mock` records invite delivery and chat links without integrating WhatsApp/SMS; a real provider is a small adapter behind `InviteAdapter`.
- **Channel simulation:** customer chat is token-link polling (HTTP), not a real WhatsApp Business webhook; polling keeps the stack small but adds latency and request volume.
- **TMS landmark read-back gap:** shipment read-back does not expose `landmark`, so address updates reconcile with same-key replay instead of read-back; this is safe (idempotent) but cannot prove the landmark from read-back alone.
- **Demo poller throughput:** with one TMS key at 30 req/min and a 12 req/min poll budget, initial caching of 2,000 sandbox NDRs takes a few minutes; auto-start is capped by `MAX_ACTIVE_CONVERSATIONS_PER_KEY` (25), so the 30-minute contact KPI reflects this pilot constraint honestly.
- **Inbound duplicate heuristic:** Hook 2 has no client-supplied idempotency key, so an identical message text delivered later in the same conversation is treated as a duplicate of the earlier turn. This guarantees duplicate concurrent deliveries never create two outcomes or writes.
- **Voice fallback (bonus P10):** not implemented; pincode serviceability and native script handling are implemented in core.
- **Metrics proxies:** "agent-resolved" is a proxy for rescued shipments; actual delivery/RTO success is a 4-week outcome not measurable from chat alone. Pincode/address/phone data shown in the ops console is for authenticated operators only.
