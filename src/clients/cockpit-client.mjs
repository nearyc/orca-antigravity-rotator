import { randomUUID } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { extractCodexWindows, GEMINI_GROUP, rankAccounts, RESERVE_MAX_AGE } from '../core/quota-policy.mjs';
import { resolveCodexPlanSpec } from '../core/usage-estimator.mjs';

const VERSION = 1;
const ALLOWED_PLATFORMS = new Set(['antigravity', 'codex']);
const MAX_FRAME = 256 * 1024;
const MINUTE = 60_000;
const RETRY_MS = 130_000;
const ACTIVE_REFRESH_MS = 55_000;
const RESERVE_REFRESH_MS = 175_000;
const REFRESH_TIMEOUT = 35_000;
const REFRESH_INTERVAL = 50_000;
const RESERVE_HARD_ERROR_LIMIT = 3;
const GEMINI_WINDOWS = [['gemini-5h', 300], ['gemini-weekly', 10080]];

function isTransientRefreshError(error) {
  const code = String(error?.code || '');
  const msg = String(error?.message || error || '');
  return /超时|无法连接|连接已关闭|无法向 Cockpit 发送请求|timeout|timed out|etimedout|econnreset|econnrefused|ehostunreach|enetunreach|epipe|enotfound|aborted/i.test(`${code} ${msg}`);
}

function hasExplicitInvalidCockpitQuota(reply) {
  const quota = reply?.quota;
  if (!quota || typeof quota !== 'object') return true;
  if (quota.status !== 'available') return true;
  if (quota.data?.forbidden === true || quota.data?.summaryStale === true) return true;
  return false;
}

function isHealthyFreshReserve(row, account, checkAt, { hasFiveHourLimit = true } = {}) {
  if (!row || row.active) return false;
  const usage = account?.usage;
  if (usage?.status !== 'ok') return false;
  const updatedAt = usage.updatedAt;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > checkAt || checkAt - updatedAt > RESERVE_MAX_AGE) {
    return false;
  }
  const windowStillOpen = (win) => Boolean(win?.valid) && (!Number.isFinite(win.resetsAt) || win.resetsAt > checkAt);
  if (hasFiveHourLimit) return Boolean(row.valid && windowStillOpen(row.fiveHour) && windowStillOpen(row.weekly));
  return windowStillOpen(row.weekly);
}

export class CockpitError extends Error {}

async function readLocalJson(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16 * 1024) throw new Error();
    const bytes = Buffer.alloc(16 * 1024 + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 16 * 1024) throw new Error();
    return JSON.parse(bytes.toString('utf8', 0, bytesRead));
  } finally { await file.close(); }
}

export async function discoverCockpit(home = homedir(), env = process.env) {
  try {
    const dev = env.COCKPIT_TOOLS_PROFILE?.trim().toLowerCase() === 'dev';
    const suffix = dev ? '_dev' : '';
    let root = env.COCKPIT_TOOLS_DATA_DIR?.trim();
    if (!root) {
      try { root = await readLocalJson(join(home, `.cockpit_tools${suffix}-data-root.json`)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (root == null || root === '') {
      // Cockpit prefers the existing legacy directory when both roots exist.
      const legacy = join(home, `.antigravity_cockpit${suffix}`);
      try {
        if (!(await stat(legacy)).isDirectory()) throw new Error();
        root = legacy;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        root = join(home, `.cockpit_tools${suffix}`);
      }
    }
    if (typeof root !== 'string' || !isAbsolute(root)) throw new Error();
    const { ws_port: port, auth_token: token, automation_version: version } = await readLocalJson(join(root, 'server.json'));
    if (version !== VERSION) throw new CockpitError('Cockpit 桌面端的自动化协议不兼容。');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token || token.length > 1024) throw new Error();
    return { port, token };
  } catch (error) {
    if (error instanceof CockpitError) throw error;
    throw new CockpitError('未找到可用的 Cockpit 本地服务，请确认 Cockpit Tools 桌面版正在运行。');
  }
}

export function requestCockpit({ port, token }, command, timeoutMs, Socket = globalThis.WebSocket, { allowWrite = false } = {}) {
  const allowedOp = command?.operation === 'list' ||
    command?.operation === 'quota' ||
    (allowWrite && command?.operation === 'switch');
  if (!ALLOWED_PLATFORMS.has(command?.platform) || !allowedOp) {
    return Promise.reject(new CockpitError('不支持的 Cockpit 操作。'));
  }
  if (!Socket) return Promise.reject(new CockpitError('当前 Orca 插件运行环境不支持 WebSocket。'));
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const socket = new Socket(`ws://127.0.0.1:${port}`);
    let settled = false;
    function finish(error, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(new CockpitError(error));
      else resolve(data);
    }
    const timer = setTimeout(() => finish('Cockpit 本地请求超时。'), timeoutMs);
    socket.addEventListener('error', () => finish('无法连接 Cockpit 桌面端。'));
    socket.addEventListener('close', () => finish('Cockpit 本地连接已关闭。'));
    socket.addEventListener('open', () => {
      if (settled) return;
      try {
        socket.send(JSON.stringify({ type: 'request.automation', payload: { version: VERSION, requestId, authToken: token, command } }));
      } catch { finish('无法向 Cockpit 发送请求。'); }
    });
    socket.addEventListener('message', ({ data }) => {
      if (settled || typeof data !== 'string') return;
      if (Buffer.byteLength(data) > MAX_FRAME) return finish('Cockpit 本地响应过大。');
      let reply;
      try { reply = JSON.parse(data); } catch { return; }
      if (reply?.type !== 'response.automation' || reply.payload?.requestId !== requestId) return;
      const payload = reply.payload;
      if (payload.version !== VERSION) return finish('Cockpit 桌面端的自动化协议不兼容。');
      if (payload.status !== 'ok') return finish('Cockpit 未能完成额度读取或刷新。');
      finish(null, payload.data);
    });
  });
}

export const normalizedEmail = (email) => typeof email === 'string' && !/[\u0000-\u001f\u007f]/.test(email)
  ? email.trim().toLowerCase() : '';

const cleanLabel = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';

function parseRoster(value, includeMeta = false, includePlan = false) {
  if (!Array.isArray(value) || value.some((row) => typeof row?.id !== 'string' || !/^[\w.-]{1,160}$/.test(row.id) || ['.', '..'].includes(row.id)) ||
    new Set(value.map(({ id }) => id)).size !== value.length) throw new CockpitError('Cockpit 返回了无效的账号列表。');
  return value.map((row) => {
    const base = { id: row.id, email: normalizedEmail(row.email) || null };
    if (!includeMeta) {
      if (includePlan) {
        const planType = cleanLabel(row.plan) || null;
        if (planType) return { ...base, planType };
      }
      return base;
    }
    return {
      ...base,
      workspaceLabel: cleanLabel(row.name) || null,
      planType: cleanLabel(row.plan) || null,
      tags: Array.isArray(row.tags) ? row.tags.map(cleanLabel).filter(Boolean) : [],
    };
  });
}

function secondsToEpochMs(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  if (value < 10_000_000_000) return value * 1000;
  return null;
}

function flexibleResetToMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function normalizeCockpitQuota(reply, accountId) {
  if (reply?.platform !== 'antigravity' || reply.accountId !== accountId || !reply.quota) return null;
  const { status, updatedAt, data } = reply.quota;
  if (!Array.isArray(data?.models)) return null;
  const buckets = GEMINI_WINDOWS.flatMap(([name, windowMinutes]) => {
    const matches = data.models.filter((row) => row?.name === name);
    if (matches.length !== 1) return [];
    const { percentage, reset_time, summary_exhausted } = matches[0];
    const reset = reset_time === '' || reset_time == null ? null : typeof reset_time === 'string' ? Date.parse(reset_time) : NaN;
    return Number.isInteger(percentage) && percentage >= 0 && percentage <= 100 && !Number.isNaN(reset)
      ? [{ group: GEMINI_GROUP, windowMinutes, usedPercent: summary_exhausted === true ? 100 : 100 - percentage, resetsAt: reset }]
      : [];
  });
  const updatedMs = secondsToEpochMs(updatedAt);
  return {
    status: status === 'available' && data.summaryStale !== true && data.forbidden !== true && updatedMs !== null && buckets.length === 2 ? 'ok' : 'error',
    updatedAt: updatedMs,
    buckets,
  };
}

function normalizeCockpitCodexWindow(rawWindow, defaultMinutes) {
  if (!rawWindow || typeof rawWindow !== 'object') return null;
  const remaining = rawWindow.remainingPercent;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null;
  const mins = Number.isFinite(rawWindow.windowMinutes) && rawWindow.windowMinutes > 0
    ? rawWindow.windowMinutes
    : defaultMinutes;
  return {
    usedPercent: Math.round((100 - remaining) * 100) / 100,
    windowMinutes: mins,
    resetsAt: flexibleResetToMs(rawWindow.resetAt),
  };
}

export function normalizeCockpitCodexQuota(reply, accountId, { hasFiveHourLimit = true } = {}) {
  if (reply?.platform !== 'codex' || reply.accountId !== accountId || !reply.quota) return null;
  const { status, updatedAt, data } = reply.quota;
  const updatedMs = secondsToEpochMs(updatedAt);
  const session = normalizeCockpitCodexWindow(data?.hourly, 300);
  const weekly = normalizeCockpitCodexWindow(data?.weekly, 10080);
  const resetCredits = Number.isFinite(data?.resetCreditsAvailable)
    ? {
        availableCount: Math.max(0, Math.round(data.resetCreditsAvailable)),
        nextExpiresAt: flexibleResetToMs(data.resetCreditsNextExpiresAt),
      }
    : null;
  const providerUsage = data?.providerUsage && typeof data.providerUsage === 'object' ? data.providerUsage : null;
  const hasAnyWindow = Boolean(session || weekly);
  const windowsReady = hasFiveHourLimit ? Boolean(session && weekly) : Boolean(weekly);
  return {
    status: status === 'available' && updatedMs !== null && windowsReady ? 'ok' : (status === 'unavailable' && !hasAnyWindow ? 'unavailable' : 'error'),
    updatedAt: updatedMs,
    session,
    weekly,
    monthly: null,
    resetCredits,
    providerUsage,
    isApiKeyAccount: Boolean(providerUsage && !hasAnyWindow),
  };
}

export function createCockpitSource({ discover = discoverCockpit, request = requestCockpit, now = Date.now } = {}) {
  const lastAttempts = new Map();
  const failedRefreshes = new Map();
  const hardErrorStreaks = new Map();
  const cache = new Map();
  let refreshBlockedUntil = 0;
  return async function read({ activeEmail, refresh, force = false }) {
    const server = await discover();
    const call = (command, ms) => request(server, { platform: 'antigravity', ...command }, ms);
    const accounts = parseRoster(await call({ operation: 'list' }, 4000), false, true);
    const ids = new Set(accounts.map(({ id }) => id));
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    for (const id of lastAttempts.keys()) if (!ids.has(id)) lastAttempts.delete(id);
    for (const id of failedRefreshes.keys()) if (!ids.has(id)) failedRefreshes.delete(id);
    for (const id of hardErrorStreaks.keys()) if (!ids.has(id)) hardErrorStreaks.delete(id);
    const accountMatches = accounts.filter(({ email }) => email && email === activeEmail);
    const activeAccountId = accountMatches.length === 1 ? accountMatches[0].id : null;
    const quota = async (id, doRefresh, ms) => normalizeCockpitQuota(await call({ operation: 'quota', accountId: id, refresh: doRefresh }, ms), id);
    const deadline = now() + 6000;
    for (const account of accounts) {
      let usage;
      const remaining = deadline - now();
      if (remaining > 0) {
        try { usage = await quota(account.id, false, Math.min(remaining, 2000)); } catch { /* One account must not hide the roster. */ }
      }
      const previous = cache.get(account.id);
      const cached = previous?.email === account.email ? previous.usage : null;
      const failedAt = failedRefreshes.get(account.id);
      if (usage?.status === 'ok' && failedAt !== undefined && usage.updatedAt > failedAt) {
        failedRefreshes.delete(account.id);
        hardErrorStreaks.delete(account.id);
      }
      if (usage?.status === 'ok' && failedRefreshes.has(account.id)) usage = { ...usage, status: 'error' };
      if (cached && (!usage?.buckets.length || (usage.updatedAt ?? 0) < (cached.updatedAt ?? 0))) {
        account.usage = { ...cached, status: 'error' };
      } else {
        account.usage = usage?.buckets.length ? usage : null;
      }
    }
    // Refresh up to 1 active account (60s cadence) and 1 due reserve account (180s cadence) per pass.
    if (refresh && (force || now() >= refreshBlockedUntil)) {
      const at = now();
      const { accounts: ranked } = rankAccounts({ accounts, activeAccountId }, at);
      const failureBlocked = (id) => !force && lastAttempts.has(id) && at - lastAttempts.get(id) < RETRY_MS;
      const isDue = (row) => !failureBlocked(row.id) &&
        (row.active
          ? force || !row.valid || at - row.updatedAt >= ACTIVE_REFRESH_MS
          : !row.valid || at - row.updatedAt >= RESERVE_REFRESH_MS);
      const activeDue = ranked.find((row) => row.active && isDue(row));
      const reserveDue = ranked
        .filter((row) => !row.active && isDue(row))
        .sort((a, b) => Number(a.valid) - Number(b.valid) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0))[0];
      const targets = [activeDue, reserveDue].filter(Boolean);
      if (targets.length) {
        refreshBlockedUntil = at + REFRESH_INTERVAL;
        for (const row of targets) {
          const account = accounts.find(({ id }) => id === row.id);
          const attemptAt = now();
          const healthyReserve = isHealthyFreshReserve(row, account, attemptAt);
          const poisonAccount = () => {
            lastAttempts.set(account.id, attemptAt);
            failedRefreshes.set(account.id, attemptAt);
            hardErrorStreaks.delete(account.id);
            refreshBlockedUntil = attemptAt + 2 * MINUTE;
            if (account.usage) account.usage = { ...account.usage, status: 'error' };
          };
          let rawReply;
          let updated;
          try {
            rawReply = await call({ operation: 'quota', accountId: account.id, refresh: true }, REFRESH_TIMEOUT);
            updated = normalizeCockpitQuota(rawReply, account.id);
          } catch (error) {
            const stillHealthyReserve = healthyReserve && isHealthyFreshReserve(row, account, now());
            if (!stillHealthyReserve) {
              poisonAccount();
              break;
            }
            if (isTransientRefreshError(error)) {
              lastAttempts.set(account.id, attemptAt);
              refreshBlockedUntil = attemptAt + 2 * MINUTE;
              break;
            }
            const streak = (hardErrorStreaks.get(account.id) ?? 0) + 1;
            hardErrorStreaks.set(account.id, streak);
            if (streak >= RESERVE_HARD_ERROR_LIMIT) {
              poisonAccount();
            } else {
              lastAttempts.set(account.id, attemptAt);
              refreshBlockedUntil = attemptAt + 2 * MINUTE;
            }
            break;
          }
          const startedSecond = Math.floor(attemptAt / 1000) * 1000;
          if (hasExplicitInvalidCockpitQuota(rawReply) || updated?.status !== 'ok') {
            poisonAccount();
            break;
          }
          const priorUpdatedAt = account.usage?.updatedAt ?? 0;
          if (updated.updatedAt < startedSecond || updated.updatedAt < priorUpdatedAt) {
            const stillHealthyReserve = healthyReserve && isHealthyFreshReserve(row, account, now());
            if (stillHealthyReserve && updated.updatedAt >= priorUpdatedAt) {
              // Cockpit just batch-refreshed or skipped re-pulling this healthy reserve; keep its valid cache and back off.
              lastAttempts.set(account.id, attemptAt);
              break;
            }
            poisonAccount();
            break;
          }
          lastAttempts.delete(account.id);
          failedRefreshes.delete(account.id);
          hardErrorStreaks.delete(account.id);
          account.usage = updated;
        }
      }
    }
    for (const { id, email, usage } of accounts) if (usage) cache.set(id, { email, usage });
    return { accounts, activeAccountId };
  };
}

export function createCockpitCodexSource({ discover = discoverCockpit, request = requestCockpit, now = Date.now } = {}) {
  const lastAttempts = new Map();
  const failedRefreshes = new Map();
  const hardErrorStreaks = new Map();
  const cache = new Map();
  let refreshBlockedUntil = 0;

  return async function read({ activeEmail, activeWorkspaceLabel = null, refresh = false, force = false, allowActiveRefresh = false } = {}) {
    const server = await discover();
    const call = (command, ms) => request(server, { platform: 'codex', ...command }, ms);
    const accounts = parseRoster(await call({ operation: 'list' }, 4000), true);
    const ids = new Set(accounts.map(({ id }) => id));
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    for (const id of lastAttempts.keys()) if (!ids.has(id)) lastAttempts.delete(id);
    for (const id of failedRefreshes.keys()) if (!ids.has(id)) failedRefreshes.delete(id);
    for (const id of hardErrorStreaks.keys()) if (!ids.has(id)) hardErrorStreaks.delete(id);

    const activeMatches = accounts.filter((item) => {
      if (!activeEmail || item.email !== activeEmail) return false;
      if (activeWorkspaceLabel && item.workspaceLabel) {
        return item.workspaceLabel.toLowerCase() === activeWorkspaceLabel.toLowerCase();
      }
      return true;
    });
    const activeAccountId = activeMatches.length === 1 ? activeMatches[0].id : null;
    const quota = async (id, doRefresh, ms, planType = null) => normalizeCockpitCodexQuota(
      await call({ operation: 'quota', accountId: id, refresh: doRefresh }, ms),
      id,
      { hasFiveHourLimit: resolveCodexPlanSpec(planType).hasFiveHourLimit },
    );

    const deadline = now() + 6000;
    for (const account of accounts) {
      let usage;
      const remaining = deadline - now();
      if (remaining > 0) {
        try { usage = await quota(account.id, false, Math.min(remaining, 2000), account.planType); } catch { /* Isolate single-account errors. */ }
      }
      const previous = cache.get(account.id);
      const cached = previous?.email === account.email ? previous.usage : null;
      const failedAt = failedRefreshes.get(account.id);
      if (usage?.status === 'ok' && failedAt !== undefined && usage.updatedAt > failedAt) {
        failedRefreshes.delete(account.id);
        hardErrorStreaks.delete(account.id);
      }
      if (usage?.status === 'ok' && failedRefreshes.has(account.id)) usage = { ...usage, status: 'error' };
      const hasData = Boolean(usage?.session || usage?.weekly);
      if (cached && (!hasData || (usage?.updatedAt ?? 0) < (cached.updatedAt ?? 0))) {
        account.usage = { ...cached, status: 'error' };
      } else {
        account.usage = hasData || usage?.isApiKeyAccount ? usage : null;
      }
    }

    // Never fire Cockpit's `refresh_codex_quota` (which triggers Cockpit's own post-refresh auto-switch)
    // unless the user explicitly opted into active Cockpit refreshes.
    if (allowActiveRefresh && refresh && (force || now() >= refreshBlockedUntil)) {
      const at = now();
      const { accounts: ranked } = rankAccounts({ accounts, activeAccountId }, at, { extractWindows: extractCodexWindows });
      const metaById = new Map(accounts.map((a) => [a.id, a]));
      // Treat weekly-valid no-5h Codex Pro accounts as healthy so they don't starve Plus reserves in refresh rotation.
      const isRefreshHealthy = (row) => {
        if (row.valid) return true;
        const planType = metaById.get(row.id)?.planType;
        return !resolveCodexPlanSpec(planType).hasFiveHourLimit && Boolean(row.weekly?.valid);
      };
      const failureBlocked = (id) => !force && lastAttempts.has(id) && at - lastAttempts.get(id) < RETRY_MS;
      const isDue = (row) => !failureBlocked(row.id) &&
        (row.active
          ? force || !isRefreshHealthy(row) || at - row.updatedAt >= ACTIVE_REFRESH_MS
          : !isRefreshHealthy(row) || at - row.updatedAt >= RESERVE_REFRESH_MS);
      const activeDue = ranked.find((row) => row.active && isDue(row));
      const reserveDue = ranked
        .filter((row) => !row.active && isDue(row))
        .sort((a, b) => Number(isRefreshHealthy(a)) - Number(isRefreshHealthy(b)) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0))[0];
      const targets = [activeDue, reserveDue].filter(Boolean);
      if (targets.length) {
        refreshBlockedUntil = at + REFRESH_INTERVAL;
        for (const row of targets) {
          const account = accounts.find(({ id }) => id === row.id);
          const attemptAt = now();
          const hasFiveHourLimit = resolveCodexPlanSpec(account.planType).hasFiveHourLimit;
          const healthyReserve = isHealthyFreshReserve(row, account, attemptAt, { hasFiveHourLimit });
          const poisonAccount = () => {
            lastAttempts.set(account.id, attemptAt);
            failedRefreshes.set(account.id, attemptAt);
            hardErrorStreaks.delete(account.id);
            refreshBlockedUntil = attemptAt + 2 * MINUTE;
            if (account.usage) account.usage = { ...account.usage, status: 'error' };
          };
          let rawReply;
          let updated;
          try {
            rawReply = await call({ operation: 'quota', accountId: account.id, refresh: true }, REFRESH_TIMEOUT);
            updated = normalizeCockpitCodexQuota(rawReply, account.id, { hasFiveHourLimit });
          } catch (error) {
            const stillHealthyReserve = healthyReserve && isHealthyFreshReserve(row, account, now(), { hasFiveHourLimit });
            if (!stillHealthyReserve) {
              poisonAccount();
              break;
            }
            if (isTransientRefreshError(error)) {
              lastAttempts.set(account.id, attemptAt);
              refreshBlockedUntil = attemptAt + 2 * MINUTE;
              break;
            }
            const streak = (hardErrorStreaks.get(account.id) ?? 0) + 1;
            hardErrorStreaks.set(account.id, streak);
            if (streak >= RESERVE_HARD_ERROR_LIMIT) {
              poisonAccount();
            } else {
              lastAttempts.set(account.id, attemptAt);
              refreshBlockedUntil = attemptAt + 2 * MINUTE;
            }
            break;
          }
          const startedSecond = Math.floor(attemptAt / 1000) * 1000;
          if (hasExplicitInvalidCockpitQuota(rawReply) || updated?.status !== 'ok') {
            poisonAccount();
            break;
          }
          const priorUpdatedAt = account.usage?.updatedAt ?? 0;
          if (updated.updatedAt < startedSecond || updated.updatedAt < priorUpdatedAt) {
            const stillHealthyReserve = healthyReserve && isHealthyFreshReserve(row, account, now(), { hasFiveHourLimit });
            if (stillHealthyReserve && updated.updatedAt >= priorUpdatedAt) {
              lastAttempts.set(account.id, attemptAt);
              break;
            }
            poisonAccount();
            break;
          }
          lastAttempts.delete(account.id);
          failedRefreshes.delete(account.id);
          hardErrorStreaks.delete(account.id);
          account.usage = updated;
        }
      }
    }

    for (const { id, email, usage } of accounts) if (usage) cache.set(id, { email, usage });
    return { accounts, activeAccountId, refreshedActively: allowActiveRefresh && refresh };
  };
}
