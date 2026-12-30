# SPEC.md — Multi-Tenant Billing & Webhook Relay

## Overview

A multi-tenant backend that manages API keys, invoices, and reliable outbound webhook delivery with HMAC-SHA256 signing, exponential backoff retries, a Dead Letter Queue (DLQ), and delivery observability metrics.

## Tech Stack

- **API & Worker:** Node.js (LTS), Express
- **Database:** PostgreSQL 16
- **Queue & Retries:** Redis 7 + BullMQ
- **Containerization & CI:** Docker (multi-stage `Dockerfile`), Docker Compose, GitHub Actions

## Environment Variables (`.env.example`)

- `PORT=3000`
- `POSTGRES_PASSWORD=replace-with-local-password`
- `DATABASE_URL=postgres://postgres:replace-with-local-password@postgres:5432/billing_relay`
- `REDIS_URL=redis://redis:6379`

## Database Schema (PostgreSQL)

1. **`tenants`**
   - `id` (UUID, PK), `name`, `slug` (unique), `is_active` (bool), `created_at`
2. **`api_keys`**
   - `id` (UUID, PK), `tenant_id` (FK -> tenants), `key_prefix`, `key_hash`, `is_active` (bool), `created_at`
3. **`invoices`**
   - `id` (UUID, PK), `tenant_id` (FK -> tenants), `amount_cents` (int), `currency` (text), `status` (`pending` | `paid` | `failed`), `idempotency_key` (unique, nullable), `paid_at` (nullable), `created_at`
4. **`webhook_endpoints`**
   - `id` (UUID, PK), `tenant_id` (FK -> tenants), `target_url`, `signing_secret`, `is_active` (bool), `created_at`
5. **`delivery_logs`**
   - `id` (UUID, PK), `event_id` (UUID), `invoice_id` (FK -> invoices), `endpoint_id` (FK -> webhook_endpoints), `attempt` (int), `status_code` (int, nullable), `latency_ms` (int, nullable), `error_message` (text, nullable), `created_at`

## API Endpoints

- `GET /health` — Public. Verifies PostgreSQL and Redis connectivity.
- `GET /api/invoices` — Requires `X-API-Key`. Lists invoices for the authenticated tenant.
- `POST /api/invoices/:id/pay` — Requires `X-API-Key` and optional `Idempotency-Key`. Inside a DB transaction, marks the invoice `paid` and enqueues an `invoice.paid` webhook job to BullMQ.
- `GET /api/dlq` — Requires `X-API-Key`. Returns failed webhook jobs in the Dead Letter Queue for that tenant.
- `GET /api/metrics` — Requires `X-API-Key`. Returns delivery observability stats (total attempts, success rate, average latency, DLQ count).
- `POST /mock-receiver` — Local testing endpoint. Logs headers/body and returns `500` when `?fail=true` is passed.

## Webhook Delivery Flow

1. API enqueues `{ event_id, event_type, invoice_id, tenant_id, target_url, signing_secret, data }` into the `webhooks` BullMQ queue.
2. Worker computes `HMAC-SHA256` of the raw JSON body using `signing_secret` and sends it in the `X-Webhook-Signature` header.
3. Worker records every attempt (status code, latency, error) in `delivery_logs`.
4. On non-2xx or timeout, retry up to **3 times** with exponential backoff (`2s`, `4s`, `8s`).
5. After 3 failed attempts, push the job to the `webhook-dlq` queue.

## Planned Build Phases

1. Docker Compose skeleton (`postgres`, `redis`, `app`), multi-stage `Dockerfile`, and `GET /health`.
2. Database schema, migrations, and `npm run seed` (1 demo tenant, 1 API key printed once, 1 webhook endpoint, 2 pending invoices).
3. `X-API-Key` auth middleware and transactional `POST /api/invoices/:id/pay`.
4. BullMQ worker, HMAC signing, retries, `delivery_logs`, `GET /api/dlq`, and `POST /mock-receiver`.
5. `GET /api/metrics`, GitHub Actions CI smoke check, `README.md`, and `demo.sh`.
