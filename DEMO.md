# DEMO.md — Dellivery NDR Rescue (90-second demo + fallback)

> Keep this current from Phase 1 onward. Fill every `TBD` during P0/P1; final rehearsal in P9.

## One-sentence identity
**Dellivery NDR Rescue** is an AI agent that reaches NDR customers on chat in their language, fixes the delivery (new slot, corrected address, prepaid, or RTO), and writes the outcome back into the TMS so the ops desk can see everything and take over.

## Setup (fill in P0/P1)
- Live URL: `http://35.200.246.129` (skeleton; single e2-micro VM in Mumbai `asia-south1`, HTTP only until final deployment)
- Console URL + demo credentials: `http://35.200.246.129/` (no console auth or demo tenant seeded yet; added in P7/P9; real secrets never committed)
- Eval hooks: `EVAL_HOOKS_ENABLED=false` on skeleton (enable in P9 after hooks exist)
- Reset/seed demo data: `npm run seed` (TBD)
- Health check: `GET http://35.200.246.129/healthz`

## 90-second flow (write fully in P1)
1. **Open (10s):** ops console on the demo tenant — KPI cards (contacted within 30 min %, agent-resolved %, cost per agent-resolved shipment) + conversation list.
2. **Happy path (25s):** open a seeded Hinglish/Hindi/Tamil NDR conversation; agent collects a new slot/address in the customer's language, confirms explicit summary, writes to TMS.
3. **Proof (20s):** show TMS write verification + timeline: idempotency key hash, read-back or same-key replay result, first contacted timestamp within 30 min.
4. **Ops control (15s):** take over the conversation, send an operator message, resume — agent wakes with pending confirmation cleared.
5. **Safety + trust (15s):** show STOP → opt-out confirmation → no further replies/reminders, or bad-pincode rejection / no-promise guardrail.
6. **Close (5s):** one honest limitation + what breaks first at scale (e.g., mock invite delivery; TMS read-back limits; true RTO reduction measured over 4 weeks, not in demo).

## Backup plan
- 60–90 second screen recording of one clean run, saved on two devices (record in P9).
- Never depend on a live rate-limited API alone: pre-seeded demo tenant, cached real responses, deterministic template fallback for LLM outage, `INVITE_CHANNEL=mock` for chat-link delivery in the pilot.
- Keep spare TMS sandbox tenant key and LLM spend cap headroom for the demo; separate from eval keys.

## Known limitations (update before submission)
- Chat-only pilot; outbound voice deferred (optional bonus).
- Language scope fixed to `en`, `hinglish`, `hi`, `ta`.
- Chat invite delivery simulated via `INVITE_CHANNEL=mock` unless a provider is configured.
- "Agent-resolved" is a proxy for rescued shipments; actual delivered/RTO outcomes are 4-week metrics.
- `<add any other verified limitations in P9>`
