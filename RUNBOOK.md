# billing-webhook-relay — Operational Runbook

Operational guide for running, inspecting, recovering, testing, and tearing down `billing-webhook-relay` locally with Docker Compose.

## Prerequisites & Secrets

- Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and the matching password in `DATABASE_URL`.
- Never commit, read into logs, or print `.env`.
- Always validate Compose config quietly:

```sh
docker compose config --quiet
```

## Local Startup

Start PostgreSQL 16, Redis 7, and the Express API/worker service:

```sh
docker compose up -d --build
```

Verify container status and live dependency health:

```sh
docker compose ps
curl http://127.0.0.1:3000/health
```

Expected response (`200 OK`):

```json
{"status":"ok","postgres":"up","redis":"up"}
```

## Migrations & Demo Seed

Run migrations and seed demo data inside the `app` container:

```sh
docker compose exec app npm run migrate
docker compose exec app npm run seed
```

Save the `X-API-Key: bwr_live_...` printed on first seed run; only its SHA-256 hash is stored in PostgreSQL.

## Webhook Delivery, Retries & DLQ

- Outbound webhooks carry `X-Webhook-Signature` (`HMAC-SHA256` over the raw JSON body).
- Failed deliveries (non-2xx, timeout after `5s`, or network error) retry **3 times** with exponential backoff (`2s`, `4s`).
- After the final failed attempt, jobs are pushed to the `webhook-dlq` BullMQ queue with ID `dlq-<original_job_id>`.

Inspect tenant-scoped DLQ entries and delivery metrics:

```sh
curl -H "X-API-Key: $API_KEY" http://127.0.0.1:3000/api/dlq
curl -H "X-API-Key: $API_KEY" http://127.0.0.1:3000/api/metrics
```

Inspect recent delivery attempts in PostgreSQL:

```sh
docker compose exec -T postgres sh -lc 'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-billing_relay}" -c "SELECT event_id, attempt, status_code, latency_ms, error_message FROM delivery_logs ORDER BY attempted_at DESC LIMIT 20;"'
```

## Tests & Checks

Run unit tests (Node.js built-in test runner, no live Postgres/Redis required) and syntax checks:

```sh
npm test
find src -type f -name '*.js' -print0 | xargs -0 -n1 node --check
```

## Safe Teardown

Stop and remove only this project's containers and network while preserving the `postgres_data` volume:

```sh
docker compose down
```

- Do **not** pass `-v` unless you intentionally want to wipe PostgreSQL data.
- Do **not** stop or remove unrelated containers.
