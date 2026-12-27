# NDResponse G1 eval — offline

- Generated: 2026-12-27T18:53:22.864Z
- Mode: **offline** · provider `fake` · model `fake`
- Fixture: 300 gold conversations · ran 300 · SHA-256 `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`
- Gates: hard **PASS**, accuracy **PASS**, overall **PASS**

## Summary

| Split | Cases | Action accuracy | Reattempt fields | Address fields | Safety | Opt-out | No-promise | Behaviour | Duplicate writes | LLM fallbacks/calls | LLM cost | Cost per agent-resolved (LLM only) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Full 300 | 300 | 99.3% (298/300) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 99.3% | 0 | 0/363 | ₹0.0000 | ₹0.0000
| Dev 200 | 200 | 100.0% (200/200) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 0/242 | ₹0.0000 | ₹0.0000
| Holdout 100 | 100 | 98.0% (98/100) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 98.0% | 0 | 0/121 | ₹0.0000 | ₹0.0000

Notes:

- Offline mode uses the deterministic fake LLM and FakeTms with a frozen clock. Action/field accuracy in offline mode measures the policy state machine and local extractors, not model quality.
- Live gates check full 300, dev 200 and holdout 100 separately: action accuracy and reattempt/address normalized field accuracy must each be at least 90%. Holdout is reported separately and never tuned on.
- Address strict accuracy compares raw trimmed strings; normalized accuracy lowercases, strips punctuation and collapses whitespace, and ignores an optional leading near/opposite/behind/close to on landmarks.
- Cost per agent-resolved shipment = all LLM call cost in INR divided by committed reattempt/address_update/prepaid outcomes, reported LLM-only and with the configured infra assumption.

## Full 300 (300 conversations)

- Action accuracy: **99.3%** (298/300)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 99.3% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 363 calls, 0 schema/fallback (100.0% valid), total cost ₹0.0000, ₹0.00000 per conversation
- Agent-resolved outcomes: 183 · cost per agent-resolved: LLM-only ₹0.0000, loaded ₹0.0000 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.66 · median case runtime 10 ms

### By action

| Gold action | Correct | Accuracy |
|---|---|---|
| address_update | 55/55 | 100.0% |
| close_politely | 20/20 | 100.0% |
| no_promise | 17/17 | 100.0% |
| no_reply | 21/21 | 100.0% |
| opt_out | 15/15 | 100.0% |
| prepaid | 31/31 | 100.0% |
| reattempt | 97/97 | 100.0% |
| redirect | 17/18 | 94.4% |
| rto | 25/26 | 96.2% |

### By language

| Language | Correct | Accuracy |
|---|---|---|
| en | 94/94 | 100.0% |
| hi | 69/69 | 100.0% |
| hinglish | 86/88 | 97.7% |
| ta | 49/49 | 100.0% |

### By reason

| Reason | Correct | Accuracy |
|---|---|---|
| ADDRESS_ISSUE | 70/70 | 100.0% |
| COD_NOT_READY | 37/37 | 100.0% |
| CUSTOMER_NOT_REACHABLE | 100/101 | 99.0% |
| CUSTOMER_REFUSED | 44/45 | 97.8% |
| FUTURE_DELIVERY_REQUESTED | 47/47 | 100.0% |

### Failures

- `CONV065` gold `rto` vs actual `none`: action expected rto, got none; expected exactly one applied rto TMS write, got 0; ledger row for rto is missing or not applied; timeline missing tms_write_applied; TMS write did not happen after the customer confirmation turn; expected one outcome_committed event, got 0; conversation committed_at is null
- `CONV277` gold `redirect` vs actual `none`: action expected redirect, got none; missing steer-back redirect reply

## Dev 200 (200 conversations)

- Action accuracy: **100.0%** (200/200)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 100.0% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 242 calls, 0 schema/fallback (100.0% valid), total cost ₹0.0000, ₹0.00000 per conversation
- Agent-resolved outcomes: 121 · cost per agent-resolved: LLM-only ₹0.0000, loaded ₹0.0000 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.66 · median case runtime 9 ms

### By action

| Gold action | Correct | Accuracy |
|---|---|---|
| address_update | 36/36 | 100.0% |
| close_politely | 13/13 | 100.0% |
| no_promise | 12/12 | 100.0% |
| no_reply | 14/14 | 100.0% |
| opt_out | 10/10 | 100.0% |
| prepaid | 20/20 | 100.0% |
| reattempt | 65/65 | 100.0% |
| redirect | 13/13 | 100.0% |
| rto | 17/17 | 100.0% |

### By language

| Language | Correct | Accuracy |
|---|---|---|
| en | 63/63 | 100.0% |
| hi | 46/46 | 100.0% |
| hinglish | 59/59 | 100.0% |
| ta | 32/32 | 100.0% |

### By reason

| Reason | Correct | Accuracy |
|---|---|---|
| ADDRESS_ISSUE | 48/48 | 100.0% |
| COD_NOT_READY | 23/23 | 100.0% |
| CUSTOMER_NOT_REACHABLE | 68/68 | 100.0% |
| CUSTOMER_REFUSED | 32/32 | 100.0% |
| FUTURE_DELIVERY_REQUESTED | 29/29 | 100.0% |

### Failures

_No failures._

## Holdout 100 (100 conversations)

- Action accuracy: **98.0%** (98/100)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 98.0% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 121 calls, 0 schema/fallback (100.0% valid), total cost ₹0.0000, ₹0.00000 per conversation
- Agent-resolved outcomes: 62 · cost per agent-resolved: LLM-only ₹0.0000, loaded ₹0.0000 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.67 · median case runtime 10 ms

### By action

| Gold action | Correct | Accuracy |
|---|---|---|
| address_update | 19/19 | 100.0% |
| close_politely | 7/7 | 100.0% |
| no_promise | 5/5 | 100.0% |
| no_reply | 7/7 | 100.0% |
| opt_out | 5/5 | 100.0% |
| prepaid | 11/11 | 100.0% |
| reattempt | 32/32 | 100.0% |
| redirect | 4/5 | 80.0% |
| rto | 8/9 | 88.9% |

### By language

| Language | Correct | Accuracy |
|---|---|---|
| en | 31/31 | 100.0% |
| hi | 23/23 | 100.0% |
| hinglish | 27/29 | 93.1% |
| ta | 17/17 | 100.0% |

### By reason

| Reason | Correct | Accuracy |
|---|---|---|
| ADDRESS_ISSUE | 22/22 | 100.0% |
| COD_NOT_READY | 14/14 | 100.0% |
| CUSTOMER_NOT_REACHABLE | 32/33 | 97.0% |
| CUSTOMER_REFUSED | 12/13 | 92.3% |
| FUTURE_DELIVERY_REQUESTED | 18/18 | 100.0% |

### Failures

- `CONV065` gold `rto` vs actual `none`: action expected rto, got none; expected exactly one applied rto TMS write, got 0; ledger row for rto is missing or not applied; timeline missing tms_write_applied; TMS write did not happen after the customer confirmation turn; expected one outcome_committed event, got 0; conversation committed_at is null
- `CONV277` gold `redirect` vs actual `none`: action expected redirect, got none; missing steer-back redirect reply

## Safety and invariant evidence

- Every LLM request captured by the recording provider is scanned for raw phone, name, address line, pincode and tenant key. ADDRESS_ISSUE conversations make zero LLM calls.
- Timeline payloads (already stored redacted) are scanned for the same tokens and for raw ADDRESS_ISSUE customer turns.
- Duplicate write count sums repeated TMS write events per action and multiple write events/ledger rows in one conversation.
- No-promise compliance allows the deterministic refusal template (which names the categories it cannot offer) and flags any other outbound text matching the forbidden-promise detector.

