import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADERS = [
  'x-ddblog-signature',
  'x-hub-signature-256',
  'x-signature-256',
  'x-signature',
  'x-webhook-signature',
  'x-shopify-hmac-sha256',
  'x-slack-signature',
  'stripe-signature',
];

export const SIGNATURE_MODES = [
  'auto',
  'raw',
  'timestamp-dot',
  'stripe',
  'slack',
  'custom',
];

export const SIGNATURE_ENCODINGS = ['auto', 'hex', 'base64'];
export const TIMESTAMP_UNITS = ['auto', 's', 'ms'];

export const DEFAULT_SIGNATURE_CONFIG = Object.freeze({
  mode: 'auto',
  algorithm: 'sha256',
  encoding: 'auto',
  signatureHeader: '',
  timestampHeader: '',
  timestampUnit: 'auto',
  signedPayloadTemplate: '',
  toleranceSec: 300,
  replayProtection: false,
});

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function normalizeSignatureConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const mode = SIGNATURE_MODES.includes(source.mode) ? source.mode : DEFAULT_SIGNATURE_CONFIG.mode;
  const encoding = SIGNATURE_ENCODINGS.includes(source.encoding)
    ? source.encoding
    : DEFAULT_SIGNATURE_CONFIG.encoding;
  const timestampUnit = TIMESTAMP_UNITS.includes(source.timestampUnit)
    ? source.timestampUnit
    : DEFAULT_SIGNATURE_CONFIG.timestampUnit;

  const cleanHeader = (value) => {
    const header = typeof value === 'string' ? value.trim().toLowerCase().slice(0, 128) : '';
    return header && HEADER_NAME_RE.test(header) ? header : '';
  };

  let toleranceSec = Number(source.toleranceSec);
  if (!Number.isInteger(toleranceSec) || toleranceSec < 0 || toleranceSec > 86400) {
    toleranceSec = DEFAULT_SIGNATURE_CONFIG.toleranceSec;
  }

  let signedPayloadTemplate = '';
  if (typeof source.signedPayloadTemplate === 'string') {
    const template = source.signedPayloadTemplate.slice(0, 500);
    const unknownPlaceholder = [...template.matchAll(TEMPLATE_PLACEHOLDER_RE)]
      .some((match) => !['timestamp', 'body'].includes(match[1].toLowerCase()));
    if (!unknownPlaceholder) signedPayloadTemplate = template;
  }

  return {
    mode,
    algorithm: 'sha256',
    encoding,
    signatureHeader: cleanHeader(source.signatureHeader),
    timestampHeader: cleanHeader(source.timestampHeader),
    timestampUnit,
    signedPayloadTemplate,
    toleranceSec,
    replayProtection: source.replayProtection === true,
  };
}

export function findSignatureHeader(headers) {
  const normalized = normalizeHeaders(headers);
  for (const name of SIGNATURE_HEADERS) {
    const value = normalized[name];
    if (typeof value === 'string' && value.trim()) return { name, value: value.trim() };
  }
  const fallback = Object.keys(normalized).find((key) => /signature/i.test(key) && !key.startsWith('sec-'));
  if (fallback) {
    const value = normalized[fallback];
    if (typeof value === 'string' && value.trim()) return { name: fallback, value: value.trim() };
  }
  return null;
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      String(key).toLowerCase(),
      Array.isArray(value) ? value.join(', ') : String(value ?? ''),
    ]),
  );
}

function findHeader(normalized, name) {
  if (!name) return null;
  const value = normalized[name];
  return typeof value === 'string' && value.trim() ? { name, value: value.trim() } : null;
}

function compareDigest(digest, expected, encoding) {
  const candidates = [];
  const trimmed = String(expected ?? '').trim();

  if (encoding === 'hex' || encoding === 'auto') {
    const prefixed = trimmed.match(/^(?:sha256|sha1|sha512|v0|v1|s)=(.+)$/i);
    const hex = (prefixed?.[1] ?? trimmed).trim();
    if (/^[a-f0-9]{64}$/i.test(hex)) {
      candidates.push({ encoding: 'hex', buffer: Buffer.from(hex.toLowerCase(), 'hex') });
    } else if (encoding === 'hex') {
      return { ok: false, code: 'MALFORMED_SIGNATURE' };
    }
  }

  if (encoding === 'base64' || encoding === 'auto') {
    const base64 = trimmed.replace(/^(?:sha256|v0|v1|s)=/i, '').trim();
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      try {
        const buffer = Buffer.from(base64, 'base64');
        if (buffer.length === digest.length) candidates.push({ encoding: 'base64', buffer });
      } catch {
        /* ignore invalid base64 candidate */
      }
    } else if (encoding === 'base64') {
      return { ok: false, code: 'MALFORMED_SIGNATURE' };
    }
  }

  if (!candidates.length) return { ok: false, code: 'MALFORMED_SIGNATURE' };

  for (const candidate of candidates) {
    if (candidate.buffer.length === digest.length && timingSafeEqual(candidate.buffer, digest)) {
      return { ok: true, encoding: candidate.encoding };
    }
  }
  return { ok: false, code: 'SIGNATURE_MISMATCH' };
}

function parseTimestamp(rawTimestamp, unit, toleranceSec, now) {
  if (rawTimestamp === undefined || rawTimestamp === null || String(rawTimestamp).trim() === '') {
    return { ok: false, code: 'MISSING_TIMESTAMP', reason: '缺少时间戳请求头' };
  }

  const text = String(rawTimestamp).trim();
  if (!/^\d{10,16}$/.test(text)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: '时间戳格式不正确' };
  }

  const numeric = Number(text);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: '时间戳格式不正确' };
  }

  let milliseconds = numeric;
  if (unit === 's') milliseconds = numeric * 1000;
  else if (unit === 'ms') milliseconds = numeric;
  else milliseconds = numeric < 1e12 ? numeric * 1000 : numeric;

  if (toleranceSec > 0 && Math.abs(now - milliseconds) > toleranceSec * 1000) {
    return {
      ok: false,
      code: 'TIMESTAMP_EXPIRED',
      reason: `时间戳超出允许窗口（±${toleranceSec} 秒）`,
      timestamp: text,
    };
  }

  return { ok: true, value: text, milliseconds };
}

function renderTemplate(template, timestamp, body) {
  if (!template) return null;
  const parts = [];
  let lastIndex = 0;
  const regex = new RegExp(TEMPLATE_PLACEHOLDER_RE.source, 'g');
  let match;
  while ((match = regex.exec(template)) !== null) {
    parts.push(Buffer.from(template.slice(lastIndex, match.index), 'utf8'));
    const name = match[1].toLowerCase();
    if (name === 'timestamp') parts.push(Buffer.from(String(timestamp ?? ''), 'utf8'));
    if (name === 'body') parts.push(body);
    lastIndex = match.index + match[0].length;
  }
  parts.push(Buffer.from(template.slice(lastIndex), 'utf8'));
  return Buffer.concat(parts);
}

export function buildSignedPayload(rawBody, { mode, timestamp = '', template = '' } = {}) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');

  switch (mode) {
    case 'timestamp-dot':
    case 'stripe':
      return Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body]);
    case 'slack':
      return Buffer.concat([Buffer.from(`v0:${timestamp}:`, 'utf8'), body]);
    case 'custom': {
      const rendered = renderTemplate(template, timestamp, body);
      if (!rendered) throw new Error('CUSTOM_TEMPLATE_EMPTY');
      return rendered;
    }
    case 'raw':
    default:
      return body;
  }
}

function parseStripeValue(value) {
  const parts = {};
  for (const segment of String(value ?? '').split(',')) {
    const separator = segment.indexOf('=');
    if (separator === -1) continue;
    parts[segment.slice(0, separator).trim()] = segment.slice(separator + 1).trim();
  }
  return parts;
}

function failure(code, reason, extra = {}) {
  return { ok: false, reasonCode: code, reason, ...extra };
}

function verifySpec({
  body,
  secret,
  scheme,
  mode,
  signatureName,
  signatureValue,
  timestampName = '',
  timestampRaw,
  template = '',
  config,
  now,
}) {
  if (!signatureValue) {
    return failure('MISSING_SIGNATURE', `缺少签名请求头${signatureName ? `：${signatureName}` : ''}`, {
      scheme,
      header: signatureName || null,
      timestampHeader: timestampName || null,
    });
  }

  let timestamp = '';
  if (mode === 'timestamp-dot' || mode === 'stripe' || mode === 'slack' || (mode === 'custom' && template.includes('timestamp'))) {
    const parsed = parseTimestamp(timestampRaw, config.timestampUnit, config.toleranceSec, now);
    if (!parsed.ok) {
      return failure(parsed.code, `${timestampName || '时间戳'} ${parsed.reason}`, {
        scheme,
        header: signatureName,
        timestampHeader: timestampName || null,
      });
    }
    timestamp = parsed.value;
  }

  let payload;
  try {
    payload = buildSignedPayload(body, { mode, timestamp, template });
  } catch {
    return failure('UNSUPPORTED_SCHEME', '自定义签名模板未配置或不受支持', {
      scheme,
      header: signatureName,
      timestampHeader: timestampName || null,
    });
  }

  const digest = createHmac(config.algorithm === 'sha1' ? 'sha1' : 'sha256', secret)
    .update(payload)
    .digest();
  const compared = compareDigest(digest, signatureValue, config.encoding);

  if (!compared.ok) {
    const reason = compared.code === 'MALFORMED_SIGNATURE'
      ? `${signatureName} 签名格式不正确`
      : `${signatureName} 签名不匹配`;
    return failure(compared.code, reason, {
      scheme,
      header: signatureName,
      timestampHeader: timestampName || null,
    });
  }

  return {
    ok: true,
    scheme,
    header: signatureName,
    timestamp: timestamp || undefined,
    encoding: compared.encoding,
  };
}

function verifyExplicit(mode, normalized, secret, body, config, now) {
  if (mode === 'stripe') {
    const headerName = config.signatureHeader || 'stripe-signature';
    const found = findHeader(normalized, headerName);
    const parts = found ? parseStripeValue(found.value) : {};
    return verifySpec({
      body,
      secret,
      scheme: 'stripe',
      mode: 'stripe',
      signatureName: headerName,
      signatureValue: parts.v1,
      timestampName: headerName,
      timestampRaw: parts.t,
      config,
      now,
    });
  }

  if (mode === 'slack') {
    const signatureName = config.signatureHeader || 'x-slack-signature';
    const timestampName = config.timestampHeader || 'x-slack-request-timestamp';
    const signature = findHeader(normalized, signatureName);
    const timestamp = findHeader(normalized, timestampName);
    const signatureValue = signature?.value?.replace(/^v0=/, '');
    return verifySpec({
      body,
      secret,
      scheme: 'slack',
      mode: 'slack',
      signatureName,
      signatureValue,
      timestampName,
      timestampRaw: timestamp?.value,
      config,
      now,
    });
  }

  if (mode === 'timestamp-dot') {
    const signatureName = config.signatureHeader || 'x-ddblog-signature';
    const timestampName = config.timestampHeader || 'x-ddblog-timestamp';
    const signature = findHeader(normalized, signatureName);
    const timestamp = findHeader(normalized, timestampName);
    return verifySpec({
      body,
      secret,
      scheme: 'timestamp-dot',
      mode,
      signatureName,
      signatureValue: signature?.value,
      timestampName,
      timestampRaw: timestamp?.value,
      config,
      now,
    });
  }

  if (mode === 'custom') {
    const signatureName = config.signatureHeader;
    if (!signatureName) {
      return failure('UNSUPPORTED_SCHEME', '自定义签名模式需要指定签名请求头', { scheme: 'custom' });
    }
    if (!config.signedPayloadTemplate) {
      return failure('UNSUPPORTED_SCHEME', '自定义签名模式需要配置签名原文模板', {
        scheme: 'custom',
        header: signatureName,
      });
    }
    const signature = findHeader(normalized, signatureName);
    const timestampName = config.timestampHeader;
    const timestamp = timestampName ? findHeader(normalized, timestampName) : null;
    return verifySpec({
      body,
      secret,
      scheme: 'custom',
      mode: 'custom',
      signatureName,
      signatureValue: signature?.value,
      timestampName,
      timestampRaw: timestamp?.value,
      template: config.signedPayloadTemplate,
      config,
      now,
    });
  }

  const signatureName = config.signatureHeader;
  if (signatureName) {
    const signature = findHeader(normalized, signatureName);
    return verifySpec({
      body,
      secret,
      scheme: 'raw',
      mode: 'raw',
      signatureName,
      signatureValue: signature?.value,
      config,
      now,
    });
  }

  const found = findSignatureHeader(normalized);
  if (!found) {
    return failure('MISSING_SIGNATURE', `缺少签名头，支持：${SIGNATURE_HEADERS.join(' / ')}`, {
      scheme: 'raw',
    });
  }
  return verifySpec({
    body,
    secret,
    scheme: 'raw',
    mode: 'raw',
    signatureName: found.name,
    signatureValue: found.value,
    config,
    now,
  });
}

function verifyAuto(normalized, secret, body, config, now) {
  const stripeHeader = findHeader(normalized, 'stripe-signature');
  const stripeFallback = stripeHeader ? null : Object.entries(normalized)
    .map(([name, value]) => ({ name, value }))
    .find(({ value }) => /(^|,)\s*t=/.test(value) && /(^|,)\s*v1=/.test(value));
  const stripeValue = stripeHeader?.value ?? stripeFallback?.value;

  if (stripeValue) {
    const headerName = stripeHeader?.name || stripeFallback?.name || 'stripe-signature';
    const parts = parseStripeValue(stripeValue);
    return verifySpec({
      body,
      secret,
      scheme: 'stripe',
      mode: 'stripe',
      signatureName: headerName,
      signatureValue: parts.v1,
      timestampName: headerName,
      timestampRaw: parts.t,
      config,
      now,
    });
  }

  const github = findHeader(normalized, 'x-hub-signature-256');
  if (github) {
    return verifySpec({
      body,
      secret,
      scheme: 'github',
      mode: 'raw',
      signatureName: github.name,
      signatureValue: github.value,
      config,
      now,
    });
  }

  const shopify = findHeader(normalized, 'x-shopify-hmac-sha256');
  if (shopify) {
    return verifySpec({
      body,
      secret,
      scheme: 'shopify',
      mode: 'raw',
      signatureName: shopify.name,
      signatureValue: shopify.value,
      config: { ...config, encoding: 'base64' },
      now,
    });
  }

  const slackSignature = findHeader(normalized, 'x-slack-signature');
  const slackTimestamp = findHeader(normalized, 'x-slack-request-timestamp');
  if (slackSignature && slackTimestamp) {
    return verifySpec({
      body,
      secret,
      scheme: 'slack',
      mode: 'slack',
      signatureName: slackSignature.name,
      signatureValue: slackSignature.value.replace(/^v0=/, ''),
      timestampName: slackTimestamp.name,
      timestampRaw: slackTimestamp.value,
      config,
      now,
    });
  }

  const ddblogSignature = findHeader(normalized, 'x-ddblog-signature');
  const ddblogTimestamp = findHeader(normalized, 'x-ddblog-timestamp');
  if (ddblogSignature && ddblogTimestamp) {
    return verifySpec({
      body,
      secret,
      scheme: 'ddblog',
      mode: 'timestamp-dot',
      signatureName: ddblogSignature.name,
      signatureValue: ddblogSignature.value,
      timestampName: ddblogTimestamp.name,
      timestampRaw: ddblogTimestamp.value,
      config,
      now,
    });
  }

  const commonRawNames = [
    'x-signature-256',
    'x-signature',
    'x-webhook-signature',
  ];
  let rawFound = commonRawNames.map((name) => findHeader(normalized, name)).find(Boolean);
  if (!rawFound) {
    const fallbackName = Object.keys(normalized)
      .find((key) => /signature/i.test(key) && !key.startsWith('sec-'));
    rawFound = fallbackName ? findHeader(normalized, fallbackName) : null;
  }

  if (!rawFound) {
    return failure('MISSING_SIGNATURE', `缺少签名头，支持：${SIGNATURE_HEADERS.join(' / ')}`, {
      scheme: 'auto',
    });
  }

  const rawResult = verifySpec({
    body,
    secret,
    scheme: 'raw',
    mode: 'raw',
    signatureName: rawFound.name,
    signatureValue: rawFound.value,
    config,
    now,
  });
  if (rawResult.ok || rawResult.reasonCode === 'MALFORMED_SIGNATURE') return rawResult;

  const timestampNames = [
    config.timestampHeader,
    'x-ddblog-timestamp',
    'x-request-timestamp',
    'x-timestamp',
  ].filter(Boolean);
  const timestampFound = timestampNames.map((name) => findHeader(normalized, name)).find(Boolean);

  if (timestampFound) {
    const timestampResult = verifySpec({
      body,
      secret,
      scheme: 'timestamp-dot',
      mode: 'timestamp-dot',
      signatureName: rawFound.name,
      signatureValue: rawFound.value,
      timestampName: timestampFound.name,
      timestampRaw: timestampFound.value,
      config,
      now,
    });
    if (timestampResult.ok || ['INVALID_TIMESTAMP', 'TIMESTAMP_EXPIRED', 'MALFORMED_SIGNATURE'].includes(timestampResult.reasonCode)) {
      return timestampResult;
    }
  }

  return rawResult;
}

/**
 * 校验 webhook 签名。
 * @returns {{ok:boolean, skipped?:boolean, scheme?:string, header?:string, reasonCode?:string, reason?:string}}
 */
export function verifyWebhookSignature(rawBody, headers, secret, options = {}) {
  if (!secret) {
    return { ok: true, skipped: true, reasonCode: 'SECRET_EMPTY', reason: '未配置签名密钥' };
  }

  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const normalized = normalizeHeaders(headers);
  const config = normalizeSignatureConfig(options.signatureConfig);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();

  if (config.mode !== 'auto') {
    return verifyExplicit(config.mode, normalized, secret, body, config, now);
  }
  return verifyAuto(normalized, secret, body, config, now);
}
