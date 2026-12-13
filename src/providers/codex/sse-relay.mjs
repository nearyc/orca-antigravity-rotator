import http from 'node:http';
import https from 'node:https';
import { cleanText } from '../../core/switch-history.mjs';

export const DEFAULT_SSE_RELAY_PORT = 18471;
export const RELAY_MOUNT_PREFIX = '/v1';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'expect',
]);

const WS_DISABLED_BODY = JSON.stringify({
  error: {
    type: 'invalid_request_error',
    code: 'websocket_disabled',
    message: 'WebSocket transport is disabled by local SSE relay; fall back to HTTP SSE.',
  },
});

const WS_DISABLED_RAW_RESPONSE =
  'HTTP/1.1 426 Upgrade Required\r\n' +
  'Content-Type: application/json\r\n' +
  `Content-Length: ${Buffer.byteLength(WS_DISABLED_BODY)}\r\n` +
  'Connection: close\r\n\r\n' +
  WS_DISABLED_BODY;

export function isLoopbackRelayUrl(rawUrl) {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return false;
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

export function normalizeUpstreamBaseUrl(rawUrl) {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function buildUpstreamPath(targetUrl, requestUrl = '/') {
  const raw = typeof requestUrl === 'string' && requestUrl.length > 0 ? requestUrl : '/';
  const qIndex = raw.indexOf('?');
  const reqPath = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const reqQuery = qIndex >= 0 ? raw.slice(qIndex) : '';
  const basePath = (targetUrl.pathname || '').replace(/\/+$/, '');

  let suffix;
  if (reqPath === RELAY_MOUNT_PREFIX || reqPath === `${RELAY_MOUNT_PREFIX}/`) {
    suffix = '';
  } else if (reqPath.startsWith(`${RELAY_MOUNT_PREFIX}/`)) {
    suffix = reqPath.slice(RELAY_MOUNT_PREFIX.length);
  } else {
    suffix = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
  }
  const combined = `${basePath}${suffix}` || '/';
  return `${combined.startsWith('/') ? combined : `/${combined}`}${reqQuery}`;
}

function stripHopByHopHeaders(headers, extraDrop = null) {
  const connectionTokens = new Set();
  const connHeader = headers?.connection;
  if (typeof connHeader === 'string') {
    for (const token of connHeader.split(',')) {
      const trimmed = token.trim().toLowerCase();
      if (trimmed) connectionTokens.add(trimmed);
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    if (extraDrop && extraDrop.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function listenOnPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createCodexSseRelay({
  preferredPort = DEFAULT_SSE_RELAY_PORT,
  log = () => {},
} = {}) {
  let server = null;
  let boundPort = null;
  let targetUrl = null;
  let starting = null;
  let generation = 0;

  function status() {
    return {
      running: Boolean(server && boundPort && targetUrl),
      port: boundPort,
      localBaseUrl: boundPort ? `http://127.0.0.1:${boundPort}${RELAY_MOUNT_PREFIX}` : null,
      targetBaseUrl: targetUrl ? targetUrl.toString().replace(/\/+$/, '') : null,
    };
  }

  function handleRequest(req, res) {
    if (String(req.headers?.upgrade || '').toLowerCase() === 'websocket') {
      res.writeHead(426, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(WS_DISABLED_BODY),
        Connection: 'close',
      });
      res.end(WS_DISABLED_BODY);
      return;
    }

    if (req.method === 'GET' && req.url === '/_rotator_health') {
      const body = JSON.stringify({ ok: true, targetHost: targetUrl?.host ?? null });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    const upstreamTarget = targetUrl;
    if (!upstreamTarget) {
      const body = JSON.stringify({ error: { type: 'relay_error', message: 'Upstream target is not configured.' } });
      res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    const transport = upstreamTarget.protocol === 'https:' ? https : http;
    const forwardHeaders = stripHopByHopHeaders(req.headers);
    forwardHeaders.host = upstreamTarget.host;

    const upstreamReq = transport.request({
      protocol: upstreamTarget.protocol,
      hostname: upstreamTarget.hostname,
      port: upstreamTarget.port || (upstreamTarget.protocol === 'https:' ? 443 : 80),
      method: req.method || 'GET',
      path: buildUpstreamPath(upstreamTarget, req.url),
      headers: forwardHeaders,
    }, (upstreamRes) => {
      const respHeaders = stripHopByHopHeaders(upstreamRes.headers);
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, respHeaders);
      res.flushHeaders();
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
    });

    // Never drop long-lived Codex SSE streams due to idle socket timeout.
    upstreamReq.setTimeout(0);

    upstreamReq.on('error', (err) => {
      if (req.aborted || res.destroyed) return;
      log(`Codex 本地 SSE 转发异常：${err?.code || err?.message || 'NETWORK_ERROR'}`);
      if (!res.headersSent) {
        const body = JSON.stringify({
          error: {
            type: 'relay_error',
            message: `Local SSE relay failed to reach upstream (${err?.code || 'NETWORK_ERROR'}).`,
          },
        });
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close',
        });
        res.end(body);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    req.on('error', () => {
      upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  }

  async function startServer(desiredPort, myGeneration) {
    const candidate = http.createServer(handleRequest);
    // Keep streaming responses open indefinitely; Codex manages its own turn timeouts.
    candidate.requestTimeout = 0;
    candidate.headersTimeout = 60_000;
    candidate.keepAliveTimeout = 60_000;

    candidate.on('upgrade', (_req, socket) => {
      socket.on('error', () => {});
      socket.end(WS_DISABLED_RAW_RESPONSE);
    });

    const portPlan = [];
    if (Number.isInteger(desiredPort) && desiredPort > 0 && desiredPort <= 65535) {
      portPlan.push({ port: desiredPort, waitMs: 0 });
      portPlan.push({ port: desiredPort, waitMs: 120 });
    }
    if (preferredPort && preferredPort !== desiredPort) {
      portPlan.push({ port: preferredPort, waitMs: 0 });
    }
    portPlan.push({ port: 0, waitMs: 0 });

    let lastErr = null;
    for (const step of portPlan) {
      if (step.waitMs > 0) await delay(step.waitMs);
      if (myGeneration !== generation) {
        try { candidate.close(); } catch { /* Already superseded by stop(). */ }
        return null;
      }
      try {
        const port = await listenOnPort(candidate, step.port);
        if (myGeneration !== generation) {
          try { candidate.closeAllConnections?.(); } catch { /* Best-effort cleanup. */ }
          try { candidate.close(); } catch { /* Best-effort cleanup. */ }
          return null;
        }
        server = candidate;
        boundPort = port;
        return port;
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') break;
      }
    }
    try { candidate.close(); } catch { /* Best-effort cleanup. */ }
    throw lastErr ?? new Error('Unable to bind local SSE relay port.');
  }

  async function ensureStarted(rawTargetUrl, { preferredPort: requestedPort = null } = {}) {
    const parsed = normalizeUpstreamBaseUrl(rawTargetUrl);
    if (!parsed) {
      throw new Error('无效的 Codex API 网关地址，无法启动本地 SSE 转发。');
    }
    if (
      server &&
      boundPort &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === boundPort
    ) {
      throw new Error('API 网关地址不能指向本地 SSE 转发端口本身。');
    }
    targetUrl = parsed;
    if (server && boundPort) {
      return status();
    }
    const myGeneration = generation;
    if (!starting) {
      const desired = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : preferredPort;
      starting = startServer(desired, myGeneration).finally(() => {
        starting = null;
      });
    }
    await starting;
    if (myGeneration !== generation || !server || !boundPort) {
      throw new Error('Codex 本地 SSE 转发启动已取消。');
    }
    return status();
  }

  async function stop() {
    generation += 1;
    const active = server;
    server = null;
    boundPort = null;
    targetUrl = null;
    if (!active) return;
    await new Promise((resolve) => {
      try { active.closeAllConnections?.(); } catch { /* Node <18.2 fallback. */ }
      active.close(() => resolve());
    });
  }

  return { ensureStarted, stop, status };
}
