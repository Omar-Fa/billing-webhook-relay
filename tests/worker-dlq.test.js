'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const poolPath = path.resolve(__dirname, '../src/db/pool.js');
const queuePath = path.resolve(__dirname, '../src/queues/webhookQueue.js');
const workerPath = path.resolve(__dirname, '../src/worker.js');
const dlqRoutePath = path.resolve(__dirname, '../src/routes/dlq.js');
const bullmqPath = require.resolve('bullmq');

const { verifySignature } = require('../src/utils/signature');

function loadWorkerHarness() {
  const deliveryLogs = [];
  const dlqAdded = [];
  let processor = null;
  const events = new Map();

  class FakeWorker {
    constructor(_queueName, proc) {
      processor = proc;
    }
    on(event, handler) {
      events.set(event, handler);
    }
    async close() {}
  }

  delete require.cache[workerPath];
  require.cache[bullmqPath] = {
    id: bullmqPath,
    filename: bullmqPath,
    loaded: true,
    exports: { Worker: FakeWorker },
  };
  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: {
      pool: {
        async query(_sql, params) {
          deliveryLogs.push(params);
          return { rows: [] };
        },
      },
    },
  };
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: {
      WEBHOOK_QUEUE_NAME: 'webhook-deliveries',
      createRedisConnection: () => ({ status: 'ready', quit: async () => {}, disconnect() {} }),
      dlqQueue: {
        async add(name, data, opts) {
          dlqAdded.push({ name, data, opts });
        },
      },
    },
  };

  const { startWebhookWorker } = require(workerPath);
  const handle = startWebhookWorker();

  return {
    deliveryLogs,
    dlqAdded,
    processJob: processor,
    emitFailed: events.get('failed'),
    close: () => handle.close(),
  };
}

function makeJob(attemptsMade = 0, maxAttempts = 3) {
  return {
    id: 'evt-1-ep-1',
    attemptsMade,
    opts: { attempts: maxAttempts },
    data: {
      event_id: 'evt-1',
      event_type: 'invoice.paid',
      invoice_id: 'inv-1',
      tenant_id: 'tenant-1',
      endpoint_id: 'ep-1',
      target_url: 'http://example.test/webhook',
      signing_secret: 'whsec_worker_test',
      data: { event_id: 'evt-1', event_type: 'invoice.paid', amount_cents: 4900 },
    },
  };
}

test('worker signs outbound request with HMAC-SHA256 and logs successful delivery', async () => {
  const harness = loadWorkerHarness();
  const originalFetch = global.fetch;
  let capturedRequest = null;

  global.fetch = async (url, options) => {
    capturedRequest = { url, options };
    return { ok: true, status: 200, statusText: 'OK' };
  };

  try {
    const result = await harness.processJob(makeJob(0, 3));
    assert.equal(result.statusCode, 200);
    assert.equal(
      verifySignature(
        capturedRequest.options.body,
        'whsec_worker_test',
        capturedRequest.options.headers['X-Webhook-Signature']
      ),
      true
    );
    assert.equal(harness.deliveryLogs.length, 1);
    assert.equal(harness.deliveryLogs[0][4], 200);
    assert.equal(harness.deliveryLogs[0][6], null);
  } finally {
    global.fetch = originalFetch;
    await harness.close();
  }
});

test('worker logs failed HTTP status and network errors and rejects for retry', async () => {
  const harness = loadWorkerHarness();
  const originalFetch = global.fetch;

  try {
    global.fetch = async () => ({ ok: false, status: 500, statusText: 'Server Error' });
    await assert.rejects(() => harness.processJob(makeJob(0, 3)), /HTTP 500/);
    assert.equal(harness.deliveryLogs[0][4], 500);

    global.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await assert.rejects(() => harness.processJob(makeJob(1, 3)), /ECONNREFUSED/);
    assert.equal(harness.deliveryLogs[1][4], null);
    assert.equal(harness.deliveryLogs[1][6], 'ECONNREFUSED');
  } finally {
    global.fetch = originalFetch;
    await harness.close();
  }
});

test('worker moves job to webhook-dlq only after exhausting max attempts', async () => {
  const harness = loadWorkerHarness();

  try {
    await harness.emitFailed(makeJob(1, 3), new Error('HTTP 500'));
    assert.equal(harness.dlqAdded.length, 0);

    await harness.emitFailed(makeJob(3, 3), new Error('HTTP 500'));
    assert.equal(harness.dlqAdded.length, 1);
    assert.equal(harness.dlqAdded[0].name, 'dead-letter');
    assert.equal(harness.dlqAdded[0].opts.jobId, 'dlq-evt-1-ep-1');
    assert.equal(harness.dlqAdded[0].data.attempts_made, 3);
    assert.equal(harness.dlqAdded[0].data.last_error, 'HTTP 500');
  } finally {
    await harness.close();
  }
});

test('GET /api/dlq returns 503 when unconfigured and filters dead letters by tenant', async () => {
  delete require.cache[dlqRoutePath];
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: { dlqQueue: null },
  };
  let dlqRouter = require(dlqRoutePath);
  let handler = dlqRouter.stack[0].route.stack[0].handle;

  const unconfiguredRes = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await handler({ tenant: { id: 'tenant-1' } }, unconfiguredRes);
  assert.equal(unconfiguredRes.statusCode, 503);

  delete require.cache[dlqRoutePath];
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: {
      dlqQueue: {
        async getJobs() {
          return [
            { id: 'dlq-1', data: { tenant_id: 'tenant-1', event_id: 'evt-a' } },
            { id: 'dlq-2', data: { tenant_id: 'tenant-2', event_id: 'evt-b' } },
          ];
        },
      },
    },
  };
  dlqRouter = require(dlqRoutePath);
  handler = dlqRouter.stack[0].route.stack[0].handle;

  const okRes = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await handler({ tenant: { id: 'tenant-1' } }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.count, 1);
  assert.equal(okRes.body.dead_letters[0].event_id, 'evt-a');
});
