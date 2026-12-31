import { runOrca } from '../clients/orca-cli.mjs';
import { DEFAULT_MODEL_REGISTRY, resolveModelFromRegistry } from './model-registry.mjs';
import { cleanRedactedText } from './redact.mjs';
import { defaultResolveAgySubModel } from './session-dispatcher.mjs';
import { cleanText } from './switch-history.mjs';

export const LIVE_SESSIONS_CACHE_TTL_MS = 8_000;

const SAFE_TARGET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,160}$/;
const ABS_PATH_RE = /(?:^[a-zA-Z]:[\\/]|^\/)/;
const ACTIVE_STATES = new Set(['working', 'waiting', 'blocked']);
const MAX_SESSIONS_RETURNED = 100;

function unwrapOrcaResult(raw) {
  if (raw && typeof raw === 'object' && 'ok' in raw && 'result' in raw) {
    if (raw.ok !== true) throw new Error(raw?.error?.message || raw?.error || 'orca_cli_error');
    return raw.result;
  }
  return raw;
}

function sanitizeTargetId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TARGET_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeDisplayLabel(raw, maxLen = 100) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  let normalized = str;
  if (ABS_PATH_RE.test(str)) {
    const parts = str.split(/[\\/]+/).filter(Boolean);
    normalized = parts.length > 0 ? parts[parts.length - 1] : '';
  }
  return cleanRedactedText(normalized, maxLen);
}

function normalizeState(rawState) {
  const s = cleanText(rawState).toLowerCase();
  if (s === 'working' || s === 'running' || s === 'active') return 'working';
  if (s === 'blocked') return 'blocked';
  if (s === 'waiting' || s === 'permission') return 'waiting';
  if (s === 'done' || s === 'idle') return 'done';
  return 'waiting';
}

function statePriority(state) {
  if (state === 'working') return 0;
  if (state === 'blocked') return 1;
  if (state === 'waiting') return 2;
  return 3;
}

function normalizeUpdatedAt(val, fallback) {
  if (Number.isFinite(val) && val > 0) return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function buildLiveSessionsCompactSummary(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { updatedAt: null, totalWorking: 0, totalWaiting: 0, byModel: [] };
  }
  return {
    updatedAt: Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : null,
    totalWorking: Number.isFinite(snapshot.totalWorking) ? snapshot.totalWorking : 0,
    totalWaiting: Number.isFinite(snapshot.totalWaiting) ? snapshot.totalWaiting : 0,
    byModel: Array.isArray(snapshot.byModel)
      ? snapshot.byModel.map((m) => ({
          modelId: m.modelId,
          label: m.label,
          pool: m.pool,
          agent: m.agent,
          workingCount: m.workingCount,
          waitingCount: m.waitingCount,
        }))
      : [],
  };
}

/**
 * Safely focus a live session terminal or open its workspace via official Orca worker host APIs.
 * Priority: terminal.focus -> workspace.open -> clear { ok: false, reason }.
 */
export async function focusSessionTarget(input, host) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: '无效的跳转参数' };
  }
  const terminalId = sanitizeTargetId(input.terminalId);
  const worktreeId = sanitizeTargetId(input.worktreeId);
  if (!terminalId && !worktreeId) {
    return { ok: false, reason: '该会话未提供可跳转的终端或工作区 ID' };
  }

  let terminalError = null;
  if (terminalId && host?.has?.('terminal.focus')) {
    try {
      const res = await host.call('terminal.focus', { terminalId });
      if (res?.focused === false) {
        terminalError = '未能聚焦终端（可能被新的操作抢占）';
      } else {
        return { ok: true, mode: 'terminal', terminalId };
      }
    } catch (err) {
      const code = err?.code || '';
      if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted') {
        terminalError = '缺少终端跳转权限，请在插件授权中开启';
      } else {
        terminalError = cleanRedactedText(err?.message || '终端跳转失败', 120);
      }
    }
  }

  if (worktreeId && host?.has?.('workspace.open')) {
    try {
      await host.call('workspace.open', { workspaceId: worktreeId });
      return { ok: true, mode: 'workspace', worktreeId };
    } catch (err) {
      const code = err?.code || '';
      if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted') {
        return { ok: false, reason: '缺少工作区跳转权限，请在插件授权中开启' };
      }
      return { ok: false, reason: cleanRedactedText(err?.message || '工作区跳转失败', 120) };
    }
  }

  if (terminalError) return { ok: false, reason: terminalError };
  return { ok: false, reason: '当前 Orca 宿主不支持直接跳转到该会话（可能需升级或授予权限）' };
}

export function createLiveSessionsMonitor({
  execOrca = runOrca,
  getRegistry = () => DEFAULT_MODEL_REGISTRY,
  resolveSubModel = defaultResolveAgySubModel,
  now = Date.now,
  cacheTtlMs = LIVE_SESSIONS_CACHE_TTL_MS,
  onLog = () => {},
} = {}) {
  let cached = null; // { at, snapshot }
  let inFlight = null;
  let disposed = false;

  async function fetchOnce(includeDone) {
    const at = now();
    const raw = unwrapOrcaResult(await execOrca(['agent', 'list', '--json'], { timeoutMs: 8_000 }));
    if (disposed) return cached?.snapshot ?? null;
    const rawAgents = Array.isArray(raw?.agents)
      ? raw.agents
      : (Array.isArray(raw) ? raw : []);
    const registry = getRegistry?.() || DEFAULT_MODEL_REGISTRY;

    const sessions = [];
    const byModelMap = new Map();
    let totalWorking = 0;
    let totalWaiting = 0;

    for (const item of rawAgents) {
      if (!item || typeof item !== 'object') continue;
      const state = normalizeState(item.state ?? item.status);
      if (!includeDone && !ACTIVE_STATES.has(state)) continue;

      const agent = cleanText(item.agent).toLowerCase() || 'unknown';
      const paneKey = typeof item.paneKey === 'string' ? item.paneKey : '';
      const rawModelId = cleanText(item.modelId || item.model || '');
      let subModel = null;
      if (agent === 'antigravity' && paneKey && typeof resolveSubModel === 'function') {
        try {
          subModel = await Promise.resolve(resolveSubModel({ paneKey }));
        } catch {
          subModel = null;
        }
      }
      const resolved = resolveModelFromRegistry(registry, {
        agent,
        modelId: rawModelId,
        subModel: typeof subModel === 'string' ? subModel : '',
      });
      const modelId = resolved?.id || agent;
      const modelLabel = resolved?.label || agent;
      const pool = resolved?.pool || 'external';

      if (state === 'working') totalWorking += 1;
      else if (state === 'waiting' || state === 'blocked') totalWaiting += 1;

      const groupKey = `${modelId}::${agent}`;
      let group = byModelMap.get(groupKey);
      if (!group) {
        group = { modelId, label: modelLabel, pool, agent, workingCount: 0, waitingCount: 0 };
        byModelMap.set(groupKey, group);
      }
      if (state === 'working') group.workingCount += 1;
      else if (state === 'waiting' || state === 'blocked') group.waitingCount += 1;

      const terminalId = sanitizeTargetId(item.terminalId);
      const worktreeId = sanitizeTargetId(item.worktreeId);
      const jumpMode = terminalId ? 'terminal' : (worktreeId ? 'workspace' : 'none');

      // Privacy boundary: NEVER emit lastAssistantMessage, paneKey, or absolute local paths.
      sessions.push({
        orcaSessionId: sanitizeTargetId(item.orcaSessionId ?? item.sessionId ?? item.id) || '',
        title: sanitizeDisplayLabel(item.title, 100),
        workspace: sanitizeDisplayLabel(item.workspace, 100),
        repo: sanitizeDisplayLabel(item.repo, 80),
        agent: cleanRedactedText(agent, 40),
        modelId: cleanRedactedText(modelId, 48),
        modelLabel: cleanRedactedText(modelLabel, 48),
        pool: cleanRedactedText(pool, 40),
        state,
        worktreeId: worktreeId || null,
        terminalId: terminalId || null,
        updatedAt: normalizeUpdatedAt(item.updatedAt ?? item.lastActivityAt, at),
        jumpMode,
      });
    }

    sessions.sort((a, b) => {
      const pDiff = statePriority(a.state) - statePriority(b.state);
      if (pDiff !== 0) return pDiff;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const byModel = [...byModelMap.values()].sort((a, b) => {
      if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount;
      if (b.waitingCount !== a.waitingCount) return b.waitingCount - a.waitingCount;
      return a.label.localeCompare(b.label);
    });

    return {
      updatedAt: at,
      totalWorking,
      totalWaiting,
      byModel,
      sessions: sessions.slice(0, MAX_SESSIONS_RETURNED),
      stale: false,
    };
  }

  async function read({ force = false, includeDone = false } = {}) {
    if (disposed) {
      return cached?.snapshot
        ? { ...cached.snapshot, stale: true }
        : { updatedAt: null, totalWorking: 0, totalWaiting: 0, byModel: [], sessions: [], stale: true };
    }
    const at = now();
    if (!force && !includeDone && cached && (at - cached.at) < cacheTtlMs) {
      return cached.snapshot;
    }
    if (inFlight && !includeDone) return inFlight;

    const task = fetchOnce(includeDone)
      .then((snap) => {
        if (!snap) {
          return { updatedAt: null, totalWorking: 0, totalWaiting: 0, byModel: [], sessions: [], stale: true };
        }
        if (!includeDone && !disposed) {
          cached = { at: now(), snapshot: snap };
        }
        return snap;
      })
      .catch((err) => {
        const msg = cleanRedactedText(err?.message || 'live_sessions_error', 100);
        onLog(`实时会话读取失败：${msg}`);
        if (cached?.snapshot) {
          return { ...cached.snapshot, stale: true, error: msg };
        }
        return { updatedAt: at, totalWorking: 0, totalWaiting: 0, byModel: [], sessions: [], stale: true, error: msg };
      })
      .finally(() => {
        if (inFlight === task) inFlight = null;
      });

    if (!includeDone) inFlight = task;
    return task;
  }

  function getCached() {
    return cached?.snapshot ?? null;
  }

  function getCompactSummary() {
    return buildLiveSessionsCompactSummary(cached?.snapshot ?? null);
  }

  function dispose() {
    disposed = true;
    inFlight = null;
  }

  return {
    read,
    getCached,
    getCompactSummary,
    focusSession: (input, host) => focusSessionTarget(input, host),
    dispose,
  };
}
