# Architecture

## Runtime shape

One long-running Node 20 TypeScript process (**one replica**, `REPLICA_COUNT=1`): Fastify serves the API, the built React console/chat from `web/dist`, and runs the background worker (poller + reminder scheduler) in-process. PostgreSQL stores all state; Pino emits structured JSON logs with request IDs and redaction. Production runs the single app container behind Caddy (TLS) on one Mumbai `e2-micro` VM with Postgres beside it (`docs/deployment.md`). No serverless worker, no multi-replica worker race.

Stack: Fastify, Zod-validated env, PostgreSQL (`pg` + SQL migrations), React/Vite/Tailwind under `web/`, Pino, Vitest, Docker, GitHub Actions, GCP Artifact Registry/Compute Engine. LLM and invite delivery are provider abstractions (`LLM_PROVIDER=opencode` via the OpenCode Go endpoint in production, `fake` in tests; `INVITE_CHANNEL=mock` in the pilot).

## Component diagram

```mermaid
flowchart LR
  subgraph External [External clients and systems]
    TMS["Dellivery TMS sandbox"]
    Customer["Customer chat browser /c/:token"]
    Ops["Ops console browser /"]
    Judge["Eval hooks client"]
  end

  subgraph App [Single Fastify process, one replica]
    Web["Static web/dist server"]
    Hooks["Eval hooks, env-gated"]
    ChatApi["Chat API"]
    ConsoleApi["Console API and metrics"]
    Worker["Worker: poller and reminder scheduler"]
    Orch["Orchestrator and policy state machine"]
    Safety["Safety: PII vault, STOP, no-promise, address extractor"]
    LLM["LLM gateway: redacted prompts, fake or real provider, spend cap"]
    Commit["Commit pipeline and write ledger"]
    TmsClient["TMS client: limiter, retries, pagination, reconcile"]
  end

  subgraph Data [PostgreSQL]
    DB[("tenant_keys, ndr_cache, conversations, messages, timeline_events, tms_writes, opt_outs, brand_configs, llm_calls, eval_runs")]
  end

  Customer --> Web
  Ops --> Web
  Customer --> ChatApi
  Ops --> ConsoleApi
  Judge --> Hooks
  Hooks --> Orch
  ChatApi --> Orch
  ConsoleApi --> DB
  Worker --> DB
  Worker --> TmsClient
  Worker --> Orch
  Orch --> Safety
  Orch --> LLM
  Orch --> Commit
  Orch --> DB
  Commit --> DB
  Commit --> TmsClient
  TmsClient <--> TMS
```

## Conversation and commit flow

```mermaid
flowchart TD
  Inbound["Inbound turn: hook, chat, or reminder tick"] --> Lock["Lock conversation row in Postgres"]
  Lock --> Decide["Policy and brand config decide allowed next step"]
  Decide --> Safety["Safety and validators: PII, STOP, dates, pincode, promises"]
  Safety -->|"Abuse, guardrail, no-reply, or handoff"| Close["Polite close, redirect, no-promise, or handoff; no TMS write"]
  Safety -->|"STOP or opt-out"| OptOut["Fail-safe opt-out: confirm once; persist opt-out write with stable Idempotency-Key"]
  Safety -->|"Need more info or correction"| Ask["Deterministic or LLM-written reply; keep collecting"]
  Safety -->|"Validated fix or RTO intent"| Confirm["Exact summary rendered from local fields; ask for explicit yes"]
  Confirm -->|"Not an explicit yes"| Ask
  Confirm -->|"Explicit yes"| Persist["Guarded transition awaiting_confirm to committed; persist tms_writes pending with stable Idempotency-Key"]
  Persist --> Write["POST TMS write with Idempotency-Key"]
  OptOut --> Write
  Write -->|"2xx success"| Applied["Mark applied; append timeline; update conversation"]
  Write -->|"Timeout, 5xx, or lost response"| ReadBack["Retry GET shipment read-back"]
  ReadBack -->|"Exposed field matches"| Applied
  ReadBack -->|"Not exposed, ambiguous, or read-back fails after retries"| Replay["Replay SAME Idempotency-Key; 200 or duplicate or 409 counts as applied"]
  Replay -->|"Applied"| Applied
  Replay -->|"Bounded retries exhausted"| Failed["Mark write_failed; safe handoff message; ops alert"]
  Applied --> Reply["Persist outbound; reply only after final state"]
  Ask --> Reply
  Close --> Reply
  Failed --> Reply
```

Read-back exposure and idempotency evidence are in `docs/tms-integration.md`. Conversation statuses: `open`, `awaiting_customer`, `awaiting_confirm`, `committed`, `closed`, `handoff`, `opted_out`, `rto_closed`, `closed_polite`, `write_failed`. Rules for confirmations, reminders, takeover/resume, post-commit handoff, and hook edge cases are in `docs/policy-matrix.md`.

## Key design rules

- **Tenant scope:** `key_hash` is the tenant identifier on every tenant-owned table; console, metrics, timeline, rate limiter, and TMS client are scoped per `key_hash`. TMS keys are encrypted at rest (`src/lib/crypto.ts`) and decrypted in memory only for calls.
- **PII structural rule:** raw phone/name/address/pincode never enters LLM prompts, logs, or timeline payloads. Local address extractor parses `line1/landmark/city/pincode`; LLM sees placeholders/structured flags only; low confidence fails closed. Logs pass through Pino redaction + scrubber.
- **Policy-first agent:** state machine owns allowed actions and commits; LLM only classifies intent and words non-critical text within the four fixed language variants. Guardrail/confirmation/legal replies are deterministic templates.
- **Idempotent writes:** one logical write = one persisted ledger row + stable canonical-payload `Idempotency-Key`; retries and reconciliation replay the same key; per-conversation row lock prevents two outcomes; `write_failed` hands off safely.
- **Rate limits:** shared per-key token bucket (30 req/min key limit), writes/hooks prioritised over polling (`POLL_BUDGET_RPM=12` default), 429/Retry-After honoured, exponential backoff + jitter, bounded waits for synchronous hooks.
- **Single replica:** in-memory limiter and in-process worker assume `REPLICA_COUNT=1`; reminders are DB-claimed with `FOR UPDATE SKIP LOCKED` and re-check opt-out immediately before send.
- **Brand config (G2):** loaded per conversation by brand from a strict validated seed; unknown brand falls back to safe defaults without crashing; config supplies `tone`, optional `greeting_style`, `allowed_actions` (only `reattempt|address_update|prepaid`), and `languages` (subset of `en|hinglish|hi|ta`). Policy actions (`rto`, `opt_out`) and the safety floor are code constants and are never configurable. Config version is recorded on the conversation/timeline; edits apply to new conversations only. The console brand editor enforces the strict schema and rejects safety-floor changes.
- **Evaluation:** fake-LLM offline invariants in CI, live LLM eval on 300 gold conversations (200 dev/100 holdout) and HTTP hook E2E, cost per agent-resolved shipment reported LLM-only and with optional infra assumption. See root `ARCHITECTURE.md` and `eval/reports/`.

## Data model

- `tenant_keys` (`key_hash` PK, encrypted key envelope pieces, label, timestamps)
- `ndr_cache` (tenant-scoped copied NDR data/payload, reason, brand, status, attempted_at)
- `conversations` (public_token, key_hash, awb, reason, brand, language, mode, status, outcome, timestamps, first_contacted_at, reminder_count, config version)
- `messages` (conversation_id, direction, sender, raw/redacted text, inbound idempotency hash)
- `timeline_events` (key_hash, awb, conversation_id, type, actor, redacted summary/payload, created_at)
- `tms_writes` (unique conversation/action, canonical payload/hash, idempotency_key, status, attempts, last_error, verified_at)
- `opt_outs` (unique key_hash + phone_hash, awb, created_at)
- `brand_configs` (brand PK, tone, allowed_actions, languages, greeting_style?, version, updated_at)
- `llm_calls` (redacted prompt/response, provider/model, tokens, cost_inr, latency, guardrail status)
- `eval_runs` (mode, model, summary, report path)
- `ops_sessions` (console sessions + CSRF token, expiry, revocation)
- `poller_state` (poller checkpoint per tenant key)
- `schema_migrations` (migration runner bookkeeping)

Metrics are computed per tenant from these tables using the definitions in `docs/policy-matrix.md`.
