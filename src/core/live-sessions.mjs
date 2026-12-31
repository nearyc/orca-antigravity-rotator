import { runOrca } from '../clients/orca-cli.mjs';
import { DEFAULT_MODEL_REGISTRY, resolveModelFromRegistry } from './model-registry.mjs';
import { cleanRedactedText } from './redact.mjs';
import { defaultResolveAgySubModel } from './session-dispatcher.mjs';
import { cleanText } from './switch-history.mjs';

export const LIVE_SESSIONS_CACHE_TTL_MS = 8_000;

const SAFE_TARGET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,160}$/;
const ABS_PATH_RE = /(?:^[a-zA-Z]:[\\/]|^\/)/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

/**
 * Internal-only validator for Orca workspace/worktree IDs (may contain `<repoId>::C:/.../worktree`).
 * NEVER expose raw values returned by this function to the panel or HTTP/MCP.
 */
function sanitizeInternalWorkspaceId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizePathKey(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  return process.platform === 'win32' || /^[a-zA-Z]:\//.test(cleaned)
    ? cleaned.toLowerCase()
    : cleaned;
}

function extractWorktreeIdParts(worktreeId) {
  if (!worktreeId || typeof worktreeId !== 'string') return { isFolder: false, folderUuid: '', repoId: '', pathKey: '' };
  if (worktreeId.startsWith('folder:')) {
    return { isFolder: true, folderUuid: worktreeId.slice(7), repoId: '', pathKey: '' };
  }
  const sepIdx = worktreeId.indexOf('::');
  if (sepIdx > 0) {
    return {
      isFolder: false,
      folderUuid: '',
      repoId: worktreeId.slice(0, sepIdx),
      pathKey: normalizePathKey(worktreeId.slice(sepIdx + 2)),
    };
  }
  return { isFolder: false, folderUuid: '', repoId: '', pathKey: normalizePathKey(worktreeId) };
}

function matchWorkspaceId(workspaces, { worktreeId = '', workspace = '', repo = '' } = {}) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return null;
  const parts = extractWorktreeIdParts(worktreeId);
  if (worktreeId) {
    const exact = workspaces.find((w) => w && w.id === worktreeId);
    if (exact?.id) return exact.id;
  }
  if (parts.isFolder && parts.folderUuid) {
    const bare = workspaces.find((w) => w && (w.id === parts.folderUuid || w.id === `folder:${parts.folderUuid}`));
    if (bare?.id) return bare.id;
  }
  if (parts.pathKey) {
    const byPath = workspaces.find((w) => w && normalizePathKey(w.path) === parts.pathKey);
    if (byPath?.id) return byPath.id;
  }
  if (parts.isFolder && workspace) {
    const byFolderName = workspaces.filter((w) => w && w.kind === 'folder' && String(w.name || '').trim() === workspace);
    if (byFolderName.length === 1 && byFolderName[0].id) return byFolderName[0].id;
  }
  if (parts.repoId && workspace) {
    const byRepoAndName = workspaces.filter((w) => w && w.projectId === parts.repoId && String(w.name || '').trim() === workspace);
    if (byRepoAndName.length === 1 && byRepoAndName[0].id) return byRepoAndName[0].id;
  }
  if (repo && workspace) {
    const byName = workspaces.filter((w) => w && String(w.project || '').trim() === repo && String(w.name || '').trim() === workspace);
    if (byName.length === 1 && byName[0].id) return byName[0].id;
  }
  return null;
}

function formatHostError(err, fallback) {
  const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : '';
  const rawMsg = cleanRedactedText(err?.message || fallback, 120);
  if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted') {
    return { code, reason: `缺少跳转权限（${code}），请在插件授权中开启` };
  }
  return { code, reason: code ? `${rawMsg}（${code}）` : rawMsg };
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

function rolePriority(role) {
  if (role === 'main') return 0;
  if (role === 'aux') return 1;
  return 2;
}

function statePriority(state) {
  if (state === 'blocked') return 0;
  if (state === 'waiting') return 1;
  if (state === 'working') return 2;
  return 3;
}

function resolveSessionRole(orcaSessionId, workspace, bound) {
  if (!bound || typeof bound !== 'object') return null;
  const sid = String(orcaSessionId || '').trim().toLowerCase();
  const mainChat = String(bound.mainChatId || '').trim().toLowerCase();
  const auxChat = String(bound.auxChatId || '').trim().toLowerCase();
  if (sid && mainChat && mainChat !== 'new' && sid === mainChat) return 'main';
  if (sid && auxChat && auxChat !== 'new' && sid === auxChat) return 'aux';
  const ws = cleanText(workspace);
  if (!mainChat && ws && bound.mainBotName && ws === cleanText(bound.mainBotName)) return 'main';
  if (!auxChat && ws && bound.auxBotName && ws === cleanText(bound.auxBotName)) return 'aux';
  return null;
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
 * Safely focus a live session terminal, open its workspace via official Orca worker host APIs,
 * or fall back to verified `orca open --new-window --bot <name>` for Bot folders when unsupported.
 * Priority: terminal.focus -> workspace.list/agents.list -> workspace.open -> bot_window -> real { ok: false, code, reason }.
 */
export async function focusSessionTarget(input, host, { execOrca = runOrca } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: '无效的跳转参数' };
  }
  const orcaSessionId = sanitizeTargetId(input.orcaSessionId);
  let terminalId = sanitizeTargetId(input.terminalId);
  const worktreeId = sanitizeInternalWorkspaceId(input.worktreeId);
  const workspace = cleanText(input.workspace);
  const repo = cleanText(input.repo);
  const isFolder = Boolean(input.isFolder || (worktreeId && worktreeId.startsWith('folder:')));
  if (!terminalId && !worktreeId && !(isFolder && workspace)) {
    return { ok: false, reason: '该会话未提供可跳转的终端或工作区 ID' };
  }

  let lastErr = null;
  if (terminalId && host?.has?.('terminal.focus')) {
    try {
      const res = await host.call('terminal.focus', { terminalId });
      if (res?.focused === false) {
        lastErr = { code: 'focus_preempted', reason: '未能聚焦终端（可能被新的操作抢占）' };
      } else {
        return { ok: true, mode: 'terminal' };
      }
    } catch (err) {
      lastErr = formatHostError(err, '终端跳转失败');
    }
  }

  // Reconcile against official host workspace.list IDs when available (handles folder:/bare UUID & git worktree paths).
  let resolvedWsId = null;
  if (host?.has?.('workspace.list')) {
    try {
      const wsRes = await host.call('workspace.list', { includeStatus: false });
      resolvedWsId = matchWorkspaceId(wsRes?.workspaces, { worktreeId: worktreeId || '', workspace, repo });
    } catch {
      resolvedWsId = null;
    }
  }

  // Discover exact terminalId inside the matched workspace if possible.
  if (!terminalId && resolvedWsId && host?.has?.('agents.list')) {
    try {
      const agRes = await host.call('agents.list', { workspaceId: resolvedWsId });
      const list = Array.isArray(agRes?.agents) ? agRes.agents : [];
      const matched = orcaSessionId ? list.find((a) => a && a.sessionId === orcaSessionId && a.terminalId) : null;
      const candidateTerm = sanitizeTargetId(matched?.terminalId);
      if (candidateTerm) {
        terminalId = candidateTerm;
        if (host?.has?.('terminal.focus')) {
          const res = await host.call('terminal.focus', { terminalId });
          if (res?.focused !== false) return { ok: true, mode: 'terminal' };
        }
      }
    } catch { /* fall through to workspace.open */ }
  }

  const wsCandidates = [...new Set([resolvedWsId, worktreeId].filter(Boolean))];
  if (wsCandidates.length > 0 && host?.has?.('workspace.open')) {
    for (const candidateWsId of wsCandidates) {
      try {
        await host.call('workspace.open', { workspaceId: candidateWsId });
        return { ok: true, mode: 'workspace' };
      } catch (err) {
        lastErr = formatHostError(err, '工作区跳转失败');
      }
    }
  }

  // Verified Bot folder fallback: only invoke `orca open --new-window --bot <verifiedName>` with exact bot match (no shell).
  if (isFolder && workspace && typeof execOrca === 'function') {
    try {
      const botRes = unwrapOrcaResult(await execOrca(['bot', 'list', '--json'], { timeoutMs: 8_000 }));
      const bots = Array.isArray(botRes?.bots) ? botRes.bots : (Array.isArray(botRes) ? botRes : []);
      const matches = bots.filter((b) => b && cleanText(b.name) === workspace);
      if (matches.length === 1) {
        const verifiedName = cleanText(matches[0].name);
        if (verifiedName && !CONTROL_CHAR_RE.test(verifiedName)) {
          unwrapOrcaResult(await execOrca(['open', '--new-window', '--bot', verifiedName], { timeoutMs: 8_000 }));
          return { ok: true, mode: 'bot_window' };
        }
      }
    } catch (err) {
      if (!lastErr) lastErr = formatHostError(err, '打开 Bot 窗口失败');
    }
  }

  if (lastErr) return { ok: false, ...(lastErr.code ? { code: lastErr.code } : {}), reason: lastErr.reason };
  return { ok: false, reason: '当前 Orca 宿主未提供 workspace.open / terminal.focus 接口' };
}

export function createLiveSessionsMonitor({
  execOrca = runOrca,
  getRegistry = () => DEFAULT_MODEL_REGISTRY,
  getBoundSessions = null,
  resolveSubModel = defaultResolveAgySubModel,
  now = Date.now,
  cacheTtlMs = LIVE_SESSIONS_CACHE_TTL_MS,
  onLog = () => {},
} = {}) {
  let cached = null; // { at, snapshot }
  let inFlight = null;
  let disposed = false;
  const targetMap = new Map(); // internal-only: orcaSessionId -> { terminalId, worktreeId, workspace, repo, isFolder }
  const runningSinceMap = new Map(); // orcaSessionId -> epoch ms first observed active
  const subModelCache = new Map(); // paneKey -> last confirmed non-empty subModel

  function recordStatusChange(payload) {
    if (!payload || typeof payload !== 'object') return;
    const sid = sanitizeTargetId(payload.sessionId ?? payload.orcaSessionId);
    if (!sid) return;
    const state = normalizeState(payload.state);
    if (!ACTIVE_STATES.has(state)) {
      runningSinceMap.delete(sid);
      return;
    }
    const candidateTs = normalizeUpdatedAt(
      payload.mainAgent?.stateStartedAt ?? payload.stateStartedAt ?? payload.receivedAt,
      now(),
    );
    const prev = runningSinceMap.get(sid);
    if (!Number.isFinite(prev) || candidateTs < prev) {
      runningSinceMap.set(sid, candidateTs);
    }
  }

  async function fetchOnce(includeDone) {
    const at = now();
    const raw = unwrapOrcaResult(await execOrca(['agent', 'list', '--json'], { timeoutMs: 8_000 }));
    if (disposed) return cached?.snapshot ?? null;
    const rawAgents = Array.isArray(raw?.agents)
      ? raw.agents
      : (Array.isArray(raw) ? raw : []);
    const registry = getRegistry?.() || DEFAULT_MODEL_REGISTRY;
    const bound = typeof getBoundSessions === 'function' ? getBoundSessions() : null;

    const sessions = [];
    const nextTargets = new Map();
    const activeIds = new Set();
    const byModelMap = new Map();
    let totalWorking = 0;
    let totalWaiting = 0;

    for (const item of rawAgents) {
      if (!item || typeof item !== 'object') continue;
      const state = normalizeState(item.state ?? item.status);
      const rawSid = sanitizeTargetId(item.orcaSessionId ?? item.sessionId ?? item.id) || '';
      if (!ACTIVE_STATES.has(state)) {
        if (rawSid && !includeDone) runningSinceMap.delete(rawSid);
        if (!includeDone) continue;
      }

      const agent = cleanText(item.agent).toLowerCase() || 'unknown';
      const paneKey = typeof item.paneKey === 'string' ? item.paneKey : '';
      const rawModelId = cleanText(item.modelId || item.model || '');
      let subModel = null;
      if (agent === 'antigravity' && paneKey && typeof resolveSubModel === 'function') {
        try {
          const detected = await Promise.resolve(resolveSubModel({ paneKey }));
          if (typeof detected === 'string' && detected.trim()) {
            subModel = detected.trim().toLowerCase();
            subModelCache.set(paneKey, subModel);
          } else if (subModelCache.has(paneKey)) {
            subModel = subModelCache.get(paneKey);
          }
        } catch {
          if (subModelCache.has(paneKey)) subModel = subModelCache.get(paneKey);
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

      const orcaSessionId = rawSid;
      const terminalId = sanitizeTargetId(item.terminalId);
      const worktreeId = sanitizeInternalWorkspaceId(item.worktreeId);
      const workspaceLabel = sanitizeDisplayLabel(item.workspace, 100);
      const repoLabel = sanitizeDisplayLabel(item.repo, 80);
      const isFolder = Boolean(worktreeId && worktreeId.startsWith('folder:'));
      const jumpMode = terminalId ? 'terminal' : (worktreeId ? 'workspace' : 'none');
      const role = resolveSessionRole(orcaSessionId, workspaceLabel, bound);
      const updatedAt = normalizeUpdatedAt(item.updatedAt ?? item.lastActivityAt, at);
      let runningSince = null;
      if (ACTIVE_STATES.has(state)) {
        if (orcaSessionId) activeIds.add(orcaSessionId);
        const explicitStart = Number.isFinite(item.stateStartedAt) && item.stateStartedAt > 0
          ? normalizeUpdatedAt(item.stateStartedAt, at)
          : (Number.isFinite(item.mainAgent?.stateStartedAt) && item.mainAgent.stateStartedAt > 0
              ? normalizeUpdatedAt(item.mainAgent.stateStartedAt, at)
              : null);
        if (explicitStart !== null) {
          runningSince = explicitStart;
          if (orcaSessionId) runningSinceMap.set(orcaSessionId, explicitStart);
        } else if (orcaSessionId && runningSinceMap.has(orcaSessionId)) {
          runningSince = runningSinceMap.get(orcaSessionId);
        } else {
          runningSince = updatedAt <= at ? updatedAt : at;
          if (orcaSessionId) runningSinceMap.set(orcaSessionId, runningSince);
        }
      }
      const runningDurationMs = runningSince !== null ? Math.max(0, at - runningSince) : 0;

      if (orcaSessionId && (terminalId || worktreeId)) {
        nextTargets.set(orcaSessionId, {
          orcaSessionId,
          terminalId: terminalId || null,
          worktreeId: worktreeId || null,
          workspace: workspaceLabel,
          repo: repoLabel,
          isFolder,
        });
      }

      // Privacy boundary: NEVER emit lastAssistantMessage, paneKey, terminalId, or raw worktreeId/local paths to UI or /monitor.
      sessions.push({
        orcaSessionId,
        title: sanitizeDisplayLabel(item.title, 100),
        workspace: workspaceLabel,
        repo: repoLabel,
        agent: cleanRedactedText(agent, 40),
        modelId: cleanRedactedText(modelId, 48),
        modelLabel: cleanRedactedText(modelLabel, 48),
        pool: cleanRedactedText(pool, 40),
        role,
        state,
        runningSince,
        runningDurationMs,
        updatedAt,
        jumpMode,
      });
    }

    if (!includeDone) {
      for (const sid of [...runningSinceMap.keys()]) {
        if (!activeIds.has(sid)) runningSinceMap.delete(sid);
      }
      targetMap.clear();
      for (const [k, v] of nextTargets.entries()) targetMap.set(k, v);
    } else {
      for (const [k, v] of nextTargets.entries()) targetMap.set(k, v);
    }

    // Tier 1: bound main -> aux; Tier 2: blocked/waiting; Tier 3: longest running duration desc -> updatedAt desc.
    sessions.sort((a, b) => {
      const rDiff = rolePriority(a.role) - rolePriority(b.role);
      if (rDiff !== 0) return rDiff;
      const sDiff = statePriority(a.state) - statePriority(b.state);
      if (sDiff !== 0) return sDiff;
      const dDiff = (b.runningDurationMs || 0) - (a.runningDurationMs || 0);
      if (dDiff !== 0) return dDiff;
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
    targetMap.clear();
    runningSinceMap.clear();
    subModelCache.clear();
  }

  return {
    read,
    recordStatusChange,
    getCached,
    getCompactSummary,
    focusSession: (input, host) => {
      const sid = sanitizeTargetId(input?.orcaSessionId);
      const mapped = sid ? targetMap.get(sid) : null;
      if (mapped) {
        return focusSessionTarget(mapped, host, { execOrca });
      }
      return focusSessionTarget(input, host, { execOrca });
    },
    dispose,
  };
}
