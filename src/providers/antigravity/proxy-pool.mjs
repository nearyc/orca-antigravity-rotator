import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_AGY_PROXY_URL = 'http://127.0.0.1:7892';

export const DEFAULT_AGY_PROXY_POOL = [
  { url: 'http://127.0.0.1:7892', weight: 2, label: 'TNTCloud-JP-08' },
  { url: 'http://127.0.0.1:17891', weight: 1, label: 'Mihomo-JP-1x-1' },
  { url: 'http://127.0.0.1:17892', weight: 1, label: 'Mihomo-JP-1x-2' },
  { url: 'http://127.0.0.1:17893', weight: 1, label: 'Mihomo-JP-1x-3' },
  { url: 'http://127.0.0.1:17894', weight: 1, label: 'Mihomo-JP-1x-4' },
];

export const PROXY_URL_RE = /^(https?|socks5h?):\/\/[^\s/]+(:\d+)?/i;

export function isValidProxyUrl(value) {
  return typeof value === 'string' && PROXY_URL_RE.test(value.trim());
}

export function normalizeProxyPool(pool, { allowEmpty = false } = {}) {
  if (!Array.isArray(pool)) return allowEmpty ? [] : DEFAULT_AGY_PROXY_POOL.map((item) => ({ ...item }));
  const out = [];
  const seen = new Set();
  for (const item of pool) {
    const rawUrl = typeof item === 'string' ? item.trim() : (typeof item?.url === 'string' ? item.url.trim() : '');
    if (!rawUrl || !isValidProxyUrl(rawUrl) || seen.has(rawUrl)) continue;
    seen.add(rawUrl);
    const label = typeof item === 'object' && typeof item?.label === 'string' && item.label.trim()
      ? item.label.trim()
      : rawUrl;
    out.push({ url: rawUrl, label });
  }
  if (out.length === 0 && !allowEmpty) {
    return DEFAULT_AGY_PROXY_POOL.map((item) => ({ url: item.url, label: item.label }));
  }
  return out;
}

export function getProxyPoolOptions(pool) {
  return normalizeProxyPool(pool, { allowEmpty: true });
}

export function sanitizeProxyOverrides(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const key = String(k || '').trim().toLowerCase();
    if (!key) continue;
    if (v === '') out[key] = '';
    else if (typeof v === 'string' && v.trim()) out[key] = v.trim();
    else if (v && typeof v === 'object' && typeof v.url === 'string' && v.url.trim()) out[key] = v.url.trim();
  }
  return out;
}

export function mergeProxyOverrides(baseOverrides, savedOverrides) {
  const out = { ...sanitizeProxyOverrides(baseOverrides) };
  for (const [k, v] of Object.entries(sanitizeProxyOverrides(savedOverrides))) {
    if (v === '') delete out[k];
    else out[k] = v;
  }
  return out;
}

export function defaultProxyStateDir(home = homedir()) {
  return join(home, '.config', 'orca-agy-rotator');
}

export function resolveDefaultProxyUrl(pool, defaultUrl) {
  const options = normalizeProxyPool(pool, { allowEmpty: true });
  if (defaultUrl === '') return '';
  if (typeof defaultUrl === 'string' && defaultUrl.trim()) {
    const trimmed = defaultUrl.trim();
    if (isValidProxyUrl(trimmed)) return trimmed;
  }
  const preferred = options.find((s) => s.url === DEFAULT_AGY_PROXY_URL);
  return preferred ? preferred.url : (options[0]?.url || '');
}

export function pickProxyForAccount(account, pool, overrides = null, defaultUrl = undefined) {
  const options = normalizeProxyPool(pool, { allowEmpty: true });
  const fallbackUrl = resolveDefaultProxyUrl(options, defaultUrl);
  const fallbackOpt = fallbackUrl ? options.find((s) => s.url === fallbackUrl) : null;
  const fallback = fallbackUrl
    ? { url: fallbackUrl, label: fallbackOpt?.label || fallbackUrl, isOverride: false }
    : { url: '', label: '跟随系统', isOverride: false };

  const key = String(account?.email || account?.id || '').trim().toLowerCase();
  if (!key || !overrides || typeof overrides !== 'object') return fallback;

  const raw = overrides[key];
  if (raw === '') return fallback;
  const url = typeof raw === 'string'
    ? raw.trim()
    : (raw && typeof raw === 'object' && typeof raw.url === 'string' ? raw.url.trim() : '');
  if (!url) return fallback;
  if (!isValidProxyUrl(url)) return fallback;

  const matched = options.find((s) => s.url === url);
  // If user deleted a proxy from a non-empty pool, fall back smoothly to defaultUrl.
  if (options.length > 0 && !matched) return fallback;
  const label = typeof raw === 'object' && typeof raw?.label === 'string' && raw.label.trim()
    ? raw.label.trim()
    : (matched?.label || url);
  return { url, label, isOverride: true };
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

export function syncActiveAgyProxy(
  activeAccount,
  allAccounts = [],
  { stateDir = defaultProxyStateDir(), pool, overrides, defaultUrl = undefined } = {},
) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const options = normalizeProxyPool(pool, { allowEmpty: true });
    const resolvedDefault = resolveDefaultProxyUrl(options, defaultUrl);
    const chosen = activeAccount ? pickProxyForAccount(activeAccount, options, overrides, resolvedDefault) : null;
    if (chosen) {
      writeFileAtomic(join(stateDir, 'active-proxy.txt'), chosen.url ? `${chosen.url}\n` : '');
    }
    const mapping = {};
    for (const acc of Array.isArray(allAccounts) ? allAccounts : []) {
      const k = String(acc?.email || acc?.id || '').trim().toLowerCase();
      if (!k) continue;
      mapping[k] = pickProxyForAccount(acc, options, overrides, resolvedDefault);
    }
    const payload = {
      activeEmail: activeAccount?.email ?? null,
      activeId: activeAccount?.id ?? null,
      activeProxy: chosen,
      defaultUrl: resolvedDefault,
      pool: options,
      overrides: overrides && typeof overrides === 'object' ? overrides : {},
      accounts: mapping,
      updatedAt: new Date().toISOString(),
    };
    writeFileAtomic(join(stateDir, 'account-proxies.json'), `${JSON.stringify(payload, null, 2)}\n`);
    return chosen;
  } catch {
    return null;
  }
}

function probeTcpOnce(port, timeoutMs) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = net.createConnection({ host: '127.0.0.1', port });
    } catch {
      resolve({ ok: false, reason: 'error' });
      return;
    }
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ ok: true, reason: 'ok' }));
    socket.once('timeout', () => finish({ ok: false, reason: 'timeout' }));
    socket.once('error', (err) => {
      finish({ ok: false, reason: err?.code === 'ECONNREFUSED' ? 'refused' : 'error' });
    });
  });
}

export async function checkTcpPortDetailed(proxyUrl, { timeoutMs = 1200, retries = 1 } = {}) {
  if (!proxyUrl || (typeof proxyUrl === 'string' && !proxyUrl.trim())) {
    return { ok: true, reason: 'ok' };
  }
  let parsed;
  try { parsed = new URL(proxyUrl); } catch { return { ok: false, reason: 'invalid' }; }
  const host = parsed.hostname;
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopback) return { ok: true, reason: 'ok' };
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return { ok: false, reason: 'invalid' };
  }
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1200;
  const maxRetries = Number.isFinite(retries) && retries >= 0 ? Math.floor(retries) : 1;
  let last = { ok: false, reason: 'error' };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    last = await probeTcpOnce(port, effectiveTimeout);
    if (last.ok || last.reason !== 'timeout' || attempt >= maxRetries) return last;
    await new Promise((r) => setTimeout(r, 80));
  }
  return last;
}

export async function checkTcpPort(proxyUrl, timeoutMs = 1200, opts = {}) {
  const res = await checkTcpPortDetailed(proxyUrl, { ...opts, timeoutMs });
  return res.ok;
}

export const GOOGLE_UNSUPPORTED_COUNTRIES = [
  'china',
  'hong kong',
  'macao',
  'macau',
  'russia',
  'belarus',
  'cuba',
  'iran',
  'north korea',
  'syria',
  'crimea',
];

export function evaluateGoogleSupport(googleCountry, { googleRedirectHk = false } = {}) {
  const country = typeof googleCountry === 'string' ? googleCountry.trim() : '';
  if (googleRedirectHk) {
    return {
      googleSupported: false,
      googleFlaggedReason: country ? `Google 判定为 ${country}（跳转 google.com.hk）` : 'Google 跳转 google.com.hk',
    };
  }
  if (!country) {
    return { googleSupported: null, googleFlaggedReason: null };
  }
  const lower = country.toLowerCase();
  const blocked = GOOGLE_UNSUPPORTED_COUNTRIES.some((name) => lower === name || lower.includes(name));
  return {
    googleSupported: !blocked,
    googleFlaggedReason: blocked ? `Google 判定为不支持地区：${country}` : null,
  };
}

export function parseGoogleTermsCountry(html) {
  if (typeof html !== 'string' || html.length < 100) return null;
  const match = html.match(/Country version:<\/a>\s*([^<]{1,40})<\/p>/i)
    || html.match(/Country version:<\/span>\s*([^<]{1,40})/i);
  if (!match) return null;
  const value = match[1].replace(/\s+/g, ' ').trim();
  return value || null;
}

export function parseGoogleSearchRedirect(headers) {
  if (typeof headers !== 'string' || !headers) return { status: 'FAIL', redirectHk: false };
  if (/google\.com\.hk|pref=hkredirect/i.test(headers)) return { status: '->HK', redirectHk: true };
  if (/\/sorry\//i.test(headers)) return { status: 'CAPTCHA', redirectHk: false };
  if (/HTTP\/[12](?:\.[01])?\s+200\s+OK/i.test(headers)) return { status: '200', redirectHk: false };
  if (/HTTP\/[12](?:\.[01])?\s+302/i.test(headers)) return { status: '302', redirectHk: false };
  return { status: 'FAIL', redirectHk: false };
}

export async function probeProxyExit(
  proxyUrl,
  { timeoutSec = 8, execProc = execFileAsync, checkGoogle = true } = {},
) {
  const url = String(proxyUrl || '').trim();
  if (!isValidProxyUrl(url)) return { ok: false, url, error: '代理地址格式无效' };
  const started = Date.now();
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const curlTimeout = (timeoutSec + 2) * 1000;

  const ipTask = execProc(
    curlBin,
    ['-s', '-f', '-m', String(timeoutSec), '-x', url, 'https://ipinfo.io/json'],
    { timeout: curlTimeout, windowsHide: true },
  ).then(({ stdout }) => {
    try { return JSON.parse(String(stdout || '').trim()); } catch { return null; }
  }).catch(() => null);

  const termsTask = checkGoogle
    ? execProc(
        curlBin,
        ['--compressed', '-s', '-m', String(timeoutSec), '-x', url, '-H', 'Accept-Language: en-US', 'https://policies.google.com/terms'],
        { timeout: curlTimeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      )
        .then(({ stdout }) => parseGoogleTermsCountry(String(stdout || '')))
        .catch((err) => parseGoogleTermsCountry(String(err?.stdout || '')))
    : Promise.resolve(null);

  const [rawInfo, rawGoogleCountry] = await Promise.all([ipTask, termsTask]);
  let info = rawInfo;
  const latencyMs = Date.now() - started;

  let googleCountry = rawGoogleCountry;
  let googleSearchStatus = null;
  let googleRedirectHk = false;

  // Skip the extra google.com/search request when Terms already proved the IP is in an unsupported region.
  const preliminarySupport = checkGoogle && googleCountry ? evaluateGoogleSupport(googleCountry) : null;
  const needSearchCheck = checkGoogle && (info || googleCountry) && preliminarySupport?.googleSupported !== false;

  if (needSearchCheck) {
    const hdr = await execProc(
      curlBin,
      ['-s', '-m', String(Math.min(timeoutSec, 6)), '-x', url, '-H', 'Accept-Language: en-US', 'https://www.google.com/search?q=test', '-D', '-', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null'],
      { timeout: (Math.min(timeoutSec, 6) + 2) * 1000, windowsHide: true },
    ).then(({ stdout }) => String(stdout || '')).catch(() => '');
    const parsed = parseGoogleSearchRedirect(hdr);
    googleSearchStatus = parsed.status;
    googleRedirectHk = parsed.redirectHk;
  }

  // Fallback to Cloudflare trace if ipinfo.io failed/rate-limited but Google responded.
  if (!info && (googleCountry || googleSearchStatus === '200' || googleRedirectHk)) {
    const trace = await execProc(
      curlBin,
      ['-s', '-m', String(Math.min(timeoutSec, 5)), '-x', url, 'https://cloudflare.com/cdn-cgi/trace'],
      { timeout: (Math.min(timeoutSec, 5) + 2) * 1000, windowsHide: true },
    ).then(({ stdout }) => String(stdout || '')).catch(() => '');
    const ipM = trace.match(/^ip=([^\s]+)$/m);
    const locM = trace.match(/^loc=([A-Z]{2})$/m);
    if (ipM || locM) {
      info = { ip: ipM ? ipM[1] : null, country: locM ? locM[1] : null, city: null };
    }
  }

  if (!info && !googleCountry) {
    return {
      ok: false,
      url,
      checkedAt: Date.now(),
      latencyMs,
      error: latencyMs >= timeoutSec * 1000 ? '超时' : '无法连接或请求失败',
    };
  }

  const support = checkGoogle
    ? evaluateGoogleSupport(googleCountry, { googleRedirectHk })
    : { googleSupported: null, googleFlaggedReason: null };

  return {
    ok: true,
    url,
    checkedAt: Date.now(),
    latencyMs,
    ip: info?.ip || null,
    country: info?.country || null,
    city: info?.city || null,
    googleCountry: googleCountry || null,
    googleSearchStatus,
    googleRedirectHk,
    googleSupported: support.googleSupported,
    googleFlaggedReason: support.googleFlaggedReason,
  };
}

export function getAgyShimStatus({ stateDir = defaultProxyStateDir(), env = process.env } = {}) {
  const binDir = join(stateDir, 'bin');
  const shimName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const shimPath = join(binDir, shimName);
  const installed = existsSync(shimPath);
  const pathRaw = String(env.Path || env.PATH || '');
  const sep = process.platform === 'win32' ? ';' : ':';
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s).replace(/[\\/]+$/, '');
  const target = norm(binDir);
  const inPath = pathRaw.split(sep).some((part) => norm(part.trim().replace(/^"|"$/g, '')) === target);
  let activeProxy = '';
  try {
    activeProxy = readFileSync(join(stateDir, 'active-proxy.txt'), 'utf8').trim();
  } catch { /* ignore */ }
  return { installed, inPath, shimPath, binDir, activeProxy };
}
