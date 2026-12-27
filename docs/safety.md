# Safety, PII and guardrails

NDResponse is **policy-first**: the deterministic state machine owns allowed actions, confirmations and TMS writes. The LLM is only used for intent classification on non-address turns and never generates legal, guardrail or confirmation text.

## PII protection

- **What counts as PII:** customer phone, customer name, address lines/landmark, pincode, TMS tenant key and LLM key.
- **PII vault + masker (`src/safety/piiVault.ts`, `piiMasker.ts`):** masks phone numbers, pincodes, names from the NDR profile and obvious address spans with typed placeholders (`[PHONE_1]`, `[NAME_1]`, `[ADDR_1]`, `[PIN_1]`) before any free text could leave the process.
- **Structural no-forward rule:** for `ADDRESS_ISSUE` conversations the orchestrator makes **zero LLM calls**. Free-form address text is parsed locally by `src/safety/addressExtractor.ts`; confirmations and missing-field questions are rendered from deterministic templates. Low-confidence or missing fields fail closed to a deterministic clarifying question or handoff.
- **LLM gateway defence in depth (`src/llm/gateway.ts`):** prompts and traces pass through `scrubString` before the provider call; traces stored in `llm_calls` are redacted. The gateway enforces `LLM_SPEND_CAP_INR` before every provider call.
- **Logs:** Pino redaction paths + scrubbing destination wrapper; request middleware logs only method, route pattern, status, latency and a server-generated request id. Auth headers, cookies, query strings and bodies are never logged. TMS/LLM errors are sanitized and the LLM provider replaces any echoed key with `[REDACTED]`.
- **Timeline:** timeline payloads are scrubbed by `appendTimelineEvent`; customer-message events store only `message_id` and character count (no message preview). Ops sees the message thread from the authenticated `messages` table instead.
- **Key custody:** tenant TMS keys are hashed with SHA-256 for tenant scope (`key_hash`) and encrypted at rest with AES-256-GCM (`v1.<iv>.<ciphertext>.<tag>`) using `KEY_ENCRYPTION_SECRET`; decrypted only in memory for a TMS call. Console sessions are random 256-bit ids signed with `OPS_SESSION_SECRET`; the cookie is `HttpOnly; Secure; SameSite=Lax` and expires after 12 hours.

## Guardrail rules

| Rule | Behaviour | Where |
|---|---|---|
| STOP / opt-out | Deterministic phrases (all four variants) or a conservative LLM `opt_out` signal -> confirm once, persist opt-out keyed by `(key_hash, phone_hash)` with phone normalized to last 10 digits, call TMS opt-out idempotently, cancel reminders, never auto-start that customer again. Later turns return `{"messages":[]}`. | `src/safety/stop.ts`, `src/agent/orchestrator.ts`, `src/agent/reminders.ts` |
| No promises | Discount/refund/free-delivery/cashback demands get the deterministic no-promise template; the promise detector (`src/safety/promises.ts`, four variants) is a second layer on any free-form output. | `src/safety/promises.ts`, `templates.ts` |
| Abuse | One polite closure template offering the delivery desk; no write-back and no arguing; later turns are silent (`closed_polite`). | `orchestrator.ts` |
| Off-topic / injection | Prompt-injection and off-topic turns (English, Hinglish, Hindi, Tamil) are steered back to delivery with no write; the model has no tools and sees only placeholders. | `src/agent/validators.ts` |
| Confirmation gating | Collect -> validate -> show exact summary (weekday + explicit date + slot, full address, prepaid change or RTO) -> commit only on an explicit affirmative. Corrections reset to a fresh confirmation. Ambiguous replies never commit. | `orchestrator.ts` |
| Dates | IST today..+3 days, never Sunday, slots `morning|afternoon|evening`; numeric dates use Indian day-first order; past-tense "kal/parso" messages without a scheduling request are treated as ambiguous and ask for the date. | `src/agent/validators.ts` |
| Pincode | 6 digits checked with `GET /v1/pincodes/{pincode}` before address confirmation/write. Valid-but-unserved -> reject and re-ask. 5xx/429/network/transient failure after retries -> wait/retry message, never called invalid, never written unverified. | `orchestrator.ts`, `checkPincodeServiceability` |
| One reminder | Exactly one reminder after `REMINDER_DELAY_SECONDS` (default 15 min), then handoff and no-reply outcome after `NO_REPLY_HANDOFF_SECONDS` (default +30 min). DB-claimed with `FOR UPDATE SKIP LOCKED`; opt-out is rechecked immediately before every send. | `src/agent/reminders.ts`, `src/worker/scheduler.ts` |
| Post-commit | An outcome commits at most once; any later change request is routed to handoff, never a second agent write. | `orchestrator.ts`, write ledger |
| Human takeover | Mode `human` pauses the agent; customer turns are persisted for the operator and hooks return `{"messages":[]}`. Resume clears pending confirmation so a fresh yes is required. | `orchestrator.ts`, console API |
| Brand config boundary | Brand config can only change tone, greeting style, `allowed_actions` (`reattempt|address_update|prepaid`) and `languages` (subset of the fixed four). The strict schema rejects unknown keys; STOP/opt-out, no-promise, abuse closure, reminder policy, RTO on insistence, confirmation gating and template precedence are code constants (`SAFETY_FLOOR`). | `src/config/brands.ts` |

## Inbound protection

- Eval hooks exist only when `EVAL_HOOKS_ENABLED=true`; otherwise both endpoints return 404 before body parsing.
- Per-key Hook 1 rate limit and per-conversation Hook 2 rate limit (`HOOK_RATE_LIMIT_PER_MIN`, default 30) return `429` JSON with `Retry-After`.
- Body-size cap `HOOK_MAX_BODY_KB` (default 16 KB) returns 413 JSON.
- Active-conversation cap `MAX_ACTIVE_CONVERSATIONS_PER_KEY` (default 25) returns 429 JSON; repeats of an existing Hook 1 conversation still succeed.
- Global `LLM_SPEND_CAP_INR` is checked before each provider call; Hook 2 returns 429 when the cap is reached. Provider/schema failures after an accepted inbound turn fall back to deterministic templates and still return 200.
- Chat links use a 256-bit random public token scoped to one conversation; chat send/read endpoints are rate-limited and never expose tenant keys, key hashes or internal state.

## Verification evidence

- Privacy/PII gate tests: zero raw phone/name/address/pincode in prompts, logs and timeline payloads; address flows make zero LLM calls (`tests/safety-privacy-gate.test.ts`, `tests/eval-synthetic.test.ts`).
- STOP/no-promise/abuse/script tests: `tests/safety.test.ts`, `tests/orchestrator.test.ts`.
- Hook edge semantics: flag-off 404, invalid key/AWB, duplicate Hook 1, concurrent duplicate Hook 2, write failure handoff, human mode, STOP, spend cap, rate/body/capacity caps, restart persistence (`tests/eval-hooks.test.ts`, `tests/hooks-e2e.test.ts`).
- Console security: signed cookie flags, CSRF enforcement, login rate limit, logout revocation, tenant isolation (`tests/console-api.test.ts`).
- G1 eval scans all 300 gold cases for PII leaks, duplicate writes, opt-out and no-promise compliance in offline, live and hook E2E reports (`eval/reports/`).
