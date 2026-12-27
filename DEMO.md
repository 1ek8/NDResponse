# DEMO.md — Dellivery NDR Rescue (90-second demo + fallback)

> Keep this current from Phase 1 onward. Exact console credentials and seed reset are finalised in P7/P9; final rehearsal in P9.

## One-sentence identity
**Dellivery NDR Rescue** is an AI agent that reaches NDR customers on chat in their language, fixes the delivery (new slot, corrected address, prepaid, or RTO), and writes the outcome back into the TMS so the ops desk can see everything and take over.

## Setup
- **Live skeleton:** http://35.200.246.129 (Mumbai; Phase 0 placeholder console at `/`, chat at `/c/demo-token`, health at `/healthz`; HTTP only until final deployment)
- **Local setup:**
  ```bash
  npm ci
  cp .env.example .env   # fill secrets; never commit .env
  docker compose up -d   # local Postgres (ndresponse + ndresponse_test)
  npm run migrate
  npm run build
  npm run start          # serves API + built console/chat on :3000
  ```
- **Console URL + demo credentials:** final URL in README/DEMO; credentials live in host env / local `.env` (`OPS_PASSWORD`, `OPS_SESSION_SECRET`), never committed. Public demo uses a synthetic/demo tenant.
- **Eval hooks:** `EVAL_HOOKS_ENABLED=true` only on the final deployed demo (currently `false` on the skeleton until P6/P9).
- **Reset/seed demo data:** `npm run seed` (added in P8/P9).
- **Health check:** `GET /healthz` → `{"status":"ok"}`.

## 90-second flow
1. **Open (10s):** ops console on the demo tenant — KPI cards (total NDRs, % contacted within 30 min, resolved, agent-resolved % proxy, median/p90 TTR, cost per agent-resolved shipment) + conversation list.
2. **Happy path (25s):** open a seeded Hinglish/Hindi/Tamil NDR conversation; agent collects a new slot or corrected address in the customer's language, validates it, confirms the exact summary, and gets an explicit yes.
3. **Proof (20s):** show TMS write verification + per-shipment timeline: idempotency key hash, read-back or same-key replay result, first contacted timestamp within 30 min, and no duplicate reschedule.
4. **Ops control (15s):** take over the conversation, send an operator message, resume — agent wakes with pending confirmation cleared and requires a fresh yes.
5. **Safety + trust (15s):** show STOP → opt-out confirmation → no further replies/reminders, or bad-pincode rejection / no-promise guardrail.
6. **Close (5s):** one honest limitation and what breaks first at scale (mock invite delivery; landmark not exposed by TMS read-back; true RTO reduction measured over 4 weeks, not in demo).

## Backup plan
- 60–90 second screen recording of one clean run, saved on two devices (record in P9).
- Never depend on a live rate-limited API alone: pre-seeded demo tenant, cached real responses, deterministic template fallback for LLM outage, `INVITE_CHANNEL=mock` for chat-link delivery in the pilot.
- Keep a spare TMS sandbox tenant key and LLM spend cap headroom for the demo; separate from eval keys. Never commit keys.
- If the Mumbai VM is unreachable, run the built container locally with the same steps above and use the recording as fallback.

## Known limitations
- Chat-only pilot; outbound voice deferred (optional bonus).
- Language scope fixed to `en`, `hinglish`, `hi`, `ta`.
- Chat invite delivery simulated via `INVITE_CHANNEL=mock` unless a provider is configured.
- "Agent-resolved" is a proxy for rescued shipments; actual delivered/RTO outcomes are 4-week metrics.
- TMS shipment read-back exposes `address.line1/city/pincode` but not `landmark`; address landmark relies on same-key replay confirmation.
- Skeleton is HTTP-only and has no console auth/demo tenant yet; both arrive with the final deployment.
- `<add any other verified limitations in P9>`
