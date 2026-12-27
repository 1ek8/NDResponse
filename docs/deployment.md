# Deployment (skeleton)

## Shape

One small Compute Engine VM (`e2-micro`) runs two Docker containers on a private Docker network:

- `ndresponse-app` — production image built from the repo; listens on `0.0.0.0:$PORT` (container port 3000, mapped to host port 80). `REPLICA_COUNT=1`.
- `ndresponse-postgres` — `postgres:16-alpine` with a persistent Docker volume. Port 5432 is not published on the host.

There is no load balancer, no GKE, no Cloud SQL, and no autoscaling; the skeleton is a single long-running replica. Public traffic reaches host port 80 through a narrowly scoped firewall rule (`tcp:80`, target tag `ndresponse-web`).

- GCP project: `promptcraft-gke-1ek8`
- Zone / region: `us-central1-a` / `us-central1`
- Artifact Registry repository: `ndresponse` (Docker, `us-central1`)
- Instance: `ndresponse-skeleton`
- Build artifact: `us-central1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:0.5.0`
- Live URL: `http://34.67.14.197` (HTTP only for the Phase 0 skeleton; TLS/reverse proxy arrives with final deployment)
- Health check: http://34.67.14.197/healthz → `{"status":"ok"}`
- Console/chat placeholders: http://34.67.14.197/ and http://34.67.14.197/c/demo-token

## Runtime image contents

The multi-stage `Dockerfile` builds the server and frontend in a builder stage using `npm ci`, then copies into the runtime stage:

- `dist/` (compiled server and migration runner)
- `web/dist/` (built React console/chat)
- `src/db/migrations/` (SQL migrations used by `node dist/db/migrate.js`)
- production dependencies only (`npm ci --omit=dev`)

It runs as the non-root `node` user and reads `PORT` from the environment. `.env` files are never copied into the image (`.dockerignore` excludes them; runtime config comes from `/opt/ndresponse/app.env` on the VM, mode 600).

## Secrets and config

`scripts/deploy/vm-startup.sh` generates random secrets on the instance on first boot and writes `/opt/ndresponse/app.env` and `/opt/ndresponse/db.env` (mode 600, directory mode 700). No secrets are stored in this repo, the image, instance metadata, or startup logs. Redeploys reuse the existing env file and Postgres volume.

## Deploy / redeploy

```bash
# Build for the VM architecture and push to Artifact Registry
docker build --platform linux/amd64 -t us-central1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:0.5.0 .
docker push us-central1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:0.5.0

# Create/update the single VM (startup script installs Docker, pulls the image,
# runs migrations, and starts Postgres + the app)
gcloud compute instances create ndresponse-skeleton \
  --project=promptcraft-gke-1ek8 \
  --zone=us-central1-a \
  --machine-type=e2-micro \
  --boot-disk-size=10GB \
  --boot-disk-type=pd-standard \
  --image-family=debian-12 \
  --image-project=debian-cloud \
  --tags=ndresponse-web \
  --service-account=ndresponse-vm@promptcraft-gke-1ek8.iam.gserviceaccount.com \
  --scopes=https://www.googleapis.com/auth/cloud-platform \
  --metadata=app-image=us-central1-docker.pkg.dev/promptcraft-gke-1ek8/ndresponse/app:0.5.0 \
  --metadata-from-file=startup-script=scripts/deploy/vm-startup.sh
```

Required one-time GCP setup (already created for the skeleton):

- Artifact Registry Docker repo `ndresponse` in `us-central1`.
- Service account `ndresponse-vm@promptcraft-gke-1ek8.iam.gserviceaccount.com` with `roles/artifactregistry.reader`.
- Firewall rule `ndresponse-allow-http` allowing `tcp:80` to tag `ndresponse-web`.

Verify:

```bash
curl http://<EXTERNAL_IP>/healthz
# {"status":"ok"}
```

To redeploy a new image tag, update the `app-image` metadata and reset the instance, or SSH in and rerun the pull/migrate/start steps. To stop the skeleton, delete the instance (`gcloud compute instances delete ndresponse-skeleton --zone=us-central1-a`); the Artifact Registry repo and firewall rule can be deleted too.
