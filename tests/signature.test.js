'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { signPayload, verifySignature } = require('../src/utils/signature');

test('signPayload produces deterministic HMAC-SHA256 hex digest', () => {
  const body = JSON.stringify({ event_type: 'invoice.paid', amount_cents: 4900 });
  const secret = 'whsec_test_secret_value';

  const expected = crypto
    .createHmac('sha256', secret)
    .update(body, 'utf8')
    .digest('hex');

  assert.equal(signPayload(body, secret), expected);
  assert.equal(signPayload(body, secret), expected);
});

test('signPayload throws TypeError on invalid inputs', () => {
  assert.throws(() => signPayload(123, 'whsec_valid'), TypeError);
  assert.throws(() => signPayload('{}', ''), TypeError);
  assert.throws(() => signPayload('{}', null), TypeError);
});

test('verifySignature accepts valid raw hex and sha256= prefixed signatures', () => {
  const body = '{"event_id":"evt_1","amount_cents":2500}';
  const secret = 'whsec_verify_secret';
  const sig = signPayload(body, secret);

  assert.equal(verifySignature(body, secret, sig), true);
  assert.equal(verifySignature(body, secret, `sha256=${sig}`), true);
});

test('verifySignature rejects tampered payload, wrong secret, or malformed headers', () => {
  const body = '{"event_id":"evt_1","amount_cents":2500}';
  const secret = 'whsec_verify_secret';
  const sig = signPayload(body, secret);

  assert.equal(verifySignature('{"event_id":"evt_1","amount_cents":9999}', secret, sig), false);
  assert.equal(verifySignature(body, 'whsec_other_secret', sig), false);
  assert.equal(verifySignature(body, secret, ''), false);
  assert.equal(verifySignature(body, secret, null), false);
  assert.equal(verifySignature(body, secret, 'not-hex'), false);
  assert.equal(verifySignature(body, secret, sig.slice(0, -2)), false);
});
