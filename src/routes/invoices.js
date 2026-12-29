'use strict';

const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db/pool');
const { enqueueWebhookDelivery } = require('../queues/webhookQueue');

const router = express.Router();

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildPaidEvent(invoice) {
  return {
    event_id: crypto.randomUUID(),
    event_type: 'invoice.paid',
    invoice_id: invoice.id,
    tenant_id: invoice.tenant_id,
    amount_cents: invoice.amount_cents,
    currency: invoice.currency,
    paid_at: invoice.paid_at,
  };
}

router.get('/', async (req, res) => {
  const result = await pool.query(
    `SELECT id, tenant_id, amount_cents, currency, status, idempotency_key, paid_at, created_at
     FROM invoices
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [req.tenant.id]
  );

  return res.status(200).json({ invoices: result.rows });
});

router.post('/:id/pay', async (req, res) => {
  const invoiceId = req.params.id;
  if (!UUID_REGEX.test(invoiceId)) {
    return res
      .status(400)
      .json({ error: 'Invalid invoice ID format. Expected a UUID.' });
  }

  const rawIdempotencyKey = req.get('Idempotency-Key');
  let idempotencyKey = null;
  if (rawIdempotencyKey !== undefined) {
    idempotencyKey = rawIdempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      return res
        .status(400)
        .json({ error: 'Idempotency-Key header cannot be empty.' });
    }
  }

  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    if (idempotencyKey) {
      const existingByKeyResult = await client.query(
        `SELECT id, tenant_id, amount_cents, currency, status, idempotency_key, paid_at, created_at
         FROM invoices
         WHERE idempotency_key = $1
         FOR UPDATE`,
        [idempotencyKey]
      );

      if (existingByKeyResult.rows.length > 0) {
        const keyOwner = existingByKeyResult.rows[0];
        if (keyOwner.tenant_id !== req.tenant.id) {
          await client.query('ROLLBACK');
          inTransaction = false;
          return res
            .status(409)
            .json({ error: 'Idempotency-Key conflicts with another invoice.' });
        }
        if (keyOwner.id !== invoiceId) {
          await client.query('ROLLBACK');
          inTransaction = false;
          return res.status(409).json({
            error:
              'Idempotency-Key has already been used for a different invoice.',
          });
        }
        if (keyOwner.status === 'paid') {
          await client.query('COMMIT');
          inTransaction = false;
          return res.status(200).json({
            invoice: keyOwner,
            idempotent_replay: true,
          });
        }
      }
    }

    const invoiceResult = await client.query(
      `SELECT id, tenant_id, amount_cents, currency, status, idempotency_key, paid_at, created_at
       FROM invoices
       WHERE id = $1 AND tenant_id = $2
       FOR UPDATE`,
      [invoiceId, req.tenant.id]
    );

    if (invoiceResult.rows.length === 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(404).json({ error: 'Invoice not found.' });
    }

    const invoice = invoiceResult.rows[0];

    if (invoice.status === 'paid') {
      if (idempotencyKey && invoice.idempotency_key === idempotencyKey) {
        await client.query('COMMIT');
        inTransaction = false;
        return res.status(200).json({
          invoice,
          idempotent_replay: true,
        });
      }
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({ error: 'Invoice is already paid.' });
    }

    if (invoice.status !== 'pending') {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({
        error: `Invoice cannot be paid from status '${invoice.status}'.`,
      });
    }

    const updatedResult = await client.query(
      `UPDATE invoices
       SET status = 'paid',
           paid_at = NOW(),
           idempotency_key = COALESCE($1, idempotency_key)
       WHERE id = $2 AND tenant_id = $3
       RETURNING id, tenant_id, amount_cents, currency, status, idempotency_key, paid_at, created_at`,
      [idempotencyKey, invoiceId, req.tenant.id]
    );

    const updatedInvoice = updatedResult.rows[0];
    await client.query('COMMIT');
    inTransaction = false;

    const event = buildPaidEvent(updatedInvoice);

    const endpointsResult = await pool.query(
      `SELECT id, target_url, signing_secret
       FROM webhook_endpoints
       WHERE tenant_id = $1 AND is_active = TRUE`,
      [req.tenant.id]
    );

    let webhooksEnqueued = 0;
    let webhookEnqueueFailures = 0;

    for (const endpoint of endpointsResult.rows) {
      try {
        await enqueueWebhookDelivery(event, endpoint);
        webhooksEnqueued += 1;
      } catch (enqueueErr) {
        webhookEnqueueFailures += 1;
        console.error(
          `Failed to enqueue webhook for endpoint ${endpoint.id}:`,
          enqueueErr.message
        );
      }
    }

    const responseBody = {
      invoice: updatedInvoice,
      event,
      idempotent_replay: false,
      webhooks_enqueued: webhooksEnqueued,
    };

    if (webhookEnqueueFailures > 0) {
      responseBody.webhook_enqueue_failures = webhookEnqueueFailures;
    }

    return res.status(200).json(responseBody);
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('Transaction rollback error:', rollbackErr.message);
      }
    }

    // Handle concurrent race on unique idempotency_key
    if (err.code === '23505' && idempotencyKey) {
      const winnerResult = await client.query(
        `SELECT id, tenant_id, amount_cents, currency, status, idempotency_key, paid_at, created_at
         FROM invoices
         WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (winnerResult.rows.length > 0) {
        const winner = winnerResult.rows[0];
        if (
          winner.tenant_id === req.tenant.id &&
          winner.id === invoiceId &&
          winner.status === 'paid'
        ) {
          return res.status(200).json({
            invoice: winner,
            idempotent_replay: true,
          });
        }
        return res.status(409).json({
          error:
            'Idempotency-Key has already been used for a different invoice.',
        });
      }
    }

    throw err;
  } finally {
    client.release();
  }
});

module.exports = router;
