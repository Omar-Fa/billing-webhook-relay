'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const poolPath = path.resolve(__dirname, '../src/db/pool.js');
const queuePath = path.resolve(__dirname, '../src/queues/webhookQueue.js');
const invoicesPath = path.resolve(__dirname, '../src/routes/invoices.js');

const INVOICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function loadPayHandler(mockPool, enqueueWebhookDelivery) {
  delete require.cache[invoicesPath];
  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: mockPool },
  };
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: { enqueueWebhookDelivery },
  };

  const router = require(invoicesPath);
  const payLayer = router.stack.find(
    (layer) => layer.route && layer.route.path === '/:id/pay' && layer.route.methods.post
  );
  assert.ok(payLayer, 'POST /:id/pay handler should exist');
  return payLayer.route.stack[0].handle;
}

function createReq(invoiceId, tenantId, idempotencyKey) {
  return {
    params: { id: invoiceId },
    tenant: { id: tenantId },
    get(header) {
      return header.toLowerCase() === 'idempotency-key' ? idempotencyKey : undefined;
    },
  };
}

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createStatefulMockPool(initialInvoice, endpoints = []) {
  let invoice = { ...initialInvoice };
  const txLog = [];

  const client = {
    released: false,
    async query(sql, params) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        txLog.push(sql);
        return { rows: [] };
      }
      if (sql.includes('WHERE idempotency_key = $1')) {
        return invoice.idempotency_key === params[0]
          ? { rows: [{ ...invoice }] }
          : { rows: [] };
      }
      if (sql.includes('WHERE id = $1 AND tenant_id = $2') && sql.startsWith('SELECT')) {
        return invoice.id === params[0] && invoice.tenant_id === params[1]
          ? { rows: [{ ...invoice }] }
          : { rows: [] };
      }
      if (sql.startsWith('UPDATE invoices')) {
        invoice = {
          ...invoice,
          status: 'paid',
          paid_at: '2026-12-30T20:00:00.000Z',
          idempotency_key: params[0] ?? invoice.idempotency_key,
        };
        return { rows: [{ ...invoice }] };
      }
      throw new Error(`Unexpected client SQL: ${sql}`);
    },
    release() {
      this.released = true;
    },
  };

  return {
    txLog,
    client,
    async connect() {
      return client;
    },
    async query(sql) {
      if (sql.includes('FROM webhook_endpoints')) {
        return { rows: endpoints };
      }
      throw new Error(`Unexpected pool SQL: ${sql}`);
    },
  };
}

test('POST /:id/pay rejects invalid UUID and blank Idempotency-Key with 400', async () => {
  const pool = createStatefulMockPool({ id: INVOICE_ID, tenant_id: TENANT_ID, status: 'pending' });
  const handler = loadPayHandler(pool, async () => {});

  const badIdRes = createRes();
  await handler(createReq('not-a-uuid', TENANT_ID, 'key-1'), badIdRes);
  assert.equal(badIdRes.statusCode, 400);

  const blankKeyRes = createRes();
  await handler(createReq(INVOICE_ID, TENANT_ID, '   '), blankKeyRes);
  assert.equal(blankKeyRes.statusCode, 400);
});

test('POST /:id/pay marks invoice paid once and replays idempotently without duplicate webhooks', async () => {
  const enqueued = [];
  const pool = createStatefulMockPool(
    {
      id: INVOICE_ID,
      tenant_id: TENANT_ID,
      amount_cents: 4900,
      currency: 'USD',
      status: 'pending',
      idempotency_key: null,
      paid_at: null,
    },
    [{ id: 'ep-1', target_url: 'http://example.test/hook', signing_secret: 'whsec_test' }]
  );

  const handler = loadPayHandler(pool, async (event, endpoint) => {
    enqueued.push({ event, endpoint });
  });

  const firstRes = createRes();
  await handler(createReq(INVOICE_ID, TENANT_ID, 'pay-order-1'), firstRes);

  assert.equal(firstRes.statusCode, 200);
  assert.equal(firstRes.body.idempotent_replay, false);
  assert.equal(firstRes.body.invoice.status, 'paid');
  assert.equal(firstRes.body.webhooks_enqueued, 1);
  assert.equal(enqueued.length, 1);

  const replayRes = createRes();
  await handler(createReq(INVOICE_ID, TENANT_ID, 'pay-order-1'), replayRes);

  assert.equal(replayRes.statusCode, 200);
  assert.equal(replayRes.body.idempotent_replay, true);
  assert.equal(enqueued.length, 1);
});

test('POST /:id/pay returns 409 when Idempotency-Key conflicts with another invoice or tenant', async () => {
  const pool = createStatefulMockPool({
    id: OTHER_INVOICE_ID,
    tenant_id: TENANT_ID,
    status: 'paid',
    idempotency_key: 'shared-key',
  });
  const handler = loadPayHandler(pool, async () => {});

  const diffInvoiceRes = createRes();
  await handler(createReq(INVOICE_ID, TENANT_ID, 'shared-key'), diffInvoiceRes);
  assert.equal(diffInvoiceRes.statusCode, 409);

  const diffTenantRes = createRes();
  await handler(createReq(OTHER_INVOICE_ID, OTHER_TENANT_ID, 'shared-key'), diffTenantRes);
  assert.equal(diffTenantRes.statusCode, 409);
  assert.equal(pool.txLog.filter((entry) => entry === 'ROLLBACK').length, 2);
});

test('POST /:id/pay returns 409 when invoice is already paid without matching Idempotency-Key', async () => {
  const pool = createStatefulMockPool({
    id: INVOICE_ID,
    tenant_id: TENANT_ID,
    status: 'paid',
    idempotency_key: 'original-key',
  });
  const handler = loadPayHandler(pool, async () => {});

  const res = createRes();
  await handler(createReq(INVOICE_ID, TENANT_ID, undefined), res);
  assert.equal(res.statusCode, 409);
});
