import { cleanText } from '../../core/switch-history.mjs';

const MINUTE = 60_000;
const DAY = 86_400_000;
const SEVEN_DAYS = 7 * DAY;
const STORAGE_KEY = 'codex-iq-state';
const MAX_RECENT_RESULTS = 3;
const MAX_BATCH_POLL_ATTEMPTS = 60;
const TTFT_DEGRADED_MS = 15_000;
const LUNA_LEAD_SCORE_GAP = 0.5;
const LUNA_RE = /luna/i;
const HARD_TRANSIENT_ERR_RE = /\b(?:429|401|403|rate[_ -]?limit|usage limit|unauthorized|quota)\b/i;

export const DEFAULT_IQ_CONFIG = Object.freeze({
  enabled: true,
  model: 'gpt-6.3-astra',
  intervalMinMinutes: 30,
  intervalMaxMinutes: 60,
  lowQuotaSkipPercent: 15,
  retestDelayMinutes: 2,
  confirmDegradedStreak: 2,
  recoveryRequiredStreak: 3,
  maxRetestAttempts: 6,
  quarantineDays: 3,
  degradedTag: '弱智',
  quarantineTag: '隔离3天',
  quarantineGroup: '降智隔离',
});

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function sanitizeIqConfig(input, prev = DEFAULT_IQ_CONFIG) {
  const base = { ...DEFAULT_IQ_CONFIG, ...(prev && typeof prev === 'object' ? prev : {}) };
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  if (typeof input.model === 'string' && cleanText(input.model)) next.model = cleanText(input.model);
  if (input.intervalMinMinutes !== undefined) next.intervalMinMinutes = clampInt(input.intervalMinMinutes, 5, 1440, next.intervalMinMinutes);
  if (input.intervalMaxMinutes !== undefined) next.intervalMaxMinutes = clampInt(input.intervalMaxMinutes, 5, 1440, next.intervalMaxMinutes);
  if (next.intervalMaxMinutes < next.intervalMinMinutes) next.intervalMaxMinutes = next.intervalMinMinutes;
  if (input.lowQuotaSkipPercent !== undefined) next.lowQuotaSkipPercent = clampInt(input.lowQuotaSkipPercent, 0, 99, next.lowQuotaSkipPercent);
  if (input.retestDelayMinutes !== undefined) next.retestDelayMinutes = clampInt(input.retestDelayMinutes, 1, 60, next.retestDelayMinutes);
  if (input.confirmDegradedStreak !== undefined) next.confirmDegradedStreak = clampInt(input.confirmDegradedStreak, 1, 5, next.confirmDegradedStreak);
  if (input.recoveryRequiredStreak !== undefined) next.recoveryRequiredStreak = clampInt(input.recoveryRequiredStreak, 2, 5, next.recoveryRequiredStreak);
  if (input.maxRetestAttempts !== undefined) next.maxRetestAttempts = clampInt(input.maxRetestAttempts, 1, 20, next.maxRetestAttempts);
  if (input.quarantineDays !== undefined) next.quarantineDays = clampInt(input.quarantineDays, 1, 30, next.quarantineDays);
  if (typeof input.degradedTag === 'string' && cleanText(input.degradedTag)) next.degradedTag = cleanText(input.degradedTag);
  if (typeof input.quarantineTag === 'string' && cleanText(input.quarantineTag)) next.quarantineTag = cleanText(input.quarantineTag);
  if (typeof input.quarantineGroup === 'string') next.quarantineGroup = cleanText(input.quarantineGroup);
  return next;
}

function getMaxSampleTtft(fp) {
  const samples = Array.isArray(fp?.samples) ? fp.samples : [];
  let max = null;
  for (const s of samples) {
    const val = Number(s?.ttftMs ?? s?.firstByteMs);
    if (Number.isFinite(val) && (max === null || val > max)) max = val;
  }
  return max;
}

function normalizeModelId(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Pure classification function for a Cockpit Pelican fingerprint batch item.
 * Handles both real Cockpit JSON (`matchVerdict`, `medianTokensPerSecond`, `probability`)
 * and normalized aliases (`status`, `medianTps`, `confidence`).
 */
export function classifyPelicanItem(item, targetModel = DEFAULT_IQ_CONFIG.model) {
  const target = normalizeModelId(targetModel);
  if (!item || typeof item !== 'object') {
    return {
      verdict: 'inconclusive',
      detectedModel: null,
      status: 'missing',
      confidence: null,
      medianTps: null,
      medianTtftMs: null,
      maxSampleTtftMs: null,
      usedOutputs: 0,
      reason: '缺少指纹测试结果',
    };
  }

  const fp = item.fingerprint && typeof item.fingerprint === 'object' ? item.fingerprint : item;
  const itemError = cleanText(item.error || fp.error || '');
  const status = normalizeModelId(fp.matchVerdict ?? fp.status ?? fp.decision ?? '');
  const candidates = Array.isArray(fp.candidates) ? fp.candidates : [];
  const top = candidates[0] ?? null;
  const second = candidates[1] ?? null;
  const detectedModel = cleanText(top?.modelId || top?.name || fp.predictionId || fp.predictionName || '') || null;
  const detectedNorm = normalizeModelId(detectedModel);
  const confidenceRaw = fp.probability ?? fp.confidence ?? top?.probability;
  const confidence = Number.isFinite(Number(confidenceRaw)) ? Number(confidenceRaw) : null;
  const tpsRaw = fp.medianTokensPerSecond ?? fp.medianTps;
  const medianTps = Number.isFinite(Number(tpsRaw)) ? Number(tpsRaw) : null;
  const ttftRaw = fp.medianTtftMs;
  const medianTtftMs = Number.isFinite(Number(ttftRaw)) ? Number(ttftRaw) : null;
  const maxSampleTtftMs = getMaxSampleTtft(fp);
  const usedOutputs = Number.isFinite(Number(fp.usedOutputs)) ? Number(fp.usedOutputs) : (candidates.length > 0 ? 1 : 0);

  const meta = {
    detectedModel,
    status: status || 'unknown',
    confidence,
    medianTps,
    medianTtftMs,
    maxSampleTtftMs,
    usedOutputs,
  };

  if (itemError && (HARD_TRANSIENT_ERR_RE.test(itemError) || candidates.length === 0 || usedOutputs === 0)) {
    return { verdict: 'inconclusive', ...meta, reason: itemError };
  }
  if (status === 'unscorable' || fp.decision === 'unscorable' || candidates.length === 0 || usedOutputs === 0) {
    return { verdict: 'inconclusive', ...meta, reason: itemError || '样本不足或无法打分（unscorable）' };
  }

  // Exact match to target model passes.
  if (status === 'match' && detectedNorm && detectedNorm === target) {
    return { verdict: 'pass', ...meta, reason: `匹配目标模型 ${detectedModel}` };
  }

  const isNotTarget = Boolean(detectedNorm && detectedNorm !== target);
  const isLuna = LUNA_RE.test(detectedModel || '');
  const scoreLead = Number.isFinite(Number(top?.score)) && Number.isFinite(Number(second?.score))
    ? Number(top.score) - Number(second.score)
    : null;
  const highTtft = (medianTtftMs !== null && medianTtftMs > TTFT_DEGRADED_MS) ||
    (maxSampleTtftMs !== null && maxSampleTtftMs > TTFT_DEGRADED_MS);

  // Explicit mismatch / same_family pointing to another model is degraded.
  if ((status === 'same_family' || status === 'mismatch') && isNotTarget) {
    return { verdict: 'degraded', ...meta, reason: `识别为 ${detectedModel}（${status}）` };
  }

  // Top candidate is luna (including low_confidence when leading clearly, single candidate, or slow TTFT).
  if (isLuna) {
    if (status !== 'low_confidence' || !second || (scoreLead !== null && scoreLead >= LUNA_LEAD_SCORE_GAP) || highTtft) {
      return {
        verdict: 'degraded',
        ...meta,
        reason: highTtft
          ? `疑似降智 ${detectedModel}（TTFT ${Math.round(Math.max(medianTtftMs ?? 0, maxSampleTtftMs ?? 0))}ms）`
          : `识别为降智模型 ${detectedModel}`,
      };
    }
  }

  // Low confidence with non-target model and extreme TTFT (>15s) also flags degraded.
  if (status === 'low_confidence' && isNotTarget && highTtft) {
    return {
      verdict: 'degraded',
      ...meta,
      reason: `低置信度且首字超时，识别为 ${detectedModel}`,
    };
  }

  return {
    verdict: 'inconclusive',
    ...meta,
    reason: status === 'low_confidence'
      ? `置信度不足（${detectedModel || '未知'}）`
      : `无法判定（${status || 'unknown'} / ${detectedModel || '未知'}）`,
  };
}

function isBatchStillRunning(batch) {
  if (!batch || typeof batch !== 'object') return false;
  if (batch.finishedAt != null) return false;
  const st = normalizeModelId(batch.status);
  if (['finished', 'completed', 'failed', 'cancelled', 'canceled', 'dismissed', 'error'].includes(st)) {
    return false;
  }
  const items = Array.isArray(batch.items) ? batch.items : [];
  if (items.length > 0 && items.every((it) => it?.finishedAt != null || normalizeModelId(it?.fingerprint?.phase) === 'finished')) {
    return false;
  }
  return true;
}

function defaultAccountRecord() {
  return {
    status: 'healthy',
    degradedStreak: 0,
    passStreak: 0,
    retestAttempts: 0,
    nextCheckAt: null,
    quarantineUntil: null,
    quarantineCount: 0,
    quarantineTimestamps: [],
    frequentOffender: false,
    lastResult: null,
    recentResults: [],
    lastCheckedAt: null,
  };
}

function sanitizeAccountRecord(raw) {
  const base = defaultAccountRecord();
  if (!raw || typeof raw !== 'object') return base;
  const status = ['healthy', 'retesting', 'quarantined', 'reviving'].includes(raw.status) ? raw.status : 'healthy';
  const quarantineTimestamps = Array.isArray(raw.quarantineTimestamps)
    ? raw.quarantineTimestamps.filter((ts) => Number.isFinite(ts) && ts > 0).slice(-20)
    : [];
  return {
    status,
    degradedStreak: Number.isFinite(raw.degradedStreak) && raw.degradedStreak >= 0 ? Math.floor(raw.degradedStreak) : 0,
    passStreak: Number.isFinite(raw.passStreak) && raw.passStreak >= 0 ? Math.floor(raw.passStreak) : 0,
    retestAttempts: Number.isFinite(raw.retestAttempts) && raw.retestAttempts >= 0 ? Math.floor(raw.retestAttempts) : 0,
    nextCheckAt: Number.isFinite(raw.nextCheckAt) && raw.nextCheckAt > 0 ? raw.nextCheckAt : null,
    quarantineUntil: Number.isFinite(raw.quarantineUntil) && raw.quarantineUntil > 0 ? raw.quarantineUntil : null,
    quarantineCount: Number.isFinite(raw.quarantineCount) && raw.quarantineCount >= 0 ? Math.floor(raw.quarantineCount) : 0,
    quarantineTimestamps,
    frequentOffender: Boolean(raw.frequentOffender),
    lastResult: raw.lastResult && typeof raw.lastResult === 'object' ? raw.lastResult : null,
    recentResults: Array.isArray(raw.recentResults) ? raw.recentResults.slice(0, MAX_RECENT_RESULTS) : [],
    lastCheckedAt: Number.isFinite(raw.lastCheckedAt) && raw.lastCheckedAt > 0 ? raw.lastCheckedAt : null,
  };
}

function computeFrequentOffender(timestamps, at) {
  return timestamps.filter((ts) => at - ts <= SEVEN_DAYS).length >= 2;
}

function isAlreadyRunningError(err) {
  return /pelican_already_running|already.?running/i.test(String(err?.message || '') + ' ' + String(err?.stdout || ''));
}

export function createCodexIqMonitor({
  storage,
  cli,
  now = Date.now,
  random = Math.random,
  scheduleOnce = setTimeout,
  cancelOnce = clearTimeout,
  pollBatchMs = 5_000,
  maxPollAttempts = MAX_BATCH_POLL_ATTEMPTS,
  getAccounts = () => [],
  isManaged = () => true,
  ensureSilentGroup = null,
  onChanged = () => {},
  onLog = () => {},
  onPoolChanged = () => {},
  notify = () => {},
} = {}) {
  let config = { ...DEFAULT_IQ_CONFIG };
  let accounts = {};
  let priorityQueue = [];
  let inFlight = false;
  let activeAccountId = null;
  let disposed = false;
  let backoffUntil = 0;
  let timerId = null;
  let loaded = false;
  let quarantineGroupExists = null;
  let quarantineGroupCheckedAt = 0;
  let autoEnsuredGroupOnBoot = false;

  async function refreshQuarantineGroupStatus(force = false) {
    const groupName = config.quarantineGroup;
    if (!groupName) {
      quarantineGroupExists = null;
      return;
    }
    if (!cli?.accountGroupsList) return;
    const at = now();
    if (!force && at - quarantineGroupCheckedAt < 2 * MINUTE) return;
    quarantineGroupCheckedAt = at;
    try {
      const res = await cli.accountGroupsList();
      if (!res?.supported) {
        quarantineGroupExists = null;
        return;
      }
      const lower = groupName.toLowerCase();
      quarantineGroupExists = (res.groups || []).some((g) => {
        const name = cleanText(g?.name || g?.id || '').toLowerCase();
        return name === lower;
      });
    } catch {
      quarantineGroupExists = null;
    }
  }

  const ready = Promise.resolve()
    .then(() => storage?.get?.(STORAGE_KEY))
    .catch(() => null)
    .then((saved) => {
      if (saved && typeof saved === 'object') {
        config = sanitizeIqConfig(saved.config, DEFAULT_IQ_CONFIG);
        if (saved.accounts && typeof saved.accounts === 'object') {
          const next = {};
          for (const [id, rec] of Object.entries(saved.accounts)) {
            if (id) next[id] = sanitizeAccountRecord(rec);
          }
          accounts = next;
        }
      }
      loaded = true;
    });

  async function persist() {
    if (!storage?.set) return;
    try {
      await storage.set(STORAGE_KEY, { config, accounts });
    } catch { /* Non-fatal; in-memory state stays authoritative for this session. */ }
  }

  function randomIntervalMs() {
    const min = config.intervalMinMinutes * MINUTE;
    const max = Math.max(min, config.intervalMaxMinutes * MINUTE);
    return Math.round(min + random() * (max - min));
  }

  function ensureRecord(id) {
    if (!accounts[id]) accounts[id] = defaultAccountRecord();
    return accounts[id];
  }

  function sleep(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const handle = scheduleOnce(() => resolve(), ms);
      if (typeof handle?.unref === 'function') handle.unref();
    });
  }

  function emitLog(kind, accountId, message, meta = {}) {
    onLog({
      source: 'codex-iq',
      kind,
      accountId: accountId || null,
      message,
      at: now(),
      ...meta,
    });
  }

  async function ensureQuarantineGroup({ force = false } = {}) {
    const groupName = config.quarantineGroup;
    if (!groupName) return { success: false, ok: false, reason: '未配置隔离分组名称。' };
    if (!ensureSilentGroup) {
      return { success: false, ok: false, reason: '当前环境不支持自动创建 Cockpit 分组。' };
    }
    if (!force && quarantineGroupExists === true) {
      return { success: true, ok: true, created: false, alreadyExists: true, groupName };
    }
    let res;
    try {
      res = await ensureSilentGroup({ groupName });
    } catch (err) {
      res = { ok: false, reason: err?.message || 'ensure_group_error' };
    }
    if (res?.ok) {
      await refreshQuarantineGroupStatus(true);
      if (quarantineGroupExists === null) quarantineGroupExists = true;
      if (res.created) {
        emitLog('info', null, `已自动创建 Cockpit 静置分组「${groupName}」（已关闭配额刷新）`);
      }
      onChanged();
      return { success: true, ...res, groupName };
    }
    emitLog('warn', null, `自动创建 Cockpit 分组「${groupName}」失败：${res?.reason || 'unavailable'}`);
    onChanged();
    return { success: false, ok: false, reason: res?.reason || 'unavailable', groupName };
  }

  async function ensureSilentGroupNow() {
    await ready;
    return ensureQuarantineGroup({ force: true });
  }

  async function safeGroupAdd(accountId) {
    if (!config.quarantineGroup || !cli?.accountGroupAdd) return;
    try {
      const res = await cli.accountGroupAdd(config.quarantineGroup, [accountId]);
      if (res && res.ok === false && res.reason) {
        emitLog('warn', accountId, `分组「${config.quarantineGroup}」添加降级跳过（仅保留标签）：${res.reason}`);
      }
    } catch { /* Safe degradation: tag-only isolation keeps state machine intact. */ }
  }

  async function safeGroupRemove(accountId) {
    if (!config.quarantineGroup || !cli?.accountGroupRemove) return;
    try {
      await cli.accountGroupRemove(config.quarantineGroup, [accountId]);
    } catch { /* Safe degradation. */ }
  }

  function recordResult(rec, resultEntry) {
    rec.lastResult = resultEntry;
    rec.lastCheckedAt = resultEntry.at;
    rec.recentResults = [resultEntry, ...(rec.recentResults || [])].slice(0, MAX_RECENT_RESULTS);
  }

  async function runSingleFingerprint(accountId) {
    // Collision guard: never start a test if a Pelican batch is actively running.
    if (cli?.pelicanActive) {
      let activeBatch = null;
      try {
        activeBatch = await cli.pelicanActive();
      } catch (err) {
        emitLog('warn', accountId, `查询活跃 Pelican 任务失败，延后重试：${err?.message || 'ERROR'}`);
        return { kind: 'backoff', reason: 'active_check_failed' };
      }
      if (isBatchStillRunning(activeBatch)) {
        backoffUntil = now() + config.retestDelayMinutes * MINUTE;
        emitLog('info', accountId, `检测到 Pelican 正在运行其他任务，静默退避 ${config.retestDelayMinutes} 分钟`);
        return { kind: 'backoff', reason: 'pelican_busy' };
      }
    }

    let started;
    try {
      started = await cli.pelicanStartFingerprint(accountId, { model: config.model, concurrency: 1 });
    } catch (err) {
      if (isAlreadyRunningError(err)) {
        backoffUntil = now() + config.retestDelayMinutes * MINUTE;
        emitLog('info', accountId, `启动返回 pelican_already_running，静默退避 ${config.retestDelayMinutes} 分钟`);
        return { kind: 'backoff', reason: 'pelican_already_running' };
      }
      return {
        kind: 'result',
        batchId: null,
        classification: {
          verdict: 'inconclusive',
          detectedModel: null,
          status: 'cli_error',
          confidence: null,
          medianTps: null,
          medianTtftMs: null,
          maxSampleTtftMs: null,
          usedOutputs: 0,
          reason: err?.message || '启动测智失败',
        },
      };
    }

    const batchId = cleanText(started?.id || started?.batchId || '');
    let batch = started;
    if (batchId && isBatchStillRunning(batch)) {
      for (let attempt = 0; attempt < maxPollAttempts && !disposed; attempt++) {
        await sleep(pollBatchMs);
        if (disposed) return { kind: 'cancelled' };
        try {
          batch = await cli.pelicanGet(batchId);
        } catch (err) {
          return {
            kind: 'result',
            batchId,
            classification: {
              verdict: 'inconclusive',
              detectedModel: null,
              status: 'poll_error',
              confidence: null,
              medianTps: null,
              medianTtftMs: null,
              maxSampleTtftMs: null,
              usedOutputs: 0,
              reason: err?.message || '轮询测智结果失败',
            },
          };
        }
        if (!isBatchStillRunning(batch)) break;
      }
      if (isBatchStillRunning(batch)) {
        return {
          kind: 'result',
          batchId,
          classification: {
            verdict: 'inconclusive',
            detectedModel: null,
            status: 'timeout',
            confidence: null,
            medianTps: null,
            medianTtftMs: null,
            maxSampleTtftMs: null,
            usedOutputs: 0,
            reason: '等待 Pelican 指纹结果超时',
          },
        };
      }
    }

    const items = Array.isArray(batch?.items) ? batch.items : [];
    const matchedItem = items.find((it) => it?.accountId === accountId) ?? items[0] ?? null;
    const classification = classifyPelicanItem(matchedItem, config.model);
    return { kind: 'result', batchId: batchId || null, classification };
  }

  async function applyVerdict(accountId, label, outcome) {
    const at = now();
    const rec = ensureRecord(accountId);
    const retestMs = config.retestDelayMinutes * MINUTE;
    const cls = outcome.classification;
    const resultEntry = {
      verdict: cls.verdict,
      detectedModel: cls.detectedModel,
      status: cls.status,
      confidence: cls.confidence,
      medianTps: cls.medianTps,
      medianTtftMs: cls.medianTtftMs,
      at,
      batchId: outcome.batchId,
      reason: cls.reason,
    };
    recordResult(rec, resultEntry);

    if (cls.verdict === 'inconclusive') {
      rec.nextCheckAt = at + retestMs;
      emitLog('inconclusive', accountId, `${label} 测智无定论（不误判降智），${config.retestDelayMinutes}m 后重试：${cls.reason}`, { batchId: outcome.batchId });
      return;
    }

    if (rec.status === 'healthy') {
      if (cls.verdict === 'pass') {
        rec.degradedStreak = 0;
        rec.passStreak = 0;
        rec.nextCheckAt = at + randomIntervalMs();
        emitLog('pass', accountId, `${label} 测智正常：${cls.detectedModel || config.model}`, { batchId: outcome.batchId });
      } else {
        // Initial degradation: remove from API pool immediately, add degraded tag, enter retesting.
        try { await cli.apiServiceRemove([accountId]); } catch (err) {
          emitLog('warn', accountId, `${label} 移出 API 池失败：${err?.message || 'ERROR'}`);
        }
        try { await cli.accountTagsUpdate([accountId], { add: [config.degradedTag] }); } catch (err) {
          emitLog('warn', accountId, `${label} 添加「${config.degradedTag}」标签失败：${err?.message || 'ERROR'}`);
        }
        rec.status = 'retesting';
        rec.degradedStreak = 0;
        rec.passStreak = 0;
        rec.retestAttempts = 0;
        rec.nextCheckAt = at + retestMs;
        onPoolChanged();
        emitLog('degraded', accountId, `${label} 初判降智（${cls.detectedModel || cls.status}），已移出池并打标「${config.degradedTag}」，${config.retestDelayMinutes}m 后复测`, { batchId: outcome.batchId });
        notify('Codex 账号疑似降智', `${label} 初判为 ${cls.detectedModel || cls.status}，已移出 API 池等待复测。`);
      }
      return;
    }

    if (rec.status === 'retesting') {
      rec.retestAttempts = (rec.retestAttempts || 0) + 1;
      if (cls.verdict === 'degraded') {
        rec.degradedStreak += 1;
        rec.passStreak = 0;
        if (rec.degradedStreak >= config.confirmDegradedStreak) {
          await enterQuarantine(accountId, label, rec, at, cls, outcome.batchId, '复测连续降智确认隔离');
        } else if (rec.retestAttempts >= config.maxRetestAttempts) {
          await enterQuarantine(accountId, label, rec, at, cls, outcome.batchId, `复测已达上限 ${rec.retestAttempts}/${config.maxRetestAttempts} 次仍未通过，确认隔离`);
        } else {
          rec.nextCheckAt = at + retestMs;
          emitLog('degraded', accountId, `${label} 复测降智（${rec.degradedStreak}/${config.confirmDegradedStreak}，第 ${rec.retestAttempts}/${config.maxRetestAttempts} 次），${config.retestDelayMinutes}m 后继续复测`, { batchId: outcome.batchId });
        }
      } else {
        rec.passStreak += 1;
        rec.degradedStreak = 0;
        if (rec.passStreak >= config.recoveryRequiredStreak) {
          await restoreToHealthy(accountId, label, rec, at, outcome.batchId, `复测连续 ${rec.passStreak} 次全真，已回池`);
        } else if (rec.retestAttempts >= config.maxRetestAttempts) {
          await enterQuarantine(accountId, label, rec, at, cls, outcome.batchId, `复测震荡超限 ${rec.retestAttempts}/${config.maxRetestAttempts} 次未达连续 ${config.recoveryRequiredStreak} 次全真，确认隔离`);
        } else {
          rec.nextCheckAt = at + retestMs;
          emitLog('pass', accountId, `${label} 复测通过（${rec.passStreak}/${config.recoveryRequiredStreak}，第 ${rec.retestAttempts}/${config.maxRetestAttempts} 次），继续验证`, { batchId: outcome.batchId });
        }
      }
      return;
    }

    if (rec.status === 'reviving') {
      if (cls.verdict === 'pass') {
        rec.passStreak += 1;
        rec.degradedStreak = 0;
        if (rec.passStreak >= config.recoveryRequiredStreak) {
          await restoreToHealthy(accountId, label, rec, at, outcome.batchId, `复活连续 ${rec.passStreak} 次全真，已回池`);
        } else {
          rec.nextCheckAt = at + retestMs;
          emitLog('pass', accountId, `${label} 复活验证通过（${rec.passStreak}/${config.recoveryRequiredStreak}），继续连测`, { batchId: outcome.batchId });
        }
      } else {
        await enterQuarantine(accountId, label, rec, at, cls, outcome.batchId, '复活验证再次降智，重回隔离');
      }
    }
  }

  async function enterQuarantine(accountId, label, rec, at, cls, batchId, reasonPrefix) {
    try {
      await cli.accountTagsUpdate([accountId], { add: [config.degradedTag, config.quarantineTag] });
    } catch (err) {
      emitLog('warn', accountId, `${label} 添加隔离标签失败：${err?.message || 'ERROR'}`);
    }
    if (config.quarantineGroup && ensureSilentGroup) {
      if (cli?.accountGroupsList) {
        await refreshQuarantineGroupStatus(true);
      }
      if (quarantineGroupExists === false || !cli?.accountGroupsList) {
        await ensureQuarantineGroup();
      }
    }
    await safeGroupAdd(accountId);
    rec.status = 'quarantined';
    rec.quarantineUntil = at + config.quarantineDays * DAY;
    rec.nextCheckAt = rec.quarantineUntil;
    rec.quarantineCount += 1;
    rec.quarantineTimestamps = [...(rec.quarantineTimestamps || []), at].slice(-20);
    rec.frequentOffender = computeFrequentOffender(rec.quarantineTimestamps, at);
    rec.passStreak = 0;
    rec.degradedStreak = 0;
    rec.retestAttempts = 0;
    onPoolChanged();
    const offenderNote = rec.frequentOffender ? '（惯犯）' : '';
    emitLog('quarantine', accountId, `${label} ${reasonPrefix}${offenderNote}（${cls.detectedModel || cls.status}），隔离 ${config.quarantineDays} 天`, { batchId });
    notify('Codex 账号已隔离', `${label}${offenderNote} 确认降智，已隔离 ${config.quarantineDays} 天。`);
  }

  async function restoreToHealthy(accountId, label, rec, at, batchId, reason) {
    try {
      await cli.accountTagsUpdate([accountId], { remove: [config.degradedTag, config.quarantineTag] });
    } catch (err) {
      emitLog('warn', accountId, `${label} 移除隔离标签失败：${err?.message || 'ERROR'}`);
    }
    await safeGroupRemove(accountId);
    try {
      await cli.apiServiceAdd([accountId]);
    } catch (err) {
      emitLog('warn', accountId, `${label} 回池失败：${err?.message || 'ERROR'}`);
    }
    rec.status = 'healthy';
    rec.degradedStreak = 0;
    rec.passStreak = 0;
    rec.retestAttempts = 0;
    rec.quarantineUntil = null;
    rec.nextCheckAt = at + randomIntervalMs();
    onPoolChanged();
    emitLog('recover', accountId, `${label} ${reason}`, { batchId });
    notify('Codex 账号已恢复回池', `${label} ${reason}。`);
  }

  async function transitionExpiredQuarantines(at) {
    let changed = false;
    for (const [id, rec] of Object.entries(accounts)) {
      if (rec.status === 'quarantined' && Number.isFinite(rec.quarantineUntil) && at >= rec.quarantineUntil) {
        try {
          await cli.accountTagsUpdate([id], { remove: [config.quarantineTag] });
        } catch { /* Non-fatal. */ }
        await safeGroupRemove(id);
        rec.status = 'reviving';
        rec.quarantineUntil = null;
        rec.passStreak = 0;
        rec.degradedStreak = 0;
        rec.retestAttempts = 0;
        rec.nextCheckAt = at;
        changed = true;
        emitLog('revive_start', id, `${id} 隔离期满，进入复活 ${config.recoveryRequiredStreak} 连测阶段`);
      }
    }
    if (changed) {
      await persist();
      onChanged();
    }
  }

  function findNextCandidate(at) {
    const list = getAccounts();
    const byId = new Map(list.map((acc) => [acc.id, acc]));

    // 1. Priority queue (manual single test / reviveNow) always runs first (bypassing lowQuotaSkip).
    while (priorityQueue.length > 0) {
      const nextId = priorityQueue.shift();
      const acc = byId.get(nextId);
      if (acc && !acc.isApiKeyAccount) {
        return { account: acc, manual: true };
      }
    }

    if (!config.enabled || !isManaged()) return null;

    // 2. Retesting & reviving accounts take precedence over routine healthy checks.
    const dueRetest = [];
    const dueHealthy = [];
    for (const acc of list) {
      if (!acc || acc.isApiKeyAccount) continue;
      const rec = ensureRecord(acc.id);
      if (rec.status === 'quarantined') continue;
      if (rec.status === 'retesting' || rec.status === 'reviving') {
        const fiveRem = acc.fiveHour?.valid ? acc.fiveHour.remaining : null;
        if (Number.isFinite(fiveRem) && fiveRem < 5) continue;
        if (rec.nextCheckAt === null || at >= rec.nextCheckAt) {
          dueRetest.push({ account: acc, dueAt: rec.nextCheckAt ?? 0 });
        }
        continue;
      }
      // Healthy routine checks only target OAuth accounts inside the API pool with sufficient quota.
      if (!acc.inApiPool || acc.excluded) continue;
      if (rec.nextCheckAt === null) {
        // Stagger first auto check randomly by intervalMin..intervalMax to avoid bursting the pool on restart.
        rec.nextCheckAt = at + randomIntervalMs();
        continue;
      }
      const fiveRem = acc.fiveHour?.valid ? acc.fiveHour.remaining : null;
      if (!Number.isFinite(fiveRem) || fiveRem < config.lowQuotaSkipPercent) continue;
      if (at >= rec.nextCheckAt) {
        dueHealthy.push({ account: acc, dueAt: rec.nextCheckAt });
      }
    }

    dueRetest.sort((a, b) => a.dueAt - b.dueAt);
    if (dueRetest.length > 0) return { account: dueRetest[0].account, manual: false };
    dueHealthy.sort((a, b) => a.dueAt - b.dueAt);
    if (dueHealthy.length > 0) return { account: dueHealthy[0].account, manual: false };
    return null;
  }

  async function reconcileExternalState(at = now()) {
    const list = getAccounts();
    const qTag = config.quarantineTag;
    if (!qTag) return { adoptedCount: 0, adoptedIds: [] };
    const adoptedIds = [];
    for (const acc of list) {
      if (!acc || acc.isApiKeyAccount || acc.inApiPool) continue;
      const tags = Array.isArray(acc.tags) ? acc.tags : [];
      if (!tags.includes(qTag)) continue;
      const rec = ensureRecord(acc.id);
      if (rec.status === 'quarantined' || rec.status === 'reviving') continue;
      rec.status = 'quarantined';
      rec.quarantineUntil = at + config.quarantineDays * DAY;
      rec.nextCheckAt = rec.quarantineUntil;
      rec.passStreak = 0;
      rec.degradedStreak = 0;
      rec.retestAttempts = 0;
      adoptedIds.push(acc.id);
      const label = acc.label || acc.email || acc.id;
      emitLog('quarantine', acc.id, `自动纳管存量隔离账号：${label}（标签「${qTag}」，静置 ${config.quarantineDays} 天）`);
    }
    if (adoptedIds.length > 0) {
      await persist();
      onChanged();
    }
    return { adoptedCount: adoptedIds.length, adoptedIds };
  }

  async function retestAllDegraded({ includeQuarantined = false } = {}) {
    await ready;
    if (!cli) return { success: false, queuedCount: 0, queuedIds: [], reason: 'Cockpit CLI 未就绪。' };
    const at = now();
    await reconcileExternalState(at);
    const dTag = config.degradedTag;
    if (!dTag) return { success: false, queuedCount: 0, queuedIds: [], reason: '未配置降智标签名称。' };
    const list = getAccounts();
    const matched = [];
    for (const acc of list) {
      if (!acc || acc.isApiKeyAccount) continue;
      const tags = Array.isArray(acc.tags) ? acc.tags : [];
      if (!tags.includes(dTag)) continue;
      const rec = ensureRecord(acc.id);
      if (!includeQuarantined && rec.status === 'quarantined') continue;
      matched.push(acc.id);
    }
    if (matched.length === 0) {
      return {
        success: true,
        queuedCount: 0,
        queuedIds: [],
        message: includeQuarantined
          ? `当前没有带「${dTag}」标签的账号。`
          : '当前没有待复测的弱智标签账号（隔离静置号将在满 3 天后自动复测）。',
      };
    }
    for (const id of matched) {
      if (!priorityQueue.includes(id)) priorityQueue.push(id);
    }
    emitLog('manual', null, `已加入批量复测队列（${matched.length} 个「${dTag}」账号）：${matched.join('、')}`);
    onChanged();
    if (!inFlight) {
      void runTick({ forceManual: true });
    }
    return {
      success: true,
      queuedCount: matched.length,
      queuedIds: matched,
      message: `已将 ${matched.length} 个弱智标签账号加入串行复测队列。`,
    };
  }

  async function runTick({ forceManual = false } = {}) {
    await ready;
    if (disposed || inFlight || !cli) return { ran: false, reason: inFlight ? 'busy' : 'unavailable' };
    const at = now();
    await reconcileExternalState(at);
    await transitionExpiredQuarantines(at);

    if (!forceManual && at < backoffUntil) {
      return { ran: false, reason: 'backoff', backoffUntil };
    }
    if (at < backoffUntil && priorityQueue.length === 0) {
      return { ran: false, reason: 'backoff', backoffUntil };
    }

    const picked = findNextCandidate(at);
    await persist();
    if (!picked) return { ran: false, reason: 'idle' };

    const { account } = picked;
    const label = account.label || account.email || account.id;
    inFlight = true;
    activeAccountId = account.id;
    onChanged();
    try {
      const outcome = await runSingleFingerprint(account.id);
      if (outcome.kind === 'backoff') {
        const rec = ensureRecord(account.id);
        rec.nextCheckAt = Math.max(rec.nextCheckAt ?? 0, backoffUntil);
        await persist();
        return { ran: false, reason: outcome.reason, accountId: account.id };
      }
      if (outcome.kind === 'result') {
        await applyVerdict(account.id, label, outcome);
        await persist();
        return { ran: true, accountId: account.id, verdict: outcome.classification.verdict };
      }
      return { ran: false, reason: outcome.kind };
    } finally {
      inFlight = false;
      activeAccountId = null;
      onChanged();
    }
  }

  function scheduleLoop() {
    if (disposed || timerId !== null) return;
    void refreshQuarantineGroupStatus(true).then(async () => {
      if (disposed) return;
      if (!autoEnsuredGroupOnBoot && quarantineGroupExists === false && ensureSilentGroup) {
        autoEnsuredGroupOnBoot = true;
        await ensureQuarantineGroup();
      }
      if (!disposed) onChanged();
    });
    timerId = scheduleOnce(async () => {
      timerId = null;
      if (disposed) return;
      try {
        await refreshQuarantineGroupStatus(false);
        await runTick();
      } catch { /* Loop must stay alive. */ }
      scheduleLoop();
    }, 30_000);
    if (typeof timerId?.unref === 'function') timerId.unref();
  }

  function isApiKeyTarget(accountId) {
    if (accountId.startsWith('codex_apikey_') || accountId.startsWith('api-key-')) return true;
    const matched = getAccounts().find((acc) => acc && acc.id === accountId);
    return Boolean(matched?.isApiKeyAccount);
  }

  async function testAccountNow(accountId, { startImmediately = true } = {}) {
    await ready;
    if (!accountId || typeof accountId !== 'string') return { success: false, reason: '缺少账号 ID。' };
    if (isApiKeyTarget(accountId)) return { success: false, reason: 'API Key 账号不支持 Pelican 测智隔离。' };
    if (!cli) return { success: false, reason: 'Cockpit CLI 未就绪。' };
    priorityQueue = [accountId, ...priorityQueue.filter((id) => id !== accountId)];
    emitLog('manual', accountId, `已插队请求单测：${accountId}`);
    onChanged();
    if (startImmediately && !inFlight) {
      const res = await runTick({ forceManual: true });
      return { success: true, ...res };
    }
    return { success: true, queued: true };
  }

  async function togglePool(accountId, inPool) {
    await ready;
    if (!accountId || typeof accountId !== 'string') return { success: false, reason: '缺少账号 ID。' };
    if (!cli) return { success: false, reason: 'Cockpit CLI 未就绪。' };
    try {
      if (inPool) {
        await cli.apiServiceAdd([accountId]);
        emitLog('pool', accountId, `手动移入 API 服务池：${accountId}`);
      } else {
        await cli.apiServiceRemove([accountId]);
        emitLog('pool', accountId, `手动移出 API 服务池：${accountId}`);
      }
      onPoolChanged();
      onChanged();
      return { success: true, inPool: Boolean(inPool) };
    } catch (err) {
      return { success: false, reason: err?.message || '操作 API 服务池失败。' };
    }
  }

  async function reviveNow(accountId, { startImmediately = true } = {}) {
    await ready;
    if (!accountId || typeof accountId !== 'string') return { success: false, reason: '缺少账号 ID。' };
    if (isApiKeyTarget(accountId)) return { success: false, reason: 'API Key 账号不支持 Pelican 测智隔离。' };
    if (!cli) return { success: false, reason: 'Cockpit CLI 未就绪。' };
    const rec = ensureRecord(accountId);
    try {
      await cli.accountTagsUpdate([accountId], { remove: [config.quarantineTag] });
    } catch { /* Non-fatal. */ }
    await safeGroupRemove(accountId);
    rec.status = 'reviving';
    rec.quarantineUntil = null;
    rec.passStreak = 0;
    rec.degradedStreak = 0;
    rec.retestAttempts = 0;
    rec.nextCheckAt = now();
    await persist();
    emitLog('revive_start', accountId, `手动提前结束隔离，立即开始 ${config.recoveryRequiredStreak} 连测复活：${accountId}`);
    priorityQueue = [accountId, ...priorityQueue.filter((id) => id !== accountId)];
    onChanged();
    if (startImmediately && !inFlight) {
      const res = await runTick({ forceManual: true });
      return { success: true, ...res };
    }
    return { success: true, queued: true };
  }

  async function setConfig(patch) {
    await ready;
    const prevGroup = config.quarantineGroup;
    config = sanitizeIqConfig(patch, config);
    if (config.quarantineGroup !== prevGroup) {
      await refreshQuarantineGroupStatus(true);
    }
    await persist();
    onChanged();
    return { success: true, config: { ...config } };
  }

  function snapshot() {
    const at = now();
    const accountsCopy = {};
    for (const [id, rec] of Object.entries(accounts)) {
      const frequent = computeFrequentOffender(rec.quarantineTimestamps || [], at);
      accountsCopy[id] = {
        ...rec,
        frequentOffender: frequent,
        quarantineRemainingMs: rec.status === 'quarantined' && Number.isFinite(rec.quarantineUntil)
          ? Math.max(0, rec.quarantineUntil - at)
          : 0,
      };
    }
    return {
      loaded,
      available: Boolean(cli?.isAvailable?.()),
      running: inFlight,
      activeAccountId,
      backoffUntil: backoffUntil > at ? backoffUntil : null,
      queuedIds: [...priorityQueue],
      quarantineGroupStatus: {
        configured: Boolean(config.quarantineGroup),
        groupName: config.quarantineGroup || '',
        exists: quarantineGroupExists,
      },
      config: { ...config },
      accounts: accountsCopy,
    };
  }

  return {
    ready,
    start: scheduleLoop,
    runTick,
    reconcileExternalState,
    retestAllDegraded,
    ensureSilentGroupNow,
    testAccountNow,
    togglePool,
    reviveNow,
    setConfig,
    snapshot,
    dispose() {
      disposed = true;
      if (timerId !== null) {
        cancelOnce(timerId);
        timerId = null;
      }
    },
  };
}
