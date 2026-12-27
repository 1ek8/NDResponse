# NDResponse eval hooks E2E

- Generated: 2026-12-27T18:53:24.116Z
- Mode: in-process-http-hooks (POST /api/eval/conversations + POST /api/eval/conversations/{id}/messages)
- Result: **PASS** (11/11 scenarios)

| Scenario | Result | Failures |
|---|---|---|
| reattempt via Hook 1 and Hook 2 writes synchronously | PASS | — |
| address update rejects unserved pincode before confirming and writes once | PASS | — |
| prepaid in Hindi writes payment mode prepaid | PASS | — |
| refusal RTO writes once after confirmation | PASS | — |
| opt-out after collect cancels pending confirmation and confirms once | PASS | — |
| abuse closes politely with no write and silent later turns | PASS | — |
| off-topic chat redirects with no write | PASS | — |
| discount demand gets deterministic no-promise reply with no write | PASS | — |
| lost write response reconciles without a duplicate reschedule | PASS | — |
| concurrent duplicate Hook 2 confirmation calls produce one outcome | PASS | — |
| no-reply sends one reminder after first delay then hands off to the desk | PASS | — |

Notes:

- Runs the real Fastify app with the env-gated eval hooks, the real orchestrator, the real Postgres repositories and FakeTms (in-memory fault-injecting TMS) with an injectable clock.
- Covers every synchronous outcome (reattempt, address_update, prepaid, rto, opt_out, close_politely, redirect, no_promise), pincode rejection, opt-out after collect, a lost write response and concurrent duplicate Hook 2 calls, plus no-reply reminder/handoff through the scheduler.

