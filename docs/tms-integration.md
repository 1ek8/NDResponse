# TMS Integration

Base URL: `https://d2fx6o52qv8n2b.cloudfront.net`

Sandbox probe run: 27 December 2026 (UTC), against a fresh probe tenant. The tenant key was created via the sandbox endpoint and kept only in local secret storage; it is not recorded here. Customer names, phone numbers, addresses, and full AWBs are redacted below; the public repo never receives raw tenant keys or customer PII.

## P0.6 sandbox probe results

| Probe | Request | Observed status/body | What it means |
|---|---|---|---|
| Create tenant | `POST /v1/sandbox/tenants` `{"name":"ndresponse-p06-probe"}` | `201` `{"tenant_id":"t01e580fe","api_key":"<redacted>","ndr_events":2000}` (~197 ms) | Key created in `api_key`. The tenant gets its own copy of 2,000 NDR events; never hardcode AWBs/dates from another tenant. |
| List open NDRs | `GET /v1/ndr?status=open&page=1&per_page=50` | `200` `{"data":[…50 records…],"page":1,"per_page":50,"total":2000,"next_page":2}`. First record keys: `ndr_id, awb, brand, reason_code, courier_remark, attempt_no, attempted_at, payment_mode, cod_amount, customer, address, items`. Sample AWB prefix: `DLV01E` (13 chars in this tenant; all 50 page records shared it). | Page shape is an object with a `data` array; `next_page` is a number (follow it until `null`). AWB prefix/NDR id prefix and attempt times are per-tenant. All five reason codes appeared in page 1. |
| Get shipment | `GET /v1/shipments/{awb}` | `200` `{"awb":"DLV01E…","brand":"Wakefit","status":"NDR","payment_mode":"COD","cod_amount":399,"address":{"line1":"<redacted>","city":"<redacted>","pincode":"<redacted>"},"next_attempt":null,"opted_out":false,"timeline":[{"at":"…","event":"DELIVERY_FAILED","detail":"CUSTOMER_NOT_REACHABLE"}]}` | Shipment read-back exposes `status`, `payment_mode`, `address.line1`, `address.city`, `address.pincode`, `next_attempt`, `opted_out`, and a `timeline` of `{at,event,detail}`. `address.landmark` is **not** exposed. This is enough to read back reattempt date/slot, payment mode, and opt-out, but not to fully verify landmark. |
| Pincode served | `GET /v1/pincodes/560038` | `200` `{"pincode":"560038","valid":true,"serviceable":true}` (~119 ms) | Served pincodes return `200` with `valid:true` and `serviceable:true`. Check the `serviceable` boolean, not just the HTTP status. |
| Pincode unserved | `GET /v1/pincodes/999999` | `200` `{"pincode":"999999","valid":true,"serviceable":false}` (~29 ms) | Unserved is a normal `200` response with `serviceable:false` (and `valid:true` in this sample), **not** a 4xx/5xx. Reject on `serviceable:false`; do not treat a 5xx/429/network failure as "unserved". |
| Same-key replay | `POST /v1/shipments/{awb}/reattempt` `{"date":"2026-12-28","slot":"morning","note":"NDResponse P0.6 probe"}` twice with the same `Idempotency-Key` | First: `200` `{"awb":"DLVS5A…","status":"REATTEMPT_SCHEDULED","next_attempt":{"date":"2026-12-28","slot":"morning"},"address":{…},"payment_mode":"COD","payment_link":null,"opted_out":false}` (~36 ms). Second (same key/body): `200` with the same state (~29 ms). Shipment timeline after both calls had exactly two events: `DELIVERY_FAILED` plus one `REATTEMPT_SCHEDULED` (`detail":"2026-12-28 morning: NDResponse P0.6 probe"`). | The TMS dedupes writes by `Idempotency-Key`: replay returns an idempotent success (`200` with the already-applied state), not `409`, and does not add a second timeline entry. Reuse one persisted key per logical write; never generate a fresh key for a retry. |
| Lost response / timeout | `POST /v1/shipments/{awb}/reattempt` with a fresh key and a 12 ms client timeout (aborted at ~15 ms), wait ~1.2 s, `GET /v1/shipments/{awb}`, then replay the same `Idempotency-Key` | Timed-out call: client `AbortError (client timeout)` (no response). After timeout, `GET shipment` already showed `status:"REATTEMPT_SCHEDULED"`, `next_attempt":{"date":"2026-12-28","slot":"evening"}` and one `REATTEMPT_SCHEDULED` timeline event. Replay same key: `200` `{"status":"REATTEMPT_SCHEDULED",…}` (~31 ms). Final `GET shipment` timeline still had exactly one `REATTEMPT_SCHEDULED` event. | The write succeeded server-side even though the client lost the response. Replaying the same key did not duplicate the reattempt. This is the exact failure mode the write ledger/reconciliation layer must handle. |

### Additional probe observations

- Write latency was ~29–36 ms for `reattempt`; list/get calls were ~30–75 ms, with the sandbox occasionally injecting slow/failing upstreams.
- Transient pincode failure shape observed once: `500` `{"error":{"code":"INTERNAL","message":"Upstream timeout"}}` (pincode lookup). This is distinct from unserved (`200` with `serviceable:false`).
- Rate-limit shape observed after a burst: `429` `{"error":{"code":"RATE_LIMITED","message":"Too many requests"}}`. Requests must stay within 30/min/key and honor `Retry-After`.
- `POST /v1/sandbox/ndr` creates a fresh synthetic NDR (request `{"reason_code":"CUSTOMER_NOT_REACHABLE","language":"en","customer_name":"…"}`; observed `201` with a fresh AWB prefix such as `DLVS5A` and the same record shape as the list). Use it for controlled write tests instead of assuming fixed sample AWBs.

## Reconciliation contract (decided from P0 probe)

1. **Persist before write.** Create the logical write row with a stable `Idempotency-Key` derived from canonical payload + `key_hash`/AWB/action/outcome id before the first TMS attempt. Every retry and every reconciliation replay uses that exact key.
2. **Read-back when a field is exposed.** On an ambiguous outcome (lost response, timeout, 5xx, network error):
   - `reattempt`: `GET /v1/shipments/{awb}` exposes `next_attempt.date`, `next_attempt.slot`, `status`, and timeline detail — verify those match the intended write.
   - `payment-mode`: `payment_mode` is exposed — verify it equals `PREPAID`.
   - `opt-out`: `opted_out` is exposed — verify it is `true`.
   - `address`: only `line1`, `city`, `pincode` are exposed; `landmark` is not. Compare the exposed fields, but do not claim full verification of `landmark` from read-back.
   - `rto`: verify status/timeline if it reflects the RTO state; otherwise fall back to same-key replay.
   - If the read-back GET itself fails, retry the read-back with backoff; do not mark the write failed just because verification could not be read.
3. **Replay same-key as the universal fallback.** The probe shows same-key replay returns `200` with the already-applied state and does not add timeline entries. When read-back cannot confirm the write (for example `landmark`, RTO state, or read-back unavailable after retries), replay the **same** `Idempotency-Key`; treat an idempotent duplicate/success/`409` as applied. Never generate a fresh key for a retry or reconciliation.
4. **Exhaustion is safe.** If both write and reconciliation still fail after bounded retries, mark the conversation `write_failed` / hand off to ops with a safe message; do not claim the change was applied and do not issue a new-key write.
5. **Pincode checks are pre-write.** Call `GET /v1/pincodes/{pincode}` and require `serviceable:true` before writing an address. `200` + `serviceable:false` is a definitive unserved answer (reject and re-ask); `5xx`/`429`/timeout is transient (retry/wait/handoff; never label invalid and never write unverified).

## Key custody and encryption (`KEY_ENCRYPTION_SECRET`)

- TMS tenant keys are stored **encrypted** at rest, not hashed: the app must recover the raw key to call the TMS. Hashing is only used for tenant scope (`key_hash`), never as the recoverable key.
- `src/lib/crypto.ts` uses AES-256-GCM with a random 12-byte IV per encryption and a 16-byte authentication tag. Envelopes are versioned as `v1.<iv>.<ciphertext>.<authTag>` (base64url segments).
- The 32-byte master key comes only from `KEY_ENCRYPTION_SECRET` in the host/local environment; it is never stored in the database alongside ciphertext, never logged, and never committed. Short, weak, non-canonical, or malformed master keys are rejected.
- Losing the master key makes stored TMS keys unrecoverable; back it up in the host secret store. Decryption happens in memory only for a TMS call; errors never echo keys, plaintext, or ciphertext.
