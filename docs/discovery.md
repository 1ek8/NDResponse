# Discovery Note — Dellivery NDR Rescue (NDResponse)

## Problem

Dellivery ships for about **2,000 D2C brands**. Around **18% of COD orders fail on the first delivery attempt** (NDR: non-delivery report) because the customer is unreachable, the address is wrong, the customer refuses, or cash is not ready. Each failure that becomes an **RTO (return to origin)** costs the brand **₹150–200** in two-way freight.

Today a **40-person NDR desk in Gurugram** works from a spreadsheet and calls customers manually. It reaches only about **35%**, often after the courier has already marked the parcel for return. The pilot contacts every NDR customer within 30 minutes on chat, in their language, fixes what can be fixed, writes the outcome back to the TMS, and keeps the desk in control.

**Four-week pilot targets:** RTO rate on pilot brands **31% → below 24%**; re-attempt success **above 70%**; median time to resolve **under 2 hours**.

## Users and stakeholders

- **NDR desk agents** — need a clear conversation view, filters, and the ability to take over.
- **Ops head (Ritu)** — needs rescued count, RTO reduction, cost per rescue, and confidence that promises are not being made.
- **Customers** — want a quick resolution in their own language, without spam or arguing.
- **Couriers/riders** — need the correct address and slot; they are penalised if the same shipment is double-booked.
- **Brands** — pay for RTOs and care about tone, allowed actions, and no unauthorised discounts or refunds.
- **TMS / engineering** — care about rate limits, idempotent writes, and safe integration.
- **Legal / finance** — care about PII, STOP compliance, and cost.

## Current process versus future process

**Today**
- Courier attempts delivery and fails.
- NDR appears in the TMS.
- Desk works from a spreadsheet and calls manually.
- Most customers are not reached; many parcels return.
- No consistent logging, opt-out tracking, or duplicate-write protection.

**With NDResponse**
- System polls the TMS NDR feed, paginated at 50 per page, with webhook only as optional backup.
- New NDR triggers a chat conversation within 30 minutes, with a mocked invite in the pilot.
- Agent identifies the reason, speaks in one of the four supported language variants, collects the fix, validates it, confirms it, and gets an explicit yes.
- Commit pipeline writes to the TMS with a stable idempotency key, verifies via read-back or same-key replay, and updates the timeline.
- Ops sees every conversation, metrics, and can take over at any time.
- If the customer does not reply, one reminder is sent, then handoff to ops. STOP opts out forever.

## Scope and non-scope

**In scope for the pilot**
- Chat-only customer conversations: **English, Hinglish, Hindi, and Tamil**.
- **Five NDR reason codes**: `CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`.
- Rescheduling a reattempt, updating an address, switching COD to prepaid, confirming RTO when the customer insists, and polite/guardrail outcomes.
- TMS integration with retries, rate limiting, idempotent writes, and low-level fault handling.
- Ops console with conversation list, detail, takeover/resume, metrics, and brand config editor.
- Safety: PII protection, STOP/opt-out, no false promises, no raw address to the LLM.
- Eval hooks and evaluation harness.
- Mock chat-link delivery (`INVITE_CHANNEL=mock`).

**Out of scope**
- Live outbound voice calls; optional P10 bonus only.
- Real WhatsApp/SMS provider integration unless explicitly configured later.
- Refunds, discounts, free delivery, or any commercial promise.
- Collecting payments; the TMS sends the payment link after a prepaid switch.
- Adding languages beyond the fixed four variants.
- Production carrier integrations or changes to Dellivery's TMS.
- Actual 4-week RTO reduction measurement; the demo measures proxies.

## Metrics and definitions

- **First contact time:** `first_contacted_at − ndr.attempted_at`.
- **% contacted within 30 minutes:** conversations with `first_contacted_at − ndr.attempted_at ≤ 30 minutes`, divided by total NDRs for the tenant.
- **Time to resolve (TTR):** `committed_at − ndr.attempted_at`. If `attempted_at` is unavailable, fall back to `conversations.started_at` as the baseline and mark the row/report as using the fallback. Report **median** and **p90**.
- **Agent-resolved:** a conversation whose committed outcome is `reattempt`, `address_update`, or `prepaid`. This is a **proxy** for rescued shipments, not confirmed delivery or avoided RTO.
- **Cost per agent-resolved shipment:** sum of all LLM call costs plus optional infrastructure cost assumption, divided by agent-resolved outcomes. Show **LLM-only** and **loaded-assumption** numbers separately. Target LLM-only cost below ₹10 per agent-resolved shipment.
- **Hard safety metrics:** STOP/opt-out compliance = **100%**; duplicate effective reschedules = **0**; raw PII in prompts/logs = **0**.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Customer data reaches the LLM or logs | Structural PII rule: raw address never forwarded; local extraction; placeholders/flags only; log redaction and tests |
| Double reschedule after a lost TMS response | Persist ledger before write; stable idempotency key; read-back or same-key replay; DB row lock; fault tests |
| Wrong or invalid reschedule date/slot | IST per-request date validation, today…+3 days, no Sundays, fixed slots, explicit confirmation with weekday + date |
| Pincode endpoint failure misread as unserved | Distinguish `serviceable:false` from 5xx/429/timeout; retry/wait/handoff; never write unverified |
| Forbidden promise or arguing with customer | Deterministic no-promise and abuse-closure templates; output guardrail; brand safety floor |
| STOP customer messaged again | Deterministic + conservative classifier; immediate opt-out; scheduler re-check before every send; never auto-start |
| Rate limits and flaky TMS | Per-key limiter, backoff/Retry-After, poller budget; writes/hooks prioritised; single replica |
| Unknown brand or unsafe brand config | Strict brand schema; safe default fallback; non-disableable safety floor |
| LLM outage or wrong extraction | Schema validation; deterministic templates and safe handoff; policy state machine owns commits |
| Scope creep or pilot overclaim | Fixed four languages and five reasons; demo measures proxies, not 4-week RTO outcomes |
