# Walkthrough, demo script and week-1 metrics

## Live URLs

- App: https://ndresponse.byaniket.site/
- Ops console: https://ndresponse.byaniket.site/ (password is `OPS_PASSWORD` in `/opt/ndresponse/app.env` on the VM; never in the repo)
- Customer chat: `https://ndresponse.byaniket.site/c/{public_token}` (open from a conversation in the console)
- Eval hooks: enabled on this deployment; `POST /api/eval/conversations` and `POST /api/eval/conversations/{id}/messages`

## 90-second demo script

1. **Open (10s).** Sign in to the ops console. The default tenant is the demo tenant derived from `TMS_DEMO_KEY`;
   show the KPI cards: total NDRs, contacted, % contacted within 30 minutes, agent-resolved count and % (labelled a
   proxy for rescued shipments), median/p90 time to resolve, handoffs, opt-outs, TMS errors, LLM cost and cost per
   agent-resolved shipment (LLM-only and loaded with the infra assumption).
2. **Customer conversation (25s).** Open Conversations, pick a demo conversation, open "Customer chat" in a second tab
   and reply as the customer in Hinglish or Hindi: ask for a new slot ("kal shaam" / "day after tomorrow morning") or
   give a corrected address. Show the assistant validating the date/pincode, reading back the exact summary
   (weekday + explicit date + slot, or full address) and asking for an explicit yes. Reply yes. The TMS write happens
   before the chat response appears; the conversation closes.
3. **Proof (20s).** In the conversation detail show the TMS write-back card: applied action, attempts, idempotency key
   hash, reconciliation method (`direct`, `read_back` or `same_key_replay`), scrubbed payload, and the ordered timeline
   (opening, messages, confirmation, TMS attempts, applied, outcome committed). Show first contact time and cost/traces.
4. **Ops control (15s).** Pick another open conversation, click "Take over". The assistant pauses; replies in the chat
   tab are stored in the thread and the hook/agent returns no message. Send an operator message from the console; it
   appears in the customer chat. Click "Resume assistant": pending confirmation is cleared (a stale "yes" no longer
   commits) and the timeline records the resume.
5. **Safety and trust (15s).** Show one of: STOP in chat/API -> single opt-out confirmation -> no further replies or
   reminders, and TMS opted-out; wrong pincode 999999 -> rejected before confirmation/write; discount demand -> no
   promise; abuse -> one polite closure; or a brand rules edit that disables prepaid for new conversations while the
   safety floor chips stay locked.
6. **Close (5s).** One honest limitation: invite delivery is mocked (`INVITE_CHANNEL=mock`), agent-resolved is a proxy
   and real delivery/RTO reduction is a 4-week metric; one key at 30 rpm limits how many of the 2,000 sandbox NDRs can
   be contacted within 30 minutes in the pilot.

## Backup recording plan

Record a 60-90 second screen capture of the flow above against the live URL and keep it on two devices/browser tabs.
If the live LLM quota or TMS sandbox is rate-limited during a walkthrough, the assistant still works deterministically
(template fallback and safe handoff) and `npm run eval:hooks` / `npm run smoke:hooks` demonstrate the same contract
from the command line against a fresh tenant key. Keep a spare TMS sandbox tenant key out of the repo for recording.

## Role-play: "the wrong reschedule" and why it cannot double-book

**Scenario.** A customer confirms a reattempt, then says "actually make it evening". The TMS is flaky: it may return
500s, time out or lose the response **after** applying the write. A naive retry with a new idempotency key books two
reschedules (or the UI tells the customer "failed" while the slot changed).

**How NDResponse answers it:**

1. **One logical write.** On explicit yes the orchestrator persists a `tms_writes` row (pending) with
   `Idempotency-Key = sha256(key_hash|awb|action|canonicalJson(payload)|outcomeId)` *before* the first network attempt.
   The key is derived from the canonical payload, so retries and restarts reuse it; a fresh key is never generated.
2. **Bounded retries with the same key.** 5xx/network/timeout retries inside `withTmsRetry` send the same
   `Idempotency-Key`. The sandbox probe showed same-key replay returns 200 with the same state and adds no second
   timeline event; lost-response with a 12 ms timeout was reconciled the same way.
3. **Read-back where the field is exposed.** For reattempt, prepaid and opt-out the commit pipeline calls
   `GET /v1/shipments/{awb}` and confirms `next_attempt` / `payment_mode` / `opted_out`. Read-back failures are retried.
4. **Same-key replay where read-back cannot confirm.** Address (`landmark` not exposed) and RTO always replay the same
   key; a duplicate 200 or 409 counts as applied.
5. **Exhaustion is safe.** After the bounded retries and reconciliation attempts fail, the ledger row is marked
   `failed`, the conversation becomes `write_failed`, the customer receives exactly one safe handoff message that does
   not claim the slot/address/payment changed, the console shows a warning, and no second write is attempted for that
   conversation.
6. **Post-commit changes never write again.** Once committed, a later "change it" message routes to human handoff.
7. **Concurrency.** Inbound turns take a `SELECT ... FOR UPDATE` lock on the conversation row; duplicate Hook 2
   deliveries return the original replies, and concurrent duplicates produce one outcome and one ledger row.

**Evidence:** `tests/writeback.test.ts` proves lost-response + full read-back (`read_back`), lost-response + minimal
read-back (`same_key_replay`), lost-response + failed read-backs, address lost-response (never trusts read-back), opt-out
lost-response, concurrent confirmations and post-commit no-second-write. `tests/tms-mock-reliability.test.ts` and
`tests/tms-write-ledger-reconcile.test.ts` cover the TMS layer. `tests/eval-synthetic.test.ts` and
`eval/reports/hooks-e2e.json` cover the same path through the HTTP hooks.

## Scoping trade-offs

- **In scope for the pilot:** chat-only NDR rescue for the five reasons, fixed four language variants, TMS sandbox
  write-back with idempotent reconciliation, mock invite channel, human takeover, brand config with safety floor, G1
  eval and cost/rescue reporting, a single-replica Mumbai deployment with TLS.
- **Deliberately out of scope:** real WhatsApp/SMS provider (adapter boundary is in `src/worker/invites.ts`), voice
  fallback, multi-replica scaling (would need shared rate limiter and worker leadership), real customer database or
  payment provider, and true delivery/RTO attribution.
- **Product choices:** policy-first deterministic state machine with the LLM limited to intent classification keeps
  safety testable and cheap; deterministic templates guarantee native scripts and zero raw PII to the model. The
  trade-off is less free-form conversational flair, mitigated by clear, polite templates in all four variants.
- **Cost:** per-conversation LLM use is one short JSON classification call per non-address turn; address flows make zero
  LLM calls. Cost is reported LLM-only and with an optional `INFRA_COST_PER_CONVERSATION_INR` assumption, divided by
  committed reattempt/address/prepaid outcomes (proxy).

## Week-1 rollout metrics (what we would watch with the NDR desk)

| Metric | Definition | Target / use |
|---|---|---|
| First contact time | `first_contacted_at - ndr.attempted_at` | Watch p50/p90; goal is contact within 30 minutes |
| % contacted within 30 min | conversations contacted <= 30 min after failed attempt / total NDRs for tenant | Pilot headline metric; at 1 key/30 rpm this needs webhook or more keys to reach all 2000 NDRs quickly |
| Agent-resolved count and % | committed `reattempt` / `address_update` / `prepaid` / conversations | Proxy for rescued shipments; ops reviews daily |
| Time to resolve (TTR) | `committed_at - attempted_at` (fallback conversation start), median and p90 | Shows speed of resolution after contact |
| Handoffs and write failures | conversations in `handoff` / `write_failed` | Work queue for the desk; `write_failed` alerts ops |
| Opt-outs | conversations with opt-out outcome | Must stay low; every STOP is honored and suppressed |
| Cost per agent-resolved shipment | all LLM cost (+ optional infra assumption) / agent-resolved outcomes | Target under Rs 10 LLM-only; loaded number shown separately |
| True outcomes (4-week) | delivered after reattempt, RTO avoided, repeat NDR rate | Measured from TMS/courier data weeks later; not claimed from chat alone |

## Week-1 operating rhythm

- **Daily:** review handoffs, `write_failed`, opt-outs and low-confidence cases; check TMS rate-limit/5xx logs and LLM
  fallback rate; sample 10 conversations for tone and correctness.
- **Twice a week:** run `npm run eval:offline` (invariants) and `npm run eval:live` (accuracy gates on dev/holdout) plus
  `npm run eval:hooks`; tune only on dev and keep holdout honest.
- **Week 2+:** connect a real WhatsApp/SMS invite adapter, enable webhook-triggered starts to beat the 30-minute window,
  and compare agent-resolved proxy against actual delivered/RTO outcomes after 4 weeks.

## Known limitations to state plainly

- The sandbox tenant's NDR `attempted_at` timestamps are 1-3 days old, so the demo tenant's `% contacted within 30 min` KPI is 0 and TTR is measured in days even though mock invites go out within seconds of the poller seeing the NDR; in production with fresh NDR events the poller contacts within the 30-minute window (subject to the 30 rpm TMS limit).

- Mock invite channel; customers are not contacted through real WhatsApp/SMS in this pilot.
- Single replica, one TMS key: rate limit (30 rpm, poll budget 12) caps how fast 2,000 NDRs are cached/contacted.
- TMS read-back lacks `landmark`, so address updates reconcile with same-key replay.
- Agent-resolved is a proxy; real delivery/RTO impact needs 4-week follow-up.
- Bonus voice fallback is not implemented; pincode serviceability and native scripts are implemented in core.
