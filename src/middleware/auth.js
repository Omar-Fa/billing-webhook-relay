'use strict';

const crypto = require('crypto');
const { pool } = require('../db/pool');

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function hashesMatch(hashA, hashB) {
  if (typeof hashA !== 'string' || typeof hashB !== 'string') {
    return false;
  }
  const bufA = Buffer.from(hashA, 'hex');
  const bufB = Buffer.from(hashB, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

async function requireApiKey(req, res, next) {
  if (!pool) {
    return res.status(500).json({ error: 'Database is not configured.' });
  }

  const rawKey = req.get('X-API-Key');
  if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
    return res.status(401).json({ error: 'Missing X-API-Key header.' });
  }

  const keyHash = hashApiKey(rawKey.trim());

  const result = await pool.query(
    `SELECT
       ak.id AS api_key_id,
       ak.key_prefix,
       ak.key_hash,
       t.id AS tenant_id,
       t.name AS tenant_name,
       t.slug AS tenant_slug
     FROM api_keys ak
     INNER JOIN tenants t ON t.id = ak.tenant_id
     WHERE ak.key_hash = $1
       AND ak.is_active = TRUE
       AND t.is_active = TRUE
     LIMIT 1`,
    [keyHash]
  );

  if (result.rows.length === 0 || !hashesMatch(result.rows[0].key_hash, keyHash)) {
    return res.status(401).json({ error: 'Invalid or inactive API key.' });
  }

  const row = result.rows[0];
  req.tenant = {
    id: row.tenant_id,
    name: row.tenant_name,
    slug: row.tenant_slug,
  };
  req.apiKey = {
    id: row.api_key_id,
    prefix: row.key_prefix,
  };

  return next();
}

module.exports = { requireApiKey };
