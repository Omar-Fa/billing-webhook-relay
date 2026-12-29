'use strict';

const fs = require('fs');
const path = require('path');
const { pool } = require('./pool');

async function migrate() {
  if (!pool) {
    throw new Error('DATABASE_URL is not set.');
  }

  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');

  try {
    await pool.query(sql);
    console.log('Database migration completed successfully.');
  } finally {
    await pool.end();
  }
}

migrate().catch((err) => {
  console.error('Database migration failed:', err.message);
  process.exitCode = 1;
});
