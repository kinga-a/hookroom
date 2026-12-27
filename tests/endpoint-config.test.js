import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeEndpointSecrets, validateEndpointList } from '../cloud-functions/_lib/state.js';

const previous = {
  id: 'ep_test01',
  name: 'Demo',
  slug: 'demo',
  secret: 'whsec_old',
  signatureConfig: {
    mode: 'timestamp-dot',
    algorithm: 'sha256',
    encoding: 'auto',
    signatureHeader: 'x-ddblog-signature',
    timestampHeader: 'x-ddblog-timestamp',
    timestampUnit: 's',
    signedPayloadTemplate: '',
    toleranceSec: 300,
    replayProtection: false,
  },
};

test('signatureConfig is normalized and preserved when client omits it', () => {
  const [endpoint] = validateEndpointList(
    [{ id: previous.id, name: 'Demo renamed', slug: 'demo' }],
    [previous],
  );

  assert.equal(endpoint.name, 'Demo renamed');
  assert.equal(endpoint.signatureConfig.mode, 'timestamp-dot');
  assert.equal(endpoint.signatureConfig.timestampHeader, 'x-ddblog-timestamp');

  const [merged] = mergeEndpointSecrets([endpoint], [previous]);
  assert.equal(merged.secret, 'whsec_old');
  assert.equal(merged.signatureConfig.mode, 'timestamp-dot');
});

test('invalid signatureConfig values fall back to safe defaults', () => {
  const [endpoint] = validateEndpointList([{
    id: 'ep_test02',
    name: 'Bad config',
    slug: 'bad-config',
    signatureConfig: {
      mode: 'unknown',
      encoding: 'mystery',
      timestampUnit: 'parsec',
      signatureHeader: 'bad header',
      toleranceSec: -5,
      signedPayloadTemplate: '{{unknown}}',
    },
  }]);

  assert.equal(endpoint.signatureConfig.mode, 'auto');
  assert.equal(endpoint.signatureConfig.encoding, 'auto');
  assert.equal(endpoint.signatureConfig.timestampUnit, 'auto');
  assert.equal(endpoint.signatureConfig.signatureHeader, '');
  assert.equal(endpoint.signatureConfig.toleranceSec, 300);
  assert.equal(endpoint.signatureConfig.signedPayloadTemplate, '');
});
