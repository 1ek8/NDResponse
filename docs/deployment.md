# Deployment

## Live deployment

- **Public URL:** https://ndresponse.byaniket.site (Let's Encrypt TLS via Caddy; HTTP redirects to HTTPS)
- **Health check:** https://ndresponse.byaniket.site/healthz -> `{"status":"ok"}`
- **Console:** https://ndresponse.byaniket.site/
- **Customer chat:** https://ndresponse.byaniket.site/c/{public_token}
- **Eval hooks:** `POST /api/eval/conversations` and `POST /api/eval/conversations/{id}/messages` (enabled on this deployment with `EVAL_HOOKS_ENABLED=true`)

`ndresponse.byaniket.site` is an unproxied Cloudflare DNS `A` record pointing at the VM's static IP `35.200.246.129` (TTL 300, DNS only) so Let's Encrypt HTTP-01 validation and direct HTTPS reach Caddy. Cloudflare continues to host the rest of `byaniket.site`.

## Shape

One small Compute Engine VM runs three containers/processes on one host:

- `ndresponse-app` (Docker) — production image from this repo; Fastify API + static `web/dist` + in-process worker; listens on container port 3000, published only to `127.0.0.1:3000`. `REPLICA_COUNT=1`.
- `ndresponse-postgres` (Docker, `postgres:16-alpine`) — persistent Docker volume `ndresponse-pgdata`, Docker network `ndresponse-net`, alias `postgres`. Port 5432 is not published on the host.
- `caddy` (systemd service) — terminates public TLS on ports 80/443 and reverse-proxies to `127.0.0.1:3000` with security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`).

There is no load balancer, GKE, Cloud SQL or autoscaling. GCP firewall rules `ndresponse-allow-http` (`tcp:80`) and `ndresponse-allow-https` (`tcp:443`) target only the `ndresponse-web` tag.

- GCP project: `promptcraft-gke-1ek8`
- Zone / region: `asia-south1-a` / `asia-south1` (Mumbai, India)
- Instance: `ndresponse-skeleton` (`e2-micro`, Debian 12, service account `ndresponse-vm@promptcraft-gke-1ek8.iam.gserviceaccount.com` with Artifact Registry reader + logging writer)
- Artifact Registry repository: `ndresponse` (Docker, `asia-south1`)
- Current image: `asia-south1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:1.0.1`
- Startup script: `scripts/deploy/vm-startup.sh` (stores the Caddyfile, generates first-boot secrets, pulls image, runs migrations, starts Postgres/app, restarts Caddy, health-checks on localhost:3000)

## Runtime image

The multi-stage `Dockerfile` builds server + frontend in a builder stage (`npm ci`, `npm run build`) and copies into the runtime stage:

- `dist/` (compiled server and migration runner)
- `web/dist/` (built React console/chat)
- `src/db/migrations/` (SQL migrations for `node dist/db/migrate.js`)
- production dependencies only (`npm ci --omit=dev`)

It runs as non-root `node` on port 3000 and reads config from environment. `.env` files are never copied into the image (`.dockerignore`); runtime config comes from `/opt/ndresponse/app.env` on the VM (mode 600, directory 700).

## Production environment on the VM

`/opt/ndresponse/app.env` is the single source of runtime secrets/config (never stored in repo, image, metadata or logs). Key values on the live deployment:

| Variable | Live value / note |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `DATABASE_URL` | `postgres://ndresponse:<generated>@postgres:5432/ndresponse` |
| `TMS_BASE_URL` | `https://d2fx6o52qv8n2b.cloudfront.net` |
| `APP_BASE_URL` | `https://ndresponse.byaniket.site` |
| `REPLICA_COUNT` | `1` |
| `KEY_ENCRYPTION_SECRET` | generated 32-byte base64 on VM |
| `OPS_SESSION_SECRET`, `OPS_PASSWORD` | generated on VM; console login password is in `/opt/ndresponse/app.env` only |
| `LLM_PROVIDER`, `LLM_MODEL` | `opencode`, `deepseek-v4.1-flash` (OpenCode Go endpoint `https://opencode.ai/inference/go/openai/v1` by default) |
| `LLM_API_KEY` | injected by operator into `app.env` (never in repo/image/metadata) |
| `TMS_DEMO_KEY` | fresh sandbox tenant key created for the demo tenant, injected into `app.env` only |
| `EVAL_HOOKS_ENABLED` | `true` on this deployment |
| `HOOK_RATE_LIMIT_PER_MIN`, `HOOK_MAX_BODY_KB`, `MAX_ACTIVE_CONVERSATIONS_PER_KEY` | `30`, `16`, `25` |
| `WORKER_ENABLED`, `AUTO_START_NDRS`, `INVITE_CHANNEL` | `true`, `true`, `mock` |
| `POLL_INTERVAL_SECONDS`, `POLL_BUDGET_RPM` | `300` (live VM, to leave TMS headroom for writes), `12` |
| `REMINDER_DELAY_SECONDS`, `NO_REPLY_HANDOFF_SECONDS` | `900`, `1800` |
| `LLM_SPEND_CAP_INR`, `INFRA_COST_PER_CONVERSATION_INR` | `500`, `0` |

To update secrets: `sudoedit /opt/ndresponse/app.env` on the VM (or pipe values through a host-side script), then `sudo docker restart ndresponse-app`. Never commit values or put them in instance metadata/startup scripts. First boot of a fresh VM generates random app secrets but leaves `LLM_API_KEY`/`TMS_DEMO_KEY` empty and `LLM_PROVIDER=fake` so the operator must inject them, then restart.

## DNS and TLS

1. Cloudflare zone `byaniket.site` (zone id `410c37cda78999249b84f8b7739b3104`) has `A ndresponse -> 35.200.246.129`, TTL 300, `proxied=false`.
2. Caddy is installed by `vm-startup.sh`, writes `/etc/caddy/Caddyfile` for `ndresponse.byaniket.site` and obtains/renews a Let's Encrypt certificate through HTTP-01 on port 80. Ports 80 and 443 are open to the `ndresponse-web` tag.
3. Direct IP access on port 80 is now Caddy (not the app); the canonical URL is https://ndresponse.byaniket.site. App port 3000 is bound to localhost and not reachable externally.

## Deploy / redeploy

```bash
# 1. Build and push the image (Mumbai Artifact Registry)
gcloud auth configure-docker asia-south1-docker.pkg.dev --quiet
docker build --platform linux/amd64 \
  -t asia-south1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:<tag> .
docker push asia-south1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:<tag>

# 2. Point instance metadata at the new image and startup script
gcloud compute instances add-metadata ndresponse-skeleton \
  --zone=asia-south1-a --project=promptcraft-gke-1ek8 \
  --metadata app-image=asia-south1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:<tag> \
  --metadata-from-file startup-script=scripts/deploy/vm-startup.sh

# 3. Run the idempotent startup script on the VM (pulls image, runs migrations, restarts app + Caddy)
gcloud compute ssh ndresponse-skeleton --zone=asia-south1-a --project=promptcraft-gke-1ek8 \
  --command='sudo bash -c "$(curl -fsS -H Metadata-Flavor:Google http://metadata.google.internal/computeMetadata/v1/instance/attributes/startup-script)"'
```

Migrations are idempotent and checksum-verified (`0001_baseline` through `0005_worker`); existing env files and the Postgres volume are preserved on redeploy.

## Verification commands

```bash
curl https://ndresponse.byaniket.site/healthz
npm run eval:offline
npm run eval:hooks
npm run smoke:hooks -- https://ndresponse.byaniket.site   # uses TMS_PROBE_KEY from local .env or creates a fresh sandbox tenant
npm run eval:live                                         # requires LLM_PROVIDER=opencode and LLM_API_KEY in local env/.env
```

If the VM is ever rebuilt, re-run the GCP setup: Artifact Registry repo `ndresponse` in `asia-south1`, service account with reader/logging writer roles, firewall rules `ndresponse-allow-http` (`tcp:80`) and `ndresponse-allow-https` (`tcp:443`) targeting tag `ndresponse-web`, and instance creation with `--tags=ndresponse-web --metadata app-image=<image> --metadata-from-file startup-script=scripts/deploy/vm-startup.sh`.
