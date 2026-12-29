'use strict';

const { Worker } = require('bullmq');
const { pool } = require('./db/pool');
const {
  WEBHOOK_QUEUE_NAME,
  createRedisConnection,
  dlqQueue,
} = require('./queues/webhookQueue');
const { signPayload } = require('./utils/signature');

async function recordDeliveryLog({
  eventId,
  invoiceId,
  endpointId,
  attempt,
  statusCode,
  latencyMs,
  errorMessage,
}) {
  if (!pool) {
    console.error('Cannot write delivery_logs: DATABASE_URL is not set.');
    return;
  }

  try {
    await pool.query(
      `INSERT INTO delivery_logs (
         event_id,
         invoice_id,
         endpoint_id,
         attempt,
         status_code,
         latency_ms,
         error_message
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        eventId,
        invoiceId,
        endpointId,
        attempt,
        statusCode,
        latencyMs,
        errorMessage,
      ]
    );
  } catch (logErr) {
    console.error('Failed to insert delivery_logs row:', logErr.message);
  }
}

async function processWebhookJob(job) {
  const {
    event_id: eventId,
    event_type: eventType,
    invoice_id: invoiceId,
    endpoint_id: endpointId,
    target_url: targetUrl,
    signing_secret: signingSecret,
    data,
  } = job.data;

  const attempt = job.attemptsMade + 1;
  const rawBody = JSON.stringify(data);
  const signature = signPayload(rawBody, signingSecret);

  const startMs = Date.now();
  let statusCode = null;
  let errorMessage = null;

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Event': eventType,
        'X-Webhook-Event-Id': eventId,
        'X-Webhook-Signature': signature,
        'X-Webhook-Attempt': String(attempt),
      },
      body: rawBody,
      signal: AbortSignal.timeout(5000),
    });

    const latencyMs = Date.now() - startMs;
    statusCode = response.status;

    if (!response.ok) {
      errorMessage = `HTTP ${response.status} ${response.statusText || ''}`.trim();
      await recordDeliveryLog({
        eventId,
        invoiceId,
        endpointId,
        attempt,
        statusCode,
        latencyMs,
        errorMessage,
      });
      throw new Error(errorMessage);
    }

    await recordDeliveryLog({
      eventId,
      invoiceId,
      endpointId,
      attempt,
      statusCode,
      latencyMs,
      errorMessage: null,
    });

    return { statusCode, latencyMs };
  } catch (err) {
    if (statusCode === null) {
      const latencyMs = Date.now() - startMs;
      errorMessage = err.message || 'Network error';
      await recordDeliveryLog({
        eventId,
        invoiceId,
        endpointId,
        attempt,
        statusCode: null,
        latencyMs,
        errorMessage,
      });
    }
    throw err;
  }
}

function startWebhookWorker() {
  const workerConnection = createRedisConnection();
  if (!workerConnection) {
    console.warn('Webhook worker not started: REDIS_URL is not configured.');
    return null;
  }

  const worker = new Worker(WEBHOOK_QUEUE_NAME, processWebhookJob, {
    connection: workerConnection,
    concurrency: 5,
  });

  worker.on('failed', async (job, err) => {
    if (!job) return;

    const maxAttempts = job.opts.attempts || 1;
    console.error(
      `Webhook job ${job.id} attempt ${job.attemptsMade}/${maxAttempts} failed: ${err.message}`
    );

    if (job.attemptsMade >= maxAttempts) {
      if (!dlqQueue) {
        console.error('Cannot push to DLQ: dlqQueue is not configured.');
        return;
      }

      try {
        await dlqQueue.add(
          'dead-letter',
          {
            original_job_id: job.id,
            event_id: job.data.event_id,
            event_type: job.data.event_type,
            invoice_id: job.data.invoice_id,
            tenant_id: job.data.tenant_id,
            endpoint_id: job.data.endpoint_id,
            target_url: job.data.target_url,
            payload: job.data.data,
            attempts_made: job.attemptsMade,
            max_attempts: maxAttempts,
            last_error: err.message || 'Unknown error',
            failed_at: new Date().toISOString(),
          },
          {
            jobId: job.id ? `dlq-${job.id}` : undefined,
            removeOnComplete: false,
            removeOnFail: false,
          }
        );
        console.error(`Webhook job ${job.id} moved to webhook-dlq.`);
      } catch (dlqErr) {
        console.error(
          `Failed to move webhook job ${job.id} to DLQ:`,
          dlqErr.message
        );
      }
    }
  });

  worker.on('error', (err) => {
    console.error('Webhook worker error:', err.message);
  });

  console.log(`Webhook worker listening on queue '${WEBHOOK_QUEUE_NAME}'`);

  return {
    async close() {
      await worker.close();
      if (workerConnection.status === 'ready') {
        await workerConnection.quit();
      } else {
        workerConnection.disconnect();
      }
    },
  };
}

module.exports = { startWebhookWorker };
