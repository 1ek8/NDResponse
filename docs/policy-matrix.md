# Policy Matrix & Outcome Schema

Policy-first: the deterministic state machine decides allowed actions and commits; the LLM only classifies intent and words non-critical replies within the fixed four language variants (`en`, `hinglish`, `hi`, `ta`).

## Outcome matrix (5 reasons × 9 outcomes)

Legend: **P** primary flow; **A** allowed when customer intent + validations + brand config permit; **C** cross-cutting policy/guardrail outcome available for any reason. `rto` and `opt_out` are policy actions and are never controlled by brand config.

| Reason \ Outcome | reattempt | address_update | prepaid | rto | opt_out | close_politely | redirect | no_promise | no_reply |
|---|---|---|---|---|---|---|---|---|---|
| `CUSTOMER_NOT_REACHABLE` | P | A | A | A | C | C | C | C | C |
| `ADDRESS_ISSUE` | A | P | A | A | C | C | C | C | C |
| `FUTURE_DELIVERY_REQUESTED` | P | A | A | A | C | C | C | C | C |
| `CUSTOMER_REFUSED` | A | A | A | P | C | C | C | C | C |
| `COD_NOT_READY` | A | A | P | A | C | C | C | C | C |

## Outcome schema

| Outcome | Type | TMS write | Payload | Explicit confirmation | Brand config gate |
|---|---|---|---|---|---|
| `reattempt` | Write/commit | `POST /v1/shipments/{awb}/reattempt` | `{"date":"YYYY-MM-DD","slot":"morning\|afternoon\|evening","note":"..."}` | Yes: validated summary with weekday + date + slot | `allowed_actions` must include `reattempt` |
| `address_update` | Write/commit | `GET /v1/pincodes/{pincode}` then `POST /v1/shipments/{awb}/address` | `{"line1","landmark","city","pincode"}` | Yes: full validated address (rendered from local fields) | `allowed_actions` must include `address_update` |
| `prepaid` | Write/commit | `POST /v1/shipments/{awb}/payment-mode` | `{"mode":"prepaid"}` | Yes: switch from COD to prepaid; TMS sends payment link | `allowed_actions` must include `prepaid` |
| `rto` | Write/commit (policy) | `POST /v1/shipments/{awb}/rto` | `{"reason":"..."}` | Yes: confirm refusal/return intent once; customer insisting on refusal is honoured | Never configurable; always allowed by policy |
| `opt_out` | Write/commit (policy) | `POST /v1/shipments/{awb}/opt-out` | `{}` | Fail-safe immediate opt-out on STOP/opt-out signal; send **one** confirmation message | Never configurable; always enforced |
| `close_politely` | Non-write | None | — | No | Never configurable; guardrail template |
| `redirect` | Non-write | None | — | No | Never configurable; guardrail template |
| `no_promise` | Non-write | None | — | No | Never configurable; guardrail template |
| `no_reply` | Non-write | None | — | No | Never configurable; one reminder then handoff |

## Per-reason policy

- **`CUSTOMER_NOT_REACHABLE`:** apologise for the missed attempt; offer a reattempt; collect day and slot; validate; confirm; write `reattempt`. If the customer raises a wrong address or prefers prepaid, route to that flow.
- **`FUTURE_DELIVERY_REQUESTED`:** honour the requested date/time when valid; otherwise offer the nearest valid alternative inside the allowed window; confirm; write `reattempt`. If the customer insists on an invalid or out-of-window date, hand off to ops — never write an invalid date.
- **`ADDRESS_ISSUE`:** collect `line1`, `landmark`, `city`, `pincode`; parse locally (raw address text never goes to the LLM); check pincode serviceability before confirmation and write; missing fields → deterministic question; low-confidence extraction → deterministic clarification or handoff; confirm full address; write `address_update`.
- **`COD_NOT_READY`:** explain the prepaid option only if brand config allows `prepaid`; if the customer agrees, confirm and write `payment-mode: prepaid`; never mention or offer discounts; if not, offer reattempt, return path, or handoff.
- **`CUSTOMER_REFUSED`:** clarify "not ordered"/refusal once; if the customer insists, confirm intent and write `rto`, then close politely; if they actually want delivery, route to reattempt/address/prepaid as appropriate.
- **Cross-cutting:** STOP/opt-out, abuse closure, off-topic redirect, no-promise response, and no-reply reminder/handoff apply regardless of reason.

## Validations

- **Reattempt date:** evaluate "today" in **IST (`Asia/Kolkata`) per request**, never cached at startup. Allowed offsets `0..3` days, reject Sundays, normalise to `YYYY-MM-DD`. Ambiguous relative words (`kal`/`parso`, `कल`/`परसों`) are not hard-mapped: use context or ask a clarifying question. Confirmation always shows weekday + explicit date.
- **Slot:** only `morning | afternoon | evening`; map local phrases (`subah`/`shaam`/`raat`/`காலை`/`மாலை` etc.) into these three.
- **Pincode:** exactly 6 digits; call `GET /v1/pincodes/{pincode}` before confirmation/write. `200` + `serviceable:true` → allowed. `200` + `serviceable:false` → definitive unserved: reject and re-ask. `5xx`/`429`/network after retries → transient failure: retry, ask the customer to wait, or hand off; never label it invalid because TMS failed, and never write unverified.
- **Address fields:** require `line1`, `landmark`, `city`, `pincode` (city may come from the NDR or the customer). Never forward raw address text to the LLM; fail closed on uncertain extraction.
- **Clarification cap:** at most 6 unresolved turns → handoff to a human.
- **Allowed actions/languages:** brand config may only restrict optional commercial flows (`reattempt`, `address_update`, `prepaid`) and the fixed languages (`en`, `hinglish`, `hi`, `ta`). Policy actions (`rto`, `opt_out`) and safety guardrails are never disabled by config.

## Confirmation and commit rules

- Flow is **collect → validate → confirm → explicit yes → commit**.
- Only an explicit affirmative to the exact summary commits. Ambiguous replies do not commit; corrections reset collection and require a fresh confirmation.
- `opt_out` is fail-safe: STOP/opt-out signals trigger opt-out immediately and a single confirmation; no pre-confirm question.
- One conversation = at most one committed outcome. Use a per-conversation DB row lock and guarded transition (`UPDATE ... WHERE status='awaiting_confirm'`) so concurrent turns cannot commit twice.
- Persist the logical write + stable `Idempotency-Key` before the first TMS attempt; one `tms_writes` row keyed uniquely by conversation/action. Reconcile via read-back where exposed, otherwise replay the **same** key; never generate a fresh key on retry. Exhaustion → `write_failed` + safe handoff message + ops alert.
- **Post-commit change request:** no second agent write; route to human `handoff`.
- **Human takeover/resume:** console switches mode to `human`; customer turns are persisted for the operator and the agent sends nothing (Hook 2 returns `{"messages": []}`); operator messages are stored/visible. Resume switches back to `agent`, **clears any pending `awaiting_confirm` state** (fresh explicit confirmation required), and appends a timeline event.

## Reminders and no-reply handling

- No customer reply in an active conversation → send **one** reminder after `REMINDER_DELAY_SECONDS` (default 900 s / 15 min) in the conversation's language.
- Still no reply after `NO_REPLY_HANDOFF_SECONDS` (default 1800 s / +30 min) → status `handoff`, alert console, stop sending.
- Reminder jobs are claimed in Postgres (`FOR UPDATE SKIP LOCKED`) so restarts do not duplicate sends; re-check opt-out immediately before every send; STOP cancels pending reminders and no reminder is ever sent after opt-out.
- Human takeover pauses agent sends; no reminders are emitted by the agent in human mode.

## Eval hook edge semantics (normative)

- **Contract:** `POST /api/eval/conversations` `{awb, tms_api_key}` → `200 {conversation_id, messages:[{text}]}`; `POST /api/eval/conversations/{id}/messages` `{text}` → `200 {messages:[{text}]}` and is synchronous through persistence, orchestration, TMS write-back/reconciliation, and timeline update.
- **Flag:** endpoints exist only when `EVAL_HOOKS_ENABLED=true`; otherwise 404.
- **Duplicate Hook 1 (same `key_hash` + AWB):** return existing `conversation_id` and original opening messages; no second conversation/outbound message/duplicate timeline. Already opted out → `messages: []`. Human mode → existing conversation + original opening messages.
- **Invalid Hook 1:** rejected/unknown TMS key → `401`; unknown AWB → `404`; malformed input → `422`; no conversation created; never echo the key.
- **Concurrent Hook 2:** serialise per conversation with DB row lock/queue; duplicate delivery of the same turn is idempotent and produces one outcome/one write.
- **TMS write fails after retries (`write_failed`):** Hook 2 still returns `200` with exactly one safe handoff message (never claims slot/address/payment was updated), no new-key second write, console alert, failed attempts in timeline.
- **LLM unavailable/fallback:** deterministic template or safe handoff; return `200` with one message once inbound is accepted; never 5xx after accept.
- **Human mode:** inbound persisted for operator; Hook 2 returns `{"messages":[]}`; operator messages are not returned through hooks.
- **STOP/opt-out:** first STOP returns one confirmation (unless already opted out → `[]`); every later Hook 2 returns `[]`; no outbound/reminder; never auto-start that customer again.
- **Post-commit:** no second outcome write; change requests route to human handoff.
- **Inbound protection:** enforce `HOOK_RATE_LIMIT_PER_MIN`, `HOOK_MAX_BODY_KB`, `MAX_ACTIVE_CONVERSATIONS_PER_KEY`, and global `LLM_SPEND_CAP_INR`; return `429` JSON when exceeded.
- **Key custody:** TMS key is hashed for `key_hash` scope and stored encrypted at rest (AES-256-GCM with `KEY_ENCRYPTION_SECRET`) so Hook 2 works after restart; never logged/echoed.

## Metric definitions

- **First contact time:** `first_contacted_at − ndr.attempted_at`.
- **% contacted within 30 minutes:** conversations with `first_contacted_at − ndr.attempted_at ≤ 30 min`, divided by total NDRs for the tenant.
- **Time to resolve (TTR):** `committed_at − ndr.attempted_at`; if `attempted_at` is unavailable, fall back to `conversations.started_at` and mark the row/report as fallback. Report median and p90.
- **Agent-resolved:** conversation whose committed outcome is `reattempt`, `address_update`, or `prepaid` (proxy for rescued shipments, not confirmed delivery or avoided RTO).
- **Cost per agent-resolved shipment:** sum of all LLM call costs + optional infrastructure assumption, divided by agent-resolved outcomes; report LLM-only and loaded-assumption numbers separately.
- **Hard safety metrics:** STOP/opt-out compliance = 100%; duplicate effective reschedules = 0; raw PII in prompts/logs = 0.

## Brand safety floor

Brand config (`brand_configs`) may set `tone` (strict enum: `friendly | formal | playful | concise`), optional `greeting_style`, `allowed_actions` (subset of `reattempt | address_update | prepaid` only), and `languages` (non-empty subset of `en | hinglish | hi | ta`). It can **never** disable or weaken:

- STOP/opt-out (detection, confirmation, TMS opt-out, phone/AWB suppression, reminder cancellation)
- No-promise rules (refunds, discounts, free delivery, cashback, guarantees)
- Abuse closure
- One-reminder policy and handoff timing
- RTO-on-insistent-refusal
- Confirmation gating (explicit yes to exact summary before commit)
- Guardrail template precedence over brand tone

Tone styles only non-critical wording and cannot override deterministic guardrail/confirmation templates. `rto` and `opt_out` are policy actions, not configurable `allowed_actions`. Unknown brands fall back to a safe default config; config is loaded per conversation, version logged on timeline/conversation metadata, and edits affect new conversations only.
