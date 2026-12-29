'use strict';

const Redis = require('ioredis');
const { Queue } = require('bullmq');

const WEBHOOK_QUEUE_NAME = 'webhook-deliveries';
const DLQ_QUEUE_NAME = 'webhook-dlq';

const REDIS_URL = process.env.REDIS_URL;

function createRedisConnection() {
  if (!REDIS_URL) {
    return null;
  }

  const conn = new Redis(REDIS_URL, {
    maxRetriesPerRequest: null,
  });

  conn.on('error', (err) => {
    console.error('BullMQ Redis connection error:', err.message);
  });

  return conn;
}

const queueConnection = createRedisConnection();

const webhookQueue = queueConnection
  ? new Queue(WEBHOOK_QUEUE_NAME, { connection: queueConnection })
  : null;

const dlqQueue = queueConnection
  ? new Queue(DLQ_QUEUE_NAME, { connection: queueConnection })
  : null;

async function enqueueWebhookDelivery(eventPayload, endpoint) {
  if (!webhookQueue) {
    throw new Error('Webhook queue is not configured (REDIS_URL missing).');
  }

  const jobData = {
    event_id: eventPayload.event_id,
    event_type: eventPayload.event_type,
    invoice_id: eventPayload.invoice_id,
    tenant_id: eventPayload.tenant_id,
    endpoint_id: endpoint.id,
    target_url: endpoint.target_url,
    signing_secret: endpoint.signing_secret,
    data: eventPayload,
  };

  return webhookQueue.add(eventPayload.event_type, jobData, {
    jobId: `${eventPayload.event_id}-${endpoint.id}`,
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: 100,
    removeOnFail: false,
  });
}

async function closeQueues() {
  if (webhookQueue) {
    await webhookQueue.close();
  }
  if (dlqQueue) {
    await dlqQueue.close();
  }
  if (queueConnection) {
    if (queueConnection.status === 'ready') {
      await queueConnection.quit();
    } else {
      queueConnection.disconnect();
    }
  }
}

module.exports = {
  WEBHOOK_QUEUE_NAME,
  DLQ_QUEUE_NAME,
  createRedisConnection,
  webhookQueue,
  dlqQueue,
  enqueueWebhookDelivery,
  closeQueues,
};
