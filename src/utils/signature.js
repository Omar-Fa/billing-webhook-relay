'use strict';

const crypto = require('crypto');

function signPayload(rawBody, signingSecret) {
  if (typeof rawBody !== 'string') {
    throw new TypeError('rawBody must be a string.');
  }
  if (typeof signingSecret !== 'string' || signingSecret.length === 0) {
    throw new TypeError('signingSecret must be a non-empty string.');
  }

  return crypto
    .createHmac('sha256', signingSecret)
    .update(rawBody, 'utf8')
    .digest('hex');
}

function verifySignature(rawBody, signingSecret, signatureHeader) {
  if (typeof signatureHeader !== 'string' || signatureHeader.length === 0) {
    return false;
  }

  const normalized = signatureHeader.startsWith('sha256=')
    ? signatureHeader.slice('sha256='.length)
    : signatureHeader;

  const expected = signPayload(rawBody, signingSecret);

  const expectedBuf = Buffer.from(expected, 'hex');
  const receivedBuf = Buffer.from(normalized, 'hex');

  if (expectedBuf.length === 0 || expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

module.exports = { signPayload, verifySignature };
