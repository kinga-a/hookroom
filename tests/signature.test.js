import { createHmac } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSignedPayload,
  normalizeSignatureConfig,
  verifyWebhookSignature,
} from '../cloud-functions/_lib/signature.js';

const secret = 'test-secret';
const timestamp = 1766836800;
const rawBody = JSON.stringify({ event: 'test', title: '消息通知测试', body: 'hello' });
const now = timestamp * 1000;

function hmacHex(payload, key = secret) {
  return createHmac('sha256', key).update(payload).digest('hex');
}

function ddblogHeaders(body = rawBody, ts = String(timestamp), key = secret) {
  const signature = hmacHex(`${ts}.${body}`, key);
  return {
    'X-Ddblog-Event': 'comment_pending',
    'X-Ddblog-Timestamp': ts,
    'X-Ddblog-Signature': `sha256=${signature}`,
    'Content-Type': 'application/json',
  };
}

test('ddblog timestamp-dot signature passes and reports scheme/header', () => {
  const result = verifyWebhookSignature(rawBody, ddblogHeaders(), secret, { now });
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'ddblog');
  assert.equal(result.header, 'x-ddblog-signature');
  assert.equal(result.timestamp, String(timestamp));
});

test('ddblog body tampering fails with SIGNATURE_MISMATCH', () => {
  const result = verifyWebhookSignature(`${rawBody} `, ddblogHeaders(), secret, { now });
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'SIGNATURE_MISMATCH');
  assert.equal(result.scheme, 'ddblog');
});

test('ddblog wrong secret fails', () => {
  const result = verifyWebhookSignature(rawBody, ddblogHeaders(rawBody, String(timestamp), 'wrong'), secret, { now });
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'SIGNATURE_MISMATCH');
});

test('expired timestamp returns TIMESTAMP_EXPIRED', () => {
  const result = verifyWebhookSignature(rawBody, ddblogHeaders(), secret, {
    now: (timestamp + 301) * 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'TIMESTAMP_EXPIRED');
  assert.equal(result.timestampHeader, 'x-ddblog-timestamp');
});

test('millisecond timestamp passes under explicit ms unit', () => {
  const ms = timestamp * 1000;
  const headers = ddblogHeaders(rawBody, String(ms));
  const result = verifyWebhookSignature(rawBody, headers, secret, {
    now: ms,
    signatureConfig: { mode: 'timestamp-dot', timestampUnit: 'ms' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'timestamp-dot');
});

test('GitHub raw sha256 signature still passes', () => {
  const headers = {
    'X-Hub-Signature-256': `sha256=${hmacHex(rawBody)}`,
  };
  const result = verifyWebhookSignature(rawBody, headers, secret);
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'github');
});

test('generic X-Signature raw signature still passes', () => {
  const headers = { 'X-Signature': `sha256=${hmacHex(rawBody)}` };
  const result = verifyWebhookSignature(rawBody, headers, secret);
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'raw');
});

test('Stripe t,v1 signature still passes', () => {
  const signature = hmacHex(`${timestamp}.${rawBody}`);
  const headers = { 'Stripe-Signature': `t=${timestamp},v1=${signature}` };
  const result = verifyWebhookSignature(rawBody, headers, secret, { now });
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'stripe');
});

test('Shopify base64 signature still passes', () => {
  const signature = createHmac('sha256', secret).update(rawBody).digest('base64');
  const headers = { 'X-Shopify-Hmac-Sha256': signature };
  const result = verifyWebhookSignature(rawBody, headers, secret);
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'shopify');
});

test('Slack v0 timestamp signature passes', () => {
  const payload = `v0:${timestamp}:${rawBody}`;
  const headers = {
    'X-Slack-Request-Timestamp': String(timestamp),
    'X-Slack-Signature': `v0=${hmacHex(payload)}`,
  };
  const result = verifyWebhookSignature(rawBody, headers, secret, { now });
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'slack');
});

test('missing signature returns MISSING_SIGNATURE', () => {
  const result = verifyWebhookSignature(rawBody, {}, secret);
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'MISSING_SIGNATURE');
});

test('malformed hex returns MALFORMED_SIGNATURE', () => {
  const result = verifyWebhookSignature(rawBody, { 'X-Signature': 'sha256=not-a-hex-digest' }, secret);
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'MALFORMED_SIGNATURE');
});

test('hex with wrong length returns MALFORMED_SIGNATURE', () => {
  const result = verifyWebhookSignature(rawBody, { 'X-Signature': 'sha256=abc123' }, secret);
  assert.equal(result.ok, false);
  assert.equal(result.reasonCode, 'MALFORMED_SIGNATURE');
});

test('empty secret skips verification', () => {
  const result = verifyWebhookSignature(rawBody, {}, '');
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.reasonCode, 'SECRET_EMPTY');
});

test('explicit custom template renders raw body bytes without JSON reserialization', () => {
  const template = 'sign:{{timestamp}}:{{body}}';
  const signedPayload = buildSignedPayload(rawBody, {
    mode: 'custom',
    timestamp: String(timestamp),
    template,
  });
  assert.equal(signedPayload.toString('utf8'), `sign:${timestamp}:${rawBody}`);

  const headers = {
    'X-Custom-Signature': hmacHex(`sign:${timestamp}:${rawBody}`),
    'X-Custom-Timestamp': String(timestamp),
  };
  const result = verifyWebhookSignature(rawBody, headers, secret, {
    now,
    signatureConfig: {
      mode: 'custom',
      signatureHeader: 'x-custom-signature',
      timestampHeader: 'x-custom-timestamp',
      signedPayloadTemplate: template,
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.scheme, 'custom');
});

test('normalizeSignatureConfig rejects unknown mode, headers and template placeholders', () => {
  const config = normalizeSignatureConfig({
    mode: 'nope',
    encoding: 'nope',
    timestampUnit: 'nope',
    signatureHeader: 'bad header name',
    timestampHeader: 'x-ok',
    toleranceSec: 999999,
    signedPayloadTemplate: '{{timestamp}}.{{body}}{{evil}}',
  });
  assert.equal(config.mode, 'auto');
  assert.equal(config.encoding, 'auto');
  assert.equal(config.timestampUnit, 'auto');
  assert.equal(config.signatureHeader, '');
  assert.equal(config.timestampHeader, 'x-ok');
  assert.equal(config.toleranceSec, 300);
  assert.equal(config.signedPayloadTemplate, '');
});
