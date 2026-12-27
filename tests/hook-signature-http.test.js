import { createHmac } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleHook } from '../cloud-functions/_lib/app.js';
import { EVENT_INDEX_KEY } from '../cloud-functions/_lib/event-store.js';

const secret = 'http-test-secret';
const rawBody = JSON.stringify({ event: 'comment_pending', title: '测试' });

function sign(timestamp, body = rawBody) {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

function createStore(signatureConfig) {
  const data = new Map();
  const endpoint = {
    id: 'ep_test01',
    slug: 'ddblog-test',
    name: 'ddblog',
    active: true,
    secret,
    channelIds: [],
    signatureConfig,
  };
  data.set('state.json', {
    version: 2,
    endpoints: [endpoint],
    groups: [],
    channels: [],
    apiKeys: [],
    auth: null,
    backup: { webdav: { url: '', username: '', password: '', path: 'backup.json' } },
    internalSecret: 'internal-secret',
  });

  return {
    endpoint,
    read: async () => data.get('state.json') ?? null,
    write: async (state) => data.set('state.json', state),
    readKey: async (key) => data.get(key) ?? null,
    writeKey: async (key, value) => data.set(key, value),
    deleteKey: async (key) => data.delete(key),
  };
}

function request({ timestamp, signature, body = rawBody }) {
  return new Request('http://localhost/hook/ddblog-test', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-ddblog-timestamp': String(timestamp),
      'x-ddblog-signature': `sha256=${signature}`,
    },
    body,
  });
}

test('invalid hook signature is saved, returns 401 and does not attach forwarding', async () => {
  const store = createStore({ mode: 'timestamp-dot', toleranceSec: 300 });
  const expiredTimestamp = Math.floor(Date.now() / 1000) - 301;

  const response = await handleHook(
    request({ timestamp: expiredTimestamp, signature: sign(expiredTimestamp) }),
    store,
  );

  assert.equal(response.status, 401);
  const payload = await response.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'TIMESTAMP_EXPIRED');
  assert.match(payload.detail, /时间戳/);

  const index = await store.readKey(EVENT_INDEX_KEY);
  assert.equal(index.summaries.length, 1);
  assert.equal(index.summaries[0].signatureValid, false);

  const shard = await store.readKey(index.summaries[0].shard);
  const event = shard.events[0];
  assert.equal(event.signatureValid, false);
  assert.equal(event.signatureScheme, 'timestamp-dot');
  assert.equal(event.signatureErrorCode, 'TIMESTAMP_EXPIRED');
  assert.deepEqual(event.forwarding, []);
});

test('valid ddblog hook signature returns 200 and records scheme', async () => {
  const store = createStore({ mode: 'auto', toleranceSec: 300 });
  const timestamp = Math.floor(Date.now() / 1000);

  const response = await handleHook(
    request({ timestamp, signature: sign(timestamp) }),
    store,
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);

  const index = await store.readKey(EVENT_INDEX_KEY);
  const shard = await store.readKey(index.summaries[0].shard);
  const event = shard.events[0];
  assert.equal(event.signatureValid, true);
  assert.equal(event.signatureScheme, 'ddblog');
  assert.equal(event.signatureHeader, 'x-ddblog-signature');
});
