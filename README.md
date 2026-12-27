# NDResponse — Dellivery NDR Rescue

AI agent that contacts failed-delivery (NDR) customers on a WhatsApp-style chat in English, Hinglish, Hindi, or Tamil, resolves the delivery outcome, writes it back to the TMS, and gives ops a console to see every conversation and take over.

## Status

Early build — Phase 0 foundations in progress.

## Local setup

Prerequisites: Node.js 20+ and Docker (for local PostgreSQL).

```bash
npm install
cp .env.example .env   # then replace the placeholder secrets in .env
docker compose up -d   # local Postgres (ndresponse + ndresponse_test databases)
npm run migrate
npm run dev
```

Check the server:

```bash
curl http://localhost:3000/healthz
# {"status":"ok"}
```

Generate local secrets with `openssl rand -base64 32` (for `KEY_ENCRYPTION_SECRET` and `OPS_SESSION_SECRET`) and a non-default `OPS_PASSWORD` of at least 12 characters. Never commit `.env` or real keys.

## Checks

```bash
npm run verify   # typecheck, lint, tests, build
```

The migration tests use `TEST_DATABASE_URL` when set; otherwise they use the `ndresponse_test` database from `docker compose`.
