'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const poolPath = path.resolve(__dirname, '../src/db/pool.js');
const authPath = path.resolve(__dirname, '../src/middleware/auth.js');

function loadAuthWithPool(mockPool) {
  delete require.cache[authPath];
  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: mockPool },
  };
  return require(authPath).requireApiKey;
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createMockReq(apiKey) {
  return {
    get(header) {
      return header.toLowerCase() === 'x-api-key' ? apiKey : undefined;
    },
  };
}

test('requireApiKey returns 500 when database pool is not configured', async () => {
  const requireApiKey = loadAuthWithPool(null);
  const req = createMockReq('bwr_test_key');
  const res = createMockRes();
  let nextCalled = false;

  await requireApiKey(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 500);
  assert.equal(nextCalled, false);
});

test('requireApiKey returns 401 when X-API-Key header is missing or blank', async () => {
  const requireApiKey = loadAuthWithPool({ query: async () => ({ rows: [] }) });

  for (const key of [undefined, '', '   ']) {
    const req = createMockReq(key);
    const res = createMockRes();
    let nextCalled = false;

    await requireApiKey(req, res, () => {
      nextCalled = true;
    });

    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
  }
});

test('requireApiKey returns 401 when API key is unknown or inactive', async () => {
  const requireApiKey = loadAuthWithPool({ query: async () => ({ rows: [] }) });
  const req = createMockReq('bwr_live_unknown');
  const res = createMockRes();
  let nextCalled = false;

  await requireApiKey(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('requireApiKey attaches tenant and apiKey and calls next for valid active key', async () => {
  const rawKey = 'bwr_live_valid_example_key';
  const expectedHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const capturedParams = [];

  const mockPool = {
    async query(_sql, params) {
      capturedParams.push(params);
      return {
        rows: [
          {
            api_key_id: 'key-1',
            key_prefix: 'bwr_live_valid_e',
            key_hash: expectedHash,
            tenant_id: 'tenant-1',
            tenant_name: 'Demo Corp',
            tenant_slug: 'demo-corp',
          },
        ],
      };
    },
  };

  const requireApiKey = loadAuthWithPool(mockPool);
  const req = createMockReq(`  ${rawKey}  `);
  const res = createMockRes();
  let nextCalled = false;

  await requireApiKey(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.deepEqual(capturedParams[0], [expectedHash]);
  assert.deepEqual(req.tenant, {
    id: 'tenant-1',
    name: 'Demo Corp',
    slug: 'demo-corp',
  });
  assert.deepEqual(req.apiKey, {
    id: 'key-1',
    prefix: 'bwr_live_valid_e',
  });
});
