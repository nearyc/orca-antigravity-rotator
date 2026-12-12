import { normalizedEmail } from '../clients/cockpit-client.mjs';

export const cleanText = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';

export function maskableLabel(masked, email, fallback) {
  return masked ? fallback : email || fallback;
}

export function sanitizeExcluded(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => cleanText(item).toLowerCase()).filter(Boolean))].slice(0, 200);
}

export function sanitizeHistory(value, limit = 50) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && Number.isFinite(item.at) && typeof item.kind === 'string')
    .slice(0, limit)
    .map((item, idx) => ({
      id: Number.isInteger(item.id) && item.id > 0 ? item.id : idx + 1,
      at: item.at,
      kind: cleanText(item.kind) || 'manual',
      fromId: cleanText(item.fromId) || null,
      fromEmail: cleanText(item.fromEmail) || null,
      toId: cleanText(item.toId) || null,
      toEmail: cleanText(item.toEmail) || null,
      reason: cleanText(item.reason) || '',
      success: item.success !== false,
    }));
}

export function createHistoryStore({ storage, key, limit = 50, now = Date.now, log = () => {}, modeLabels = {} }) {
  let items = [];
  let seq = 0;

  function load(saved) {
    items = sanitizeHistory(saved, limit);
    seq = items.reduce((max, item) => Math.max(max, item.id), 0);
  }

  function append(entry) {
    const item = {
      id: ++seq,
      at: now(),
      kind: entry.kind,
      fromId: entry.fromId ?? null,
      fromEmail: entry.fromEmail ?? null,
      toId: entry.toId ?? null,
      toEmail: entry.toEmail ?? null,
      reason: entry.reason,
      success: entry.success !== false,
    };
    items = [item, ...items].slice(0, limit);
    void Promise.resolve()
      .then(() => storage.set(key, items))
      .catch(() => log('无法保存切换历史。'));
  }

  async function clear() {
    items = [];
    await storage.set(key, []);
  }

  function projectEndpoint(id, email, fallback, accounts, masked) {
    if (id && Object.hasOwn(modeLabels, id)) return modeLabels[id];
    if (!masked) return email || fallback;
    if (id && Array.isArray(accounts)) {
      const idx = accounts.findIndex((item) => item.id === id);
      if (idx >= 0) return `账号 ${idx + 1}`;
    }
    if (email && Array.isArray(accounts)) {
      const idx = accounts.findIndex((item) => normalizedEmail(item.email) === normalizedEmail(email));
      if (idx >= 0) return `账号 ${idx + 1}`;
    }
    return fallback;
  }

  function project(accounts, masked) {
    return items.map((item) => ({
      id: item.id,
      at: item.at,
      kind: item.kind,
      fromLabel: item.fromId || item.fromEmail
        ? projectEndpoint(item.fromId, item.fromEmail, '原账号', accounts, masked)
        : null,
      toLabel: item.toId || item.toEmail
        ? projectEndpoint(item.toId, item.toEmail, '目标账号', accounts, masked)
        : null,
      reason: item.reason,
      success: item.success,
    }));
  }

  return { load, append, clear, project, count: () => items.length };
}
