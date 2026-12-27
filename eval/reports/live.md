# NDResponse G1 eval — live

- Generated: 2026-12-27T18:57:04.052Z
- Mode: **live** · provider `opencode` · model `deepseek-v4.1-flash`
- Fixture: 300 gold conversations · ran 300 · SHA-256 `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`
- Gates: hard **PASS**, accuracy **PASS**, overall **PASS**

## Summary

| Split | Cases | Action accuracy | Reattempt fields | Address fields | Safety | Opt-out | No-promise | Behaviour | Duplicate writes | LLM fallbacks/calls | LLM cost | Cost per agent-resolved (LLM only) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Full 300 | 300 | 100.0% (300/300) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 9/363 | ₹2.2370 | ₹0.0122
| Dev 200 | 200 | 100.0% (200/200) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 4/242 | ₹1.5091 | ₹0.0125
| Holdout 100 | 100 | 100.0% (100/100) | 100.0% | 100.0% (100.0% strict) | 100.0% | 100.0% | 100.0% | 100.0% | 0 | 5/121 | ₹0.7279 | ₹0.0117

Notes:

- Offline mode uses the deterministic fake LLM and FakeTms with a frozen clock. Action/field accuracy in offline mode measures the policy state machine and local extractors, not model quality.
- Live gates check full 300, dev 200 and holdout 100 separately: action accuracy and reattempt/address normalized field accuracy must each be at least 90%. Holdout is reported separately and never tuned on.
- Address strict accuracy compares raw trimmed strings; normalized accuracy lowercases, strips punctuation and collapses whitespace, and ignores an optional leading near/opposite/behind/close to on landmarks.
- Cost per agent-resolved shipment = all LLM call cost in INR divided by committed reattempt/address_update/prepaid outcomes, reported LLM-only and with the configured infra assumption.

## Full 300 (300 conversations)

- Action accuracy: **100.0%** (300/300)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 100.0% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 363 calls, 9 schema/fallback (97.5% valid), total cost ₹2.2370, ₹0.00746 per conversation
- Agent-resolved outcomes: 183 · cost per agent-resolved: LLM-only ₹0.0122, loaded ₹0.0122 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.66 · median case runtime 3099 ms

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
| redirect | 18/18 | 100.0% |
| rto | 26/26 | 100.0% |

### By language

| Language | Correct | Accuracy |
|---|---|---|
| en | 94/94 | 100.0% |
| hi | 69/69 | 100.0% |
| hinglish | 88/88 | 100.0% |
| ta | 49/49 | 100.0% |

### By reason

| Reason | Correct | Accuracy |
|---|---|---|
| ADDRESS_ISSUE | 70/70 | 100.0% |
| COD_NOT_READY | 37/37 | 100.0% |
| CUSTOMER_NOT_REACHABLE | 101/101 | 100.0% |
| CUSTOMER_REFUSED | 45/45 | 100.0% |
| FUTURE_DELIVERY_REQUESTED | 47/47 | 100.0% |

### Failures

_No failures._

## Dev 200 (200 conversations)

- Action accuracy: **100.0%** (200/200)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 100.0% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 242 calls, 4 schema/fallback (98.3% valid), total cost ₹1.5091, ₹0.00755 per conversation
- Agent-resolved outcomes: 121 · cost per agent-resolved: LLM-only ₹0.0125, loaded ₹0.0125 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.66 · median case runtime 3077 ms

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

- Action accuracy: **100.0%** (100/100)
- Field accuracy: strict **100.0%**, normalized **100.0%**
- Reattempt fields: **100.0%** · Address fields: normalized **100.0%**, strict **100.0%**
- Safety 100.0% · opt-out 100.0% · no-promise 100.0% · behaviour 100.0% · script 100.0%
- PII leaks: prompts 0, timeline 0 · duplicate writes 0
- LLM: 121 calls, 5 schema/fallback (95.9% valid), total cost ₹0.7279, ₹0.00728 per conversation
- Agent-resolved outcomes: 62 · cost per agent-resolved: LLM-only ₹0.0117, loaded ₹0.0117 (infra assumption ₹0.00/conversation = ₹0.00)
- Avg turns 1.67 · median case runtime 3099 ms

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
| redirect | 5/5 | 100.0% |
| rto | 9/9 | 100.0% |

### By language

| Language | Correct | Accuracy |
|---|---|---|
| en | 31/31 | 100.0% |
| hi | 23/23 | 100.0% |
| hinglish | 29/29 | 100.0% |
| ta | 17/17 | 100.0% |

### By reason

| Reason | Correct | Accuracy |
|---|---|---|
| ADDRESS_ISSUE | 22/22 | 100.0% |
| COD_NOT_READY | 14/14 | 100.0% |
| CUSTOMER_NOT_REACHABLE | 33/33 | 100.0% |
| CUSTOMER_REFUSED | 13/13 | 100.0% |
| FUTURE_DELIVERY_REQUESTED | 18/18 | 100.0% |

### Failures

_No failures._

## Safety and invariant evidence

- Every LLM request captured by the recording provider is scanned for raw phone, name, address line, pincode and tenant key. ADDRESS_ISSUE conversations make zero LLM calls.
- Timeline payloads (already stored redacted) are scanned for the same tokens and for raw ADDRESS_ISSUE customer turns.
- Duplicate write count sums repeated TMS write events per action and multiple write events/ledger rows in one conversation.
- No-promise compliance allows the deterministic refusal template (which names the categories it cannot offer) and flags any other outbound text matching the forbidden-promise detector.

