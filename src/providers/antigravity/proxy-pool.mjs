import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_AGY_PROXY_POOL = [
  { url: 'http://127.0.0.1:7892', weight: 2, label: 'TNTCloud-JP-08' },
  { url: 'http://127.0.0.1:17891', weight: 1, label: 'Mihomo-JP-1x-1' },
  { url: 'http://127.0.0.1:17892', weight: 1, label: 'Mihomo-JP-1x-2' },
  { url: 'http://127.0.0.1:17893', weight: 1, label: 'Mihomo-JP-1x-3' },
  { url: 'http://127.0.0.1:17894', weight: 1, label: 'Mihomo-JP-1x-4' },
];

export function getProxyPoolOptions(pool) {
  const src = Array.isArray(pool) && pool.length > 0 ? pool : DEFAULT_AGY_PROXY_POOL;
  const out = [];
  const seen = new Set();
  for (const item of src) {
    const url = typeof item === 'string' ? item.trim() : (typeof item?.url === 'string' ? item.url.trim() : '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const weight = typeof item === 'string' ? 1 : Math.max(1, Math.min(20, Math.round(Number(item?.weight) || 1)));
    const label = typeof item === 'object' && typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : url;
    out.push({ url, weight, label });
  }
  return out.length > 0 ? out : DEFAULT_AGY_PROXY_POOL.map((item) => ({ ...item }));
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

function expandPool(pool) {
  const src = Array.isArray(pool) && pool.length > 0 ? pool : DEFAULT_AGY_PROXY_POOL;
  const slots = [];
  for (const item of src) {
    if (typeof item === 'string' && item.trim()) {
      slots.push({ url: item.trim(), label: item.trim() });
      continue;
    }
    const url = typeof item?.url === 'string' ? item.url.trim() : '';
    if (!url) continue;
    const weight = Math.max(1, Math.min(20, Math.round(Number(item?.weight) || 1)));
    const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : url;
    for (let i = 0; i < weight; i++) slots.push({ url, label });
  }
  return slots.length > 0 ? slots : expandPool(DEFAULT_AGY_PROXY_POOL);
}

function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export const DEFAULT_AGY_PROXY_URL = 'http://127.0.0.1:7892';

export function pickProxyForAccount(account, pool, overrides = null) {
  const options = getProxyPoolOptions(pool);
  const fallback = options.find((s) => s.url === DEFAULT_AGY_PROXY_URL) || options[0];
  const key = String(account?.email || account?.id || '').trim().toLowerCase();
  if (!key) return { url: fallback.url, label: fallback.label, isOverride: false };
  if (overrides && typeof overrides === 'object') {
    const raw = overrides[key];
    if (typeof raw === 'string' && raw.trim()) {
      const url = raw.trim();
      const matched = options.find((s) => s.url === url);
      return matched
        ? { url: matched.url, label: matched.label, isOverride: true }
        : { url, label: url, isOverride: true };
    }
    if (raw && typeof raw === 'object' && typeof raw.url === 'string' && raw.url.trim()) {
      const url = raw.url.trim();
      const matched = options.find((s) => s.url === url);
      const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : (matched?.label || url);
      return { url, label, isOverride: true };
    }
  }
  return { url: fallback.url, label: fallback.label, isOverride: false };
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

export function syncActiveAgyProxy(activeAccount, allAccounts = [], { stateDir = defaultProxyStateDir(), pool, overrides } = {}) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const chosen = activeAccount ? pickProxyForAccount(activeAccount, pool, overrides) : null;
    if (chosen) {
      writeFileAtomic(join(stateDir, 'active-proxy.txt'), `${chosen.url}\n`);
    }
    const mapping = {};
    for (const acc of Array.isArray(allAccounts) ? allAccounts : []) {
      const k = String(acc?.email || acc?.id || '').trim().toLowerCase();
      if (!k) continue;
      mapping[k] = pickProxyForAccount(acc, pool, overrides);
    }
    const payload = {
      activeEmail: activeAccount?.email ?? null,
      activeId: activeAccount?.id ?? null,
      activeProxy: chosen,
      pool: Array.isArray(pool) && pool.length > 0 ? pool : DEFAULT_AGY_PROXY_POOL,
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
