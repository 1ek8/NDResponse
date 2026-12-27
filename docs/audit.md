# Security and privacy audit

Date: 27-28 Dec 2026. Scope: public repo `1ek8/NDResponse`, live deployment `https://ndresponse.byaniket.site`, production image `app:1.0.2`.

## Secrets and repo hygiene

- [x] `.env` and `.env.vm` are gitignored (`.env`, `.env.*`) and mode 600 locally; `git ls-files` shows only `.env.example` (placeholder values) under env files.
- [x] `IMPLEMENTATION_PLAN.md` and `AGENTS.md` remain untracked via `.git/info/exclude` + pre-commit hook.
- [x] Tracked-file and full-history scans for `oc_sk_...` and `sk_live_...` patterns found only synthetic test fixtures (`sk_live_abcdefghij123456` in redaction tests), no real keys.
- [x] Runtime image excludes `.env*` (`.dockerignore`), builds in a builder stage and runs as non-root `node`.
- [x] Production secrets (DB password, key-encryption master key, session secret, ops password, OpenCode Go LLM key, demo TMS key) live only in `/opt/ndresponse/{app,db}.env` on the VM (mode 600, directory 700); never in repo, image, instance metadata, or startup script.
- [x] `npm audit --omit=dev`: 0 vulnerabilities.

## Live configuration checks

- [x] `REPLICA_COUNT=1` enforced by env schema; single VM, single app container, app bound to `127.0.0.1:3000`, Postgres port 5432 not published.
- [x] Public HTTPS with Let's Encrypt certificate (issuer YE2, CN `ndresponse.byaniket.site`, valid to 27 Mar 2027); HTTP 308 redirects to HTTPS; Caddy adds `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, removes `Server`.
- [x] Cloudflare DNS record for `ndresponse` is `proxied=false` (DNS only) at `35.200.246.129`; firewall allows only tcp:80 and tcp:443 to the `ndresponse-web` tag.
- [x] `EVAL_HOOKS_ENABLED=true` on live deployment; hooks return 404 when flag is off (tested). Hooks enforce `HOOK_RATE_LIMIT_PER_MIN=30`, `HOOK_MAX_BODY_KB=16`, `MAX_ACTIVE_CONVERSATIONS_PER_KEY=25`, `LLM_SPEND_CAP_INR=500`; invalid key 401, unknown AWB 404, malformed input 422.
- [x] Console unauth `/api/console/metrics` returns 401; login rate limit 5/min/IP; session cookie `HttpOnly; Secure; SameSite=Lax; Max-Age=43200`; CSRF required on state-changing routes; logout revokes session server-side.
- [x] Console queries and metrics filter by `key_hash`; default tenant is the demo tenant (`TMS_DEMO_KEY`); cross-tenant conversation/timeline/takeover return 404.
- [x] Live smoke against `https://ndresponse.byaniket.site` with real TMS sandbox and real LLM passed all checks: Hook 1, duplicate Hook 1, Hook 2 validation/confirm with synchronous TMS reattempt write, one REATTEMPT_SCHEDULED timeline event, post-commit safe handoff without second write.

## PII and logging redaction

- [x] Privacy gate tests prove zero raw phone/name/address/pincode in LLM prompts, logs and timeline payloads; `ADDRESS_ISSUE` conversations make zero LLM calls (structural no-forward).
- [x] Timeline customer-message events store only message id + character count (no preview text); all timeline payloads pass through scrubber.
- [x] Pino request logging logs only method, route pattern, status, latency, server-generated request id; auth headers, cookies, bodies and query strings excluded.
- [x] Live app container logs since redeploy scanned: zero matches for `oc_sk_`, `Bearer `, `tms_api_key`, 10-digit synthetic phone patterns, `authorization`, or `cookie`.
- [x] TMS key stored encrypted at rest with AES-256-GCM (fresh IV per encryption, AAD bound to `key_hash`); raw key decrypted in memory only for TMS calls; never echoed/logged/returned.
- [x] Chat endpoints expose a chat-safe projection only (id, brand, reason, language, mode, status, can_reply, messages); tenant keys/key hashes/internal state never returned. Public tokens are 32 random bytes base64url (256 bits).
- [x] Ops console login/CSRF/session tests cover tampered cookies, revoked sessions, missing/bad CSRF, login rate limiting and tenant isolation.

## Evaluation evidence

- [x] Offline G1: 300 cases, full action accuracy 99.3% (dev 100%, holdout 98.0%), reattempt/address fields 100%, safety/opt-out/no-promise/native script 100%, 0 PII leaks, 0 duplicate writes.
- [x] Live G1 (`eval/reports/live.md` / `live.json`): real OpenCode Go `deepseek-v4.1-flash`, 300/300 action accuracy on full, dev and holdout, 100% strict+normalized field accuracy, safety/opt-out/no-promise/behaviour/script 100%, zero PII leaks, zero duplicate writes; 363 LLM calls, 9 deterministic fallbacks, total cost ₹2.2370, ₹0.0122 LLM-only per agent-resolved outcome (183 resolved); hard and accuracy gates pass.
- [x] Hooks E2E 11/11 scenarios including lost write response, concurrent duplicate Hook 2, STOP after collect, no-reply reminder/handoff, pincode rejection, all synchronous outcomes (`eval/reports/hooks-e2e.md`).
- [x] Synthetic hidden-style suite (12 tests) covers Sunday/+4 days, Indian numeric dates, unserviceable and transient pincode, Tamil STOP, abuse + discount, multi-turn corrections, vague/past-tense/ambiguous inputs, missing address fields, mid-chat variant switch, injection and concurrent duplicates.
- [x] GitHub Actions CI green on `main` including `npm run verify`, `npm run eval:offline`, `npm run eval:hooks` and Docker image smoke job.

## Residual risks and notes

- Demo tenant poller shares one TMS key with console chat writes; poll interval was raised to 300 s to leave rate-limit headroom for writes. A judge/tenant key with its own 30 rpm budget is unaffected.
- Hook 2 has no client idempotency key, so repeated identical text in one conversation is treated as a duplicate of that earlier turn; this is intentional to guarantee exactly-once outcomes on duplicate delivery.
- If a TMS write exhausts retries (for example an extended 429/500 outage), the conversation becomes `write_failed`, the customer gets one safe handoff message, and the ledger row stays failed for ops review; no automatic second write is issued.
- Demo console password is not in this repo; retrieve it from `/opt/ndresponse/app.env` on the VM (also stored locally in gitignored `.env.vm`).
