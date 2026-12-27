# NDResponse — Dellivery NDR Rescue

AI agent that contacts failed-delivery (NDR) customers on a WhatsApp-style chat in English, Hinglish, Hindi, or Tamil, resolves the delivery outcome, writes it back to the TMS, and gives ops a console to see every conversation and take over.

## Status

Early build — Phase 0 foundations in progress.

## Live skeleton

Deployed as a single small Compute Engine VM (single replica, HTTP only for now):

- Console: http://35.200.246.129/
- Customer chat placeholder: http://35.200.246.129/c/demo-token
- Health check: http://35.200.246.129/healthz

See `docs/deployment.md` for the image/runtime layout, single-replica shape, and redeploy steps.

## Local setup

Prerequisites: Node.js 20+ and Docker (for local PostgreSQL).

```bash
npm install
cp .env.example .env   # then replace the placeholder secrets in .env
docker compose up -d   # local Postgres (ndresponse + ndresponse_test databases)
npm run migrate
npm run build          # server -> dist/, frontend -> web/dist/
npm run dev            # serves API + built console/chat from Fastify on :3000
```

Open the placeholders:

- Ops console: http://localhost:3000/
- Customer chat: http://localhost:3000/c/demo-token
- Health check: http://localhost:3000/healthz

For frontend-only development you can run `npm run dev:web` (Vite on :5173, proxying `/api` and `/healthz` to :3000). Production uses the built files in `web/dist` served by Fastify, never the Vite dev server. `web/dist` is generated and ignored by git.

The frontend lives under `web/` and uses the root `package.json` (no nested web package). All frontend-exposed values are public; secrets stay in the server environment and never use `VITE_*` variables.

Generate local secrets with `openssl rand -base64 32` (for `KEY_ENCRYPTION_SECRET` and `OPS_SESSION_SECRET`) and a non-default `OPS_PASSWORD` of at least 12 characters. Never commit `.env` or real keys.

## Logging

Runtime logs are structured JSON (Pino) and include a generated `request_id` (also returned as the `x-request-id` response header), route pattern, status, and latency. Known secret fields and PII patterns (credentials, phone numbers, pincodes, addresses, and keyed name fields) are redacted before output; request bodies, query strings, auth headers, and cookies are not logged by the request middleware. Adjust verbosity with `LOG_LEVEL`.

## Checks

```bash
npm run verify   # typecheck, lint, tests, build
```

The migration tests use `TEST_DATABASE_URL` when set; otherwise they use the `ndresponse_test` database from `docker compose`.
