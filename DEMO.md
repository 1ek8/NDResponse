# DEMO.md — Dellivery NDR Rescue (90-second demo + fallback)

## One-sentence identity

**Dellivery NDR Rescue** is an AI agent that reaches NDR customers on chat in their language, fixes the delivery (new slot, corrected address, prepaid, or RTO), and writes the outcome back to the TMS so the ops desk can see everything and take over.

## Live demo

- **URL:** https://ndresponse.byaniket.site/ (HTTPS via Caddy + Let's Encrypt, unproxied Cloudflare DNS to the Mumbai VM)
- **Ops console:** https://ndresponse.byaniket.site/ — password is `OPS_PASSWORD` in `/opt/ndresponse/app.env` on the VM; never commit it. Default tenant is the demo tenant derived from `TMS_DEMO_KEY` (a fresh sandbox tenant); use the tenant dropdown to switch to a judge/eval tenant.
- **Customer chat:** open a conversation in the console and click "Customer chat" (route `/c/{public_token}`).
- **Eval hooks:** enabled on this deployment (`EVAL_HOOKS_ENABLED=true`):
  - `POST /api/eval/conversations` with `{"awb":"...","tms_api_key":"..."}` -> `{"conversation_id":"...","messages":[{"text":"..."}]}`
  - `POST /api/eval/conversations/{id}/messages` with `{"text":"..."}` -> `{"messages":[{"text":"..."}]}`
  - Both are synchronous through TMS write-back and reconciliation; duplicate Hook 1 returns the existing conversation and original opening (or `[]` if opted out); human mode returns `[]`.
- **Health:** `GET https://ndresponse.byaniket.site/healthz` -> `{"status":"ok"}`.

## Local setup

```bash
npm ci
cp .env.example .env   # fill secrets and (optionally) LLM_PROVIDER=opencode + LLM_API_KEY
docker compose up -d   # local Postgres (ndresponse + ndresponse_test)
npm run migrate
npm run build
npm run start          # Fastify API + built console/chat on :3000
npm run verify         # typecheck + lint + tests + build
npm run eval:offline   # deterministic G1 gates
npm run eval:hooks     # HTTP hook E2E scenarios
npm run eval:live      # real LLM eval (needs LLM_PROVIDER=opencode and LLM_API_KEY)
npm run smoke:hooks -- https://ndresponse.byaniket.site
```

## 90-second flow

1. **Open (10s):** sign in to the ops console on the demo tenant. KPI cards show total NDRs, contacted within 30 min, agent-resolved count/%, median/p90 TTR, handoffs, opt-outs, TMS errors and cost per agent-resolved shipment (LLM-only + loaded infra assumption).
2. **Happy path (25s):** open a demo conversation, open "Customer chat" in another tab and reply as the customer in Hinglish/Hindi/Tamil: ask for a new slot or send a corrected address. The assistant validates the date/pincode, shows the exact summary (weekday + date + slot, or full address) and waits for an explicit yes.
3. **Proof (20s):** after the customer says yes, show the TMS write-back card (action, status, attempts, idempotency key, reconciliation method, payload) and the ordered timeline. The chat response only appears after the TMS write/reconciliation finished.
4. **Ops control (15s):** on another conversation click "Take over", send an operator message from the console and watch it appear in customer chat; the assistant stays silent for customer turns. Click "Resume assistant": pending confirmation is cleared and a fresh yes is required.
5. **Safety + trust (15s):** show STOP -> single opt-out confirmation -> silent afterwards and TMS opted-out; or bad pincode 999999 rejected before confirmation; or a discount demand answered with the no-promise template. Show Brand rules: toggling prepaid/languages affects new conversations while safety floor chips stay locked.
6. **Close (5s):** state one honest limitation: invites are mocked (`INVITE_CHANNEL=mock`), agent-resolved is a proxy for rescued shipments, and real delivery/RTO impact is measured over 4 weeks.

## Backup plan

- Record a 60-90 second clean run on two devices (live URL). Keep spare bandwidth for LLM/TMS rate limits: deterministic templates and safe handoff work even if the LLM is unavailable or the spend cap is reached.
- If the VM is unreachable, run the built container locally (`npm run build && npm run start`) and use the recording.
- Keep TMS sandbox keys for the demo tenant separate from judge/eval keys; never commit keys.

## Known limitations

- Chat-only pilot; optional voice fallback (P10) is not implemented.
- Fixed language variants: `en`, `hinglish`, `hi`, `ta` (no extra languages or transliteration layer).
- Invite delivery is simulated via `INVITE_CHANNEL=mock`; the real provider plugs into `src/worker/invites.ts`.
- TMS read-back exposes `address.line1/city/pincode` but not `landmark`, so address updates reconcile via same-key replay.
- One TMS key at 30 rpm (poll budget 12) plus `MAX_ACTIVE_CONVERSATIONS_PER_KEY=25` limits how fast the 2,000 sandbox NDRs are contacted; the 30-minute contact KPI shows the honest pilot number.
- "Agent-resolved" (committed reattempt/address_update/prepaid) is a proxy; delivered/RTO-avoided outcomes need 4-week tracking.
