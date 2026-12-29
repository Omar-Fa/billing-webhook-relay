'use strict';

require('dotenv').config();

const express = require('express');
const Redis = require('ioredis');
const { pool } = require('./db/pool');
const { requireApiKey } = require('./middleware/auth');
const invoicesRouter = require('./routes/invoices');
const dlqRouter = require('./routes/dlq');
const metricsRouter = require('./routes/metrics');
const { closeQueues } = require('./queues/webhookQueue');
const { startWebhookWorker } = require('./worker');

const PORT = Number(process.env.PORT) || 3000;
const REDIS_URL = process.env.REDIS_URL;

const redis = REDIS_URL
  ? new Redis(REDIS_URL, {
      connectTimeout: 2000,
      commandTimeout: 2000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    })
  : null;

if (redis) {
  redis.on('error', (err) => {
    console.error('Redis client error:', err.message);
  });
}

async function checkPostgres() {
  if (!pool) return false;
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    console.error('PostgreSQL health check failed:', err.message);
    return false;
  }
}

async function checkRedis() {
  if (!redis) return false;
  try {
    const result = await redis.ping();
    return result === 'PONG';
  } catch (err) {
    console.error('Redis health check failed:', err.message);
    return false;
  }
}

const app = express();
app.use(express.json());

app.get('/health', async (_req, res) => {
  const [postgresUp, redisUp] = await Promise.all([
    checkPostgres(),
    checkRedis(),
  ]);

  const healthy = postgresUp && redisUp;

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    postgres: postgresUp ? 'up' : 'down',
    redis: redisUp ? 'up' : 'down',
  });
});

app.post('/mock-receiver', (req, res) => {
  const failQuery = String(req.query.fail || '').toLowerCase() === 'true';
  const failHeader =
    String(req.get('X-Simulate-Fail') || '').toLowerCase() === 'true';

  const eventType = req.get('X-Webhook-Event') || 'unknown';
  const eventId = req.get('X-Webhook-Event-Id') || 'unknown';
  const signature = req.get('X-Webhook-Signature') || 'missing';
  const attempt = req.get('X-Webhook-Attempt') || 'unknown';

  if (failQuery || failHeader) {
    console.log(
      `[mock-receiver] Simulating 500 failure (event=${eventType}, id=${eventId}, attempt=${attempt})`
    );
    return res
      .status(500)
      .json({ error: 'Simulated webhook receiver failure.' });
  }

  console.log(
    `[mock-receiver] Received webhook (event=${eventType}, id=${eventId}, attempt=${attempt}, signature=${signature}):`,
    JSON.stringify(req.body)
  );

  return res.status(200).json({ received: true });
});

app.use('/api', requireApiKey);
app.use('/api/invoices', invoicesRouter);
app.use('/api/dlq', dlqRouter);
app.use('/api/metrics', metricsRouter);

app.use((_req, res) => {
  return res.status(404).json({ error: 'Not found.' });
});

app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON payload.' });
  }

  const statusCode =
    Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;

  if (statusCode >= 500) {
    console.error('Unhandled error:', err.message);
  }

  const message = statusCode >= 500 ? 'Internal server error.' : err.message;
  return res.status(statusCode).json({ error: message });
});

const webhookWorker = startWebhookWorker();

const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  let exitCode = 0;

  try {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    console.error('Error closing HTTP server:', err.message);
    exitCode = 1;
  }

  if (webhookWorker) {
    try {
      await webhookWorker.close();
    } catch (err) {
      console.error('Error closing webhook worker:', err.message);
      exitCode = 1;
    }
  }

  try {
    await closeQueues();
  } catch (err) {
    console.error('Error closing BullMQ queues:', err.message);
    exitCode = 1;
  }

  if (pool) {
    try {
      await pool.end();
    } catch (err) {
      console.error('Error closing PostgreSQL pool:', err.message);
      exitCode = 1;
    }
  }

  if (redis) {
    try {
      if (redis.status === 'ready') {
        await redis.quit();
      } else {
        redis.disconnect();
      }
    } catch (err) {
      console.error('Error closing Redis client:', err.message);
      redis.disconnect();
      exitCode = 1;
    }
  }

  process.exit(exitCode);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
