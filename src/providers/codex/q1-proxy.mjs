import http from 'node:http';
import https from 'node:https';
import { cleanText } from '../../core/switch-history.mjs';
import { buildUpstreamPath, normalizeUpstreamBaseUrl } from './sse-relay.mjs';

export const DEFAULT_Q1_PROXY_PORT = 28473;
export const DEFAULT_Q1_UPSTREAM_URL = '';
export const DEFAULT_BLOCKED_PATTERNS = Object.freeze(['gpt-*']);

const MAX_INSPECT_BODY_BYTES = 16 * 1024 * 1024;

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

function stripHopByHopHeaders(headers) {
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
    out[key] = value;
  }
  return out;
}

export function compileModelPattern(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  if (text.length >= 2 && text.startsWith('/') && text.lastIndexOf('/') > 0) {
    const lastSlash = text.lastIndexOf('/');
    const body = text.slice(1, lastSlash);
    const flags = text.slice(lastSlash + 1).replace(/[^i]/g, '') || 'i';
    try { return new RegExp(body, flags); } catch { return null; }
  }
  const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function normalizeBlockedPatterns(patterns) {
  const list = Array.isArray(patterns)
    ? patterns
    : typeof patterns === 'string'
      ? patterns.split(',')
      : DEFAULT_BLOCKED_PATTERNS;
  const cleaned = list.map((p) => cleanText(p)).filter(Boolean);
  return cleaned.length ? cleaned : [...DEFAULT_BLOCKED_PATTERNS];
}

export function matchesBlockedModel(model, patterns = DEFAULT_BLOCKED_PATTERNS) {
  const normalized = typeof model === 'string' ? model.trim() : '';
  if (!normalized) return false;
  for (const pat of patterns) {
    const re = pat instanceof RegExp ? pat : compileModelPattern(pat);
    if (re && re.test(normalized)) return true;
  }
  return false;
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

function readBufferedBody(req, maxBytes = MAX_INSPECT_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createQ1Proxy({
  preferredPort = DEFAULT_Q1_PROXY_PORT,
  upstreamBaseUrl = DEFAULT_Q1_UPSTREAM_URL,
  blockedModelPatterns = DEFAULT_BLOCKED_PATTERNS,
  initialBlocked = false,
  log = () => {},
} = {}) {
  let server = null;
  let boundPort = null;
  let targetUrl = normalizeUpstreamBaseUrl(upstreamBaseUrl);
  let gptBlocked = Boolean(initialBlocked);
  let patterns = normalizeBlockedPatterns(blockedModelPatterns);
  let compiledPatterns = patterns.map(compileModelPattern).filter(Boolean);
  let blockedCount = 0;
  let passedCount = 0;
  let generation = 0;

  function status() {
    return {
      running: Boolean(server && boundPort),
      port: boundPort,
      localBaseUrl: boundPort ? `http://127.0.0.1:${boundPort}/v1` : null,
      upstreamBaseUrl: targetUrl ? targetUrl.toString().replace(/\/+$/, '') : null,
      gptBlocked,
      blockedCount,
      passedCount,
      blockedModelPatterns: [...patterns],
    };
  }

  function setGptBlocked(next) {
    gptBlocked = Boolean(next);
    return gptBlocked;
  }

  function setConfig({ upstreamBaseUrl: nextUpstream, blockedModelPatterns: nextPatterns } = {}) {
    if (nextUpstream !== undefined) {
      if (typeof nextUpstream === 'string' && nextUpstream.trim() === '') {
        targetUrl = null;
      } else {
        const parsed = normalizeUpstreamBaseUrl(nextUpstream);
        if (parsed) targetUrl = parsed;
      }
    }
    if (nextPatterns !== undefined) {
      patterns = normalizeBlockedPatterns(nextPatterns);
      compiledPatterns = patterns.map(compileModelPattern).filter(Boolean);
    }
    return status();
  }

  function forwardToUpstream(req, res, bufferedBody = null) {
    if (!targetUrl) {
      const body = JSON.stringify({
        error: {
          message: 'q1 上游 Base URL 未配置，请在面板 q1 卡片中填写并保存。',
          type: 'proxy_error',
          code: 'q1_upstream_not_configured',
        },
      });
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const forwardHeaders = stripHopByHopHeaders(req.headers);
    forwardHeaders.host = targetUrl.host;
    if (bufferedBody !== null) {
      forwardHeaders['content-length'] = String(bufferedBody.length);
    }

    const upstreamReq = transport.request({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      method: req.method || 'GET',
      path: buildUpstreamPath(targetUrl, req.url),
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

    upstreamReq.setTimeout(0);
    upstreamReq.on('error', (err) => {
      if (req.aborted || res.destroyed) return;
      log(`q1 本地代理转发异常：${err?.code || 'NETWORK_ERROR'}`);
      if (!res.headersSent) {
        const body = JSON.stringify({
          error: {
            message: `q1 local proxy failed to reach upstream (${err?.code || 'NETWORK_ERROR'}).`,
            type: 'proxy_error',
            code: 'upstream_unreachable',
          },
        });
        res.writeHead(502, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
        res.end(body);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    if (bufferedBody !== null) {
      upstreamReq.end(bufferedBody);
    } else {
      req.on('error', () => upstreamReq.destroy());
      req.pipe(upstreamReq);
    }
  }

  function handleRequest(req, res) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch { /* Keep default pathname. */ }

    if (req.method === 'GET' && pathname === '/health') {
      const body = JSON.stringify({ ok: true, ...status() });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
    const canInspectBody = gptBlocked &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS' &&
      (contentType.includes('application/json') || contentType === '');

    if (!canInspectBody) {
      passedCount += 1;
      forwardToUpstream(req, res, null);
      return;
    }

    readBufferedBody(req).then((rawBody) => {
      if (rawBody.length > 0) {
        let model = null;
        try {
          const parsed = JSON.parse(rawBody.toString('utf8'));
          if (parsed && typeof parsed === 'object' && typeof parsed.model === 'string') {
            model = parsed.model;
          }
        } catch { /* Non-JSON payload passes through. */ }

        if (model && matchesBlockedModel(model, compiledPatterns)) {
          blockedCount += 1;
          const payload = JSON.stringify({
            error: {
              message: 'q1 gpt-* temporarily blocked by orca-rotator due to IQ degradation',
              type: 'service_unavailable',
              code: 'q1_iq_degraded_blocked',
            },
          });
          res.writeHead(503, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
            'Cache-Control': 'no-store',
          });
          res.end(payload);
          return;
        }
      }
      passedCount += 1;
      forwardToUpstream(req, res, rawBody);
    }).catch(() => {
      const payload = JSON.stringify({
        error: { message: 'Request body too large or unreadable.', type: 'invalid_request_error', code: 'body_read_error' },
      });
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
      }
    });
  }

  async function start({ port: requestedPort = preferredPort, allowFallbackPort = true } = {}) {
    if (server && boundPort) return status();
    const myGen = generation;
    const candidate = http.createServer(handleRequest);
    candidate.requestTimeout = 0;
    candidate.headersTimeout = 60_000;
    candidate.keepAliveTimeout = 60_000;

    const candidates = [requestedPort];
    if (allowFallbackPort && requestedPort !== 0) candidates.push(0);

    let lastErr = null;
    for (const port of candidates) {
      try {
        const bound = await listenOnPort(candidate, port);
        if (myGen !== generation) {
          try { candidate.closeAllConnections?.(); } catch { /* Best effort. */ }
          try { candidate.close(); } catch { /* Best effort. */ }
          return null;
        }
        server = candidate;
        boundPort = bound;
        log(`q1 本地透明熔断代理已启动：http://127.0.0.1:${bound}/v1`);
        return status();
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') break;
      }
    }
    try { candidate.close(); } catch { /* Best effort. */ }
    throw lastErr ?? new Error('Unable to start q1 local proxy.');
  }

  async function stop() {
    generation += 1;
    const active = server;
    server = null;
    boundPort = null;
    if (!active) return;
    await new Promise((resolve) => {
      try { active.closeAllConnections?.(); } catch { /* Node <18.2 fallback. */ }
      active.close(() => resolve());
    });
  }

  return {
    start,
    stop,
    status,
    setGptBlocked,
    setConfig,
  };
}
