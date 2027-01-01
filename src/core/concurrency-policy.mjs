import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sanitizeSafeErrorMessage } from '../clients/cockpit-cli.mjs';
import { buildLiveSessionsCompactSummary } from './live-sessions.mjs';
import { buildModelRegistrySummary, DEFAULT_MODEL_REGISTRY, getRecModelsFromRegistry } from './model-registry.mjs';
import { cleanRedactedText, redactSensitiveText, redactValue, sanitizeSafeUrl } from './redact.mjs';
import { resolveBoundBot } from './session-dispatcher.mjs';
import { cleanText } from './switch-history.mjs';
import {
  computeEstimatedDaysLeft,
  DEFAULT_QUOTA_CALIBRATION,
  estimatePoolCapacity,
  resolveCodexPlanSpec,
  sanitizeQuotaCalibration,
} from './usage-estimator.mjs';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const LOGS_LIMIT = 50;
const RECOMMENDATION_HISTORY_LIMIT = 50;
const COMPACT_HISTORY_LIMIT = 5;
const DELIVERED_INTEL_TTL_MS = 7 * DAY_MS;
const REC_KEYS = ['astra', 'helium', 'neon', 'webNeon'];
const REC_ALLOWED_FIELDS = new Set([...REC_KEYS, 'reason', 'updatedBy', 'expectedVersion']);

export const RECOMMENDATION_SCOPE_NOTE = '仅计外派 Bot / worker，不含主会话（主会话另按 ~2 槽消耗计）；仅软推荐，非卡死上限';

function sanitizeMainSession(ms) {
  if (!ms || typeof ms !== 'object' || Array.isArray(ms)) return null;
  const modelFamily = cleanText(ms.modelFamily || '');
  if (!modelFamily) return null;
  return {
    ...(ms.botId ? { botId: cleanRedactedText(String(ms.botId), 120) } : {}),
    botName: ms.botName ? cleanRedactedText(String(ms.botName), 80) : null,
    chatId: ms.chatId ? cleanRedactedText(String(ms.chatId), 120) : null,
    agent: ms.agent ? cleanRedactedText(String(ms.agent), 40) : null,
    modelFamily: cleanRedactedText(modelFamily, 40),
    pool: ms.pool ? cleanRedactedText(String(ms.pool), 40) : null,
    label: ms.label ? cleanRedactedText(String(ms.label), 40) : cleanRedactedText(modelFamily, 40),
    equivalentSlots: Number.isFinite(ms.equivalentSlots) ? Math.max(0, Math.round(ms.equivalentSlots)) : 0,
    detectedAt: Number.isFinite(ms.detectedAt) ? ms.detectedAt : null,
    source: ms.source === 'agent_show' || ms.source === 'bot_list' ? ms.source : null,
    stale: Boolean(ms.stale),
  };
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const DEFAULT_RECOMMENDATION = Object.freeze({
  astra: null,
  helium: null,
  neon: null,
  webNeon: null,
  version: 0,
  source: 'unset',
  updatedBy: '',
  updatedAt: null,
  reason: '',
  scopeNote: RECOMMENDATION_SCOPE_NOTE,
});

export const HEALTH_LABELS = Object.freeze({
  healthy: '双池正常',
  attention: '有重置信号',
  degraded: '低水位/受限',
  critical: '严重告警',
});

export function hasHealthyQ1Fallback(q1) {
  if (!q1 || typeof q1 !== 'object') return false;
  const baseOk = Boolean(
    q1.status !== 'blocked' &&
    q1.gptBlocked !== true &&
    !q1.legacyProxyUrlDetected &&
    (q1.status === 'ok' || q1.status === 'near_miss'),
  );
  if (!baseOk) return false;
  if (q1.poolMode === 'on_demand') {
    if (q1.inPool === true) {
      return q1.poolPaused !== true && q1.poolRoutable !== false;
    }
    if (q1.inPool === false) {
      return q1.standbyReady === true;
    }
    return false;
  }
  return q1.inPool === true && q1.poolPaused !== true && q1.poolRoutable !== false;
}

function isActiveResetSignal(ri, nowMs = null) {
  if (!ri || typeof ri !== 'object') return false;
  if (ri.expired === true) return false;
  if (Number.isFinite(nowMs) && Number.isFinite(ri.expiresAt) && ri.expiresAt <= nowMs) {
    return false;
  }
  if (Number.isFinite(nowMs) && Number.isFinite(ri.targetResetAt) && ri.targetResetAt <= nowMs) {
    return false;
  }
  if (ri.level === 'L3') return ri.signal === 'sprint' || ri.mode === 'sprint';
  if (ri.level === 'L2') {
    const sig = ri.signal ?? ri.mode ?? 'none';
    return sig !== 'none' && sig !== 'cooldown';
  }
  return false;
}

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  enabled: true,
  intelPollMinutes: 15,
  staleMinutes: 10,
  pushEnabled: false,
  auxAutoWake: false,
  auxDailySweepCount: 1,
  maxDailyAutoAuxWakes: 6,
  pushCooldownMinutes: 45,
  maxDailyPushes: 3,
  maxUrgentPushPerDay: 3,
  mainBotId: '',
  mainBotName: '',
  mainChatId: '',
  auxBotId: '',
  auxBotName: '',
  auxChatId: 'new',
  quotaCalibration: DEFAULT_QUOTA_CALIBRATION,
});

export const DEFAULT_POLICY_SNAPSHOT_PATH = join(
  homedir(),
  '.config',
  'orca-agy-rotator',
  'policy-snapshot.json',
);

export const POLICY_CONFIG_STORAGE_KEY = 'rotator-policy-config';
export const POLICY_STATE_STORAGE_KEY = 'rotator-policy-state';
export const POLICY_LOGS_STORAGE_KEY = 'rotator-policy-logs';
export const POLICY_RECOMMENDATION_STORAGE_KEY = 'rotator-policy-recommendation-state';

const QUARANTINED_IQ_STATUSES = new Set(['degraded', 'retesting', 'quarantined', 'reviving']);
const DEFAULT_BAD_TAGS = ['隔离3天', '弱智'];
const PLATFORM_LABELS = Object.freeze({
  codex: 'Codex',
  antigravity: 'AGY',
});

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function formatYi(tokens) {
  if (!Number.isFinite(tokens)) return '—';
  const yi = tokens / 100_000_000;
  return yi >= 10 ? yi.toFixed(0) : yi.toFixed(1).replace(/\.0$/, '');
}

function formatRecVal(val) {
  return val === null || val === undefined ? '未设' : String(val);
}

function cloneRecommendationSlots(obj) {
  return {
    astra: Number.isInteger(obj?.astra) ? obj.astra : null,
    helium: Number.isInteger(obj?.helium) ? obj.helium : null,
    neon: Number.isInteger(obj?.neon) ? obj.neon : null,
    webNeon: Number.isInteger(obj?.webNeon) ? obj.webNeon : null,
  };
}

function buildDynamicRecSlots(obj, registry = null) {
  const regModels = getRecModelsFromRegistry(registry || DEFAULT_MODEL_REGISTRY);
  const incomingSlots = obj?.slots && typeof obj.slots === 'object' && !Array.isArray(obj.slots) ? obj.slots : null;
  const slots = {};
  for (const m of regModels) {
    const raw = incomingSlots && Object.hasOwn(incomingSlots, m.id)
      ? incomingSlots[m.id]
      : (m.legacyKey ? obj?.[m.legacyKey] : obj?.[m.id]);
    slots[m.id] = Number.isInteger(raw) ? raw : null;
  }
  if (incomingSlots) {
    for (const [k, v] of Object.entries(incomingSlots)) {
      if (!Object.hasOwn(slots, k)) {
        slots[k] = Number.isInteger(v) ? v : null;
      }
    }
  }
  return slots;
}

function cloneRecommendation(rec, versionOverride = undefined, registry = null) {
  const src = rec && typeof rec === 'object' ? rec : DEFAULT_RECOMMENDATION;
  const legacySlots = cloneRecommendationSlots(src);
  const slots = buildDynamicRecSlots(src, registry);
  const source = src.source === 'main_session' || src.source === 'manual' ? src.source : 'unset';
  const version = Number.isInteger(versionOverride) && versionOverride >= 0
    ? versionOverride
    : (Number.isInteger(src.version) && src.version >= 0 ? src.version : 0);
  return {
    ...legacySlots,
    slots,
    version,
    source,
    updatedBy: cleanRedactedText(src.updatedBy || '', 80),
    updatedAt: Number.isFinite(src.updatedAt) ? src.updatedAt : null,
    reason: cleanRedactedText(src.reason || '', 240),
    scopeNote: RECOMMENDATION_SCOPE_NOTE,
  };
}

const ALLOWED_PUSH_STATUSES = new Set(['pending', 'sent', 'failed', 'sent_aux', 'failed_aux', 'skipped']);

function cloneHistoryEntry(entry) {
  const pushStatus = ALLOWED_PUSH_STATUSES.has(entry?.pushStatus)
    ? entry.pushStatus
    : (entry?.pushedToMain ? 'sent' : (entry?.pushError ? 'failed' : 'skipped'));
  return {
    id: cleanText(String(entry?.id ?? '')),
    version: Number.isInteger(entry?.version) && entry.version >= 0 ? entry.version : null,
    at: Number.isFinite(entry?.at) ? entry.at : null,
    source: entry?.source === 'manual' ? 'manual' : 'main_session',
    updatedBy: cleanRedactedText(entry?.updatedBy || '', 80),
    prev: cloneRecommendationSlots(entry?.prev),
    next: cloneRecommendationSlots(entry?.next),
    reason: cleanRedactedText(entry?.reason || '', 240),
    pushStatus,
    pushedToMain: Boolean(entry?.pushedToMain),
    pushError: entry?.pushError ? cleanRedactedText(String(entry.pushError), 160) : null,
  };
}

function parseSlotValue(raw, key) {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: null };
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 20) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    return { ok: true, value: parsed };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 20) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
}

export function sanitizePolicyConfig(input, prev = DEFAULT_POLICY_CONFIG) {
  const base = {
    ...DEFAULT_POLICY_CONFIG,
    ...(prev && typeof prev === 'object' ? prev : {}),
    quotaCalibration: sanitizeQuotaCalibration(prev?.quotaCalibration, DEFAULT_QUOTA_CALIBRATION),
  };
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  const rawPoll = input.intelPollMinutes !== undefined ? input.intelPollMinutes : input.pollMinutes;
  if (rawPoll !== undefined) {
    next.intelPollMinutes = clampInt(rawPoll, 5, 240, next.intelPollMinutes);
  }
  if (input.staleMinutes !== undefined) next.staleMinutes = clampInt(input.staleMinutes, 2, 120, next.staleMinutes);
  if (typeof input.pushEnabled === 'boolean') next.pushEnabled = input.pushEnabled;
  if (typeof input.mainBotId === 'string') next.mainBotId = cleanText(input.mainBotId).slice(0, 120);
  if (typeof input.mainBotName === 'string') next.mainBotName = cleanText(input.mainBotName).slice(0, 120);
  if (typeof input.mainChatId === 'string') next.mainChatId = cleanText(input.mainChatId).slice(0, 120);
  if (typeof input.auxAutoWake === 'boolean') next.auxAutoWake = input.auxAutoWake;
  if (typeof input.auxBotId === 'string') next.auxBotId = cleanText(input.auxBotId).slice(0, 120);
  if (typeof input.auxBotName === 'string') next.auxBotName = cleanText(input.auxBotName).slice(0, 120);
  if (typeof input.auxChatId === 'string') next.auxChatId = cleanText(input.auxChatId).slice(0, 120);
  if (input.auxDailySweepCount !== undefined) {
    next.auxDailySweepCount = clampInt(input.auxDailySweepCount, 0, 2, next.auxDailySweepCount);
  }
  if (input.maxDailyAutoAuxWakes !== undefined) {
    next.maxDailyAutoAuxWakes = clampInt(input.maxDailyAutoAuxWakes, 1, 20, next.maxDailyAutoAuxWakes);
  }
  if (input.pushCooldownMinutes !== undefined) {
    next.pushCooldownMinutes = clampInt(input.pushCooldownMinutes, 5, 360, next.pushCooldownMinutes);
  }
  if (input.maxDailyPushes !== undefined) {
    next.maxDailyPushes = clampInt(input.maxDailyPushes, 1, 20, next.maxDailyPushes);
  }
  if (input.maxUrgentPushPerDay !== undefined) {
    next.maxUrgentPushPerDay = clampInt(input.maxUrgentPushPerDay, 1, 20, next.maxUrgentPushPerDay);
  }
  if (input.quotaCalibration && typeof input.quotaCalibration === 'object') {
    next.quotaCalibration = sanitizeQuotaCalibration(input.quotaCalibration, next.quotaCalibration);
  }
  return next;
}

function isApiKeyAccount(account) {
  if (!account || typeof account !== 'object') return false;
  const id = String(account.id || '');
  const plan = String(account.planType || '').toUpperCase();
  return Boolean(
    account.isApiKeyAccount ||
    account.usage?.isApiKeyAccount ||
    plan === 'API_KEY' ||
    id.startsWith('api-key-') ||
    id.startsWith('codex_apikey_'),
  );
}

function isQuarantinedAccount(account, state) {
  const degradedTag = cleanText(state?.iq?.config?.degradedTag) || '弱智';
  const quarantineTag = cleanText(state?.iq?.config?.quarantineTag) || '隔离3天';
  const tags = Array.isArray(account?.tags) ? account.tags : [];
  if (tags.some((t) => DEFAULT_BAD_TAGS.includes(t) || t === degradedTag || t === quarantineTag)) {
    return true;
  }
  const iqStatus = cleanText(
    account?.iq?.status ??
    account?.iqState?.status ??
    state?.iq?.accounts?.[account?.id]?.status ??
    '',
  ).toLowerCase();
  return QUARANTINED_IQ_STATUSES.has(iqStatus);
}

/**
 * Monitor-side canonical account eligibility (does NOT modify quota-policy.mjs rotation rules).
 * - Excludes skipped/excluded/API-key/quarantined accounts.
 * - Supports Codex Pro 100/200/500 & Business Premium with no 5h limit when weekly is valid.
 * - Excludes weekly === 0 accounts from usableAccounts/usableCount so exhaustion is never masked.
 * - Excludes switchable === false (unless active) in non-managed direct mode.
 */
export function selectMonitorEligibleAccounts(platform, state) {
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  const managedMode = platform === 'codex'
    ? Boolean(state?.cockpitManaged || state?.managedMode)
    : false;
  const usableAccounts = [];
  const schedulableAccounts = [];
  let eligibleCount = 0;
  let quarantinedCount = 0;
  let usableCount = 0;

  for (const acc of accounts) {
    if (!acc || typeof acc !== 'object') continue;
    if (acc.skipped === true || acc.excluded === true) continue;
    if (isApiKeyAccount(acc)) continue;

    if (isQuarantinedAccount(acc, state)) {
      quarantinedCount += 1;
      if (!managedMode || acc.inApiPool !== false) eligibleCount += 1;
      continue;
    }

    if (managedMode && acc.inApiPool === false) continue;

    const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
    const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);

    let monitorValid = false;
    if (platform === 'codex') {
      const spec = resolveCodexPlanSpec(acc.planType);
      if (!spec.hasFiveHourLimit) {
        // Pro 100/200/500 & Business Premium have no 5h cap: valid as long as weekly window is valid.
        monitorValid = Boolean(wkValid);
      } else {
        monitorValid = acc.valid !== false && (Boolean(fhValid) || Boolean(wkValid));
      }
    } else {
      monitorValid = acc.valid !== false && (Boolean(fhValid) || Boolean(wkValid));
    }

    if (!monitorValid) continue;

    // Non-managed direct routing: unswitchable non-active accounts cannot serve requests.
    if (!managedMode && acc.switchable === false && !acc.active) continue;

    eligibleCount += 1;
    schedulableAccounts.push(acc);

    // Depleted weekly quota blocks all requests even if 5h remaining > 0.
    if (wkValid && acc.weekly.remaining <= 0) {
      continue;
    }

    usableCount += 1;
    usableAccounts.push(acc);
  }

  return {
    managedMode,
    eligibleCount,
    quarantinedCount,
    usableCount,
    usableAccounts,
    schedulableAccounts,
  };
}

function resolveSnapshotAt(state) {
  const candidates = [state?.checkedAt, state?.syncedAt, state?.updatedAt];
  for (const ts of candidates) {
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return null;
}

function maskQ1AccountIdForSummary(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) return null;
  const match = id.match(/^codex_apikey_(.+)$/);
  if (match) {
    const tail = match[1];
    return tail.length > 8 ? `apikey_…${tail.slice(-6)}` : `apikey_${tail}`;
  }
  if (id.length <= 18) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

function sanitizeQ1CadenceSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const effRaw = raw.effectiveThresholds && typeof raw.effectiveThresholds === 'object'
    ? raw.effectiveThresholds
    : null;
  const numOrNull = (v) => (Number.isFinite(v) ? v : null);
  return {
    enabled: raw.enabled !== false,
    tier: typeof raw.tier === 'string' && raw.tier.trim() ? raw.tier.trim() : 'default',
    label: typeof raw.label === 'string' && raw.label.trim() ? cleanRedactedText(raw.label.trim(), 40) : '默认',
    minMinutes: numOrNull(raw.minMinutes),
    maxMinutes: numOrNull(raw.maxMinutes),
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? cleanRedactedText(raw.reason.trim(), 120) : null,
    scaledForSmallPool: Boolean(raw.scaledForSmallPool),
    effectiveThresholds: effRaw
      ? {
          totalOAuthPoolCount: numOrNull(effRaw.totalOAuthPoolCount),
          totalFiveHourCapTokens: numOrNull(effRaw.totalFiveHourCapTokens),
          enterUsable: numOrNull(effRaw.enterUsable),
          exitUsable: numOrNull(effRaw.exitUsable),
          warnUsable: numOrNull(effRaw.warnUsable),
          enterTokens: numOrNull(effRaw.enterTokens),
          exitTokens: numOrNull(effRaw.exitTokens),
          warnTokens: numOrNull(effRaw.warnTokens),
          sleepTokens: numOrNull(effRaw.sleepTokens),
        }
      : null,
  };
}

function sanitizeQ1OAuthSignalSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (
    !Number.isFinite(raw.totalOAuthPoolCount) ||
    !Number.isFinite(raw.usableOAuthCount) ||
    !Number.isFinite(raw.remainingFiveHourTokens)
  ) {
    return null;
  }
  return {
    totalOAuthPoolCount: Math.floor(raw.totalOAuthPoolCount),
    usableOAuthCount: Math.max(0, Math.floor(raw.usableOAuthCount)),
    remainingFiveHourTokens: Math.round(raw.remainingFiveHourTokens),
    totalFiveHourCapTokens: Number.isFinite(raw.totalFiveHourCapTokens) && raw.totalFiveHourCapTokens > 0
      ? Math.round(raw.totalFiveHourCapTokens)
      : null,
  };
}

function summarizeQ1(state) {
  const q1Snap = state?.q1;
  if (!q1Snap || typeof q1Snap !== 'object') {
    const fallbackBlocked = Boolean(state?.q1Blocked);
    return {
      status: fallbackBlocked ? 'blocked' : 'unknown',
      poolMode: 'always_in_pool',
      standbyState: fallbackBlocked ? 'blocked' : 'unknown',
      standbyReady: false,
      manualPoolPin: null,
      inPool: fallbackBlocked ? false : null,
      poolPaused: null,
      poolRoutable: false,
      pendingPoolAction: null,
      accountId: null,
      legacyProxyUrlDetected: false,
      lastCheckedAt: null,
      degradedRate: null,
      summary: fallbackBlocked ? '降智已移出号池' : '未检/样本不足',
      poolActionError: null,
      gptBlocked: fallbackBlocked,
      linked: false,
      cadence: null,
      oauthSignal: null,
    };
  }
  const poolMode = q1Snap.poolMode === 'on_demand' ? 'on_demand' : 'always_in_pool';
  const manualPoolPin = q1Snap.manualPoolPin === 'in' || q1Snap.manualPoolPin === 'out' ? q1Snap.manualPoolPin : null;
  const inPool = typeof q1Snap.inPool === 'boolean' ? q1Snap.inPool : null;
  const poolPaused = typeof q1Snap.poolPaused === 'boolean' ? q1Snap.poolPaused : null;
  const poolRoutable = typeof q1Snap.poolRoutable === 'boolean'
    ? q1Snap.poolRoutable
    : (inPool === true ? (poolPaused !== true) : false);
  const pendingPoolAction = q1Snap.pendingPoolAction === 'remove' || q1Snap.pendingPoolAction === 'add'
    ? q1Snap.pendingPoolAction
    : null;
  const legacyProxyUrlDetected = Boolean(q1Snap.legacyProxyUrlDetected);
  const accountId = typeof q1Snap.accountShortId === 'string' && q1Snap.accountShortId.trim()
    ? q1Snap.accountShortId.trim()
    : (typeof q1Snap.accountId === 'string' && q1Snap.accountId.trim() ? maskQ1AccountIdForSummary(q1Snap.accountId) : null);
  const rawPoolErr = typeof q1Snap.poolActionError === 'string' && q1Snap.poolActionError.trim()
    ? q1Snap.poolActionError.trim()
    : (typeof q1Snap.lastPoolActionError === 'string' && q1Snap.lastPoolActionError.trim()
        ? q1Snap.lastPoolActionError.trim()
        : null);
  const poolActionError = rawPoolErr ? cleanRedactedText(sanitizeSafeErrorMessage(rawPoolErr, 'CLI_POOL_ERROR'), 160) : null;
  const statusBlocked = Boolean(q1Snap.status === 'blocked' || q1Snap.gptBlocked === true || state?.q1Blocked);
  const lastCheckedAt = Number.isFinite(q1Snap.lastCheckedAt) ? q1Snap.lastCheckedAt : null;
  const lastSummary = q1Snap.lastSummary && typeof q1Snap.lastSummary === 'object' ? q1Snap.lastSummary : null;
  const validSamples = lastSummary && Number.isFinite(lastSummary.totalValid)
    ? lastSummary.totalValid
    : (Number.isFinite(q1Snap.validSampleCount) ? q1Snap.validSampleCount : null);

  let degradedRate = null;
  if (validSamples !== null && validSamples > 0) {
    degradedRate = Math.round(((Number(lastSummary?.totalDegraded) || 0) / validSamples) * 1000) / 1000;
  } else if (lastSummary && Number.isFinite(lastSummary.hitRate)) {
    degradedRate = Math.round((1 - lastSummary.hitRate) * 1000) / 1000;
  } else if (Number.isFinite(q1Snap.degradedRate)) {
    degradedRate = q1Snap.degradedRate;
  }

  let iqStatus = 'unknown';
  if (statusBlocked) iqStatus = 'blocked';
  else if (q1Snap.status === 'unknown') iqStatus = 'unknown';
  else if (lastSummary?.outcome === 'near_miss' || q1Snap.status === 'near_miss') iqStatus = 'near_miss';
  else if (lastSummary?.outcome === 'inconclusive' || (validSamples !== null && validSamples <= 0)) iqStatus = 'unknown';
  else if ((validSamples !== null && validSamples > 0) || (lastSummary && Number.isFinite(lastSummary.hitRate)) || q1Snap.status === 'ok') {
    iqStatus = 'ok';
  }

  const isHealthyIq = iqStatus === 'ok' || iqStatus === 'near_miss';
  const standbyReady = Boolean(
    poolMode === 'on_demand' &&
    !statusBlocked &&
    inPool === false &&
    !legacyProxyUrlDetected &&
    pendingPoolAction !== 'add' &&
    pendingPoolAction !== 'remove' &&
    manualPoolPin !== 'out' &&
    isHealthyIq &&
    (q1Snap.standbyReady === true || (q1Snap.standbyReady === undefined && q1Snap.config?.enabled !== false && Boolean(accountId))),
  );

  let standbyState = 'unknown';
  if (statusBlocked) standbyState = 'blocked';
  else if (!accountId) standbyState = 'unconfigured';
  else if (poolMode === 'on_demand') {
    if (inPool === true) standbyState = poolPaused === true ? 'unknown' : 'active_fallback';
    else if (inPool === false) standbyState = standbyReady ? 'standby' : 'unknown';
  } else if (inPool === true && poolPaused !== true) {
    standbyState = 'active_fallback';
  }

  let status = iqStatus;
  let summary = '未检/样本不足';
  if (statusBlocked) {
    status = 'blocked';
    if (pendingPoolAction === 'add' && inPool === false) summary = '已恢复但移回失败（重试中）';
    else if (inPool === false) summary = '降智已移出号池';
    else if (inPool === true) summary = '降智但移出失败（仍在池中，重试中）';
    else summary = '降智已触发移出（号池状态待核实）';
  } else if (poolMode === 'on_demand') {
    if (inPool === true && poolPaused === true) {
      status = 'unknown';
      summary = '已在池但已暂停';
    } else if (inPool === true) {
      summary = '兜底运行中（已在号池）';
    } else if (inPool === false) {
      if (pendingPoolAction === 'add') summary = '待拉入兜底（入池失败，重试中）';
      else if (manualPoolPin === 'out') summary = '已手动退回池外（不自动入池）';
      else if (standbyReady) summary = '健康待命（池外，见底自动入池）';
      else if (legacyProxyUrlDetected && isHealthyIq) summary = '正常（待改回上游URL）';
      else summary = '未检/待命（池外）';
    } else {
      summary = '号池状态待核实';
    }
  } else if (inPool === false) {
    if (pendingPoolAction === 'add') {
      summary = '已恢复但移回失败（重试中）';
    } else {
      status = 'unknown';
      summary = '已移出号池';
    }
  } else if (inPool === true && poolPaused === true) {
    status = 'unknown';
    summary = '已在池但已暂停';
  } else if (iqStatus === 'near_miss') {
    summary = '惊险告警（复测通过）';
  } else if (iqStatus === 'ok') {
    summary = legacyProxyUrlDetected ? '正常（待改回上游URL）' : '正常';
  }

  const gptBlocked = poolMode === 'on_demand'
    ? Boolean(statusBlocked || (inPool === true && poolPaused === true) || (inPool === false && pendingPoolAction === 'add'))
    : Boolean(statusBlocked || inPool === false || poolPaused === true);
  const linked = poolMode === 'on_demand'
    ? Boolean(accountId && ((poolRoutable && !statusBlocked) || standbyReady) && !legacyProxyUrlDetected)
    : Boolean(accountId && inPool === true && poolRoutable === true && !legacyProxyUrlDetected);

  return {
    status,
    poolMode,
    standbyState,
    standbyReady,
    manualPoolPin,
    inPool,
    poolPaused,
    poolRoutable,
    pendingPoolAction,
    accountId,
    legacyProxyUrlDetected,
    lastCheckedAt,
    degradedRate,
    summary,
    poolActionError,
    gptBlocked,
    linked,
    cadence: sanitizeQ1CadenceSummary(q1Snap.cadence),
    oauthSignal: sanitizeQ1OAuthSignalSummary(q1Snap.oauthSignal),
  };
}

function compactIntelEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    level: entry.level ?? null,
    signal: entry.signal ?? entry.mode ?? 'none',
    confidence: Number.isFinite(entry.confidence) ? entry.confidence : null,
    summary: cleanRedactedText(entry.summary || '', 180),
    sourceUrl: sanitizeSafeUrl(entry.sourceUrl ?? entry.url ?? null),
    expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : null,
    targetResetAt: Number.isFinite(entry.targetResetAt) ? entry.targetResetAt : null,
    judgedBy: entry.judgedBy ?? null,
    localJumpConfirmed: Boolean(entry.source === 'local_jump' && entry.judgedBy === 'local_jump'),
  };
}

function computeAccountEffectivePct(platform, acc) {
  const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
  const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);
  const hasFiveHour = platform === 'codex' ? resolveCodexPlanSpec(acc.planType).hasFiveHourLimit : true;
  const fhPct = fhValid ? Math.max(0, Math.min(100, acc.fiveHour.remaining)) : null;
  const wkPct = wkValid ? Math.max(0, Math.min(100, acc.weekly.remaining)) : null;
  if (!hasFiveHour) return wkPct;
  if (fhPct !== null && wkPct !== null) return Math.min(fhPct, wkPct);
  return fhPct ?? wkPct;
}

function computeNextRecoveryAt(platform, schedulableAccounts, at) {
  let earliest = null;
  for (const acc of schedulableAccounts) {
    const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
    const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);
    const hasFiveHour = platform === 'codex' ? resolveCodexPlanSpec(acc.planType).hasFiveHourLimit : true;
    const wkReset = Number(acc.weekly?.resetsAt);
    const fhReset = Number(acc.fiveHour?.resetsAt);
    const wkFuture = Number.isFinite(wkReset) && wkReset > at ? wkReset : null;
    const fhFuture = Number.isFinite(fhReset) && fhReset > at ? fhReset : null;
    const wkBlocked = wkValid && acc.weekly.remaining <= 0;
    const fhBlocked = hasFiveHour && fhValid && acc.fiveHour.remaining <= 0;
    const fhLow = hasFiveHour && fhValid && acc.fiveHour.remaining < 10;

    let blockingReset = null;
    if (wkBlocked && fhBlocked) {
      // Both windows depleted on the SAME account: usable only after the LATER reset unlocks!
      if (wkFuture !== null && fhFuture !== null) blockingReset = Math.max(wkFuture, fhFuture);
      else blockingReset = wkFuture ?? fhFuture;
    } else if (wkBlocked) {
      blockingReset = wkFuture;
    } else if (fhBlocked || fhLow) {
      blockingReset = fhFuture;
    }

    if (blockingReset !== null && (earliest === null || blockingReset < earliest)) {
      earliest = blockingReset;
    }
  }
  return earliest;
}

export function summarizePlatformPool(platform, state, at = Date.now(), staleMs = 10 * MINUTE_MS, options = {}) {
  const calibration = sanitizeQuotaCalibration(options?.calibration);
  const {
    managedMode,
    eligibleCount,
    quarantinedCount,
    usableAccounts: rawUsableAccounts,
    schedulableAccounts,
  } = selectMonitorEligibleAccounts(platform, state);

  // Keep cooling-down accounts (5h=0, weekly>0) in averages and weekly capacity;
  // only exclude them from usableAccounts / usableCount (immediately available right now).
  const usableAccounts = [];
  const effectiveValues = [];
  const fiveHourValues = [];
  const weeklyValues = [];
  for (const acc of rawUsableAccounts) {
    const eff = computeAccountEffectivePct(platform, acc);
    if (eff !== null) effectiveValues.push(eff);
    const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
    const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);
    if (fhValid) fiveHourValues.push(acc.fiveHour.remaining);
    if (wkValid) weeklyValues.push(acc.weekly.remaining);
    if (eff === null || eff > 0) {
      usableAccounts.push(acc);
    }
  }
  const usableCount = usableAccounts.length;

  const avgRaw = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null);
  const avgFiveHourRaw = avgRaw(fiveHourValues);
  const avgWeeklyRaw = avgRaw(weeklyValues);
  const avgEffectiveRaw = avgRaw(effectiveValues);
  const maxEffectiveRaw = effectiveValues.length ? Math.max(...effectiveValues) : null;
  const avgFiveHour = avgFiveHourRaw !== null ? Math.round(avgFiveHourRaw) : null;
  const avgWeekly = avgWeeklyRaw !== null ? Math.round(avgWeeklyRaw) : null;
  const avgEffectiveRemaining = avgEffectiveRaw !== null ? Math.round(avgEffectiveRaw) : null;
  const maxEffectiveRemaining = maxEffectiveRaw;
  const hasHealthyUsableAccount = effectiveValues.some((v) => v >= 10);
  const nextRecoveryAt = computeNextRecoveryAt(platform, schedulableAccounts, at);

  const snapshotAt = resolveSnapshotAt(state);
  const stale = snapshotAt === null || (at - snapshotAt) > staleMs;
  const capacity = estimatePoolCapacity(platform, rawUsableAccounts, calibration);
  const rawUsage = options?.usage && typeof options.usage === 'object' ? options.usage : { available: false };
  const estimatedDaysLeft = computeEstimatedDaysLeft(platform, capacity, rawUsage, calibration);
  let usage = { ...rawUsage, estimatedDaysLeft };
  const reg = options?.modelRegistry && Array.isArray(options.modelRegistry.models)
    ? options.modelRegistry
    : DEFAULT_MODEL_REGISTRY;
  if (platform === 'antigravity' && rawUsage.available) {
    const mult = sanitizeQuotaCalibration(calibration).agyHeliumMultiplier;
    const todayNeonEquivalentTokens = Math.round(
      (Number(rawUsage.todayNeonTokens) || 0) + (Number(rawUsage.todayHeliumTokens) || 0) / mult,
    );
    const weekNeonEquivalentTokens = Math.round(
      (Number(rawUsage.weekNeonTokens) || 0) + (Number(rawUsage.weekHeliumTokens) || 0) / mult,
    );
    const rawByModel = rawUsage.byModel && typeof rawUsage.byModel === 'object' && !Array.isArray(rawUsage.byModel)
      ? rawUsage.byModel
      : null;
    const byModel = {};
    if (rawByModel && Object.keys(rawByModel).length > 0) {
      for (const [mid, entry] of Object.entries(rawByModel)) {
        const tokens = Number.isFinite(entry?.tokens) ? Math.round(entry.tokens) : 0;
        const regMeta = reg.models.find((m) => m.id === mid || m.legacyKey === mid);
        let weight = Number.isFinite(entry?.weight) ? entry.weight : (Number.isFinite(regMeta?.costWeight) ? regMeta.costWeight : 1);
        if (mid === 'helium' && mult > 0) weight = Math.round((1 / mult) * 10000) / 10000;
        byModel[mid] = {
          label: regMeta?.label || entry?.label || (mid === 'other' ? '其他' : mid),
          tokens,
          weight,
          equivalentTokens: Math.round(tokens * weight),
        };
      }
    } else {
      const neonTok = Number(rawUsage.todayNeonTokens) || 0;
      const heliumTok = Number(rawUsage.todayHeliumTokens) || 0;
      const otherTok = Number(rawUsage.todayOtherTokens) || 0;
      const neonMeta = reg.models.find((m) => m.id === 'neon');
      const heliumMeta = reg.models.find((m) => m.id === 'helium');
      if (neonTok > 0) byModel.neon = { label: neonMeta?.label || 'Neon', tokens: Math.round(neonTok), weight: 1, equivalentTokens: Math.round(neonTok) };
      if (heliumTok > 0) {
        const hw = mult > 0 ? Math.round((1 / mult) * 10000) / 10000 : 0.5;
        byModel.helium = { label: heliumMeta?.label || 'Helium', tokens: Math.round(heliumTok), weight: hw, equivalentTokens: Math.round(heliumTok * hw) };
      }
      if (otherTok > 0) byModel.other = { label: '其他', tokens: Math.round(otherTok), weight: 1, equivalentTokens: Math.round(otherTok) };
    }
    usage = { ...usage, todayNeonEquivalentTokens, weekNeonEquivalentTokens, byModel };
  }

  return {
    platform,
    ...(platform === 'codex' ? { managedMode } : {}),
    usableCount,
    eligibleCount,
    quarantinedCount,
    avgFiveHour,
    avgFiveHourRaw,
    avgWeekly,
    avgWeeklyRaw,
    avgEffectiveRemaining,
    avgEffectiveRaw,
    maxEffectiveRemaining,
    maxEffectiveRaw,
    hasHealthyUsableAccount,
    nextRecoveryAt,
    stale,
    snapshotAt,
    capacity,
    usage,
    ...(platform === 'codex' ? { q1: summarizeQ1(state) } : {}),
    resetIntel: compactIntelEntry(options?.resetIntel ?? null),
  };
}

function buildHighlights(codex, agy) {
  const lines = [];
  const codexQ1Fallback = hasHealthyQ1Fallback(codex.q1);
  if (codex.usableCount > 0) {
    lines.push(
      `Codex 5h 均余 ${codex.avgFiveHour ?? '—'}%（周剩余约 ${formatYi(codex.capacity.remainingWeeklyTokens)} 亿 Astra）`,
    );
  } else if (codex.eligibleCount === 0 || !Number.isFinite(codex.snapshotAt)) {
    lines.push('Codex 账号列表加载中（或未配置）');
  } else {
    lines.push('Codex 当前无可用账号');
  }
  if (isPoolLow(codex) && codexQ1Fallback) {
    lines.push('Codex 号池偏低（q1 正常保底）');
  }

  if (agy.usableCount > 0) {
    lines.push(
      `AGY 5h 均余 ${agy.avgFiveHour ?? '—'}%（周剩余约 ${formatYi(agy.capacity.remainingWeeklyNeonTokens)} 亿 Neon / ${formatYi(agy.capacity.remainingWeeklyHeliumTokens)} 亿 Helium）`,
    );
  } else if (agy.eligibleCount === 0 || !Number.isFinite(agy.snapshotAt)) {
    lines.push('AGY 账号列表加载中（或未配置）');
  } else {
    lines.push('AGY 当前无可用账号');
  }

  if (codex.q1?.pendingPoolAction === 'add' && codex.q1?.inPool === false) {
    lines.push(codex.q1.poolMode === 'on_demand' && codex.q1.status !== 'blocked'
      ? '公司 q1 入池兜底失败（重试中）'
      : '公司 q1 已恢复但移回号池失败（重试中）');
  } else if (codex.q1?.status === 'blocked') {
    if (codex.q1.inPool === false) lines.push('公司 q1 降智已移出号池');
    else if (codex.q1.inPool === true) lines.push('公司 q1 降智但移出失败（仍在池中，重试中）');
    else lines.push('公司 q1 降智已触发移出（号池状态待核实）');
  } else if (codex.q1?.legacyProxyUrlDetected) {
    lines.push('公司 q1 仍指向本地旧代理地址，请改回真实上游');
  } else if (codex.q1?.inPool === true && codex.q1?.poolPaused === true) {
    lines.push('公司 q1 已在号池中暂停，当前不可保底');
  } else if (codex.q1?.poolMode === 'on_demand' && codex.q1?.inPool === false && codex.q1?.standbyReady === true) {
    if (codex.q1.status === 'near_miss') lines.push('公司 q1 近期触发惊险告警（复测通过）');
  } else if (codex.q1?.poolMode === 'on_demand' && codex.q1?.inPool === true) {
    lines.push('公司 q1 兜底运行中（已在号池）');
  } else if (codex.q1?.inPool === false && codex.q1.poolMode !== 'on_demand') {
    lines.push('公司 q1 已移出号池');
  } else if (codex.q1?.status === 'near_miss') {
    lines.push('公司 q1 近期触发惊险告警（复测通过）');
  }

  for (const pool of [codex, agy]) {
    const ri = pool.resetIntel;
    if (!ri) continue;
    const label = PLATFORM_LABELS[pool.platform];
    const conf = Number.isFinite(ri.confidence) ? ` ${ri.confidence}分` : '';
    if (ri.localJumpConfirmed) {
      lines.push(`${label} 本机回血实锤（${ri.level || 'L3'}${conf}）`);
    } else if (ri.level === 'L0' || ri.signal === 'cooldown') {
      lines.push(`${label} 近期官方收口（${ri.level || 'L0'}${conf}）`);
    } else if (ri.level === 'L3' && ri.signal === 'sprint') {
      lines.push(`${label} 即将重置（${ri.level}${conf}）`);
    } else if (ri.level === 'L2' && ri.signal !== 'none' && ri.signal !== 'cooldown') {
      lines.push(`${label} 命中重置信号（${ri.level}${conf}）`);
    }
  }
  return lines;
}

function isPoolLoaded(pool) {
  return Boolean(
    pool &&
    pool.stale !== true &&
    Number.isFinite(pool.snapshotAt) &&
    Number(pool.eligibleCount) > 0,
  );
}

function isPoolExhausted(pool) {
  if (!isPoolLoaded(pool)) return false;
  if (pool.usableCount === 0) return true;
  if (pool.hasHealthyUsableAccount === true) return false;
  const eff = pool.avgEffectiveRaw ?? pool.avgEffectiveRemaining;
  if (eff !== null && eff !== undefined) {
    return eff < 10;
  }
  const fh = pool.avgFiveHourRaw ?? pool.avgFiveHour;
  return fh !== null && fh !== undefined && fh < 10;
}

function isPoolLow(pool) {
  if (!isPoolLoaded(pool)) return false;
  if (isPoolExhausted(pool)) return true;
  const eff = pool.avgEffectiveRaw ?? pool.avgEffectiveRemaining ?? pool.avgFiveHourRaw ?? pool.avgFiveHour;
  const wk = pool.avgWeeklyRaw ?? pool.avgWeekly;
  return (
    (eff !== null && eff !== undefined && eff < 20) ||
    (wk !== null && wk !== undefined && wk < 20)
  );
}

function resolveHealth(codex, agy, nowMs = null) {
  const codexLoaded = isPoolLoaded(codex);
  const codexQ1Fallback = hasHealthyQ1Fallback(codex.q1);
  const codexLow = isPoolLow(codex);
  const codexExhausted = isPoolExhausted(codex);
  const codexEffectiveLow = codexLow && !codexQ1Fallback;
  const codexEffectiveExhausted = codexExhausted && !codexQ1Fallback;
  const codexEffectiveZero = codexLoaded && codex.usableCount === 0 && !codexQ1Fallback;

  const agyLoaded = isPoolLoaded(agy);
  const agyLow = isPoolLow(agy);
  const agyExhausted = isPoolExhausted(agy);
  const agyZero = agyLoaded && agy.usableCount === 0;

  if (codexEffectiveZero || (codexEffectiveExhausted && agyExhausted) || (codexLoaded && codex.usableCount === 0 && agyZero)) {
    return 'critical';
  }
  if (codexEffectiveLow || agyLow) {
    return 'degraded';
  }
  const hasResetSignal = [codex.resetIntel, agy.resetIntel].some((ri) => isActiveResetSignal(ri, nowMs));
  if (hasResetSignal) {
    return 'attention';
  }
  return 'healthy';
}

function buildFactsLine(codex, agy) {
  return `Codex 剩 ${formatYi(codex.capacity.remainingWeeklyTokens)}亿 Astra（5h ${formatYi(codex.capacity.remainingFiveHourTokens)}亿）｜AGY 剩 ${formatYi(agy.capacity.remainingWeeklyNeonTokens)}亿 Neon / ${formatYi(agy.capacity.remainingWeeklyHeliumTokens)}亿 Helium（5h ${formatYi(agy.capacity.remainingFiveHourNeonTokens)}亿）`;
}

export function evaluatePoolMonitor({
  codexState = null,
  antigravityState = null,
  intel = null,
  usage = null,
  modelRegistry = null,
  config = DEFAULT_POLICY_CONFIG,
  now = Date.now(),
} = {}) {
  const cfg = sanitizePolicyConfig(config);
  const staleMs = cfg.staleMinutes * MINUTE_MS;

  const getIntelFor = (platform) => {
    if (!intel) return null;
    if (typeof intel.getEffectiveIntelForPlatform === 'function') {
      return intel.getEffectiveIntelForPlatform(platform, now);
    }
    return intel[platform] ?? null;
  };

  const codexIntelRaw = getIntelFor('codex');
  const agyIntelRaw = getIntelFor('antigravity');
  const codexUsage = isUsageCrossDay(usage?.codex, now)
    ? scrubRolloverUsage(usage.codex, 'codex')
    : usage?.codex;
  const agyUsage = isUsageCrossDay(usage?.antigravity, now)
    ? scrubRolloverUsage(usage.antigravity, 'antigravity')
    : usage?.antigravity;

  const codex = summarizePlatformPool('codex', codexState, now, staleMs, {
    calibration: cfg.quotaCalibration,
    usage: codexUsage,
    resetIntel: codexIntelRaw,
    modelRegistry,
  });
  const antigravity = summarizePlatformPool('antigravity', antigravityState, now, staleMs, {
    calibration: cfg.quotaCalibration,
    usage: agyUsage,
    resetIntel: agyIntelRaw,
    modelRegistry,
  });

  const stalePlatforms = [codex, antigravity].filter((p) => p.stale).map((p) => p.platform);
  const stale = stalePlatforms.length === 2;
  const health = resolveHealth(codex, antigravity, now);
  const healthLabel = HEALTH_LABELS[health];
  const highlights = buildHighlights(codex, antigravity);

  return {
    updatedAt: now,
    dayKey: localDateKey(now),
    stale,
    stalePlatforms,
    health,
    healthLabel,
    highlights,
    platforms: { codex, antigravity },
    _q1Status: `${codex.q1?.status ?? ''}:${codex.q1?.poolMode ?? ''}:${codex.q1?.standbyState ?? ''}:${Boolean(codex.q1?.standbyReady)}:${String(codex.q1?.inPool ?? '')}:${String(codex.q1?.poolPaused ?? '')}:${String(codex.q1?.pendingPoolAction ?? '')}:${Boolean(codex.q1?.legacyProxyUrlDetected)}:${Boolean(codex.q1?.gptBlocked)}`,
    _intelEventIds: {
      codex: codexIntelRaw?.eventId ?? null,
      antigravity: agyIntelRaw?.eventId ?? null,
    },
  };
}

function nextExhaustedHysteresis(wasExhausted, pool) {
  if (!isPoolLoaded(pool)) return Boolean(wasExhausted);
  const enteredExhausted = isPoolExhausted(pool);
  const recoveryMetric = pool.avgEffectiveRaw ?? pool.avgEffectiveRemaining
    ?? pool.avgFiveHourRaw ?? pool.avgFiveHour
    ?? pool.avgWeeklyRaw ?? pool.avgWeekly;
  const maxEff = pool.maxEffectiveRaw ?? pool.maxEffectiveRemaining;
  const reachedRecovery = pool.usableCount > 0 && (
    (recoveryMetric !== null && recoveryMetric !== undefined && recoveryMetric >= 25) ||
    (maxEff !== null && maxEff !== undefined && maxEff >= 25 && pool.hasHealthyUsableAccount)
  );
  if (wasExhausted) {
    // Strict hysteresis deadband: MUST stay exhausted throughout 10..24.99% until >= 25%!
    return !reachedRecovery;
  }
  return enteredExhausted;
}

function buildPoolHeadline(label, pool, kind, q1Summary) {
  const verb = kind === 'recovered' ? '恢复至' : '降至';
  if (pool.usableCount === 0) {
    return `${label} ${kind === 'recovered' ? '恢复可用' : '均余降至 0（无可用号）'} · q1 ${q1Summary}`;
  }
  if (pool.avgFiveHour === null) {
    const val = pool.avgWeekly ?? pool.avgEffectiveRemaining ?? '—';
    return `${label} 周均余${verb} ${val}% · q1 ${q1Summary}`;
  }
  const effRaw = pool.avgEffectiveRaw ?? pool.avgEffectiveRemaining;
  const fhRaw = pool.avgFiveHourRaw ?? pool.avgFiveHour;
  if (
    pool.avgWeekly !== null &&
    pool.avgWeekly !== undefined &&
    effRaw !== null &&
    effRaw !== undefined &&
    fhRaw !== null &&
    fhRaw !== undefined &&
    effRaw < fhRaw
  ) {
    const wkRaw = pool.avgWeeklyRaw ?? pool.avgWeekly;
    if (wkRaw !== null && wkRaw !== undefined && wkRaw <= effRaw + 0.001) {
      return `${label} 周均余${verb} ${pool.avgWeekly}% · q1 ${q1Summary}`;
    }
    if (pool.avgFiveHour === 0 && (pool.avgEffectiveRemaining ?? 0) > 0) {
      return `${label} 有效均余${verb} ${pool.avgEffectiveRemaining}%（可用 ${pool.usableCount} 号） · q1 ${q1Summary}`;
    }
    return `${label} 有效均余${verb} ${pool.avgEffectiveRemaining}%（周均余 ${pool.avgWeekly}%） · q1 ${q1Summary}`;
  }
  if (pool.avgFiveHour === 0 && (pool.avgEffectiveRemaining ?? 0) > 0) {
    return `${label} 有效均余${verb} ${pool.avgEffectiveRemaining}%（可用 ${pool.usableCount} 号） · q1 ${q1Summary}`;
  }
  return `${label} 5h 均余${verb} ${pool.avgFiveHour}% · q1 ${q1Summary}`;
}

function isAuxAutoGateEnabled(cfg) {
  return Boolean(cfg?.auxAutoWake && (cleanText(cfg?.auxBotId) || cleanText(cfg?.auxBotName)) && cleanText(cfg?.auxChatId));
}

function isMainPushEligibleResetSignal(ri, auxGateEnabled, nowMs = null) {
  if (!isActiveResetSignal(ri, nowMs)) return false;
  if (auxGateEnabled) return false; // When aux session is enabled, ALL automatic alerts/intel route to aux first.
  if (ri.localJumpConfirmed === true) return true;
  const isL3Sprint = ri.level === 'L3' && (ri.signal === 'sprint' || ri.mode === 'sprint');
  if (!isL3Sprint) return false; // Never push L2 (rule or aux) directly to main session.
  return ri.judgedBy === 'aux' || (Number.isFinite(ri.targetResetAt) && (!Number.isFinite(nowMs) || ri.targetResetAt > nowMs));
}

function isAuxEscalationAlertResetSignal(ri, nowMs = null) {
  // Only local_jump needs an explicit alert entry for aux wake; external L2/rule-L3 come via getUnreviewedAuxEvents.
  if (!isActiveResetSignal(ri, nowMs)) return false;
  return ri.localJumpConfirmed === true;
}

function resolvePoolRecoveryMetric(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const val = pool.avgEffectiveRaw ?? pool.avgEffectiveRemaining
    ?? pool.avgFiveHourRaw ?? pool.avgFiveHour
    ?? pool.avgWeeklyRaw ?? pool.avgWeekly;
  return Number.isFinite(val) ? Number(val) : null;
}

function hasGenuineRecovery(pool, trough) {
  if (!isPoolLoaded(pool) || pool.usableCount <= 0) return false;
  if (!trough || typeof trough !== 'object') return true;
  const curMetric = resolvePoolRecoveryMetric(pool);
  const curWk = pool.avgWeeklyRaw ?? pool.avgWeekly;
  const metricGain = Number.isFinite(trough.metric) && Number.isFinite(curMetric)
    ? (curMetric - trough.metric)
    : null;
  const weeklyDropped = Number.isFinite(trough.weekly) && Number.isFinite(curWk) && curWk < trough.weekly - 0.5;
  if (weeklyDropped) {
    // Reject fake recoveries where weekly quota fell while effective quota barely ticked up (e.g. 0->2% or 23.5->25.1%),
    // while still permitting large real capacity injections/resets (e.g. +20% from added Pro account or 5h reset).
    return metricGain !== null && metricGain >= 15;
  }
  const metricGainOk = metricGain !== null ? metricGain >= 8 : false;
  const usableGainOk = Number.isFinite(trough.usableCount)
    ? pool.usableCount > trough.usableCount
    : false;
  return metricGainOk || usableGainOk;
}

function resolveLiveAlertForDispatch(alert, liveView, prevObserved, delivered, { auxGateEnabled = false, forMainDirectPush = false, exhaustedTrough = null } = {}) {
  if (!alert || !liveView) return { valid: false, headline: '' };
  if (forMainDirectPush && auxGateEnabled) return { valid: false, headline: '' };
  if (alert.intelPlatform || alert.eventKey === 'pool_account_dropped' || alert.eventKey === 'main_model_changed') {
    return { valid: true, headline: alert.headline };
  }
  const codex = liveView.platforms?.codex;
  const agy = liveView.platforms?.antigravity;
  const d = delivered || {};
  const codexExhausted = nextExhaustedHysteresis(Boolean(prevObserved?.codexExhausted), codex);
  const agyExhausted = nextExhaustedHysteresis(Boolean(prevObserved?.agyExhausted), agy);
  const q1Blocked = Boolean(codex?.q1?.gptBlocked);
  const codexLow = isPoolLow(codex);
  const q1Summary = codex?.q1?.summary || '未检/样本不足';
  switch (alert.eventKey) {
    case 'codex_exhausted':
      return { valid: isPoolLoaded(codex) && !d.codexExhausted && codexExhausted, headline: buildPoolHeadline('Codex', codex, 'exhausted', q1Summary) };
    case 'codex_recovered':
      return {
        valid: isPoolLoaded(codex) && Boolean(d.codexExhausted) && !codexExhausted && hasGenuineRecovery(codex, exhaustedTrough?.codex),
        headline: buildPoolHeadline('Codex', codex, 'recovered', q1Summary),
      };
    case 'agy_exhausted':
      return { valid: isPoolLoaded(agy) && !d.agyExhausted && agyExhausted, headline: buildPoolHeadline('AGY', agy, 'exhausted', q1Summary) };
    case 'agy_recovered':
      return {
        valid: isPoolLoaded(agy) && Boolean(d.agyExhausted) && !agyExhausted && hasGenuineRecovery(agy, exhaustedTrough?.antigravity),
        headline: buildPoolHeadline('AGY', agy, 'recovered', q1Summary),
      };
    case 'q1_blocked': {
      const label = codex?.q1?.status === 'blocked'
        ? (codex.q1.inPool === false
            ? '公司 q1 降智已移出号池'
            : (codex.q1.inPool === true
                ? '公司 q1 降智但移出失败（仍在池中，重试中）'
                : '公司 q1 降智已触发移出（号池状态待核实）'))
        : (codex?.q1?.inPool === true && codex?.q1?.poolPaused === true
            ? '公司 q1 已暂停不可保底'
            : (codex?.q1?.inPool === false ? '公司 q1 已移出号池' : '公司 q1 号池状态待核实'));
      return { valid: !d.q1Blocked && q1Blocked && codexLow, headline: `${label} · Codex 5h ${codex?.avgFiveHour ?? '—'}%` };
    }
    case 'q1_recovered': {
      const recoveredOk = codex?.q1?.status === 'ok' && hasHealthyQ1Fallback(codex?.q1);
      const recLabel = codex?.q1?.poolMode === 'on_demand' && codex?.q1?.inPool === false
        ? '公司 q1 已恢复健康待命（池外）'
        : '公司 q1 已移回号池';
      return { valid: Boolean(d.q1Blocked) && !q1Blocked && recoveredOk && codexLow, headline: `${recLabel} · Codex 5h ${codex?.avgFiveHour ?? '—'}%` };
    }
    default:
      return { valid: true, headline: alert.headline };
  }
}

function buildPendingAlerts(observed, delivered, evalResult, { auxGateEnabled = false, forAuxReview = false, nowMs = null, exhaustedTrough = null } = {}) {
  const codex = evalResult.platforms.codex;
  const agy = evalResult.platforms.antigravity;
  const codexLoaded = isPoolLoaded(codex);
  const agyLoaded = isPoolLoaded(agy);
  const codexLow = isPoolLow(codex);
  const q1Summary = codex.q1?.summary || '未检/样本不足';
  const codexEventId = evalResult._intelEventIds?.codex ?? null;
  const agyEventId = evalResult._intelEventIds?.antigravity ?? null;
  const codexHasSignal = forAuxReview
    ? isAuxEscalationAlertResetSignal(codex.resetIntel, nowMs)
    : isMainPushEligibleResetSignal(codex.resetIntel, auxGateEnabled, nowMs);
  const agyHasSignal = forAuxReview
    ? isAuxEscalationAlertResetSignal(agy.resetIntel, nowMs)
    : isMainPushEligibleResetSignal(agy.resetIntel, auxGateEnabled, nowMs);
  const deliveredMap = delivered.deliveredIntelMap || {};

  const alerts = [];
  if (codexLoaded && observed.codexExhausted && !delivered.codexExhausted) {
    alerts.push({
      eventKey: 'codex_exhausted',
      severity: 'critical',
      headline: buildPoolHeadline('Codex', codex, 'exhausted', q1Summary),
      commitDelivered: (d) => { d.codexExhausted = true; },
    });
  } else if (codexLoaded && !observed.codexExhausted && delivered.codexExhausted && hasGenuineRecovery(codex, exhaustedTrough?.codex)) {
    alerts.push({
      eventKey: 'codex_recovered',
      severity: 'info',
      headline: buildPoolHeadline('Codex', codex, 'recovered', q1Summary),
      commitDelivered: (d) => { d.codexExhausted = false; },
    });
  }

  if (agyLoaded && observed.agyExhausted && !delivered.agyExhausted) {
    alerts.push({
      eventKey: 'agy_exhausted',
      severity: 'critical',
      headline: buildPoolHeadline('AGY', agy, 'exhausted', q1Summary),
      commitDelivered: (d) => { d.agyExhausted = true; },
    });
  } else if (agyLoaded && !observed.agyExhausted && delivered.agyExhausted && hasGenuineRecovery(agy, exhaustedTrough?.antigravity)) {
    alerts.push({
      eventKey: 'agy_recovered',
      severity: 'info',
      headline: buildPoolHeadline('AGY', agy, 'recovered', q1Summary),
      commitDelivered: (d) => { d.agyExhausted = false; },
    });
  }

  if (observed.q1Blocked && !delivered.q1Blocked && codexLow) {
    const q1Label = codex.q1?.status === 'blocked'
      ? (codex.q1.inPool === false
          ? '公司 q1 降智已移出号池'
          : (codex.q1.inPool === true
              ? '公司 q1 降智但移出失败（仍在池中，重试中）'
              : '公司 q1 降智已触发移出（号池状态待核实）'))
      : (codex.q1?.inPool === true && codex.q1?.poolPaused === true
          ? '公司 q1 已暂停不可保底'
          : (codex.q1?.inPool === false ? '公司 q1 已移出号池' : '公司 q1 号池状态待核实'));
    alerts.push({
      eventKey: 'q1_blocked',
      severity: 'critical',
      headline: `${q1Label} · Codex 5h ${codex.avgFiveHour ?? '—'}%`,
      commitDelivered: (d) => { d.q1Blocked = true; },
    });
  } else if (!observed.q1Blocked && delivered.q1Blocked && codex.q1?.status === 'ok' && hasHealthyQ1Fallback(codex.q1) && codexLow) {
    const recLabel = codex.q1?.poolMode === 'on_demand' && codex.q1?.inPool === false
      ? '公司 q1 已恢复健康待命（池外）'
      : '公司 q1 已移回号池';
    alerts.push({
      eventKey: 'q1_recovered',
      severity: 'info',
      headline: `${recLabel} · Codex 5h ${codex.avgFiveHour ?? '—'}%`,
      commitDelivered: (d) => { d.q1Blocked = false; },
    });
  }

  if (codexHasSignal && codexEventId && !deliveredMap[codexEventId]) {
    alerts.push({
      eventKey: 'reset_signal_codex',
      severity: 'info',
      intelPlatform: 'codex',
      expectedEventId: codexEventId,
      expectedLevel: codex.resetIntel.level ?? null,
      expectedJudgedBy: codex.resetIntel.judgedBy ?? null,
      expectedLocalJump: Boolean(codex.resetIntel.localJumpConfirmed),
      expectedExpiresAt: Number.isFinite(codex.resetIntel.expiresAt) ? codex.resetIntel.expiresAt : null,
      headline: codex.resetIntel.localJumpConfirmed
        ? `Codex 本机回血实锤（${codex.resetIntel.level || 'L3'}）`
        : `Codex 命中重置信号（${codex.resetIntel.level}）`,
      commitDelivered: (d, at) => { d.deliveredIntelMap[codexEventId] = at; },
    });
  }

  if (agyHasSignal && agyEventId && !deliveredMap[agyEventId]) {
    alerts.push({
      eventKey: 'reset_signal_antigravity',
      severity: 'info',
      intelPlatform: 'antigravity',
      expectedEventId: agyEventId,
      expectedLevel: agy.resetIntel.level ?? null,
      expectedJudgedBy: agy.resetIntel.judgedBy ?? null,
      expectedLocalJump: Boolean(agy.resetIntel.localJumpConfirmed),
      expectedExpiresAt: Number.isFinite(agy.resetIntel.expiresAt) ? agy.resetIntel.expiresAt : null,
      headline: agy.resetIntel.localJumpConfirmed
        ? `AGY 本机回血实锤（${agy.resetIntel.level || 'L3'}）`
        : `AGY 命中重置信号（${agy.resetIntel.level}）`,
      commitDelivered: (d, at) => { d.deliveredIntelMap[agyEventId] = at; },
    });
  }

  return alerts;
}

export function writePolicySnapshotAtomic(snapshotPath, payload) {
  if (!snapshotPath) return false;
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const tmpPath = `${snapshotPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmpPath, snapshotPath);
  return true;
}

function buildDiskFingerprint(result, recommendation, recommendationVersion, recommendationHistory = [], mainSession = null) {
  const latestRec = Array.isArray(recommendationHistory) && recommendationHistory.length > 0
    ? recommendationHistory[0]
    : null;
  return JSON.stringify({
    health: result.health,
    stale: result.stale,
    stalePlatforms: result.stalePlatforms,
    highlights: result.highlights,
    codexUsable: result.platforms.codex.usableCount,
    codex5h: result.platforms.codex.avgFiveHour,
    codexEff: result.platforms.codex.avgEffectiveRemaining,
    codexRemW: result.platforms.codex.capacity?.remainingWeeklyTokens,
    codexNextRec: result.platforms.codex.nextRecoveryAt,
    codexUsageToday: result.platforms.codex.usage?.todayTotalTokens,
    codexUsageWeek: result.platforms.codex.usage?.weekTotalTokens,
    codexCacheHit: result.platforms.codex.usage?.todayCacheHitRate ?? null,
    agyUsable: result.platforms.antigravity.usableCount,
    agy5h: result.platforms.antigravity.avgFiveHour,
    agyEff: result.platforms.antigravity.avgEffectiveRemaining,
    agyRemNeon: result.platforms.antigravity.capacity?.remainingWeeklyNeonTokens,
    agyNextRec: result.platforms.antigravity.nextRecoveryAt,
    agyUsageToday: result.platforms.antigravity.usage?.todayTotalTokens,
    agyUsageWeek: result.platforms.antigravity.usage?.weekTotalTokens,
    agyCacheHit: result.platforms.antigravity.usage?.todayCacheHitRate ?? null,
    q1Status: result.platforms.codex.q1?.status,
    q1PoolMode: result.platforms.codex.q1?.poolMode ?? 'always_in_pool',
    q1StandbyState: result.platforms.codex.q1?.standbyState ?? 'unknown',
    q1StandbyReady: Boolean(result.platforms.codex.q1?.standbyReady),
    q1InPool: result.platforms.codex.q1?.inPool ?? null,
    q1Paused: result.platforms.codex.q1?.poolPaused ?? null,
    q1PendingAction: result.platforms.codex.q1?.pendingPoolAction ?? null,
    q1LegacyProxy: Boolean(result.platforms.codex.q1?.legacyProxyUrlDetected),
    q1CadenceTier: result.platforms.codex.q1?.cadence?.tier ?? null,
    codexIntel: result.platforms.codex.resetIntel,
    agyIntel: result.platforms.antigravity.resetIntel,
    mainModel: mainSession?.modelFamily ?? null,
    mainAgent: mainSession?.agent ?? null,
    recommendationVersion,
    recommendation,
    latestRecHistoryId: latestRec?.id ?? null,
    latestRecPushStatus: latestRec?.pushStatus ?? null,
    latestRecPushError: latestRec?.pushError ?? null,
  });
}

function scrubRolloverUsage(usage, platform) {
  const base = usage && typeof usage === 'object' ? { ...usage } : {};
  if (platform === 'codex') {
    return {
      ...base,
      available: false,
      stale: true,
      staleReason: 'day_rollover',
      todayTotalTokens: null,
      todayOauthTokens: null,
      todayApiKeyTokens: null,
      todayInputTokens: null,
      todayCachedTokens: null,
      todayCacheHitRate: null,
      todayRequests: null,
      todayFailures: null,
      estimatedDaysLeft: null,
    };
  }
  return {
    ...base,
    available: false,
    stale: true,
    staleReason: 'day_rollover',
    todayTotalTokens: null,
    todayNeonTokens: null,
    todayHeliumTokens: null,
    todayOtherTokens: null,
    todayNeonEquivalentTokens: null,
    todayInputTokens: null,
    todayCacheReadTokens: null,
    todayCacheHitRate: null,
    estimatedDaysLeft: null,
  };
}

function isUsageCrossDay(usage, at) {
  return Boolean(usage && Number.isFinite(usage.updatedAt) && localDateKey(usage.updatedAt) !== localDateKey(at));
}

function scrubRolloverUsageIfNeeded(result, at = Date.now()) {
  if (!result || typeof result !== 'object') return result;
  const dayRolled = Boolean(result.dayKey && result.dayKey !== localDateKey(at));
  const codexUsage = result.platforms?.codex?.usage;
  const agyUsage = result.platforms?.antigravity?.usage;
  const codexCross = dayRolled || isUsageCrossDay(codexUsage, at);
  const agyCross = dayRolled || isUsageCrossDay(agyUsage, at);
  if (!codexCross && !agyCross) return result;
  return {
    ...result,
    platforms: {
      codex: codexCross
        ? { ...result.platforms.codex, usage: scrubRolloverUsage(codexUsage, 'codex') }
        : result.platforms.codex,
      antigravity: agyCross
        ? { ...result.platforms.antigravity, usage: scrubRolloverUsage(agyUsage, 'antigravity') }
        : result.platforms.antigravity,
    },
  };
}

function projectLiveEvalView(result, at = Date.now(), intelSource = null) {
  if (!result || typeof result !== 'object') return result;
  const scrubbed = scrubRolloverUsageIfNeeded(result, at);
  const prevCodexIntel = scrubbed.platforms?.codex?.resetIntel ?? null;
  const prevAgyIntel = scrubbed.platforms?.antigravity?.resetIntel ?? null;
  const resolvePlatformIntel = (platform, prevIntel) => {
    if (intelSource && typeof intelSource.getEffectiveIntelForPlatform === 'function') {
      const raw = intelSource.getEffectiveIntelForPlatform(platform, at);
      return { raw, compact: compactIntelEntry(raw) };
    }
    if (prevIntel && Number.isFinite(prevIntel.expiresAt) && prevIntel.expiresAt <= at) {
      return { raw: null, compact: null };
    }
    return { raw: prevIntel, compact: prevIntel };
  };
  const liveCodex = resolvePlatformIntel('codex', prevCodexIntel);
  const liveAgy = resolvePlatformIntel('antigravity', prevAgyIntel);
  const nextCodex = { ...scrubbed.platforms.codex, resetIntel: liveCodex.compact };
  const nextAgy = { ...scrubbed.platforms.antigravity, resetIntel: liveAgy.compact };
  const health = resolveHealth(nextCodex, nextAgy, at);
  const healthLabel = HEALTH_LABELS[health];
  const curQ1Status = `${nextCodex.q1?.status ?? ''}:${nextCodex.q1?.poolMode ?? ''}:${nextCodex.q1?.standbyState ?? ''}:${Boolean(nextCodex.q1?.standbyReady)}:${String(nextCodex.q1?.inPool ?? '')}:${String(nextCodex.q1?.poolPaused ?? '')}:${String(nextCodex.q1?.pendingPoolAction ?? '')}:${Boolean(nextCodex.q1?.legacyProxyUrlDetected)}:${Boolean(nextCodex.q1?.gptBlocked)}`;
  const changed = JSON.stringify(liveCodex.compact) !== JSON.stringify(prevCodexIntel)
    || JSON.stringify(liveAgy.compact) !== JSON.stringify(prevAgyIntel)
    || curQ1Status !== (scrubbed._q1Status ?? null)
    || scrubbed.health !== health
    || scrubbed.healthLabel !== healthLabel;
  if (!changed) return scrubbed;
  return {
    ...scrubbed,
    health,
    healthLabel,
    highlights: buildHighlights(nextCodex, nextAgy),
    platforms: {
      codex: nextCodex,
      antigravity: nextAgy,
    },
    _q1Status: curQ1Status,
    _intelEventIds: {
      codex: liveCodex.raw?.eventId ?? (liveCodex.compact ? (scrubbed._intelEventIds?.codex ?? null) : null),
      antigravity: liveAgy.raw?.eventId ?? (liveAgy.compact ? (scrubbed._intelEventIds?.antigravity ?? null) : null),
    },
  };
}

function attachPlatformVerification(platforms, intelSource) {
  const verifiedMap = intelSource?.snapshot?.()?.lastVerifiedAtByPlatform || null;
  const decorate = (pool, key) => {
    const entry = verifiedMap?.[key] || null;
    return {
      ...pool,
      lastVerifiedAt: Number.isFinite(entry?.verifiedAt) ? entry.verifiedAt : null,
      lastVerifiedNote: entry?.note ? cleanRedactedText(String(entry.note), 120) : null,
    };
  };
  return {
    codex: decorate(platforms.codex, 'codex'),
    antigravity: decorate(platforms.antigravity, 'antigravity'),
  };
}

function toCompactMonitor(result, recommendation, recommendationVersion, recommendationHistory, platformFilter = null, at = Date.now(), intelSource = null, mainSession = null, notifyMainQuota = null, modelRegistry = null, liveSessionsSummary = null) {
  const view = projectLiveEvalView(result, at, intelSource);
  const decorated = attachPlatformVerification(view.platforms, intelSource);
  const platforms = platformFilter
    ? { [platformFilter]: decorated[platformFilter] }
    : decorated;
  const regSummary = buildModelRegistrySummary(modelRegistry || DEFAULT_MODEL_REGISTRY);
  return redactValue({
    updatedAt: view.updatedAt,
    stale: view.stale,
    stalePlatforms: [...(view.stalePlatforms || [])],
    health: view.health,
    healthLabel: view.healthLabel,
    highlights: [...view.highlights],
    mainSession: sanitizeMainSession(mainSession),
    ...(notifyMainQuota ? { notifyMainQuota } : {}),
    modelRegistry: regSummary,
    liveSessions: buildLiveSessionsCompactSummary(liveSessionsSummary),
    platforms,
    recommendationVersion,
    recommendation: cloneRecommendation(recommendation, recommendationVersion, regSummary),
    recommendationHistory: recommendationHistory.slice(0, COMPACT_HISTORY_LIMIT).map(cloneHistoryEntry),
  });
}

function pickAllowedRecInput(input, allowManualOverride) {
  const out = {};
  for (const key of REC_ALLOWED_FIELDS) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (input.slots && typeof input.slots === 'object' && !Array.isArray(input.slots)) {
    out.slots = input.slots;
  }
  if (allowManualOverride) {
    if (input.source !== undefined) out.source = input.source;
    if (input.notifyMain !== undefined) out.notifyMain = input.notifyMain;
  }
  return out;
}

export function createPoolMonitor({
  storage,
  antigravity,
  codex,
  intel,
  dispatcher,
  usageReader = null,
  modelRegistryStore = null,
  liveSessionsMonitor = null,
  snapshotPath = DEFAULT_POLICY_SNAPSHOT_PATH,
  getControlPort = () => null,
  now = Date.now,
  onChanged = () => {},
} = {}) {
  const activeRegistry = () => modelRegistryStore?.getSummary?.() ?? buildModelRegistrySummary(DEFAULT_MODEL_REGISTRY);
  const activeLiveSummary = () => liveSessionsMonitor?.getCompactSummary?.() ?? buildLiveSessionsCompactSummary(null);
  let config = sanitizePolicyConfig(DEFAULT_POLICY_CONFIG);
  let logs = [];
  let recommendationVersion = 0;
  let recommendation = cloneRecommendation(DEFAULT_RECOMMENDATION, 0);
  let recommendationHistory = [];
  let observedFlags = null;
  let deliveredFlags = null;
  let lastObservedMainModel = null;
  let lastMainSession = null;
  let lastConfirmedPoolSize = { codex: null, antigravity: null };
  let dropStreak = { codex: 0, antigravity: 0 };
  let exhaustedTrough = { codex: null, antigravity: null };
  let lastEffectiveIntelLevel = { codex: null, antigravity: null };
  let recentUrgentTransitions = { intelFlip: null, q1Flip: null, accountDrop: null, manualOverride: null };
  let lastDiskFingerprint = null;
  let nextCheckAt = null;
  let recSeq = 0;
  let evalSeq = 0;
  let lastCommittedEvalSeq = 0;
  let disposed = false;
  let recWriteQueue = Promise.resolve();
  let lastEval = evaluatePoolMonitor({
    codexState: null,
    antigravityState: null,
    intel: null,
    usage: null,
    config,
    now: now(),
  });

  function pruneDeliveredIntelMap(map, at) {
    const out = {};
    const entries = Object.entries(map || {})
      .filter(([id, ts]) => typeof id === 'string' && id && Number.isFinite(ts) && (at - ts) <= DELIVERED_INTEL_TTL_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 80);
    for (const [id, ts] of entries) out[id] = ts;
    return out;
  }

  function appendLog(kind, message) {
    if (disposed) return;
    const text = cleanRedactedText(message, 240);
    const entry = {
      id: `${now()}-${Math.random().toString(16).slice(2, 8)}`,
      at: now(),
      kind,
      text,
      message: text,
    };
    logs = [entry, ...logs].slice(0, LOGS_LIMIT);
    void Promise.resolve()
      .then(() => {
        if (disposed) return;
        return storage?.set?.(POLICY_LOGS_STORAGE_KEY, logs);
      })
      .catch(() => {});
  }

  function readNotifyMainQuota() {
    if (dispatcher && typeof dispatcher.getNotifyMainQuota === 'function') {
      return dispatcher.getNotifyMainQuota(now());
    }
    const normalLimit = Math.max(1, Number(config.maxDailyPushes) || 3);
    const urgentLimit = Math.max(1, Number(config.maxUrgentPushPerDay) || 3);
    return {
      normalUsed: 0,
      normalLimit,
      normalRemaining: normalLimit,
      urgentUsed: 0,
      urgentLimit,
      urgentRemaining: urgentLimit,
    };
  }

  function isUrgentNotifyEligible(at = now()) {
    const windowMs = 2 * 60 * MINUTE_MS;
    return Object.values(recentUrgentTransitions).some(
      (ts) => Number.isFinite(ts) && ts <= at + MINUTE_MS && (at - ts) <= windowMs,
    );
  }

  function recordIntelLevelFlip(platform, nextLevel, at = now()) {
    if (platform !== 'codex' && platform !== 'antigravity') return;
    const prev = lastEffectiveIntelLevel[platform];
    const normalizedNext = nextLevel || 'none';
    lastEffectiveIntelLevel = { ...lastEffectiveIntelLevel, [platform]: normalizedNext };
    if (prev === null || prev === normalizedNext) return;
    const majorFlip = (prev === 'L0' && normalizedNext === 'L3')
      || (prev === 'L3' && normalizedNext === 'L0')
      || (normalizedNext === 'L3' && (prev === 'none' || prev === 'L1' || prev === 'L2'));
    if (majorFlip) {
      recentUrgentTransitions = { ...recentUrgentTransitions, intelFlip: at };
    }
  }

  function updateExhaustedTrough(platform, isExhausted, pool) {
    if (!isExhausted) {
      if (exhaustedTrough[platform] !== null && !deliveredFlags?.[platform === 'codex' ? 'codexExhausted' : 'agyExhausted']) {
        exhaustedTrough = { ...exhaustedTrough, [platform]: null };
      }
      return;
    }
    if (!isPoolLoaded(pool)) return;
    const metric = resolvePoolRecoveryMetric(pool);
    const wk = pool.avgWeeklyRaw ?? pool.avgWeekly;
    const prev = exhaustedTrough[platform];
    if (!prev) {
      exhaustedTrough = {
        ...exhaustedTrough,
        [platform]: {
          metric: Number.isFinite(metric) ? metric : null,
          weekly: Number.isFinite(wk) ? wk : null,
          usableCount: Number.isFinite(pool.usableCount) ? pool.usableCount : 0,
        },
      };
      return;
    }
    exhaustedTrough = {
      ...exhaustedTrough,
      [platform]: {
        metric: Number.isFinite(metric) && (prev.metric === null || metric < prev.metric) ? metric : prev.metric,
        weekly: Number.isFinite(wk) && (prev.weekly === null || wk < prev.weekly) ? wk : prev.weekly,
        usableCount: Number.isFinite(pool.usableCount) && pool.usableCount < prev.usableCount ? pool.usableCount : prev.usableCount,
      },
    };
  }

  function persistState() {
    if (disposed) return Promise.resolve();
    const deliveredIntelMap = deliveredFlags ? pruneDeliveredIntelMap(deliveredFlags.deliveredIntelMap, now()) : {};
    const deliveredSnapshot = deliveredFlags ? {
      codexExhausted: Boolean(deliveredFlags.codexExhausted),
      agyExhausted: Boolean(deliveredFlags.agyExhausted),
      q1Blocked: Boolean(deliveredFlags.q1Blocked),
      deliveredIntelMap,
      alertedIntelIds: Object.keys(deliveredIntelMap),
    } : null;
    const observedSnapshot = observedFlags ? {
      codexExhausted: Boolean(observedFlags.codexExhausted),
      agyExhausted: Boolean(observedFlags.agyExhausted),
      q1Blocked: Boolean(observedFlags.q1Blocked),
    } : null;
    return Promise.resolve()
      .then(() => {
        if (disposed) return;
        return storage?.set?.(POLICY_STATE_STORAGE_KEY, {
          health: lastEval.health,
          updatedAt: lastEval.updatedAt,
          lastObservedMainModel,
          lastConfirmedPoolSize,
          exhaustedTrough,
          recentUrgentTransitions,
          observedFlags: observedSnapshot,
          deliveredFlags: deliveredSnapshot,
          alertFlags: deliveredSnapshot,
        });
      })
      .catch(() => {});
  }

  async function persistConfigStrict(nextConfig) {
    if (disposed) return false;
    await storage?.set?.(POLICY_CONFIG_STORAGE_KEY, nextConfig);
    return true;
  }

  async function persistRecommendationPayloadStrict(nextVersion, nextRec, nextHistory) {
    if (disposed) return false;
    await storage?.set?.(POLICY_RECOMMENDATION_STORAGE_KEY, {
      recommendationVersion: nextVersion,
      recommendation: cloneRecommendation(nextRec, nextVersion),
      recommendationHistory: nextHistory.slice(0, RECOMMENDATION_HISTORY_LIMIT).map(cloneHistoryEntry),
    });
    return true;
  }

  function hydrateFlagsObj(obj, fallbackAt) {
    if (!obj || typeof obj !== 'object') return null;
    const deliveredIntelMap = {};
    if (obj.deliveredIntelMap && typeof obj.deliveredIntelMap === 'object' && !Array.isArray(obj.deliveredIntelMap)) {
      for (const [id, ts] of Object.entries(obj.deliveredIntelMap)) {
        if (typeof id === 'string' && id && Number.isFinite(ts)) deliveredIntelMap[id] = ts;
      }
    } else if (Array.isArray(obj.alertedIntelIds)) {
      for (const id of obj.alertedIntelIds.slice(-80)) {
        if (typeof id === 'string' && id) deliveredIntelMap[id] = fallbackAt;
      }
    }
    return {
      codexExhausted: Boolean(obj.codexExhausted),
      agyExhausted: Boolean(obj.agyExhausted),
      q1Blocked: Boolean(obj.q1Blocked),
      deliveredIntelMap: pruneDeliveredIntelMap(deliveredIntelMap, fallbackAt),
    };
  }

  const ready = Promise.all([
    Promise.resolve().then(() => storage?.get?.(POLICY_CONFIG_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_STATE_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_LOGS_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_RECOMMENDATION_STORAGE_KEY)).catch(() => null),
    intel?.ready,
    dispatcher?.ready,
  ]).then(([savedConfig, savedState, savedLogs, savedRec]) => {
    const bootAt = now();
    if (savedConfig && typeof savedConfig === 'object') {
      config = sanitizePolicyConfig(savedConfig, DEFAULT_POLICY_CONFIG);
    }
    if (savedState && typeof savedState === 'object') {
      const hydratedDelivered = hydrateFlagsObj(savedState.deliveredFlags ?? savedState.alertFlags, bootAt);
      const hydratedObserved = savedState.observedFlags && typeof savedState.observedFlags === 'object'
        ? {
            codexExhausted: Boolean(savedState.observedFlags.codexExhausted),
            agyExhausted: Boolean(savedState.observedFlags.agyExhausted),
            q1Blocked: Boolean(savedState.observedFlags.q1Blocked),
          }
        : (hydratedDelivered
            ? {
                codexExhausted: hydratedDelivered.codexExhausted,
                agyExhausted: hydratedDelivered.agyExhausted,
                q1Blocked: hydratedDelivered.q1Blocked,
              }
            : null);
      deliveredFlags = hydratedDelivered;
      observedFlags = hydratedObserved;
      lastObservedMainModel = typeof savedState.lastObservedMainModel === 'string' && cleanText(savedState.lastObservedMainModel)
        ? cleanText(savedState.lastObservedMainModel).slice(0, 40)
        : null;
      if (savedState.lastConfirmedPoolSize && typeof savedState.lastConfirmedPoolSize === 'object') {
        lastConfirmedPoolSize = {
          codex: savedState.lastConfirmedPoolSize.codex && Number.isFinite(savedState.lastConfirmedPoolSize.codex.eligibleCount)
            ? { ...savedState.lastConfirmedPoolSize.codex }
            : null,
          antigravity: savedState.lastConfirmedPoolSize.antigravity && Number.isFinite(savedState.lastConfirmedPoolSize.antigravity.eligibleCount)
            ? { ...savedState.lastConfirmedPoolSize.antigravity }
            : null,
        };
      }
      if (savedState.exhaustedTrough && typeof savedState.exhaustedTrough === 'object') {
        exhaustedTrough = {
          codex: savedState.exhaustedTrough.codex && typeof savedState.exhaustedTrough.codex === 'object' ? { ...savedState.exhaustedTrough.codex } : null,
          antigravity: savedState.exhaustedTrough.antigravity && typeof savedState.exhaustedTrough.antigravity === 'object' ? { ...savedState.exhaustedTrough.antigravity } : null,
        };
      }
      if (savedState.recentUrgentTransitions && typeof savedState.recentUrgentTransitions === 'object') {
        recentUrgentTransitions = {
          intelFlip: Number.isFinite(savedState.recentUrgentTransitions.intelFlip) ? savedState.recentUrgentTransitions.intelFlip : null,
          q1Flip: Number.isFinite(savedState.recentUrgentTransitions.q1Flip) ? savedState.recentUrgentTransitions.q1Flip : null,
          accountDrop: Number.isFinite(savedState.recentUrgentTransitions.accountDrop) ? savedState.recentUrgentTransitions.accountDrop : null,
          manualOverride: Number.isFinite(savedState.recentUrgentTransitions.manualOverride) ? savedState.recentUrgentTransitions.manualOverride : null,
        };
      }
    }
    if (Array.isArray(savedLogs)) {
      logs = savedLogs.slice(0, LOGS_LIMIT).map((entry) => {
        const text = cleanRedactedText(entry?.text || entry?.message || '', 240);
        return { ...entry, text, message: text };
      });
    }
    if (savedRec && typeof savedRec === 'object') {
      if (Array.isArray(savedRec.recommendationHistory)) {
        recommendationHistory = savedRec.recommendationHistory
          .slice(0, RECOMMENDATION_HISTORY_LIMIT)
          .map(cloneHistoryEntry);
      }
      const savedVer = Number.isInteger(savedRec.recommendationVersion) && savedRec.recommendationVersion >= 0
        ? savedRec.recommendationVersion
        : (Number.isInteger(savedRec.recommendation?.version) && savedRec.recommendation.version >= 0
            ? savedRec.recommendation.version
            : recommendationHistory.length);
      recommendationVersion = savedVer;
      if (savedRec.recommendation && typeof savedRec.recommendation === 'object') {
        recommendation = cloneRecommendation(savedRec.recommendation, recommendationVersion);
      } else {
        recommendation = cloneRecommendation(DEFAULT_RECOMMENDATION, recommendationVersion);
      }
    }
  });

  function maybePersistSnapshot(result) {
    if (disposed || !snapshotPath) return;
    const at = now();
    const view = projectLiveEvalView(result, at, intel);
    const fp = buildDiskFingerprint(view, recommendation, recommendationVersion, recommendationHistory, lastMainSession);
    if (fp === lastDiskFingerprint) return;
    try {
      writePolicySnapshotAtomic(snapshotPath, toCompactMonitor(view, recommendation, recommendationVersion, recommendationHistory, null, at, intel, lastMainSession, readNotifyMainQuota(), activeRegistry(), activeLiveSummary()));
      lastDiskFingerprint = fp;
    } catch (err) {
      appendLog('error', `无法写入监控快照：${cleanRedactedText(err?.message || 'IO_ERR', 120)}`);
    }
  }

  async function evaluate({ allowDispatch = true, forceUsage = false, forceMainModel = false } = {}) {
    await ready;
    if (disposed) return lastEval;
    const myEvalSeq = ++evalSeq;
    const shouldScanUsage = Boolean(usageReader?.read && (config.enabled || forceUsage));
    let [codexState, antigravityState, usageSnap] = await Promise.all([
      codex?.read ? codex.read().catch(() => null) : null,
      antigravity?.read ? antigravity.read().catch(() => null) : null,
      shouldScanUsage ? usageReader.read({ force: forceUsage }).catch(() => null) : null,
    ]);
    if (disposed || myEvalSeq < lastCommittedEvalSeq) return lastEval;
    let evalAt = now();

    // Narrow cross-midnight window: usage cache hit at 23:59:59 while account read finishes at 00:00:01.
    if (
      shouldScanUsage &&
      usageSnap &&
      (isUsageCrossDay(usageSnap.codex, evalAt) || isUsageCrossDay(usageSnap.antigravity, evalAt))
    ) {
      const refreshedUsage = await usageReader.read({ force: true }).catch(() => null);
      if (disposed || myEvalSeq < lastCommittedEvalSeq) return lastEval;
      if (refreshedUsage) usageSnap = refreshedUsage;
      evalAt = now();
    }

    if (intel && config.enabled) {
      if (Array.isArray(codexState?.accounts)) {
        const codexEligibility = selectMonitorEligibleAccounts('codex', codexState);
        intel.detectLocalPoolJump('codex', codexEligibility.schedulableAccounts, evalAt, {
          managedMode: codexEligibility.managedMode,
        });
      }
      if (Array.isArray(antigravityState?.accounts)) {
        const agyEligibility = selectMonitorEligibleAccounts('antigravity', antigravityState);
        intel.detectLocalPoolJump('antigravity', agyEligibility.schedulableAccounts, evalAt, {
          managedMode: false,
        });
      }
    }

    const nextEval = evaluatePoolMonitor({
      codexState,
      antigravityState,
      intel,
      usage: usageSnap,
      config,
      now: evalAt,
    });
    if (disposed || myEvalSeq < lastCommittedEvalSeq) return lastEval;

    let probedMainSession = lastMainSession;
    if (dispatcher && typeof dispatcher.probeMainSessionModel === 'function') {
      try {
        probedMainSession = sanitizeMainSession(await dispatcher.probeMainSessionModel(config, forceMainModel ? { force: true } : undefined));
      } catch {
        probedMainSession = null;
      }
      if (disposed || myEvalSeq < lastCommittedEvalSeq) return lastEval;
      lastMainSession = probedMainSession;
      if (typeof dispatcher.getCachedBots === 'function') {
        const cachedBots = dispatcher.getCachedBots();
        if (cachedBots.length > 0) await reconcileBotBindings(cachedBots);
      }
    }
    const probedModelFamily = probedMainSession?.modelFamily || null;

    lastCommittedEvalSeq = myEvalSeq;
    lastEval = nextEval;
    maybePersistSnapshot(nextEval);

    // Observation-only calls (read(), getCompactMonitor(), setConfig(), boot) MUST NOT consume or mutate alert flags.
    if (!allowDispatch || disposed) {
      // Cold-start baseline: silently record first ever observed model without waking aux or consuming a switch.
      if (!lastObservedMainModel && probedModelFamily && !disposed) {
        lastObservedMainModel = probedModelFamily;
        await persistState();
      }
      if (!disposed) onChanged();
      return nextEval;
    }

    const codexPool = nextEval.platforms.codex;
    const agyPool = nextEval.platforms.antigravity;
    const q1Blocked = Boolean(codexPool.q1?.gptBlocked);
    const nextObserved = {
      codexExhausted: nextExhaustedHysteresis(Boolean(observedFlags?.codexExhausted), codexPool),
      agyExhausted: nextExhaustedHysteresis(Boolean(observedFlags?.agyExhausted), agyPool),
      q1Blocked,
    };

    const auxGateEnabled = isAuxAutoGateEnabled(config);
    let stateDirty = false;
    let mainModelChangedAlert = null;
    const accountDroppedAlerts = [];

    // Track major reset-intel flips & q1 flips for server-verified urgent notify-main quota.
    recordIntelLevelFlip('codex', codexPool.resetIntel?.level ?? 'none', evalAt);
    recordIntelLevelFlip('antigravity', agyPool.resetIntel?.level ?? 'none', evalAt);
    updateExhaustedTrough('codex', nextObserved.codexExhausted, codexPool);
    updateExhaustedTrough('antigravity', nextObserved.agyExhausted, agyPool);

    if (!deliveredFlags) {
      // First dispatch-capable baseline: capture state and initial main model without boot spam.
      if (!lastObservedMainModel && probedModelFamily) {
        lastObservedMainModel = probedModelFamily;
      }
      for (const [pKey, pool] of [['codex', codexPool], ['antigravity', agyPool]]) {
        if (pool && pool.stale !== true && Number.isFinite(pool.snapshotAt) && Number(pool.eligibleCount) > 0) {
          lastConfirmedPoolSize = {
            ...lastConfirmedPoolSize,
            [pKey]: { eligibleCount: pool.eligibleCount, usableCount: pool.usableCount },
          };
        }
      }
      const deliveredIntelMap = {};
      const codexHasSignal = auxGateEnabled
        ? isAuxEscalationAlertResetSignal(codexPool.resetIntel, evalAt)
        : isMainPushEligibleResetSignal(codexPool.resetIntel, false, evalAt);
      const agyHasSignal = auxGateEnabled
        ? isAuxEscalationAlertResetSignal(agyPool.resetIntel, evalAt)
        : isMainPushEligibleResetSignal(agyPool.resetIntel, false, evalAt);
      if (codexHasSignal && nextEval._intelEventIds?.codex) deliveredIntelMap[nextEval._intelEventIds.codex] = evalAt;
      if (agyHasSignal && nextEval._intelEventIds?.antigravity) deliveredIntelMap[nextEval._intelEventIds.antigravity] = evalAt;
      deliveredFlags = {
        codexExhausted: nextObserved.codexExhausted,
        agyExhausted: nextObserved.agyExhausted,
        q1Blocked: nextObserved.q1Blocked && isPoolLow(codexPool),
        deliveredIntelMap,
      };
      observedFlags = nextObserved;
      await persistState();
    } else {
      if (observedFlags && Boolean(observedFlags.q1Blocked) !== nextObserved.q1Blocked) {
        recentUrgentTransitions = { ...recentUrgentTransitions, q1Flip: evalAt };
        stateDirty = true;
      }
      // Track pool_account_dropped (2 consecutive fresh non-cold-start evaluations).
      for (const [pKey, pool] of [['codex', codexPool], ['antigravity', agyPool]]) {
        if (!pool || pool.stale === true || !Number.isFinite(pool.snapshotAt)) continue;
        const prevSize = lastConfirmedPoolSize[pKey];
        if (!prevSize || prevSize.eligibleCount <= 0) {
          if (pool.eligibleCount > 0) {
            lastConfirmedPoolSize = {
              ...lastConfirmedPoolSize,
              [pKey]: { eligibleCount: pool.eligibleCount, usableCount: pool.usableCount },
            };
            dropStreak = { ...dropStreak, [pKey]: 0 };
            stateDirty = true;
          }
          continue;
        }
        const effVal = pool.avgEffectiveRaw ?? pool.avgFiveHourRaw ?? 0;
        const eligibleDropped = pool.eligibleCount < prevSize.eligibleCount;
        const abnormalUsableDropped = pool.usableCount < prevSize.usableCount && effVal >= 20;
        if (eligibleDropped || abnormalUsableDropped) {
          const nextCount = (dropStreak[pKey] || 0) + 1;
          dropStreak = { ...dropStreak, [pKey]: nextCount };
          if (nextCount >= 2) {
            const label = PLATFORM_LABELS[pKey];
            accountDroppedAlerts.push({
              eventKey: 'pool_account_dropped',
              severity: 'critical',
              headline: `${label} 账号减员（在池 ${prevSize.eligibleCount}→${pool.eligibleCount} / 可用 ${prevSize.usableCount}→${pool.usableCount}）`,
              commitDelivered: () => {},
            });
            recentUrgentTransitions = { ...recentUrgentTransitions, accountDrop: evalAt };
            lastConfirmedPoolSize = {
              ...lastConfirmedPoolSize,
              [pKey]: { eligibleCount: pool.eligibleCount, usableCount: pool.usableCount },
            };
            dropStreak = { ...dropStreak, [pKey]: 0 };
            stateDirty = true;
          }
        } else {
          if (dropStreak[pKey] !== 0) dropStreak = { ...dropStreak, [pKey]: 0 };
          if (pool.eligibleCount !== prevSize.eligibleCount || pool.usableCount !== prevSize.usableCount) {
            lastConfirmedPoolSize = {
              ...lastConfirmedPoolSize,
              [pKey]: { eligibleCount: pool.eligibleCount, usableCount: pool.usableCount },
            };
            stateDirty = true;
          }
        }
      }
      if (probedModelFamily) {
        if (!lastObservedMainModel) {
          lastObservedMainModel = probedModelFamily;
          stateDirty = true;
        } else if (probedModelFamily !== lastObservedMainModel) {
          const prevMainModel = lastObservedMainModel;
          lastObservedMainModel = probedModelFamily;
          stateDirty = true;
          if (dispatcher && config.enabled && auxGateEnabled) {
            mainModelChangedAlert = {
              eventKey: 'main_model_changed',
              severity: 'info',
              headline: `主会话模型已切换：${prevMainModel} → ${probedMainSession.label}（${probedModelFamily}）`,
              commitDelivered: () => {},
            };
          }
        }
      }
      const obsChanged = JSON.stringify(observedFlags) !== JSON.stringify(nextObserved);
      observedFlags = nextObserved;
      if (obsChanged) stateDirty = true;

      // Quietly clear latched q1Blocked after silent recovery on a healthy Codex pool.
      if (!nextObserved.q1Blocked && !isPoolLow(codexPool) && deliveredFlags.q1Blocked) {
        deliveredFlags.q1Blocked = false;
        stateDirty = true;
      }

      deliveredFlags.deliveredIntelMap = pruneDeliveredIntelMap(deliveredFlags.deliveredIntelMap, evalAt);

      if (dispatcher && config.enabled && auxGateEnabled) {
        // Unified aux funnel: NEVER auto-push main session; route all valid alerts + unreviewed intel to aux session.
        const auxAt = now();
        const pendingAuxAlerts = buildPendingAlerts(observedFlags, deliveredFlags, nextEval, { forAuxReview: true, nowMs: auxAt, exhaustedTrough });
        const pendingAuxIntel = intel ? intel.getUnreviewedAuxEvents(auxAt, { includeAllFresh: true }) : [];
        const baselineEvents = intel && typeof intel.getRecentBaselineEvents === 'function'
          ? intel.getRecentBaselineEvents(3)
          : [];
        const currentClearGen = intel?.snapshot?.().clearGeneration ?? null;
        const baseEval = myEvalSeq < lastCommittedEvalSeq ? lastEval : nextEval;
        const liveView = projectLiveEvalView(baseEval, auxAt, intel);
        const liveFactsLine = buildFactsLine(liveView.platforms.codex, liveView.platforms.antigravity);

        const validAlerts = [];
        if (mainModelChangedAlert) {
          validAlerts.push({ alert: mainModelChangedAlert, headline: mainModelChangedAlert.headline, factsLine: liveFactsLine });
        }
        for (const dropAlert of accountDroppedAlerts) {
          validAlerts.push({ alert: dropAlert, headline: dropAlert.headline, factsLine: liveFactsLine });
        }
        for (const alert of pendingAuxAlerts) {
          if (alert.intelPlatform && intel && typeof intel.getEffectiveIntelForPlatform === 'function') {
            const liveRaw = intel.getEffectiveIntelForPlatform(alert.intelPlatform, auxAt);
            const liveCompact = compactIntelEntry(liveRaw);
            const alreadyDelivered = Boolean(deliveredFlags?.deliveredIntelMap?.[alert.expectedEventId]);
            if (
              !alreadyDelivered &&
              liveRaw &&
              liveCompact &&
              isAuxEscalationAlertResetSignal(liveCompact, auxAt) &&
              liveRaw.eventId === alert.expectedEventId
            ) {
              validAlerts.push({ alert, headline: alert.headline, factsLine: liveFactsLine });
            }
          } else {
            const resolved = resolveLiveAlertForDispatch(alert, liveView, observedFlags, deliveredFlags, { exhaustedTrough });
            if (resolved.valid) {
              validAlerts.push({ alert, headline: resolved.headline, factsLine: liveFactsLine });
            }
          }
        }

        if (validAlerts.length > 0 || pendingAuxIntel.length > 0) {
          const reasonParts = [];
          if (validAlerts.length > 0) reasonParts.push(`${validAlerts.length} 项波动/实锤`);
          if (pendingAuxIntel.length > 0) reasonParts.push(`${pendingAuxIntel.length} 条待核线索`);
          const wakeRes = await dispatcher.wakeAuxSession({
            events: pendingAuxIntel,
            alerts: validAlerts.map((x) => ({
              eventKey: x.alert.eventKey,
              severity: x.alert.severity,
              headline: x.headline,
              factsLine: x.factsLine,
            })),
            baselineEvents,
            reason: `二次判定：${reasonParts.join(' + ')}`,
            controlPort: getControlPort(),
            clearGeneration: currentClearGen,
            mainSession: lastMainSession,
            manual: false,
          });
          if (!disposed && wakeRes?.sent) {
            // Commit delivered alert flags synchronously BEFORE any async persistence to prevent duplicate wakes.
            for (const x of validAlerts) {
              x.alert.commitDelivered(deliveredFlags, auxAt);
              stateDirty = true;
            }
            if (wakeRes.eventIds?.length && intel) {
              await intel.markAuxDispatched(wakeRes.eventIds, auxAt);
            }
            appendLog('aux', `已统一交辅会话二次判定（${reasonParts.join(' + ')}）`);
          }
        }
      } else if (dispatcher && config.enabled) {
        // Fallback direct push when aux session is disabled or unbound (strictly NO L2 and NO healthy-pool q1_blocked).
        const pendingAlerts = buildPendingAlerts(observedFlags, deliveredFlags, nextEval, { auxGateEnabled: false, nowMs: evalAt, exhaustedTrough });
        for (const alert of pendingAlerts) {
          if (disposed) break;
          const sendAt = now();
          const liveAuxGate = isAuxAutoGateEnabled(config);
          if (liveAuxGate) {
            appendLog('skip', `运行中途已启用辅会话二次判定，中止直推主会话：${alert.eventKey}`);
            break;
          }
          const baseEval = myEvalSeq < lastCommittedEvalSeq ? lastEval : nextEval;
          const liveView = projectLiveEvalView(baseEval, sendAt, intel);
          let effectiveHeadline = alert.headline;
          if (alert.intelPlatform && intel && typeof intel.getEffectiveIntelForPlatform === 'function') {
            const liveRaw = intel.getEffectiveIntelForPlatform(alert.intelPlatform, sendAt);
            const liveCompact = compactIntelEntry(liveRaw);
            const alreadyDelivered = Boolean(deliveredFlags?.deliveredIntelMap?.[alert.expectedEventId]);
            const stillMatches = Boolean(
              !alreadyDelivered &&
              liveRaw &&
              liveCompact &&
              isMainPushEligibleResetSignal(liveCompact, liveAuxGate, sendAt) &&
              liveRaw.eventId === alert.expectedEventId &&
              (!Number.isFinite(liveRaw.expiresAt) || liveRaw.expiresAt > sendAt) &&
              liveCompact.level === alert.expectedLevel &&
              liveCompact.judgedBy === alert.expectedJudgedBy &&
              Boolean(liveCompact.localJumpConfirmed) === alert.expectedLocalJump &&
              ((Number.isFinite(liveCompact.expiresAt) ? liveCompact.expiresAt : null) === alert.expectedExpiresAt),
            );
            if (!stillMatches) {
              appendLog('skip', `跳过裁决已变更/过窗情报告警：${alert.eventKey}`);
              continue;
            }
          } else {
            const resolved = resolveLiveAlertForDispatch(alert, liveView, observedFlags, deliveredFlags, {
              auxGateEnabled: liveAuxGate,
              forMainDirectPush: true,
              exhaustedTrough,
            });
            if (!resolved.valid) {
              appendLog('skip', `跳过条件已解除的过期告警：${alert.eventKey}`);
              continue;
            }
            effectiveHeadline = resolved.headline;
          }
          if (isAuxAutoGateEnabled(config)) {
            appendLog('skip', `运行中途已启用辅会话二次判定，中止直推主会话：${alert.eventKey}`);
            break;
          }
          const liveFactsLine = buildFactsLine(liveView.platforms.codex, liveView.platforms.antigravity);
          appendLog('alert', `${alert.eventKey}｜${effectiveHeadline}`);
          const pushRes = await dispatcher.pushAlertToMainSession({
            eventKey: alert.eventKey,
            severity: alert.severity,
            headline: effectiveHeadline,
            factsLine: liveFactsLine,
            manual: false,
          });
          if (disposed) break;
          // Only advance delivered state when push ACTUALLY succeeded ({ sent: true }).
          if (pushRes?.sent === true) {
            alert.commitDelivered(deliveredFlags, sendAt);
            stateDirty = true;
            appendLog('push', `已推送主会话：${alert.eventKey}`);
          }
        }
      }

      if (stateDirty && !disposed) {
        await persistState();
      }
    }

    if (!disposed && dispatcher && config.enabled && auxGateEnabled) {
      const baselineEvents = intel && typeof intel.getRecentBaselineEvents === 'function'
        ? intel.getRecentBaselineEvents(3)
        : [];
      const currentClearGen = intel?.snapshot?.().clearGeneration ?? null;
      await dispatcher.maybeRunScheduledAuxSweep({ controlPort: getControlPort(), baselineEvents, clearGeneration: currentClearGen, mainSession: lastMainSession, at: now() });
    }

    if (!disposed) onChanged();
    return nextEval;
  }

  function snapshot() {
    const at = now();
    const view = projectLiveEvalView(lastEval, at, intel);
    const intelSnap = intel?.snapshot ? intel.snapshot() : {
      lastFetchedAt: null,
      fetching: false,
      sources: [],
      events: [],
      localJumps: [],
    };
    const regSummary = activeRegistry();
    return redactValue({
      updatedAt: view.updatedAt,
      nextCheckAt,
      stale: view.stale,
      stalePlatforms: [...(view.stalePlatforms || [])],
      health: view.health,
      healthLabel: view.healthLabel,
      highlights: [...view.highlights],
      mainSession: sanitizeMainSession(lastMainSession),
      notifyMainQuota: readNotifyMainQuota(),
      modelRegistry: regSummary,
      liveSessions: activeLiveSummary(),
      platforms: attachPlatformVerification(view.platforms, intel),
      recommendationVersion,
      recommendation: cloneRecommendation(recommendation, recommendationVersion, regSummary),
      recommendationHistory: recommendationHistory.map(cloneHistoryEntry),
      intel: {
        lastFetchedAt: intelSnap.lastFetchedAt ?? null,
        fetching: Boolean(intelSnap.fetching),
        sources: Array.isArray(intelSnap.sources) ? intelSnap.sources : [],
        events: Array.isArray(intelSnap.events) ? intelSnap.events : [],
        localJumps: Array.isArray(intelSnap.localJumps) ? intelSnap.localJumps : [],
        lastVerifiedAtByPlatform: intelSnap.lastVerifiedAtByPlatform ?? { codex: null, antigravity: null },
      },
      config: {
        ...config,
        quotaCalibration: sanitizeQuotaCalibration(config.quotaCalibration),
      },
      dispatchStats: dispatcher?.stats ? dispatcher.stats() : null,
      logs: [...logs],
      controlPort: getControlPort(),
    });
  }

  function isEvalStale(at = now()) {
    if (lastEval.updatedAt === null || lastEval.stale) return true;
    if (lastEval.dayKey && lastEval.dayKey !== localDateKey(at)) return true;
    const codexExp = lastEval.platforms?.codex?.resetIntel?.expiresAt;
    const agyExp = lastEval.platforms?.antigravity?.resetIntel?.expiresAt;
    if (Number.isFinite(codexExp) && codexExp <= at) return true;
    if (Number.isFinite(agyExp) && agyExp <= at) return true;
    const staleMs = Math.max(1, Number(config.staleMinutes) || 10) * MINUTE_MS;
    return (at - lastEval.updatedAt) > staleMs;
  }

  async function read() {
    await ready;
    if (isEvalStale(now())) {
      await evaluate({ allowDispatch: false });
    }
    return snapshot();
  }

  async function getCompactMonitor(platform = null) {
    await ready;
    const at = now();
    if (isEvalStale(at)) {
      await evaluate({ allowDispatch: false });
    }
    return toCompactMonitor(lastEval, recommendation, recommendationVersion, recommendationHistory, platform, now(), intel, lastMainSession, readNotifyMainQuota(), activeRegistry(), activeLiveSummary());
  }

  async function refreshIntel() {
    await ready;
    if (disposed) return { success: false, errors: ['监控引擎已停止'], snapshot: snapshot() };
    if (!intel) return { success: false, snapshot: snapshot(), errors: ['情报模块未启用'] };
    const res = await intel.refresh();
    if (disposed) return { success: false, errors: ['监控引擎已停止'], snapshot: snapshot() };
    await evaluate({ allowDispatch: true });
    return {
      success: res.success,
      errors: res.errors ?? [],
      snapshot: snapshot(),
    };
  }

  async function refreshAll() {
    await ready;
    if (disposed) return { success: false, partialFailure: false, errors: ['监控引擎已停止'], snapshot: snapshot() };
    const tasks = [];
    const labels = [];
    if (codex?.refresh) {
      labels.push('codex');
      tasks.push(codex.refresh(false, true));
    }
    if (antigravity?.refresh) {
      labels.push('antigravity');
      tasks.push(antigravity.refresh(false, true));
    }
    if (intel?.refresh) {
      labels.push('intel');
      tasks.push(intel.refresh());
    }
    const settled = await Promise.allSettled(tasks);
    const errors = [];
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      const label = labels[i];
      if (outcome.status === 'rejected') {
        errors.push(`${label}: ${cleanRedactedText(outcome.reason?.message || 'REFRESH_FAILED', 120)}`);
      } else if (outcome.value && typeof outcome.value === 'object') {
        if (outcome.value.success === false) {
          if (Array.isArray(outcome.value.errors) && outcome.value.errors.length) {
            for (const e of outcome.value.errors) errors.push(`${label}: ${cleanRedactedText(e, 120)}`);
          } else {
            errors.push(`${label}: ${cleanRedactedText(outcome.value.error || outcome.value.reason || '刷新失败', 120)}`);
          }
        } else if (typeof outcome.value.error === 'string' && outcome.value.error.trim()) {
          errors.push(`${label}: ${cleanRedactedText(outcome.value.error, 120)}`);
        } else if (Array.isArray(outcome.value.errors) && outcome.value.errors.length > 0 && label === 'intel') {
          for (const e of outcome.value.errors) errors.push(`${label}: ${cleanRedactedText(e, 120)}`);
        }
      } else if (outcome.value === false) {
        errors.push(`${label}: 刷新失败`);
      }
    }
    if (!disposed) {
      await evaluate({ allowDispatch: true, forceUsage: true, forceMainModel: true });
    }
    const partialFailure = errors.length > 0;
    return {
      success: errors.length === 0,
      partialFailure,
      errors,
      snapshot: snapshot(),
    };
  }

  async function setConfig(patch) {
    await ready;
    if (disposed) return { success: false, code: 'disposed', reason: '监控引擎已停止', snapshot: snapshot() };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { success: false, reason: '无效的配置参数', snapshot: snapshot() };
    }
    const nextConfig = sanitizePolicyConfig(patch, config);
    try {
      const persisted = await persistConfigStrict(nextConfig);
      if (!persisted || disposed) {
        return { success: false, code: 'disposed', reason: '监控引擎已停止', snapshot: snapshot() };
      }
    } catch {
      appendLog('error', '保存监控配置失败，内存配置保持不变');
      return {
        success: false,
        code: 'storage_error',
        error: '保存配置失败',
        reason: '保存配置失败',
        snapshot: snapshot(),
      };
    }
    const prevMainId = cleanText(config.mainBotId);
    const nextMainId = cleanText(nextConfig.mainBotId);
    const prevMainName = cleanText(config.mainBotName);
    const nextMainName = cleanText(nextConfig.mainBotName);
    const prevChatId = cleanText(config.mainChatId);
    const nextChatId = cleanText(nextConfig.mainChatId);
    let mainBindingChanged;
    if (prevChatId !== nextChatId) {
      mainBindingChanged = true;
    } else if (prevMainId && nextMainId) {
      mainBindingChanged = prevMainId !== nextMainId;
    } else if (!prevMainId && nextMainId && prevChatId && prevChatId === nextChatId) {
      mainBindingChanged = false;
    } else {
      mainBindingChanged = prevMainId !== nextMainId || prevMainName !== nextMainName;
    }
    config = nextConfig;
    if (mainBindingChanged) {
      lastObservedMainModel = null;
      lastMainSession = null;
      await persistState();
    } else if (lastMainSession && (cleanText(nextConfig.mainBotName) !== prevMainName || cleanText(nextConfig.mainBotId) !== prevMainId)) {
      lastMainSession = sanitizeMainSession({
        ...lastMainSession,
        ...(cleanText(nextConfig.mainBotId) ? { botId: cleanText(nextConfig.mainBotId) } : {}),
        ...(cleanText(nextConfig.mainBotName) ? { botName: cleanText(nextConfig.mainBotName) } : {}),
      });
    }
    appendLog('config', '已更新监控台与配额校准配置');
    await evaluate({ allowDispatch: false, forceMainModel: mainBindingChanged });
    return { success: true, snapshot: snapshot() };
  }

  async function runSetRecommendation(rawInput, internalOpts = {}) {
    await ready;
    if (disposed) {
      return {
        success: false,
        code: 'disposed',
        pushedToMain: false,
        pushError: null,
        reason: '监控引擎已停止',
        currentVersion: recommendationVersion,
        recommendation: cloneRecommendation(recommendation, recommendationVersion),
        snapshot: snapshot(),
      };
    }
    const allowManualOverride = internalOpts?.allowManualOverride === true;
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      return {
        success: false,
        code: 'invalid_input',
        pushedToMain: false,
        pushError: null,
        reason: '无效的推荐参数',
        currentVersion: recommendationVersion,
        recommendation: cloneRecommendation(recommendation, recommendationVersion),
        snapshot: snapshot(),
      };
    }

    const input = pickAllowedRecInput(rawInput, allowManualOverride);

    if (input.expectedVersion !== undefined && input.expectedVersion !== null) {
      if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
        return {
          success: false,
          code: 'invalid_version',
          pushedToMain: false,
          pushError: null,
          reason: 'expectedVersion 必须为非负整数',
          currentVersion: recommendationVersion,
          recommendation: cloneRecommendation(recommendation, recommendationVersion),
          snapshot: snapshot(),
        };
      }
      if (input.expectedVersion !== recommendationVersion) {
        return {
          success: false,
          code: 'version_conflict',
          pushedToMain: false,
          pushError: null,
          reason: '推荐已被其他来源更新，请刷新核对后再确认',
          currentVersion: recommendationVersion,
          recommendation: cloneRecommendation(recommendation, recommendationVersion),
          snapshot: snapshot(),
        };
      }
    }

    const regSummary = activeRegistry();
    const prevSlots = cloneRecommendationSlots(recommendation);
    const nextSlots = { ...prevSlots };
    const prevDynamicSlots = buildDynamicRecSlots(recommendation, regSummary);
    const nextDynamicSlots = { ...prevDynamicSlots };
    let providedCount = 0;
    for (const key of REC_KEYS) {
      if (input[key] === undefined) continue;
      providedCount += 1;
      const parsed = parseSlotValue(input[key], key);
      if (!parsed.ok) {
        return {
          success: false,
          code: 'invalid_slot',
          pushedToMain: false,
          pushError: null,
          reason: parsed.reason,
          currentVersion: recommendationVersion,
          recommendation: cloneRecommendation(recommendation, recommendationVersion, regSummary),
          snapshot: snapshot(),
        };
      }
      nextSlots[key] = parsed.value;
      if (Object.hasOwn(nextDynamicSlots, key)) nextDynamicSlots[key] = parsed.value;
    }
    if (input.slots && typeof input.slots === 'object' && !Array.isArray(input.slots)) {
      const allowedRecModels = new Map(getRecModelsFromRegistry(regSummary).map((m) => [m.id, m]));
      for (const [slotId, rawVal] of Object.entries(input.slots)) {
        const modelMeta = allowedRecModels.get(slotId);
        if (!modelMeta) continue;
        providedCount += 1;
        const parsed = parseSlotValue(rawVal, slotId);
        if (!parsed.ok) {
          return {
            success: false,
            code: 'invalid_slot',
            pushedToMain: false,
            pushError: null,
            reason: parsed.reason,
            currentVersion: recommendationVersion,
            recommendation: cloneRecommendation(recommendation, recommendationVersion, regSummary),
            snapshot: snapshot(),
          };
        }
        nextDynamicSlots[slotId] = parsed.value;
        if (modelMeta.legacyKey && REC_KEYS.includes(modelMeta.legacyKey)) {
          nextSlots[modelMeta.legacyKey] = parsed.value;
        }
      }
    }

    if (providedCount === 0) {
      return {
        success: false,
        code: 'empty_slots',
        pushedToMain: false,
        pushError: null,
        reason: '请至少提供 1 项并发推荐（0~20 整数或 null 清除）',
        currentVersion: recommendationVersion,
        recommendation: cloneRecommendation(recommendation, recommendationVersion),
        snapshot: snapshot(),
      };
    }

    const at = now();
    // Strict privilege boundary: ONLY trusted internalOpts.allowManualOverride === true can invoke manual/notifyMain.
    const source = allowManualOverride && input.source === 'manual' ? 'manual' : 'main_session';
    const shouldPush = allowManualOverride && (source === 'manual' || input.notifyMain === true);
    const updatedBy = cleanRedactedText(input.updatedBy || '', 80) || (source === 'manual' ? '手动覆盖' : '主会话');
    const reason = cleanRedactedText(input.reason || '', 240);

    const prevRecommendation = recommendation;
    const prevVersion = recommendationVersion;
    const prevHistory = recommendationHistory;
    const nextVersion = prevVersion + 1;
    const entryId = `rec_${at}_${++recSeq}`;

    const nextRecommendation = cloneRecommendation({
      ...nextSlots,
      slots: nextDynamicSlots,
      version: nextVersion,
      source,
      updatedBy,
      updatedAt: at,
      reason,
    }, nextVersion, regSummary);

    const pendingEntry = cloneHistoryEntry({
      id: entryId,
      version: nextVersion,
      at,
      source,
      updatedBy,
      prev: prevSlots,
      next: nextSlots,
      reason,
      pushStatus: shouldPush ? 'pending' : 'skipped',
      pushedToMain: false,
      pushError: null,
    });

    const nextHistory = [pendingEntry, ...prevHistory].slice(0, RECOMMENDATION_HISTORY_LIMIT);

    // Persist local copies FIRST without mutating module state; uncommitted versions are NEVER visible!
    if (disposed) {
      return {
        success: false,
        code: 'disposed',
        pushedToMain: false,
        pushError: null,
        reason: '监控引擎已停止',
        currentVersion: prevVersion,
        recommendation: cloneRecommendation(prevRecommendation, prevVersion),
        snapshot: snapshot(),
      };
    }
    try {
      const persisted = await persistRecommendationPayloadStrict(nextVersion, nextRecommendation, nextHistory);
      if (!persisted || disposed) {
        return {
          success: false,
          code: 'disposed',
          pushedToMain: false,
          pushError: null,
          reason: '监控引擎已停止',
          currentVersion: prevVersion,
          recommendation: cloneRecommendation(prevRecommendation, prevVersion),
          snapshot: snapshot(),
        };
      }
    } catch {
      appendLog('error', '保存并发推荐失败，未修改内存且未通知主会话');
      return {
        success: false,
        code: 'storage_error',
        pushedToMain: false,
        pushError: null,
        reason: '保存并发推荐失败，未通知主会话',
        currentVersion: prevVersion,
        recommendation: cloneRecommendation(prevRecommendation, prevVersion),
        snapshot: snapshot(),
      };
    }

    // Commit atomically only after persistence succeeded.
    recommendation = nextRecommendation;
    recommendationVersion = nextVersion;
    recommendationHistory = nextHistory;
    maybePersistSnapshot(lastEval);

    let pushedToMain = false;
    let pushError = null;
    let pushStatus = shouldPush ? 'failed' : 'skipped';

    if (shouldPush) {
      recentUrgentTransitions = { ...recentUrgentTransitions, manualOverride: now() };
      await persistState();
      const auxBound = Boolean((cleanText(config.auxBotId) || cleanText(config.auxBotName)) && cleanText(config.auxChatId) && dispatcher?.pushManualOverrideToAuxSession);
      if (auxBound) {
        const auxRes = await dispatcher.pushManualOverrideToAuxSession({
          prev: prevSlots,
          next: nextSlots,
          reason,
          updatedBy,
          controlPort: getControlPort(),
          mainSession: lastMainSession,
        });
        if (disposed) {
          return {
            success: false,
            code: 'disposed',
            pushedToMain: false,
            pushError: '监控引擎已停止',
            reason: '监控引擎已停止',
            currentVersion: recommendationVersion,
            recommendation: cloneRecommendation(recommendation, recommendationVersion),
            snapshot: snapshot(),
          };
        }
        if (auxRes?.sent) {
          pushedToMain = false;
          pushStatus = 'sent_aux';
        } else {
          pushedToMain = false;
          pushStatus = 'failed_aux';
          pushError = cleanRedactedText(auxRes?.error || auxRes?.skipped || '派发辅会话整理失败', 160);
        }
      } else if (!dispatcher?.pushManualOverrideToMainSession) {
        pushError = '调度模块未启用';
      } else {
        const pushRes = await dispatcher.pushManualOverrideToMainSession({
          prev: prevSlots,
          next: nextSlots,
          reason,
          updatedBy,
        });
        if (disposed) {
          return {
            success: false,
            code: 'disposed',
            pushedToMain: false,
            pushError: '监控引擎已停止',
            reason: '监控引擎已停止',
            currentVersion: recommendationVersion,
            recommendation: cloneRecommendation(recommendation, recommendationVersion),
            snapshot: snapshot(),
          };
        }
        if (pushRes?.sent) {
          pushedToMain = true;
          pushStatus = 'sent';
        } else {
          pushError = cleanRedactedText(
            pushRes?.error || (pushRes?.skipped === 'no_main_bot' ? '未绑定主会话 Bot，请先在设置中绑定' : '推送主会话失败'),
            160,
          );
        }
      }

      if (disposed) {
        return {
          success: false,
          code: 'disposed',
          pushedToMain: false,
          pushError: '监控引擎已停止',
          reason: '监控引擎已停止',
          currentVersion: recommendationVersion,
          recommendation: cloneRecommendation(recommendation, recommendationVersion),
          snapshot: snapshot(),
        };
      }
      const updatedHistory = recommendationHistory.map((item) => (
        item.id === entryId
          ? { ...item, pushStatus, pushedToMain, pushError }
          : item
      ));
      recommendationHistory = updatedHistory;
      try {
        await persistRecommendationPayloadStrict(recommendationVersion, recommendation, updatedHistory);
      } catch (err) {
        appendLog('error', `回写推荐推送回执失败：${cleanRedactedText(err?.message || 'IO_ERR', 120)}`);
      }
    }

    if (disposed) {
      return {
        success: false,
        code: 'disposed',
        pushedToMain: false,
        pushError: '监控引擎已停止',
        reason: '监控引擎已停止',
        currentVersion: recommendationVersion,
        recommendation: cloneRecommendation(recommendation, recommendationVersion),
        snapshot: snapshot(),
      };
    }

    appendLog(
      source === 'manual' ? 'recommend_manual' : 'recommend',
      `${updatedBy}｜Astra ${formatRecVal(nextSlots.astra)} / Helium ${formatRecVal(nextSlots.helium)} / Neon ${formatRecVal(nextSlots.neon)} / Web ${formatRecVal(nextSlots.webNeon)}${reason ? `｜${reason}` : ''}`,
    );
    maybePersistSnapshot(lastEval);
    if (!disposed) onChanged();

    return {
      success: true,
      version: recommendationVersion,
      pushStatus,
      pushedToMain,
      pushError,
      recommendation: cloneRecommendation(recommendation, recommendationVersion),
      snapshot: snapshot(),
    };
  }

  function setRecommendation(input, internalOpts = {}) {
    const task = recWriteQueue.then(() => runSetRecommendation(input, internalOpts));
    recWriteQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  async function reportIntel(input) {
    await ready;
    if (disposed) return { success: false, accepted: false, applied: false, reason: 'disposed', snapshot: snapshot() };
    if (!intel) return { success: false, accepted: false, applied: false, reason: '情报模块未启用', snapshot: snapshot() };
    const res = await intel.reportIntel(input);
    if (!res?.success) {
      return {
        success: false,
        accepted: false,
        applied: false,
        ...(res?.code ? { code: res.code } : {}),
        reason: res?.reason || '情报上报被拒绝',
        snapshot: snapshot(),
      };
    }
    if (res.heartbeat === true) {
      return {
        success: true,
        ok: true,
        heartbeat: true,
        provider: res.provider,
        verifiedAt: res.verifiedAt,
        ...(res.note ? { note: res.note } : {}),
        snapshot: snapshot(),
      };
    }
    if (!disposed) await evaluate({ allowDispatch: true });
    const compact = toCompactMonitor(lastEval, recommendation, recommendationVersion, recommendationHistory, null, now(), intel, lastMainSession, readNotifyMainQuota());
    return {
      success: true,
      accepted: true,
      applied: true,
      ...(typeof res.eventReviewApplied === 'boolean' ? { eventReviewApplied: res.eventReviewApplied } : {}),
      ...(typeof res.platformActiveUpdated === 'boolean' ? { platformActiveUpdated: res.platformActiveUpdated } : {}),
      policy: compact,
      monitor: compact,
      snapshot: snapshot(),
    };
  }

  async function clearAuxIntel(platform = 'all') {
    await ready;
    if (!intel || typeof intel.clearAuxReport !== 'function') {
      return { success: false, reason: '情报模块未启用', snapshot: snapshot() };
    }
    const res = await intel.clearAuxReport(platform);
    if (!res?.success) {
      return {
        success: false,
        ...(res?.code ? { code: res.code } : {}),
        reason: res?.reason || '清除失败',
        snapshot: snapshot(),
      };
    }
    if (!disposed) await evaluate({ allowDispatch: false });
    return {
      success: true,
      cleared: res.cleared,
      monitor: toCompactMonitor(lastEval, recommendation, recommendationVersion, recommendationHistory, null, now(), intel, lastMainSession),
      snapshot: snapshot(),
    };
  }

  async function reconcileBotBindings(bots) {
    if (disposed || !Array.isArray(bots) || bots.length === 0) return false;
    const patch = {};
    const healNotes = [];
    const hasMainRef = Boolean(cleanText(config.mainBotId) || cleanText(config.mainBotName));
    if (hasMainRef) {
      const matchedMain = resolveBoundBot(
        { botId: config.mainBotId, botName: config.mainBotName, chatId: config.mainChatId },
        bots,
      );
      if (matchedMain && cleanText(matchedMain.id)) {
        const liveId = cleanText(matchedMain.id);
        const liveName = cleanText(matchedMain.name);
        if (!cleanText(config.mainBotId)) {
          patch.mainBotId = liveId;
          healNotes.push(`主 botId=${liveId}`);
        }
        if (liveName && liveName !== cleanText(config.mainBotName)) {
          patch.mainBotName = liveName;
          healNotes.push(`主名 ${config.mainBotName || '—'}→${liveName}`);
        }
      }
    }
    const hasAuxRef = Boolean(cleanText(config.auxBotId) || cleanText(config.auxBotName));
    if (hasAuxRef) {
      const matchedAux = resolveBoundBot(
        { botId: config.auxBotId, botName: config.auxBotName, chatId: config.auxChatId },
        bots,
      );
      if (matchedAux && cleanText(matchedAux.id)) {
        const liveId = cleanText(matchedAux.id);
        const liveName = cleanText(matchedAux.name);
        if (!cleanText(config.auxBotId)) {
          patch.auxBotId = liveId;
          healNotes.push(`辅 botId=${liveId}`);
        }
        if (liveName && liveName !== cleanText(config.auxBotName)) {
          patch.auxBotName = liveName;
          healNotes.push(`辅名 ${config.auxBotName || '—'}→${liveName}`);
        }
      }
    }
    if (Object.keys(patch).length === 0) return false;
    const nextConfig = sanitizePolicyConfig(patch, config);
    try {
      const persisted = await persistConfigStrict(nextConfig);
      if (!persisted || disposed) return false;
    } catch {
      return false;
    }
    config = nextConfig;
    if (lastMainSession && (patch.mainBotId || patch.mainBotName)) {
      lastMainSession = sanitizeMainSession({
        ...lastMainSession,
        ...(patch.mainBotId ? { botId: patch.mainBotId } : {}),
        ...(patch.mainBotName ? { botName: patch.mainBotName } : {}),
      });
    }
    appendLog('config', `已按 botId 自动自愈绑定：${healNotes.join('，')}`);
    if (!disposed) onChanged();
    return true;
  }

  async function listOrcaSessions(options = {}) {
    await ready;
    if (!dispatcher) return { ok: false, checkedAt: now(), bots: [], error: '调度模块未启用' };
    const res = await dispatcher.listOrcaBotsAndChats({ force: Boolean(options?.force) });
    if (res?.ok && Array.isArray(res.bots) && res.bots.length > 0) {
      await reconcileBotBindings(res.bots);
    }
    return res;
  }

  async function wakeAuxNow() {
    await ready;
    if (disposed) return { success: false, error: '监控引擎已停止', snapshot: snapshot() };
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const at = now();
    const pending = intel ? intel.getUnreviewedAuxEvents(at, { includeAllFresh: true }) : [];
    const baselineEvents = intel && typeof intel.getRecentBaselineEvents === 'function'
      ? intel.getRecentBaselineEvents(3)
      : [];
    const res = await dispatcher.wakeAuxSession({
      events: pending,
      baselineEvents,
      reason: '手动派发辅会话情报研判',
      controlPort: getControlPort(),
      clearGeneration: intel?.snapshot?.().clearGeneration ?? null,
      mainSession: lastMainSession,
      manual: true,
    });
    if (!disposed && res.sent && res.eventIds?.length && intel) {
      await intel.markAuxDispatched(res.eventIds, at);
    }
    return {
      success: Boolean(res.sent),
      ...(res.sent
        ? { message: `已派发辅会话研判（${res.subject}）` }
        : {
            error: cleanRedactedText(
              res.error || (res.skipped === 'no_aux_chat'
                ? '未绑定辅会话目标会话，已停发'
                : (res.skipped === 'no_aux_bot' ? '未配置辅会话 Bot' : '未发送')),
              160,
            ),
          }),
      snapshot: snapshot(),
    };
  }

  async function notifyMain(input = {}) {
    await ready;
    if (disposed) return { success: false, sent: false, code: 'disposed', reason: '监控引擎已停止' };
    if (!dispatcher || typeof dispatcher.pushAuxEscalationToMainSession !== 'function') {
      return { success: false, sent: false, code: 'dispatcher_disabled', reason: '调度模块未启用' };
    }
    if (!config.pushEnabled) {
      return { success: false, sent: false, code: 'push_disabled', reason: '未开启允许推送主会话开关（pushEnabled=false）' };
    }
    if (!cleanText(config.mainBotId) && !cleanText(config.mainBotName)) {
      return { success: false, sent: false, code: 'no_main_bot', reason: '未绑定主会话 Bot' };
    }
    const title = cleanRedactedText(String(input?.title ?? '').trim(), 120);
    const summary = cleanRedactedText(String(input?.summary ?? '').trim(), 200);
    const reason = input?.reason !== undefined ? cleanRedactedText(String(input.reason ?? '').trim(), 120) : '';
    const alertKind = input?.alertKind !== undefined ? cleanRedactedText(String(input.alertKind ?? '').trim(), 40) : '';
    const priority = input?.priority === 'urgent' ? 'urgent' : 'normal';
    if (!title) return { success: false, sent: false, code: 'invalid_payload', reason: 'title 不能为空' };
    if (!summary) return { success: false, sent: false, code: 'invalid_payload', reason: 'summary 不能为空' };

    const view = projectLiveEvalView(lastEval, now(), intel);
    const factsLine = buildFactsLine(view.platforms.codex, view.platforms.antigravity);
    const res = await dispatcher.pushAuxEscalationToMainSession({
      title,
      summary,
      reason,
      alertKind,
      priority,
      urgentEligible: isUrgentNotifyEligible(now()),
      factsLine,
    });
    if (!res?.sent) {
      const code = res?.skipped || 'send_failed';
      const fallbackMsg = code === 'cooldown'
        ? '主会话推送冷却中'
        : (code === 'daily_cap'
            ? '已达今日主会话推送上限'
            : (code === 'push_disabled'
                ? '未开启允许推送主会话开关（pushEnabled=false）'
                : (code === 'in_flight' ? '同类型递交正在发送中' : '推送主会话失败')));
      return {
        success: false,
        sent: false,
        code,
        reason: cleanRedactedText(res?.error || fallbackMsg, 180),
        quota: res?.quota ?? readNotifyMainQuota(),
      };
    }
    appendLog('push', `辅判递交主会话（${priority === 'urgent' ? '紧急' : '常规'}）：${res.subject}`);
    if (!disposed) onChanged();
    return {
      success: true,
      sent: true,
      subject: res.subject,
      eventKey: res.eventKey,
      priority: res.priority ?? priority,
      quota: res.quota ?? readNotifyMainQuota(),
    };
  }

  async function testMainPush() {
    await ready;
    if (disposed) return { success: false, error: '监控引擎已停止', snapshot: snapshot() };
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const factsLine = buildFactsLine(lastEval.platforms.codex, lastEval.platforms.antigravity);
    const res = await dispatcher.pushAlertToMainSession({
      eventKey: 'manual_test',
      severity: 'info',
      headline: `连通性测试 · ${lastEval.healthLabel}`,
      factsLine,
      manual: true,
    });
    return {
      success: Boolean(res.sent),
      ...(res.sent ? { message: `已推送测试提醒至主会话（${res.subject}）` } : { error: cleanRedactedText(res.error || (res.skipped === 'no_main_bot' ? '未配置主会话 Bot' : '未发送'), 160) }),
      snapshot: snapshot(),
    };
  }

  async function clearLogs() {
    await ready;
    if (disposed) return { success: false, code: 'disposed', snapshot: snapshot() };
    logs = [];
    try { await storage?.set?.(POLICY_LOGS_STORAGE_KEY, []); } catch { /* ignore */ }
    if (!disposed) onChanged();
    return { success: true, snapshot: snapshot() };
  }

  function dispose() {
    disposed = true;
    intel?.dispose?.();
    dispatcher?.dispose?.();
    usageReader?.dispose?.();
    modelRegistryStore?.dispose?.();
    liveSessionsMonitor?.dispose?.();
  }

  return {
    ready,
    dispose,
    evaluate,
    read,
    snapshot,
    getCompactMonitor,
    getCompactPolicy: getCompactMonitor,
    refreshIntel,
    refreshAll,
    setConfig,
    setRecommendation,
    reportIntel,
    clearAuxIntel,
    listOrcaSessions,
    wakeAuxNow,
    notifyMain,
    testMainPush,
    clearLogs,
    getConfig: () => ({ ...config, quotaCalibration: sanitizeQuotaCalibration(config.quotaCalibration) }),
    setNextCheckAt: (ts) => { nextCheckAt = ts; },
    appendLog,
  };
}

export const createConcurrencyPolicy = createPoolMonitor;
export const evaluateConcurrencyPolicy = evaluatePoolMonitor;
