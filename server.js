import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleApi, handleHook } from './cloud-functions/_lib/app.js';
import { createInProcessApi, handleMcp } from './cloud-functions/_lib/mcp.js';
import { createFileStore } from './local-store.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_HOOK_BODY = 1024 * 1024;
const MAX_API_BODY = 6 * 1024 * 1024;
const allowedHosts = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  '127.0.0.1',
  'localhost',
  `[::1]:${PORT}`,
  '[::1]',
  ...String(process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean),
]);
const allowAnyHost = allowedHosts.has('*');
const store = createFileStore();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

async function toRequest(req) {
  const pathname = (() => {
    try {
      return new URL(req.url, 'http://localhost').pathname;
    } catch {
      return '/';
    }
  })();
  const limit = pathname.startsWith('/hook/') ? MAX_HOOK_BODY : MAX_API_BODY;
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > limit) {
    const error = new Error('请求体超过大小限制');
    error.statusCode = 413;
    throw error;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('请求体超过大小限制');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
  }

  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const url = new URL(req.url, `${proto}://${host}`);
  const method = String(req.method || 'GET').toUpperCase();
  const allowBody = method !== 'GET' && method !== 'HEAD';

  return new Request(url, {
    method,
    headers,
    body: allowBody ? body : undefined,
  });
}

async function sendResponse(res, response) {
  const headers = {};
  for (const [key, value] of response.headers) headers[key] = value;
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  if (cookies.length) headers['set-cookie'] = cookies.length === 1 ? cookies[0] : cookies;

  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, headers);
  res.end(body);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded === '/') decoded = '/index.html';

  let target = resolve(PUBLIC_DIR, `.${decoded}`);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + sep)) return false;

  try {
    const info = await stat(target);
    if (!info.isFile()) return false;

    const ext = extname(target).toLowerCase();
    const cache = ['.html', '.js', '.css'].includes(ext)
      ? 'no-cache'
      : 'public, max-age=3600';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': cache,
    });
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    createReadStream(target).pipe(res);
    return true;
  } catch {
    return false;
  }
}

async function handleMcpRequest(request) {
  const state = await store.read();
  const origin = new URL(request.url).origin;
  const internalSecret = state?.internalSecret ?? '';
  const api = createInProcessApi({
    origin,
    internalSecret,
    dispatch: (internalRequest) => {
      const pathname = new URL(internalRequest.url).pathname;
      return pathname.startsWith('/hook/')
        ? handleHook(internalRequest, store)
        : handleApi(internalRequest, store);
    },
  });
  return handleMcp(request, {
    token: process.env.MCP_TOKEN || process.env.HOOKROOM_MCP_TOKEN || '',
    keys: state?.apiKeys ?? [],
    baseUrl: origin,
    internalSecret,
    api,
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const hostHeader = String(req.headers.host || '').toLowerCase();
  if (!allowAnyHost && (!hostHeader || (!allowedHosts.has(hostHeader) && !allowedHosts.has(hostHeader.replace(/:\d+$/, ''))))) {
    res.writeHead(421, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Host 不在允许列表' }));
    req.resume();
    return;
  }
  try {
    const request = await toRequest(req);
    const { pathname } = new URL(request.url);

    let response;
    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
      response = await handleMcpRequest(request);
    } else if (pathname.startsWith('/api/')) {
      response = await handleApi(request, store);
    } else if (pathname.startsWith('/hook/')) {
      response = await handleHook(request, store);
    } else if (!(await serveStatic(req, res, pathname))) {
      if (pathname !== '/' && !extname(pathname)) {
        if (await serveStatic(req, res, '/index.html')) return;
      }
      const body = JSON.stringify({ ok: false, error: '资源不存在' });
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    } else {
      return;
    }

    await sendResponse(res, response);
    console.log(`${req.method} ${pathname} ${response.status} ${Date.now() - started}ms`);
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) console.error(`[server] ${req.method} ${req.url}`, error);
    else console.warn(`[server] ${req.method} ${req.url} -> ${status}`);
    if (!res.headersSent) {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ ok: false, error: status === 413 ? '请求体超过大小限制' : '服务器内部错误' }));
    if (status === 413) req.destroy();
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`Hookroom 本地服务已启动：http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log(`数据目录：${store.dir}`);
  console.log(`允许的 Host：${allowAnyHost ? '*（已关闭 Host 校验）' : [...allowedHosts].join(', ')}`);
  try {
    const state = await store.read();
    if (!state?.auth) {
      console.warn('[安全] 账号保护未启用：任何能访问该端口的人都可以查看和修改数据。请尽快在「设置 → 安全」启用账号密码与 TOTP。');
    }
  } catch {
    /* 启动告警不影响服务 */
  }
});

function shutdown(signal) {
  console.log(`收到 ${signal}，正在关闭...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));