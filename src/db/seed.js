'use strict';

const crypto = require('crypto');
const { pool } = require('./pool');

const DEMO_TENANT_NAME = 'Demo Corp';
const DEMO_TENANT_SLUG = 'demo-corp';
const DEMO_WEBHOOK_URL = 'http://localhost:3000/mock-receiver';
const DEMO_INVOICES = [
  { amount_cents: 4900, currency: 'USD' },
  { amount_cents: 12900, currency: 'USD' },
];

async function seed() {
  if (!pool) {
    throw new Error('DATABASE_URL is not set.');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Demo tenant (idempotent by unique slug)
    const tenantResult = await client.query(
      `INSERT INTO tenants (name, slug, is_active)
       VALUES ($1, $2, TRUE)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id, name, slug`,
      [DEMO_TENANT_NAME, DEMO_TENANT_SLUG]
    );
    const tenant = tenantResult.rows[0];
    console.log(`Tenant ready: ${tenant.name} (slug: ${tenant.slug}, id: ${tenant.id})`);

    // 2. Active API key (create once; never store or re-print raw key)
    const existingKeyResult = await client.query(
      `SELECT id, key_prefix
       FROM api_keys
       WHERE tenant_id = $1 AND is_active = TRUE
       ORDER BY created_at ASC
       LIMIT 1`,
      [tenant.id]
    );

    let generatedRawKey = null;

    if (existingKeyResult.rows.length === 0) {
      generatedRawKey = `bwr_live_${crypto.randomBytes(24).toString('hex')}`;
      const keyPrefix = generatedRawKey.slice(0, 16);
      const keyHash = crypto
        .createHash('sha256')
        .update(generatedRawKey)
        .digest('hex');

      await client.query(
        `INSERT INTO api_keys (tenant_id, key_prefix, key_hash, is_active)
         VALUES ($1, $2, $3, TRUE)`,
        [tenant.id, keyPrefix, keyHash]
      );
      console.log(`API key created (prefix: ${keyPrefix}).`);
    } else {
      console.log(
        `API key already exists (prefix: ${existingKeyResult.rows[0].key_prefix}). Skipping creation.`
      );
    }

    // 3. Active webhook endpoint
    const existingEndpointResult = await client.query(
      `SELECT id, target_url
       FROM webhook_endpoints
       WHERE tenant_id = $1 AND target_url = $2 AND is_active = TRUE
       ORDER BY created_at ASC
       LIMIT 1`,
      [tenant.id, DEMO_WEBHOOK_URL]
    );

    if (existingEndpointResult.rows.length === 0) {
      const signingSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
      const endpointResult = await client.query(
        `INSERT INTO webhook_endpoints (tenant_id, target_url, signing_secret, is_active)
         VALUES ($1, $2, $3, TRUE)
         RETURNING id, target_url`,
        [tenant.id, DEMO_WEBHOOK_URL, signingSecret]
      );
      console.log(
        `Webhook endpoint created: ${endpointResult.rows[0].target_url} (id: ${endpointResult.rows[0].id})`
      );
    } else {
      console.log(
        `Webhook endpoint already exists: ${existingEndpointResult.rows[0].target_url} (id: ${existingEndpointResult.rows[0].id}). Skipping creation.`
      );
    }

    // 4. Two pending invoices (only insert if demo tenant has none yet)
    const existingInvoicesResult = await client.query(
      `SELECT id, amount_cents, currency, status
       FROM invoices
       WHERE tenant_id = $1
       ORDER BY created_at ASC, amount_cents ASC`,
      [tenant.id]
    );

    if (existingInvoicesResult.rows.length === 0) {
      for (const inv of DEMO_INVOICES) {
        const invResult = await client.query(
          `INSERT INTO invoices (tenant_id, amount_cents, currency, status)
           VALUES ($1, $2, $3, 'pending')
           RETURNING id, amount_cents, currency, status`,
          [tenant.id, inv.amount_cents, inv.currency]
        );
        const created = invResult.rows[0];
        console.log(
          `Invoice created: id=${created.id}, amount_cents=${created.amount_cents}, currency=${created.currency}, status=${created.status}`
        );
      }
    } else {
      console.log(
        `Invoices already exist for ${tenant.slug} (${existingInvoicesResult.rows.length} found). Skipping creation.`
      );
    }

    await client.query('COMMIT');

    if (generatedRawKey) {
      console.log('\nSave this API key now (it will NOT be shown again):');
      console.log(`X-API-Key: ${generatedRawKey}\n`);
    }

    console.log('Seed completed successfully.');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

seed().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exitCode = 1;
});
