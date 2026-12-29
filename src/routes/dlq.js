'use strict';

const express = require('express');
const { dlqQueue } = require('../queues/webhookQueue');

const router = express.Router();

router.get('/', async (req, res) => {
  if (!dlqQueue) {
    return res.status(503).json({ error: 'Dead letter queue is not configured.' });
  }

  const jobs = await dlqQueue.getJobs(
    ['waiting', 'delayed', 'active', 'failed', 'completed'],
    0,
    100,
    false
  );

  const deadLetters = jobs
    .filter((job) => job && job.data && job.data.tenant_id === req.tenant.id)
    .map((job) => ({
      dlq_job_id: job.id,
      original_job_id: job.data.original_job_id,
      event_id: job.data.event_id,
      event_type: job.data.event_type,
      invoice_id: job.data.invoice_id,
      endpoint_id: job.data.endpoint_id,
      target_url: job.data.target_url,
      attempts_made: job.data.attempts_made,
      max_attempts: job.data.max_attempts,
      last_error: job.data.last_error,
      failed_at: job.data.failed_at,
      payload: job.data.payload,
    }));

  return res.status(200).json({
    count: deadLetters.length,
    dead_letters: deadLetters,
  });
});

module.exports = router;
