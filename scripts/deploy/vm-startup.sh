#!/usr/bin/env bash
# Startup script for the single-replica NDResponse VM.
# Secrets are generated on the instance (or injected into /opt/ndresponse/app.env by an operator)
# and stored only in /opt/ndresponse (mode 600). Public TLS is terminated by Caddy.
set -euo pipefail

log() {
  echo "[ndresponse-startup] $*"
}

export DEBIAN_FRONTEND=noninteractive

log "Installing Docker and Caddy"
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl docker.io openssl caddy
systemctl enable --now docker

APP_DOMAIN="${APP_DOMAIN:-ndresponse.byaniket.site}"
cat > /etc/caddy/Caddyfile <<EOF
${APP_DOMAIN} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
	header {
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}
}
EOF
caddy validate --config /etc/caddy/Caddyfile >/dev/null
systemctl enable caddy

APP_IMAGE="$(curl -fsS -H 'Metadata-Flavor: Google' 'http://metadata.google.internal/computeMetadata/v1/instance/attributes/app-image')"
if [ -z "${APP_IMAGE}" ]; then
  log "Missing app-image instance metadata"
  exit 1
fi

APP_DIR=/opt/ndresponse
mkdir -p "${APP_DIR}"
chmod 700 "${APP_DIR}"

if [ ! -f "${APP_DIR}/app.env" ]; then
  log "Generating environment files on the instance"
  DB_PASSWORD="$(openssl rand -hex 24)"
  KEY_ENCRYPTION_SECRET="$(openssl rand -base64 32)"
  OPS_SESSION_SECRET="$(openssl rand -base64 32)"
  OPS_PASSWORD="NDR-$(openssl rand -hex 12)"

  umask 077
  cat > "${APP_DIR}/db.env" <<EOF
POSTGRES_USER=ndresponse
POSTGRES_PASSWORD=${DB_PASSWORD}
POSTGRES_DB=ndresponse
EOF

  # LLM_API_KEY, TMS_DEMO_KEY and LIVE provider settings must be injected by the operator
  # into this file after first boot (never stored in repo/image/metadata).
  cat > "${APP_DIR}/app.env" <<EOF
NODE_ENV=production
PORT=3000
LOG_LEVEL=info
DATABASE_URL=postgres://ndresponse:${DB_PASSWORD}@postgres:5432/ndresponse
TMS_BASE_URL=https://d2fx6o52qv8n2b.cloudfront.net
APP_BASE_URL=https://${APP_DOMAIN}
WORKER_ENABLED=true
REPLICA_COUNT=1
KEY_ENCRYPTION_SECRET=${KEY_ENCRYPTION_SECRET}
OPS_SESSION_SECRET=${OPS_SESSION_SECRET}
OPS_PASSWORD=${OPS_PASSWORD}
LLM_PROVIDER=fake
LLM_MODEL=fake
LLM_API_KEY=
LLM_SPEND_CAP_INR=500
INFRA_COST_PER_CONVERSATION_INR=0
EVAL_HOOKS_ENABLED=true
HOOK_RATE_LIMIT_PER_MIN=30
HOOK_MAX_BODY_KB=16
MAX_ACTIVE_CONVERSATIONS_PER_KEY=25
AUTO_START_NDRS=false
INVITE_CHANNEL=mock
POLL_INTERVAL_SECONDS=60
POLL_BUDGET_RPM=12
REMINDER_DELAY_SECONDS=900
NO_REPLY_HANDOFF_SECONDS=1800
EVAL_SPLIT_PATH=eval/data/split.json
EOF
  chmod 600 "${APP_DIR}/app.env" "${APP_DIR}/db.env"
  umask 022
fi

log "Preparing network, persistent Postgres volume, and database container"
docker network inspect ndresponse-net >/dev/null 2>&1 || docker network create ndresponse-net >/dev/null
docker volume inspect ndresponse-pgdata >/dev/null 2>&1 || docker volume create ndresponse-pgdata >/dev/null
docker pull postgres:16-alpine >/dev/null
docker rm -f ndresponse-postgres >/dev/null 2>&1 || true
docker run -d \
  --name ndresponse-postgres \
  --restart unless-stopped \
  --network ndresponse-net \
  --network-alias postgres \
  -v ndresponse-pgdata:/var/lib/postgresql/data \
  --env-file "${APP_DIR}/db.env" \
  postgres:16-alpine >/dev/null

POSTGRES_READY=0
for _ in $(seq 1 30); do
  if docker exec ndresponse-postgres pg_isready -U ndresponse -d ndresponse >/dev/null 2>&1; then
    POSTGRES_READY=1
    break
  fi
  sleep 2
done
if [ "${POSTGRES_READY}" -ne 1 ]; then
  log "Postgres did not become ready"
  exit 1
fi

log "Authenticating to Artifact Registry and pulling ${APP_IMAGE}"
ACCESS_TOKEN="$(curl -fsS -H 'Metadata-Flavor: Google' 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' | sed -E 's/.*"access_token"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')"
REGISTRY="${APP_IMAGE%%/*}"
printf '%s' "${ACCESS_TOKEN}" | docker login -u oauth2accesstoken --password-stdin "https://${REGISTRY}" >/dev/null
unset ACCESS_TOKEN
docker pull "${APP_IMAGE}" >/dev/null

log "Running database migrations from the runtime image"
docker run --rm \
  --network ndresponse-net \
  --env-file "${APP_DIR}/app.env" \
  "${APP_IMAGE}" \
  node dist/db/migrate.js

log "Starting application container bound to localhost:3000 (Caddy terminates TLS)"
docker rm -f ndresponse-app >/dev/null 2>&1 || true
docker run -d \
  --name ndresponse-app \
  --restart unless-stopped \
  --network ndresponse-net \
  -p 127.0.0.1:3000:3000 \
  --env-file "${APP_DIR}/app.env" \
  "${APP_IMAGE}" >/dev/null

systemctl restart caddy

for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
    log "NDResponse is healthy behind Caddy for https://${APP_DOMAIN}"
    exit 0
  fi
  if [ "${i}" -eq 30 ]; then
    log "Application health check failed"
    docker logs ndresponse-app || true
    exit 1
  fi
  sleep 2
done
