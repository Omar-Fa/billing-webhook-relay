'use strict';

const express = require('express');
const { pool } = require('../db/pool');
const { dlqQueue } = require('../queues/webhookQueue');

const router = express.Router();

router.get('/', async (req, res) => {
  if (!pool) {
    return res.status(500).json({ error: 'Database is not configured.' });
  }
  if (!dlqQueue) {
    return res
      .status(503)
      .json({ error: 'Dead letter queue is not configured.' });
  }

  const [deliveryStatsResult, invoiceStatsResult, dlqJobs] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*)::int AS total_deliveries,
         COUNT(*) FILTER (WHERE dl.status_code BETWEEN 200 AND 299)::int AS successful_deliveries,
         COUNT(*) FILTER (WHERE dl.status_code IS NULL OR dl.status_code NOT BETWEEN 200 AND 299)::int AS failed_deliveries,
         COALESCE(ROUND(AVG(dl.latency_ms))::int, 0) AS avg_latency_ms
       FROM delivery_logs dl
       INNER JOIN invoices i ON i.id = dl.invoice_id
       WHERE i.tenant_id = $1`,
      [req.tenant.id]
    ),
    pool.query(
      `SELECT status, COUNT(*)::int AS count
       FROM invoices
       WHERE tenant_id = $1
       GROUP BY status`,
      [req.tenant.id]
    ),
    dlqQueue.getJobs(
      ['waiting', 'delayed', 'active', 'failed', 'completed'],
      0,
      -1,
      false
    ),
  ]);

  const deliveryStats = deliveryStatsResult.rows[0];
  const totalDeliveries = deliveryStats.total_deliveries;
  const successfulDeliveries = deliveryStats.successful_deliveries;
  const failedDeliveries = deliveryStats.failed_deliveries;
  const successRatePct =
    totalDeliveries > 0
      ? Math.round((successfulDeliveries / totalDeliveries) * 10000) / 100
      : 0;

  const invoicesByStatus = {
    pending: 0,
    paid: 0,
    failed: 0,
  };
  for (const row of invoiceStatsResult.rows) {
    if (Object.prototype.hasOwnProperty.call(invoicesByStatus, row.status)) {
      invoicesByStatus[row.status] = row.count;
    }
  }

  const dlqCount = dlqJobs.filter(
    (job) => job && job.data && job.data.tenant_id === req.tenant.id
  ).length;

  return res.status(200).json({
    total_deliveries: totalDeliveries,
    successful_deliveries: successfulDeliveries,
    failed_deliveries: failedDeliveries,
    success_rate_pct: successRatePct,
    avg_latency_ms: deliveryStats.avg_latency_ms,
    dlq_count: dlqCount,
    invoices_by_status: invoicesByStatus,
  });
});

module.exports = router;
