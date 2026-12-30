# Multi-Tenant Billing & Webhook Relay

A single-service **Node.js (Express)** backend backed by **PostgreSQL 16** and **Redis 7 (BullMQ)** for managing tenant invoices and delivering reliable, signed outbound webhooks.

## Why It Exists / What It Solves

- **Multi-tenant isolation:** API keys are stored as SHA-256 hashes and scoped to active tenants; every invoice query, DLQ entry, and metric calculation is isolated per tenant.
- **Safe, idempotent payments:** `POST /api/invoices/:id/pay` runs inside a PostgreSQL transaction with `FOR UPDATE` row locking and enforces `Idempotency-Key` checks to prevent double-charging and duplicate webhook events.
- **Tamper-evident webhooks:** Every outbound request carries an `HMAC-SHA256` signature (`X-Webhook-Signature`) computed over the raw JSON body with the endpoint's `signing_secret`.
- **Resilient retries & DLQ:** Failed deliveries (non-2xx or timeout/network errors) retry **3 times** with exponential backoff (`2s`, `4s`) before moving to the `webhook-dlq` Dead Letter Queue.
- **Observability:** Every delivery attempt is logged to PostgreSQL (`delivery_logs`) with HTTP status, latency, and error details, aggregated per tenant at `GET /api/metrics`.

## Architecture

```mermaid
flowchart LR
  Client["API Client"] -->|"X-API-Key"| API["Express API (src/index.js)"]
  API -->|"Tx + FOR UPDATE"| PG[("PostgreSQL 16")]
  API -->|"Enqueue invoice.paid"| Q["BullMQ: webhook-deliveries (Redis 7)"]
  Q --> Worker["Background Worker (src/worker.js)"]
  Worker -->|"POST + HMAC-SHA256"| Target["Webhook Endpoint / /mock-receiver"]
  Worker -->|"Log every attempt"| PG
  Worker -->|"After 3 failed attempts"| DLQ["BullMQ: webhook-dlq (Redis 7)"]
  API -->|"GET /api/dlq"| DLQ
  API -->|"GET /api/metrics"| PG
  API -->|"GET /api/metrics"| DLQ
```

## Quickstart

### 1. Configure environment
```bash
cp .env.example .env
```

Default `.env.example` values:
```env
PORT=3000
POSTGRES_PASSWORD=replace-with-local-password
DATABASE_URL=postgres://postgres:replace-with-local-password@postgres:5432/billing_relay
REDIS_URL=redis://redis:6379
```

### 2. Boot services with Docker Compose
```bash
docker compose up --build -d
docker compose ps
```

### 3. Run migrations & seed demo data
```bash
docker compose exec app npm run migrate
docker compose exec app npm run seed
```
Save the `X-API-Key: bwr_live_...` printed by `npm run seed` — only its SHA-256 hash is stored in PostgreSQL, so the raw key is printed once.

### 4. Verify health
```bash
curl -i http://localhost:3000/health
```
Expected response (`200 OK`):
```json
{"status":"ok","postgres":"up","redis":"up"}
```

## API Reference

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Verifies live PostgreSQL (`SELECT 1`) and Redis (`PING`) connectivity. Returns `200` or `503`. |
| `GET` | `/api/invoices` | `X-API-Key` | Lists invoices for the authenticated tenant (`created_at DESC`). |
| `POST` | `/api/invoices/:id/pay` | `X-API-Key` | Marks a pending invoice `paid` in a transaction, enforces optional `Idempotency-Key`, and enqueues `invoice.paid` webhooks on non-replay calls. |
| `GET` | `/api/dlq` | `X-API-Key` | Lists dead-lettered webhook jobs from `webhook-dlq` for the authenticated tenant. |
| `GET` | `/api/metrics` | `X-API-Key` | Returns delivery counts, success rate, average latency, DLQ count, and invoice counts by status for the tenant. |
| `POST` | `/mock-receiver` | Public | Local test receiver. Logs headers/body and returns `200`; returns `500` when `?fail=true` or `X-Simulate-Fail: true` is sent. |

## Usage Examples

### Pay an invoice & verify idempotency
```bash
API_KEY="bwr_live_..."
INVOICE_ID="<invoice-uuid>"

# First call: marks paid, returns event payload, enqueues webhook
curl -i -X POST \
  -H "X-API-Key: $API_KEY" \
  -H "Idempotency-Key: pay-order-1" \
  "http://localhost:3000/api/invoices/$INVOICE_ID/pay"

# Replay with same Idempotency-Key: returns 200 with "idempotent_replay": true (no duplicate webhook)
curl -i -X POST \
  -H "X-API-Key: $API_KEY" \
  -H "Idempotency-Key: pay-order-1" \
  "http://localhost:3000/api/invoices/$INVOICE_ID/pay"
```

### Simulate a failing delivery (retries → DLQ)
```bash
# 1. Create a pending invoice and point the demo webhook endpoint to ?fail=true
docker compose exec postgres psql -U postgres -d billing_relay -c \
  "INSERT INTO invoices (tenant_id, amount_cents, currency, status) SELECT id, 2500, 'USD', 'pending' FROM tenants WHERE slug = 'demo-corp' RETURNING id;"
docker compose exec postgres psql -U postgres -d billing_relay -c \
  "UPDATE webhook_endpoints SET target_url = 'http://localhost:3000/mock-receiver?fail=true' WHERE target_url = 'http://localhost:3000/mock-receiver';"

# 2. Pay the invoice (triggers 3 attempts with 2s and 4s backoff)
curl -i -X POST \
  -H "X-API-Key: $API_KEY" \
  -H "Idempotency-Key: pay-fail-demo" \
  "http://localhost:3000/api/invoices/<new-invoice-uuid>/pay"

# 3. Wait ~10s, then inspect delivery attempts, DLQ, and metrics
docker compose logs --tail 30 app
curl -i -H "X-API-Key: $API_KEY" http://localhost:3000/api/dlq
curl -i -H "X-API-Key: $API_KEY" http://localhost:3000/api/metrics

# 4. Restore the endpoint URL
docker compose exec postgres psql -U postgres -d billing_relay -c \
  "UPDATE webhook_endpoints SET target_url = 'http://localhost:3000/mock-receiver' WHERE target_url = 'http://localhost:3000/mock-receiver?fail=true';"
```

## Project Structure

```text
src/
  db/
    pool.js          # Shared PostgreSQL Pool
    schema.sql       # PostgreSQL 16 schema (5 tables + indexes)
    migrate.js       # Schema migration runner
    seed.js          # Idempotent demo seed script
  middleware/
    auth.js          # X-API-Key SHA-256 auth middleware
  queues/
    webhookQueue.js  # BullMQ webhook-deliveries & webhook-dlq queues
  routes/
    invoices.js      # GET /api/invoices & POST /api/invoices/:id/pay
    dlq.js           # GET /api/dlq
    metrics.js       # GET /api/metrics
  utils/
    signature.js     # HMAC-SHA256 signing & constant-time verification
  worker.js          # BullMQ outbound webhook worker
  index.js           # Express app, /health, /mock-receiver & graceful shutdown
```

## Local Development & CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and pull request to `main` on Node.js 22:
- Installs dependencies (`npm ci` when `package-lock.json` is present)
- Runs `node --check` on every `.js` file in `src/`
- Runs unit tests (`npm test` / `node --test`)
- Validates `docker-compose.yml` with `docker compose config --quiet`
