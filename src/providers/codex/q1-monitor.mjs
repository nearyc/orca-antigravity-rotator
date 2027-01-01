import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeSafeErrorMessage } from '../../clients/cockpit-cli.mjs';
import { cleanText } from '../../core/switch-history.mjs';
import {
  defaultCockpitLocalAccessPath,
  defaultCockpitProvidersPath,
  readCockpitLocalAccess,
  readQ1ProviderInfo,
  readQ1ProviderSnapshot,
  validateUpstreamBaseUrl,
} from './cockpit-local-access.mjs';
import { findLatestLmfpdPackageDir } from './lmfpd-batch-runner.mjs';

const MINUTE = 60_000;
const STORAGE_KEY = 'codex-q1-state';
const HISTORY_LIMIT = 20;
const RECOVERY_MIN_ROUNDS = 2;
const PENDING_ACTION_RETRY_MS = 2 * MINUTE;
const UNKNOWN_PROBE_THROTTLE_MS = 5 * MINUTE;
export const Q1_POOL_REFRESH_THROTTLE_MS = 15_000;
const DEFAULT_STANDBY_DWELL_MS = 5 * MINUTE;
const RUNNER_PATH = fileURLToPath(new URL('./lmfpd-batch-runner.mjs', import.meta.url));
const NOT_MODEL_RE = /\bnot_model\b/i;
const API_KEY_ID_RE = /^codex_apikey_[A-Za-z0-9_-]+$/;
const SAFE_ACCOUNT_ID_RE = /^[\w.-]{1,160}$/;

export const DEFAULT_Q1_CONFIG = Object.freeze({
  enabled: true,
  poolMode: 'on_demand',
  autoScaleSmallPool: true,
  enterMaxUsableOAuth: 1,
  enterMaxFiveHourTokens: 25_000_000,
  exitMinUsableOAuth: 3,
  exitMinFiveHourTokens: 75_000_000,
  minStandbyDwellMs: DEFAULT_STANDBY_DWELL_MS,
  adaptiveCadence: true,
  intervalMinMinutes: 30,
  intervalMaxMinutes: 50,
  cadenceWarnMaxUsableOAuth: 2,
  cadenceWarnFiveHourTokens: 80_000_000,
  cadenceWarnMinMinutes: 45,
  cadenceWarnMaxMinutes: 75,
  cadenceNormalMinMinutes: 120,
  cadenceNormalMaxMinutes: 180,
  cadenceSleepFiveHourTokens: 200_000_000,
  cadenceSleepMinMinutes: 240,
  cadenceSleepMaxMinutes: 360,
  cadencePrecheckStaleMinutes: 60,
  cliffFreshnessMaxMinutes: 90,
  accountId: '',
  model: 'gpt-6.3-astra',
  upstreamBaseUrl: '',
  samplesPerRound: 5,
  normalRounds: 2,
  blockedRetryMinMinutes: 120,
  blockedRetryMaxMinutes: 180,
});

const CADENCE_TIER_RANK = Object.freeze({
  in_pool: 0,
  warn: 1,
  default: 2,
  fixed: 2,
  normal: 3,
  sleep: 4,
});

function formatYiShort(tokens) {
  if (!Number.isFinite(tokens) || tokens < 0) return '—';
  return `${Number((tokens / 1e8).toFixed(2))}亿`;
}

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function isSafeAccountIdSyntax(rawId) {
  if (typeof rawId !== 'string') return false;
  const id = rawId.trim();
  return Boolean(id && id !== '.' && id !== '..' && !id.startsWith('-') && SAFE_ACCOUNT_ID_RE.test(id));
}

function scrubError(err, apiKey = null, fallbackCode = 'Q1_ERROR') {
  const raw = typeof err === 'string' ? err : err;
  let safe = sanitizeSafeErrorMessage(raw, fallbackCode);
  if (apiKey && typeof apiKey === 'string') {
    safe = safe.replaceAll(apiKey, '[redacted]');
  }
  return safe;
}

function hashFingerprint(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

export function isQ1ApiKeyAccountRecord(account) {
  if (!account || typeof account !== 'object') return false;
  const id = typeof account.id === 'string' ? account.id.trim() : '';
  if (!isSafeAccountIdSyntax(id)) return false;
  const plan = String(account.plan ?? account.planType ?? '').trim().toUpperCase();
  return plan === 'API_KEY' || (API_KEY_ID_RE.test(id) && !plan);
}

/**
 * Hard safety guard: strictly permits ONLY `API_KEY` accounts (`plan === 'API_KEY'`
 * or `codex_apikey_*` ID when account metadata has no conflicting OAuth plan).
 * Rejects all ordinary OAuth Codex accounts unconditionally.
 */
export function isAllowedQ1AccountId(accountId, knownAccounts = []) {
  if (!isSafeAccountIdSyntax(accountId)) return false;
  const id = accountId.trim();
  const list = Array.isArray(knownAccounts) ? knownAccounts : [];
  const matched = list.find((acc) => acc && acc.id === id);
  if (matched) {
    const plan = String(matched.plan ?? matched.planType ?? '').trim().toUpperCase();
    if (plan && plan !== 'API_KEY') return false;
    return plan === 'API_KEY' || API_KEY_ID_RE.test(id);
  }
  return API_KEY_ID_RE.test(id);
}

export function formatShortQ1AccountId(accountId) {
  const id = typeof accountId === 'string' ? accountId.trim() : '';
  if (!id) return '';
  const match = id.match(/^codex_apikey_(.+)$/);
  if (match) {
    const tail = match[1];
    return tail.length > 8 ? `apikey_…${tail.slice(-6)}` : `apikey_${tail}`;
  }
  if (id.length <= 18) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

export function discoverQ1Account(codexAccounts, localAccess = null, configuredAccountId = '', { accountsListed = false } = {}) {
  const list = Array.isArray(codexAccounts) ? codexAccounts : [];
  const apiKeyAccounts = list.filter(isQ1ApiKeyAccountRecord);
  const rules = Array.isArray(localAccess?.customRoutingRules) ? localAccess.customRoutingRules : [];
  const backupIds = new Set(rules.filter((r) => r && r.isBackup === true && r.accountId).map((r) => r.accountId));
  const manualId = typeof configuredAccountId === 'string' ? configuredAccountId.trim() : '';

  if (manualId) {
    if (accountsListed) {
      const matched = list.find((acc) => acc && acc.id === manualId);
      if (!matched) {
        return {
          accountId: null,
          source: 'not_found',
          ambiguous: false,
          error: 'CONFIGURED_ACCOUNT_NOT_FOUND',
          apiKeyAccounts,
          backupIds,
        };
      }
      const plan = String(matched.plan ?? matched.planType ?? '').trim().toUpperCase();
      if ((plan && plan !== 'API_KEY') || (!plan && !API_KEY_ID_RE.test(manualId))) {
        return {
          accountId: null,
          source: 'invalid_config',
          ambiguous: false,
          error: '配置的目标账号不是合法的 API_KEY 账号，已拒绝操作',
          apiKeyAccounts,
          backupIds,
        };
      }
    } else if (!isAllowedQ1AccountId(manualId, list)) {
      return {
        accountId: null,
        source: 'invalid_config',
        ambiguous: false,
        error: '配置的目标账号不是合法的 API_KEY 账号，已拒绝操作',
        apiKeyAccounts,
        backupIds,
      };
    }
    return {
      accountId: manualId,
      source: 'manual',
      ambiguous: false,
      error: null,
      apiKeyAccounts,
      backupIds,
    };
  }

  if (apiKeyAccounts.length === 1) {
    return {
      accountId: apiKeyAccounts[0].id,
      source: 'auto_single',
      ambiguous: false,
      error: null,
      apiKeyAccounts,
      backupIds,
    };
  }
  if (apiKeyAccounts.length === 0) {
    return {
      accountId: null,
      source: 'none',
      ambiguous: false,
      error: '未在 Cockpit 中发现 API_KEY 类型的 Codex 账号，请在面板选择或确认账号存在',
      apiKeyAccounts,
      backupIds,
    };
  }
  const backupMatches = apiKeyAccounts.filter((acc) => backupIds.has(acc.id));
  if (backupMatches.length === 1) {
    return {
      accountId: backupMatches[0].id,
      source: 'auto_backup',
      ambiguous: false,
      error: null,
      apiKeyAccounts,
      backupIds,
    };
  }
  return {
    accountId: null,
    source: 'ambiguous',
    ambiguous: true,
    error: `检测到 ${apiKeyAccounts.length} 个 API_KEY 账号且无法唯一匹配保底号，请在面板手动选择`,
    apiKeyAccounts,
    backupIds,
  };
}

function computeDegradedRate(summary) {
  if (!summary || typeof summary !== 'object') return null;
  if (Number.isFinite(summary.totalValid) && summary.totalValid > 0) {
    return Math.round(((Number(summary.totalDegraded) || 0) / summary.totalValid) * 1000) / 1000;
  }
  if (Number.isFinite(summary.hitRate)) {
    return Math.round((1 - summary.hitRate) * 1000) / 1000;
  }
  return null;
}

const OAUTH_SIGNAL_MAX_AGE_MS = 10 * MINUTE;

function isValidOAuthSignal(signal, nowMs = null) {
  if (!signal || typeof signal !== 'object') return false;
  if (signal.cockpitManaged !== true || signal.fresh !== true) return false;
  if (!Number.isFinite(signal.totalOAuthPoolCount) || signal.totalOAuthPoolCount <= 0) return false;
  if (!Number.isFinite(signal.usableOAuthCount) || signal.usableOAuthCount < 0) return false;
  if (!Number.isFinite(signal.remainingFiveHourTokens) || signal.remainingFiveHourTokens < 0) return false;
  if (nowMs !== null && Number.isFinite(nowMs)) {
    if (!Number.isFinite(signal.at)) return false;
    const age = nowMs - signal.at;
    if (age < 0 || age > OAUTH_SIGNAL_MAX_AGE_MS) return false;
  }
  return true;
}

/**
 * Downward-only small-pool auto-scaling: preserves exact absolute token/count
 * thresholds for large pools while keeping 1..6-account pools free of lock-in
 * and enter/exit oscillation.
 */
export function resolveEffectiveThresholds(cfg, signal = null) {
  const safeCfg = cfg && typeof cfg === 'object' ? { ...DEFAULT_Q1_CONFIG, ...cfg } : DEFAULT_Q1_CONFIG;
  const hasPool = Boolean(
    signal &&
    typeof signal === 'object' &&
    Number.isFinite(signal.totalOAuthPoolCount) &&
    signal.totalOAuthPoolCount >= 1,
  );
  const N = hasPool ? Math.floor(signal.totalOAuthPoolCount) : null;
  const C = hasPool && Number.isFinite(signal.totalFiveHourCapTokens) && signal.totalFiveHourCapTokens > 0
    ? Math.round(signal.totalFiveHourCapTokens)
    : null;

  let enterUsable = safeCfg.enterMaxUsableOAuth;
  let exitUsable = safeCfg.exitMinUsableOAuth;
  let warnUsable = safeCfg.cadenceWarnMaxUsableOAuth;
  let enterTokens = safeCfg.enterMaxFiveHourTokens;
  let exitTokens = safeCfg.exitMinFiveHourTokens;
  let warnTokens = safeCfg.cadenceWarnFiveHourTokens;
  let sleepTokens = safeCfg.cadenceSleepFiveHourTokens;

  if (safeCfg.autoScaleSmallPool !== false && hasPool) {
    enterUsable = Math.min(safeCfg.enterMaxUsableOAuth, Math.max(0, N - 1));
    exitUsable = Math.min(safeCfg.exitMinUsableOAuth, N);
    if (exitUsable <= enterUsable) {
      exitUsable = Math.min(N, enterUsable + 1);
      if (exitUsable <= enterUsable) {
        enterUsable = Math.max(0, exitUsable - 1);
      }
    }
    warnUsable = Math.min(safeCfg.cadenceWarnMaxUsableOAuth, N <= 1 ? 0 : Math.max(1, Math.floor((N - 1) / 2)));

    if (C !== null) {
      enterTokens = Math.min(safeCfg.enterMaxFiveHourTokens, Math.round(C * 0.20));
      exitTokens = Math.min(safeCfg.exitMinFiveHourTokens, Math.round(C * 0.60));
      if (exitTokens <= enterTokens) {
        exitTokens = Math.min(C, Math.max(enterTokens + Math.max(1_000_000, Math.round(C * 0.15)), exitTokens));
        if (exitTokens <= enterTokens) {
          enterTokens = Math.max(0, Math.min(enterTokens, exitTokens - 1_000_000));
        }
      }
      warnTokens = Math.min(safeCfg.cadenceWarnFiveHourTokens, Math.round(C * 0.35));
      sleepTokens = Math.min(safeCfg.cadenceSleepFiveHourTokens, Math.round(C * 0.70));
      if (sleepTokens <= warnTokens) {
        sleepTokens = Math.min(C, Math.max(warnTokens + Math.max(1_000_000, Math.round(C * 0.15)), sleepTokens));
        if (sleepTokens <= warnTokens) {
          warnTokens = Math.max(0, Math.min(warnTokens, sleepTokens - 1_000_000));
        }
      }
    }
  }

  const scaledForSmallPool = Boolean(
    enterUsable < safeCfg.enterMaxUsableOAuth ||
    exitUsable < safeCfg.exitMinUsableOAuth ||
    warnUsable < safeCfg.cadenceWarnMaxUsableOAuth ||
    enterTokens < safeCfg.enterMaxFiveHourTokens ||
    exitTokens < safeCfg.exitMinFiveHourTokens ||
    warnTokens < safeCfg.cadenceWarnFiveHourTokens ||
    sleepTokens < safeCfg.cadenceSleepFiveHourTokens,
  );

  return {
    totalOAuthPoolCount: N,
    totalFiveHourCapTokens: C,
    enterUsable,
    exitUsable,
    warnUsable,
    enterTokens,
    exitTokens,
    warnTokens,
    sleepTokens,
    scaledForSmallPool,
  };
}

export function resolveAdaptiveCadence({
  config,
  inPool = null,
  poolMode = config?.poolMode ?? 'on_demand',
  lastOAuthSignal = null,
} = {}) {
  const cfg = config && typeof config === 'object' ? { ...DEFAULT_Q1_CONFIG, ...config } : DEFAULT_Q1_CONFIG;
  const eff = resolveEffectiveThresholds(cfg, lastOAuthSignal);
  const base = {
    enabled: cfg.adaptiveCadence !== false,
    scaledForSmallPool: eff.scaledForSmallPool,
    effectiveThresholds: {
      totalOAuthPoolCount: eff.totalOAuthPoolCount,
      totalFiveHourCapTokens: eff.totalFiveHourCapTokens,
      enterUsable: eff.enterUsable,
      exitUsable: eff.exitUsable,
      warnUsable: eff.warnUsable,
      enterTokens: eff.enterTokens,
      exitTokens: eff.exitTokens,
      warnTokens: eff.warnTokens,
      sleepTokens: eff.sleepTokens,
    },
  };
  if (cfg.adaptiveCadence === false) {
    return {
      ...base,
      tier: 'fixed',
      label: '固定频率',
      minMinutes: cfg.intervalMinMinutes,
      maxMinutes: cfg.intervalMaxMinutes,
      reason: '已关闭自适应测智频率',
    };
  }
  if (inPool === true || poolMode === 'always_in_pool') {
    return {
      ...base,
      tier: 'in_pool',
      label: '实战护航',
      minMinutes: cfg.intervalMinMinutes,
      maxMinutes: cfg.intervalMaxMinutes,
      reason: inPool === true ? 'q1 已在号池参与流量' : '常驻池内模式',
    };
  }
  if (!isValidOAuthSignal(lastOAuthSignal)) {
    return {
      ...base,
      tier: 'default',
      label: '等待号池快照',
      minMinutes: cfg.intervalMinMinutes,
      maxMinutes: cfg.intervalMaxMinutes,
      reason: '暂未收到新鲜的 OAuth 号池快照',
    };
  }
  if (
    lastOAuthSignal.remainingFiveHourTokens < eff.warnTokens ||
    lastOAuthSignal.usableOAuthCount <= eff.warnUsable
  ) {
    return {
      ...base,
      tier: 'warn',
      label: '临近见底',
      minMinutes: cfg.cadenceWarnMinMinutes,
      maxMinutes: cfg.cadenceWarnMaxMinutes,
      reason: `OAuth 可用 ${lastOAuthSignal.usableOAuthCount} 号 / 5h ${formatYiShort(lastOAuthSignal.remainingFiveHourTokens)}`,
    };
  }
  if (lastOAuthSignal.remainingFiveHourTokens >= eff.sleepTokens) {
    return {
      ...base,
      tier: 'sleep',
      label: '极度充裕',
      minMinutes: cfg.cadenceSleepMinMinutes,
      maxMinutes: cfg.cadenceSleepMaxMinutes,
      reason: `5h 可用 ${formatYiShort(lastOAuthSignal.remainingFiveHourTokens)} ≥ ${formatYiShort(eff.sleepTokens)}`,
    };
  }
  return {
    ...base,
    tier: 'normal',
    label: '正常充裕',
    minMinutes: cfg.cadenceNormalMinMinutes,
    maxMinutes: cfg.cadenceNormalMaxMinutes,
    reason: `OAuth 可用 ${lastOAuthSignal.usableOAuthCount} 号 / 5h ${formatYiShort(lastOAuthSignal.remainingFiveHourTokens)}`,
  };
}

function getBlockedRetryRange(cfg, cadence) {
  if (cfg.adaptiveCadence !== false && cadence?.tier === 'sleep') {
    return {
      minMinutes: Math.max(cfg.blockedRetryMinMinutes, cfg.cadenceSleepMinMinutes),
      maxMinutes: Math.max(cfg.blockedRetryMaxMinutes, cfg.cadenceSleepMaxMinutes),
    };
  }
  return {
    minMinutes: cfg.blockedRetryMinMinutes,
    maxMinutes: cfg.blockedRetryMaxMinutes,
  };
}

function getNextCheckRange(cfg, cadence, status) {
  if (status === 'blocked') return getBlockedRetryRange(cfg, cadence);
  return { minMinutes: cadence.minMinutes, maxMinutes: cadence.maxMinutes };
}

function isStandbyNeeded(signal, cfg) {
  if (!isValidOAuthSignal(signal)) return false;
  const eff = resolveEffectiveThresholds(cfg, signal);
  return signal.usableOAuthCount <= eff.enterUsable || signal.remainingFiveHourTokens < eff.enterTokens;
}

function isOAuthRecoveredEnough(signal, cfg) {
  if (!isValidOAuthSignal(signal)) return false;
  const eff = resolveEffectiveThresholds(cfg, signal);
  return (
    !isStandbyNeeded(signal, cfg) &&
    signal.usableOAuthCount >= eff.exitUsable &&
    signal.remainingFiveHourTokens >= eff.exitTokens
  );
}

function computeStandbyMeta({
  config,
  status,
  inPool,
  poolPaused,
  pendingPoolAction,
  manualPoolPin,
  activeId,
  accountError,
  listAccountsFailed,
  legacyProxyUrlDetected,
  lastCockpitManaged,
}) {
  const isHealthyIq = status === 'ok' || status === 'near_miss';
  const poolRoutable = Boolean(inPool === true && poolPaused === false);
  const hasValidTarget = Boolean(activeId && !accountError && !listAccountsFailed);
  const standbyReady = Boolean(
    config.poolMode === 'on_demand' &&
    lastCockpitManaged === true &&
    hasValidTarget &&
    config.enabled !== false &&
    manualPoolPin !== 'out' &&
    isHealthyIq &&
    !legacyProxyUrlDetected &&
    pendingPoolAction !== 'add' &&
    pendingPoolAction !== 'remove' &&
    inPool === false,
  );

  let standbyState = 'unknown';
  if (status === 'blocked') {
    standbyState = 'blocked';
  } else if (!hasValidTarget) {
    standbyState = 'unconfigured';
  } else if (config.poolMode === 'on_demand') {
    if (inPool === true) {
      standbyState = poolPaused === true ? 'unknown' : 'active_fallback';
    } else if (inPool === false) {
      standbyState = standbyReady ? 'standby' : 'unknown';
    } else {
      standbyState = 'unknown';
    }
  } else if (inPool === true && poolPaused !== true) {
    standbyState = 'active_fallback';
  }

  return { poolRoutable, standbyReady, standbyState };
}

function buildSummaryText({
  status,
  inPool,
  poolPaused,
  pendingPoolAction,
  legacyProxyUrlDetected,
  poolMode,
  standbyReady,
  manualPoolPin,
  enabled,
}) {
  if (status === 'blocked') {
    if (pendingPoolAction === 'add' && inPool === false) return '已恢复但移回失败（重试中）';
    if (inPool === false) return '降智已移出号池';
    if (inPool === true) return '降智但移出失败（仍在池中，重试中）';
    return '降智已触发移出（号池状态待核实）';
  }
  if (poolMode === 'on_demand') {
    if (inPool === true && poolPaused === true) return '已在池但已暂停';
    if (inPool === true) return '兜底运行中（已在号池）';
    if (inPool === false) {
      if (pendingPoolAction === 'add') return '待拉入兜底（入池失败，重试中）';
      if (manualPoolPin === 'out') return '已手动退回池外（不自动入池）';
      if (standbyReady) return '健康待命（池外，见底自动入池）';
      if (legacyProxyUrlDetected && (status === 'ok' || status === 'near_miss')) return '正常（待改回上游URL）';
      if (enabled === false && (status === 'ok' || status === 'near_miss')) return '池外（自动管理已关闭）';
      return '未检/待命（池外）';
    }
    return '号池状态待核实';
  }
  if (inPool === false) {
    if (pendingPoolAction === 'add') return '已恢复但移回失败（重试中）';
    return '已移出号池';
  }
  if (inPool === true && poolPaused === true) return '已在池但已暂停';
  if (status === 'near_miss') return '惊险告警（复测通过）';
  if (status === 'ok') {
    return legacyProxyUrlDetected ? '正常（待改回上游URL）' : '正常';
  }
  return '未检/样本不足';
}

export function sanitizeQ1Config(input, prev = DEFAULT_Q1_CONFIG) {
  const base = { ...DEFAULT_Q1_CONFIG, ...(prev && typeof prev === 'object' ? prev : {}) };
  // Strip legacy proxy and percentage fields if present in persisted state.
  delete base.proxyPort;
  delete base.blockedModelPatterns;
  delete base.enterFiveHourPct;
  delete base.exitFiveHourPct;
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  if (input.poolMode === 'on_demand' || input.poolMode === 'always_in_pool') {
    next.poolMode = input.poolMode;
  }
  if (typeof input.autoScaleSmallPool === 'boolean') next.autoScaleSmallPool = input.autoScaleSmallPool;
  if (typeof input.adaptiveCadence === 'boolean') next.adaptiveCadence = input.adaptiveCadence;
  if (input.enterMaxUsableOAuth !== undefined) next.enterMaxUsableOAuth = clampInt(input.enterMaxUsableOAuth, 0, 10, next.enterMaxUsableOAuth);
  if (input.enterMaxFiveHourTokens !== undefined) next.enterMaxFiveHourTokens = clampInt(input.enterMaxFiveHourTokens, 0, 5_000_000_000, next.enterMaxFiveHourTokens);
  if (input.exitMinUsableOAuth !== undefined) next.exitMinUsableOAuth = clampInt(input.exitMinUsableOAuth, 1, 20, next.exitMinUsableOAuth);
  if (next.exitMinUsableOAuth <= next.enterMaxUsableOAuth) {
    next.exitMinUsableOAuth = Math.min(20, next.enterMaxUsableOAuth + 1);
  }
  if (input.exitMinFiveHourTokens !== undefined) next.exitMinFiveHourTokens = clampInt(input.exitMinFiveHourTokens, 5_000_000, 5_000_000_000, next.exitMinFiveHourTokens);
  if (next.exitMinFiveHourTokens < next.enterMaxFiveHourTokens + 5_000_000) {
    next.exitMinFiveHourTokens = Math.min(5_000_000_000, next.enterMaxFiveHourTokens + 5_000_000);
  }
  if (input.minStandbyDwellMs !== undefined) {
    next.minStandbyDwellMs = clampInt(input.minStandbyDwellMs, 0, 60 * MINUTE, next.minStandbyDwellMs);
  }
  if (typeof input.accountId === 'string') {
    const trimmed = input.accountId.trim();
    if (trimmed === '') next.accountId = '';
    else if (isSafeAccountIdSyntax(trimmed)) next.accountId = trimmed;
  }
  if (typeof input.model === 'string' && cleanText(input.model)) next.model = cleanText(input.model);
  if (typeof input.upstreamBaseUrl === 'string') {
    const trimmed = input.upstreamBaseUrl.trim();
    if (trimmed === '') {
      next.upstreamBaseUrl = '';
    } else {
      const checked = validateUpstreamBaseUrl(trimmed);
      if (checked.ok) next.upstreamBaseUrl = checked.normalizedUrl;
    }
  }
  if (input.samplesPerRound !== undefined) next.samplesPerRound = clampInt(input.samplesPerRound, 1, 10, next.samplesPerRound);
  if (input.normalRounds !== undefined) next.normalRounds = clampInt(input.normalRounds, 1, 5, next.normalRounds);
  if (input.checkIntervalMinutes !== undefined && input.intervalMinMinutes === undefined && input.intervalMaxMinutes === undefined) {
    const fixed = clampInt(input.checkIntervalMinutes, 5, 1440, next.intervalMinMinutes);
    next.intervalMinMinutes = fixed;
    next.intervalMaxMinutes = fixed;
  }
  if (input.intervalMinMinutes !== undefined) next.intervalMinMinutes = clampInt(input.intervalMinMinutes, 5, 1440, next.intervalMinMinutes);
  if (input.intervalMaxMinutes !== undefined) next.intervalMaxMinutes = clampInt(input.intervalMaxMinutes, 5, 1440, next.intervalMaxMinutes);
  if (next.intervalMaxMinutes < next.intervalMinMinutes) next.intervalMaxMinutes = next.intervalMinMinutes;
  if (input.cadenceWarnMaxUsableOAuth !== undefined) next.cadenceWarnMaxUsableOAuth = clampInt(input.cadenceWarnMaxUsableOAuth, 0, 20, next.cadenceWarnMaxUsableOAuth);
  if (input.cadenceWarnFiveHourTokens !== undefined) next.cadenceWarnFiveHourTokens = clampInt(input.cadenceWarnFiveHourTokens, 5_000_000, 5_000_000_000, next.cadenceWarnFiveHourTokens);
  if (input.cadenceWarnMinMinutes !== undefined) next.cadenceWarnMinMinutes = clampInt(input.cadenceWarnMinMinutes, 5, 1440, next.cadenceWarnMinMinutes);
  if (input.cadenceWarnMaxMinutes !== undefined) next.cadenceWarnMaxMinutes = clampInt(input.cadenceWarnMaxMinutes, 5, 1440, next.cadenceWarnMaxMinutes);
  if (next.cadenceWarnMaxMinutes < next.cadenceWarnMinMinutes) next.cadenceWarnMaxMinutes = next.cadenceWarnMinMinutes;
  if (input.cadenceNormalMinMinutes !== undefined) next.cadenceNormalMinMinutes = clampInt(input.cadenceNormalMinMinutes, 5, 1440, next.cadenceNormalMinMinutes);
  if (input.cadenceNormalMaxMinutes !== undefined) next.cadenceNormalMaxMinutes = clampInt(input.cadenceNormalMaxMinutes, 5, 1440, next.cadenceNormalMaxMinutes);
  if (next.cadenceNormalMaxMinutes < next.cadenceNormalMinMinutes) next.cadenceNormalMaxMinutes = next.cadenceNormalMinMinutes;
  if (input.cadenceSleepFiveHourTokens !== undefined) next.cadenceSleepFiveHourTokens = clampInt(input.cadenceSleepFiveHourTokens, 5_000_000, 5_000_000_000, next.cadenceSleepFiveHourTokens);
  if (next.cadenceSleepFiveHourTokens < next.cadenceWarnFiveHourTokens + 10_000_000) {
    next.cadenceSleepFiveHourTokens = Math.min(5_000_000_000, next.cadenceWarnFiveHourTokens + 10_000_000);
  }
  if (input.cadenceSleepMinMinutes !== undefined) next.cadenceSleepMinMinutes = clampInt(input.cadenceSleepMinMinutes, 5, 2880, next.cadenceSleepMinMinutes);
  if (input.cadenceSleepMaxMinutes !== undefined) next.cadenceSleepMaxMinutes = clampInt(input.cadenceSleepMaxMinutes, 5, 2880, next.cadenceSleepMaxMinutes);
  if (next.cadenceSleepMaxMinutes < next.cadenceSleepMinMinutes) next.cadenceSleepMaxMinutes = next.cadenceSleepMinMinutes;
  if (input.cadencePrecheckStaleMinutes !== undefined) next.cadencePrecheckStaleMinutes = clampInt(input.cadencePrecheckStaleMinutes, 5, 720, next.cadencePrecheckStaleMinutes);
  if (input.cliffFreshnessMaxMinutes !== undefined) next.cliffFreshnessMaxMinutes = clampInt(input.cliffFreshnessMaxMinutes, 10, 720, next.cliffFreshnessMaxMinutes);
  if (input.blockedRetryMinMinutes !== undefined) next.blockedRetryMinMinutes = clampInt(input.blockedRetryMinMinutes, 5, 1440, next.blockedRetryMinMinutes);
  if (input.blockedRetryMaxMinutes !== undefined) next.blockedRetryMaxMinutes = clampInt(input.blockedRetryMaxMinutes, 5, 1440, next.blockedRetryMaxMinutes);
  if (next.blockedRetryMaxMinutes < next.blockedRetryMinMinutes) next.blockedRetryMaxMinutes = next.blockedRetryMinMinutes;
  return next;
}

/**
 * Reads the q1 API key strictly in memory (never logged, serialized, or persisted):
 * 1. env.ANTHROPIC_API_KEY
 * 2. env.Q1_API_KEY
 * 3. First non-empty apiKeys[].apiKey of provider name === 'q1' in codex_model_providers.json
 */
export function readQ1ApiKey({ env = process.env, providersPath = defaultCockpitProvidersPath({ env }) } = {}) {
  const fromAnthropic = typeof env?.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY.trim() : '';
  if (fromAnthropic) return fromAnthropic;
  const fromQ1 = typeof env?.Q1_API_KEY === 'string' ? env.Q1_API_KEY.trim() : '';
  if (fromQ1) return fromQ1;
  return readQ1ProviderSnapshot(providersPath).apiKey;
}

export function classifyLmfpdSample(sample, targetModel = DEFAULT_Q1_CONFIG.model) {
  const target = String(targetModel || '').trim().toLowerCase();
  if (!sample || typeof sample !== 'object') return 'error';
  const decision = typeof sample.decision === 'string' ? sample.decision.trim() : '';
  const reason = typeof sample.reason === 'string' ? sample.reason.trim() : '';
  const prediction = typeof sample.prediction === 'string' ? sample.prediction.trim() : '';
  if (NOT_MODEL_RE.test(decision) || NOT_MODEL_RE.test(reason)) return 'degraded';
  if (prediction) {
    return prediction.toLowerCase() === target ? 'pass' : 'degraded';
  }
  return 'error';
}

export function evaluateQ1Round(results, targetModel = DEFAULT_Q1_CONFIG.model) {
  const rows = Array.isArray(results) ? results : [];
  let passCount = 0;
  let degradedCount = 0;
  let errorCount = 0;
  const degradedModels = [];
  const ttfts = [];

  for (const row of rows) {
    const verdict = classifyLmfpdSample(row, targetModel);
    if (verdict === 'pass') passCount += 1;
    else if (verdict === 'degraded') {
      degradedCount += 1;
      if (row?.prediction) degradedModels.push(String(row.prediction));
      else if (NOT_MODEL_RE.test(String(row?.decision || ''))) degradedModels.push('not_model');
    } else {
      errorCount += 1;
    }
    if (Number.isFinite(row?.firstByteMs)) ttfts.push(Number(row.firstByteMs));
  }

  const validCount = passCount + degradedCount;
  const avgTtftMs = ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null;
  return {
    total: rows.length,
    validCount,
    passCount,
    degradedCount,
    errorCount,
    inconclusive: validCount === 0,
    hitRate: validCount > 0 ? Math.round((passCount / validCount) * 1000) / 1000 : null,
    degradedModels: Array.from(new Set(degradedModels)),
    avgTtftMs,
  };
}

export function findCachedLmfpdDir({ cacheRoot = tmpdir() } = {}) {
  return findLatestLmfpdPackageDir(null, { cacheRoot });
}

const NODE_BASENAME_RE = /^node(?:\.exe)?$/i;
const BUN_BASENAME_RE = /^bun(?:\.exe)?$/i;

export function resolveJsRuntime({
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  preferDirs = [],
  allowBun = true,
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? win32 : posix;
  const pathSep = isWin ? ';' : ':';
  const rawPath = isWin ? (env?.PATH || env?.Path || '') : (env?.PATH || '');
  const pathDirs = rawPath.split(pathSep).map((s) => s.trim()).filter(Boolean);

  const pickFirst = (candidates) => {
    const seen = new Set();
    for (const raw of candidates) {
      const candidate = typeof raw === 'string' ? raw.trim() : '';
      if (!candidate) continue;
      const key = isWin ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      if (exists(candidate)) return candidate;
    }
    return null;
  };

  const nodeCandidates = [];
  if (Array.isArray(preferDirs)) {
    for (const dir of preferDirs) {
      const cleaned = typeof dir === 'string' ? dir.trim() : '';
      if (!cleaned) continue;
      nodeCandidates.push(p.join(cleaned, isWin ? 'node.exe' : 'node'));
      if (!isWin) nodeCandidates.push(p.join(cleaned, 'bin', 'node'));
    }
  }
  if (typeof execPath === 'string' && execPath.trim() && NODE_BASENAME_RE.test(p.basename(execPath.trim()))) {
    nodeCandidates.push(execPath.trim());
  }
  for (const dir of pathDirs) {
    nodeCandidates.push(p.join(dir, isWin ? 'node.exe' : 'node'));
  }
  if (isWin) {
    nodeCandidates.push('C:\\Program Files\\nodejs\\node.exe');
    const progFiles = env?.PROGRAMFILES?.trim() || env?.ProgramFiles?.trim();
    if (progFiles) nodeCandidates.push(p.join(progFiles, 'nodejs', 'node.exe'));
    const nvmSymlink = env?.NVM_SYMLINK?.trim();
    if (nvmSymlink) nodeCandidates.push(p.join(nvmSymlink, 'node.exe'));
    const localAppData = env?.LOCALAPPDATA?.trim();
    if (localAppData) nodeCandidates.push(p.join(localAppData, 'Programs', 'nodejs', 'node.exe'));
  } else {
    nodeCandidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node');
  }

  const nodeCmd = pickFirst(nodeCandidates);
  if (nodeCmd) return { kind: 'node', cmd: nodeCmd };

  if (allowBun) {
    const bunCandidates = [];
    if (typeof execPath === 'string' && execPath.trim() && BUN_BASENAME_RE.test(p.basename(execPath.trim()))) {
      bunCandidates.push(execPath.trim());
    }
    for (const dir of pathDirs) {
      bunCandidates.push(p.join(dir, isWin ? 'bun.exe' : 'bun'));
    }
    if (isWin) {
      if (env?.USERPROFILE?.trim()) bunCandidates.push(p.join(env.USERPROFILE.trim(), '.bun', 'bin', 'bun.exe'));
    } else if (env?.HOME?.trim()) {
      bunCandidates.push(p.join(env.HOME.trim(), '.bun', 'bin', 'bun'));
    }
    const bunCmd = pickFirst(bunCandidates);
    if (bunCmd) return { kind: 'bun', cmd: bunCmd };
  }

  return null;
}

export function resolveNpmInstallSpec({
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  cacheDir = join(tmpdir(), 'orca-rotator-lmfpd'),
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? win32 : posix;
  const pathSep = isWin ? ';' : ':';
  const rawPath = isWin ? (env?.PATH || env?.Path || '') : (env?.PATH || '');
  const pathDirs = rawPath.split(pathSep).map((s) => s.trim()).filter(Boolean);
  const installArgs = ['install', '--prefix', cacheDir, '--no-save', '--no-audit', '--no-fund', 'lmfpd@latest'];

  // 1. Prefer direct npm-cli.js paired with a REAL node executable (never orca-runtime.exe).
  const npmCliCandidates = [];
  if (execPath) {
    const execDir = p.dirname(execPath);
    npmCliCandidates.push(p.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    if (!isWin) {
      npmCliCandidates.push(p.join(p.dirname(execDir), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    }
  }
  if (isWin) {
    npmCliCandidates.push('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js');
    const progFiles = env?.PROGRAMFILES?.trim() || env?.ProgramFiles?.trim();
    if (progFiles) npmCliCandidates.push(p.join(progFiles, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    const nvmSymlink = env?.NVM_SYMLINK?.trim();
    if (nvmSymlink) npmCliCandidates.push(p.join(nvmSymlink, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const dir of pathDirs) {
    npmCliCandidates.push(p.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const npmCli of npmCliCandidates) {
    if (npmCli && exists(npmCli)) {
      const npmRoot = isWin
        ? p.dirname(p.dirname(p.dirname(p.dirname(npmCli))))
        : p.dirname(p.dirname(p.dirname(p.dirname(p.dirname(npmCli)))));
      const nodeRuntime = resolveJsRuntime({ execPath, env, platform, exists, preferDirs: [npmRoot], allowBun: false });
      if (nodeRuntime?.cmd) {
        return { kind: 'npm-cli', cmd: nodeRuntime.cmd, args: [npmCli, ...installArgs] };
      }
    }
  }

  // 2. Fallback to npm.cmd / npm on PATH (and common Windows install locations).
  if (isWin) {
    const npmCmdCandidates = [];
    for (const dir of pathDirs) {
      npmCmdCandidates.push(p.join(dir, 'npm.cmd'), p.join(dir, 'npm'));
    }
    npmCmdCandidates.push('C:\\Program Files\\nodejs\\npm.cmd');
    const progFiles = env?.PROGRAMFILES?.trim() || env?.ProgramFiles?.trim();
    if (progFiles) npmCmdCandidates.push(p.join(progFiles, 'nodejs', 'npm.cmd'));
    const nvmSymlink = env?.NVM_SYMLINK?.trim();
    if (nvmSymlink) npmCmdCandidates.push(p.join(nvmSymlink, 'npm.cmd'));
    for (const npmCmdPath of npmCmdCandidates) {
      if (npmCmdPath && exists(npmCmdPath)) {
        return { kind: 'npm', cmd: env?.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', npmCmdPath, ...installArgs] };
      }
    }
  } else {
    for (const dir of pathDirs) {
      const npmBin = p.join(dir, 'npm');
      if (exists(npmBin)) {
        return { kind: 'npm', cmd: npmBin, args: installArgs };
      }
    }
  }

  // 3. Final fallback to bunx (PATH or ~/.bun/bin).
  for (const dir of pathDirs) {
    const names = isWin ? ['bunx.exe', 'bunx.cmd', 'bunx'] : ['bunx'];
    for (const name of names) {
      const candidate = p.join(dir, name);
      if (exists(candidate)) {
        return { kind: 'bunx', cmd: candidate, args: ['lmfpd@latest', '--help'] };
      }
    }
  }
  const homeBunx = isWin
    ? (env?.USERPROFILE?.trim() ? p.join(env.USERPROFILE.trim(), '.bun', 'bin', 'bunx.exe') : null)
    : (env?.HOME?.trim() ? p.join(env.HOME.trim(), '.bun', 'bin', 'bunx') : null);
  if (homeBunx && exists(homeBunx)) {
    return { kind: 'bunx', cmd: homeBunx, args: ['lmfpd@latest', '--help'] };
  }

  return null;
}

function extractTailLines(raw, maxLines = 3) {
  const lines = String(raw ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  return lines.slice(-maxLines).join(' | ');
}

export function formatExecFileError(err, stdout = '', stderr = '', { maxLen = 400 } = {}) {
  const metaParts = [];
  if (err?.killed) metaParts.push('killed=true');
  if (err?.signal) metaParts.push(`signal=${err.signal}`);
  if (err?.code !== undefined && err?.code !== null && err?.code !== '') metaParts.push(`code=${err.code}`);
  const prefix = metaParts.length ? `[${metaParts.join(', ')}]` : '';

  const errTail = extractTailLines(stderr, 3);
  const outTail = extractTailLines(stdout, 2);
  let detail = '';
  if (errTail && outTail && outTail !== errTail) {
    detail = `stderr: ${errTail}; stdout: ${outTail}`;
  } else if (errTail) {
    detail = errTail;
  } else if (outTail) {
    detail = outTail;
  } else {
    detail = extractTailLines(err?.message || 'EXEC_ERROR', 2) || 'EXEC_ERROR';
  }

  const combined = prefix ? `${prefix} ${detail}` : detail;
  if (combined.length <= maxLen) return combined;
  if (prefix && maxLen > prefix.length + 10) {
    const budget = maxLen - prefix.length - 4;
    return `${prefix} …${combined.slice(-budget)}`;
  }
  return `…${combined.slice(-(maxLen - 1))}`;
}

function execFilePromise(cmd, args, opts, execFileFn = execFile) {
  return new Promise((resolve, reject) => {
    execFileFn(cmd, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const msg = formatExecFileError(err, stdout, stderr, { maxLen: 400 });
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function defaultRunLmfpdBatch({
  endpoint,
  model,
  samples,
  apiKey,
  env = process.env,
  concurrency = 3,
  sampleTimeoutMs = 45_000,
  retryDelayMs = 3_000,
  execFileFn = execFile,
  pkgDirOverride = null,
  runtimeOverride = null,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!apiKey) throw new Error('未找到 q1 API Key（ANTHROPIC_API_KEY / Q1_API_KEY / codex_model_providers.json）');
  const scrub = (text) => scrubError(text, apiKey, 'LMFPD_ERROR');
  let pkgDir = pkgDirOverride || findCachedLmfpdDir();
  if (!pkgDir) {
    const cacheDir = join(tmpdir(), 'orca-rotator-lmfpd');
    const spec = resolveNpmInstallSpec({ execPath: process.execPath, env, cacheDir });
    if (!spec) {
      throw new Error('未找到 npm 或 bunx（无法自动安装 lmfpd 测智依赖，请安装 Node.js/npm 或 Bun 后重试）');
    }
    try {
      if (spec.kind !== 'bunx') mkdirSync(cacheDir, { recursive: true });
      await execFilePromise(spec.cmd, spec.args, { env, timeout: 120_000 }, execFileFn);
    } catch (err) {
      throw new Error(`初始化 lmfpd 缓存失败：${scrub(err?.message)}`);
    }
    pkgDir = findCachedLmfpdDir();
    if (!pkgDir) {
      throw new Error('初始化 lmfpd 缓存失败：安装完成后未找到 lmfpd 包目录');
    }
  }
  const childEnv = {
    ...env,
    API_KEY: apiKey,
    LMFPD_ENDPOINT: endpoint,
    LMFPD_MODEL: model,
    LMFPD_SAMPLES: String(samples),
    LMFPD_EFFORT: 'medium',
    LMFPD_CONCURRENCY: String(Math.max(1, Math.min(10, Math.round(Number(concurrency) || 3)))),
    LMFPD_SAMPLE_TIMEOUT_MS: String(Math.max(1_000, Math.min(180_000, Math.round(Number(sampleTimeoutMs) || 45_000)))),
    LMFPD_PACKAGE_DIR: pkgDir,
  };
  const runtime = runtimeOverride || resolveJsRuntime({ execPath: process.execPath, env });
  if (!runtime) {
    throw new Error('lmfpd 批测执行失败：未找到 Node.js 或 Bun 运行时（请安装 Node.js ≥22 或 Bun 后重试）');
  }
  let out;
  let lastRunErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      out = await execFilePromise(runtime.cmd, [RUNNER_PATH], { env: childEnv, timeout: 240_000 }, execFileFn);
      lastRunErr = null;
      break;
    } catch (err) {
      lastRunErr = err;
      if (attempt === 0 && retryDelayMs > 0) {
        await sleepFn(retryDelayMs);
      }
    }
  }
  if (lastRunErr) {
    throw new Error(`lmfpd 批测执行失败：${scrub(lastRunErr?.message)}`);
  }
  const lastLine = out.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
  let parsed;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new Error('lmfpd 批测返回无效 JSON');
  }
  if (!parsed?.ok) {
    throw new Error(scrub(parsed?.error || 'lmfpd 批测失败'));
  }
  return Array.isArray(parsed.results) ? parsed.results : [];
}

function normalizePersistedStatus(saved) {
  const rawStatus = saved?.status;
  if (rawStatus === 'blocked') return 'blocked';
  if (rawStatus === 'near_miss') return 'near_miss';
  if (rawStatus === 'ok') return 'ok';
  if (rawStatus === 'healthy') {
    const outcome = saved?.lastSummary?.outcome;
    if (outcome === 'near_miss') return 'near_miss';
    if (outcome === 'pass' || outcome === 'recover') return 'ok';
    if (Number.isFinite(saved?.lastSummary?.totalValid) && saved.lastSummary.totalValid > 0) return 'ok';
    return 'unknown';
  }
  return 'unknown';
}

function normalizePendingPoolAction(value) {
  return value === 'remove' || value === 'add' ? value : null;
}

function sanitizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawMsg = typeof entry.message === 'string' ? entry.message.replace(/[\r\n]+/g, ' ').trim() : '';
  return {
    at: Number.isFinite(entry.at) ? entry.at : null,
    kind: typeof entry.kind === 'string' ? entry.kind : 'info',
    status: typeof entry.status === 'string' ? entry.status : 'unknown',
    outcome: typeof entry.outcome === 'string' ? entry.outcome : null,
    inPool: typeof entry.inPool === 'boolean' ? entry.inPool : null,
    hitRate: Number.isFinite(entry.hitRate) ? entry.hitRate : null,
    totalPass: Number.isFinite(entry.totalPass) ? entry.totalPass : null,
    totalValid: Number.isFinite(entry.totalValid) ? entry.totalValid : null,
    totalDegraded: Number.isFinite(entry.totalDegraded) ? entry.totalDegraded : null,
    message: rawMsg.slice(0, 240),
  };
}

function isStrictRecoveryRoundPass(round, expectedSamples) {
  return Boolean(
    round &&
    round.total === expectedSamples &&
    round.validCount === expectedSamples &&
    round.errorCount === 0 &&
    round.degradedCount === 0,
  );
}

export function createQ1Monitor({
  storage,
  cockpitCli = null,
  loadLocalAccess = null,
  localAccessPath = undefined,
  runBatch = defaultRunLmfpdBatch,
  resolveApiKey = null,
  env = process.env,
  providersPath = undefined,
  now = Date.now,
  random = Math.random,
  scheduleOnce = setTimeout,
  cancelOnce = clearTimeout,
  onChanged = () => {},
  onPoolChanged = () => {},
  onLog = () => {},
  notify = () => {},
  errorRetryMinMinutes = 10,
  errorRetryMaxMinutes = 15,
  minStandbyDwellMs = undefined,
} = {}) {
  const initialConfig = minStandbyDwellMs !== undefined
    ? { ...DEFAULT_Q1_CONFIG, minStandbyDwellMs: clampInt(minStandbyDwellMs, 0, 60 * MINUTE, DEFAULT_STANDBY_DWELL_MS) }
    : { ...DEFAULT_Q1_CONFIG };
  let config = { ...initialConfig };
  let upstreamSource = 'auto'; // 'manual' | 'auto'
  let status = 'unknown'; // 'ok' | 'near_miss' | 'blocked' | 'unknown'
  let manualPoolPin = null; // 'in' | 'out' | null
  let standbyEnteredAt = null;
  let lastOAuthPoolSignal = null;
  let lastCockpitManaged = false;
  let lastCadenceTier = null;
  let unknownCheckTriggeredAt = 0;
  let boundAccountId = null;
  let hasPersistedBoundAccount = false;
  let hasListedAccounts = false;
  let listAccountsFailed = false;
  let pendingPoolAction = null; // 'remove' | 'add' | null
  let pendingActionNextRetryAt = null;
  let pendingActionFingerprint = null;
  let inPool = null; // true | false | null
  let poolPaused = null; // true | false | null
  let lastPoolRefreshedAt = 0;
  let accountId = null;
  let accountSource = null;
  let accountError = null;
  let knownCodexAccounts = [];
  let availableApiKeyAccounts = [];
  let lastPoolActionError = null;
  let blockedAt = null;
  let nextCheckAt = null;
  let lastCheckedAt = null;
  let lastHealthyCheckedAt = null;
  let lastHealthyFingerprint = null;
  let lastSummary = null;
  let history = [];
  let lastError = null;
  let inFlight = false;
  let disposed = false;
  let timerId = null;
  let loaded = false;
  let stateEpoch = 0;
  let mutationChain = Promise.resolve();

  function withMutationLock(fn) {
    const run = mutationChain.then(fn, fn);
    mutationChain = run.then(() => undefined, () => undefined);
    return run;
  }

  const resolvedProvidersPath = () => (providersPath === undefined ? defaultCockpitProvidersPath({ env }) : providersPath);
  const readLocalAccessSafe = () => {
    try {
      if (typeof loadLocalAccess === 'function') return loadLocalAccess();
      const target = localAccessPath === undefined ? defaultCockpitLocalAccessPath({ env }) : localAccessPath;
      return readCockpitLocalAccess(target);
    } catch {
      return null;
    }
  };

  function resolveProviderInfoLive() {
    return readQ1ProviderInfo(resolvedProvidersPath());
  }

  function resolveUpstreamAndKeyAtomic() {
    const envKey = (typeof env?.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim())
      || (typeof env?.Q1_API_KEY === 'string' && env.Q1_API_KEY.trim())
      || null;
    const manualRaw = upstreamSource === 'manual' && typeof config.upstreamBaseUrl === 'string'
      ? config.upstreamBaseUrl.trim()
      : '';

    if (manualRaw) {
      const checked = validateUpstreamBaseUrl(manualRaw);
      if (!checked.ok) {
        return {
          ok: false,
          upstreamMode: 'manual',
          code: checked.code,
          reason: checked.reason,
          endpoint: null,
          apiKey: null,
          fingerprint: `manual:invalid:${checked.code}`,
        };
      }
      const injectedKey = typeof resolveApiKey === 'function' ? resolveApiKey() : null;
      let apiKey = injectedKey || envKey || null;
      if (!apiKey) {
        const snap = readQ1ProviderSnapshot(resolvedProvidersPath());
        // Fail-Closed: refuse sending a Cockpit-sourced key to a manual override with a different origin.
        if (snap.found && snap.baseUrlValidation.ok && snap.baseUrl) {
          let cockpitOrigin = null;
          try { cockpitOrigin = new URL(snap.baseUrl).origin; } catch { cockpitOrigin = null; }
          if (cockpitOrigin && cockpitOrigin !== checked.origin) {
            return {
              ok: false,
              upstreamMode: 'manual',
              code: 'upstream_key_origin_mismatch',
              reason: '手填上游地址与 Cockpit q1 供应商 origin 不一致，已拒绝发送密钥；请清空手填覆盖或同步 Cockpit',
              endpoint: null,
              apiKey: null,
              fingerprint: 'manual:origin_mismatch',
            };
          }
        }
        apiKey = snap.apiKey;
      }
      return {
        ok: true,
        upstreamMode: 'manual',
        code: null,
        reason: null,
        endpoint: checked.normalizedUrl,
        apiKey: apiKey || null,
        fingerprint: hashFingerprint(`manual\0${checked.normalizedUrl}\0${apiKey || ''}`),
      };
    }

    // Auto mode: read Cockpit q1 record ONCE so (baseUrl, apiKey, fingerprint) are atomically paired.
    const snap = readQ1ProviderSnapshot(resolvedProvidersPath());
    if (!snap.found) {
      return {
        ok: false,
        upstreamMode: 'auto',
        code: 'missing_upstream_url',
        reason: '未在 Cockpit 中找到 q1 上游配置，请先在面板填写或检查 Cockpit 配置',
        endpoint: null,
        apiKey: null,
        fingerprint: `auto:${snap.fingerprint}`,
      };
    }
    if (!snap.baseUrlValidation.ok) {
      const reason = snap.legacyProxyUrlDetected
        ? 'Cockpit q1 Base URL 仍指向本地回环地址，请改回真实上游地址'
        : snap.baseUrlValidation.reason;
      return {
        ok: false,
        upstreamMode: 'auto',
        code: snap.baseUrlValidation.code,
        reason,
        endpoint: null,
        apiKey: null,
        fingerprint: `auto:${snap.fingerprint}`,
      };
    }
    const apiKey = typeof resolveApiKey === 'function'
      ? resolveApiKey()
      : (envKey || snap.apiKey);
    return {
      ok: true,
      upstreamMode: 'auto',
      code: null,
      reason: null,
      endpoint: snap.baseUrl,
      apiKey: apiKey || null,
      fingerprint: hashFingerprint(`auto\0${snap.fingerprint}\0${apiKey || ''}`),
    };
  }

  function appendHistory(entry) {
    const clean = sanitizeHistoryEntry({ at: now(), ...entry });
    if (!clean) return;
    history = [clean, ...history].slice(0, HISTORY_LIMIT);
  }

  async function persist() {
    if (!storage?.set) return;
    try {
      await storage.set(STORAGE_KEY, {
        config,
        upstreamSource,
        boundAccountId,
        status,
        pendingPoolAction,
        pendingActionNextRetryAt,
        pendingActionFingerprint,
        manualPoolPin,
        standbyEnteredAt,
        blockedAt,
        nextCheckAt,
        lastCheckedAt,
        lastHealthyCheckedAt,
        lastHealthyFingerprint,
        lastSummary,
        history,
        lastError,
        lastPoolActionError,
      });
    } catch { /* Non-fatal; never stores API keys. */ }
  }

  function randomRangeMs(minMinutes, maxMinutes) {
    const min = minMinutes * MINUTE;
    const max = Math.max(min, maxMinutes * MINUTE);
    return Math.round(min + random() * (max - min));
  }

  function isHealthyCheckFresh(maxAgeMs, at = now()) {
    if (!Number.isFinite(lastHealthyCheckedAt) || lastHealthyCheckedAt <= 0) return false;
    if (!lastHealthyFingerprint) return false;
    const live = resolveUpstreamAndKeyAtomic();
    if (!live.ok || live.fingerprint !== lastHealthyFingerprint) return false;
    const age = at - lastHealthyCheckedAt;
    return age >= 0 && age <= maxAgeMs;
  }

  function getBlockedCooldownFloor(at = now()) {
    const anchor = lastCheckedAt ?? blockedAt ?? null;
    if (anchor === null) return null;
    return anchor + config.blockedRetryMinMinutes * MINUTE;
  }

  function canAddToPoolLocked(liveProviderInfo = null) {
    const info = liveProviderInfo ?? resolveProviderInfoLive();
    if (info?.legacyProxyUrlDetected) {
      return { ok: false, code: 'LEGACY_PROXY_URL', reason: 'Cockpit q1 仍指向本地回环地址，已拒绝入池。' };
    }
    if (status !== 'ok' && status !== 'near_miss') {
      return { ok: false, code: 'Q1_NOT_VERIFIED_HEALTHY', reason: '需先点「立即测智」通过后再入池。' };
    }
    const live = resolveUpstreamAndKeyAtomic();
    if (!live.ok || !lastHealthyFingerprint || live.fingerprint !== lastHealthyFingerprint) {
      return { ok: false, code: 'STALE_HEALTH_FINGERPRINT', reason: '上游配置或密钥已变更，需重新测智通过后再入池。', live };
    }
    return { ok: true, code: null, reason: null, live };
  }

  function clearStaleHealthAndPendingIfLegacyLocked() {
    if (!resolveProviderInfoLive().legacyProxyUrlDetected) return false;
    let changed = false;
    if (lastHealthyCheckedAt !== null || lastHealthyFingerprint !== null) {
      lastHealthyCheckedAt = null;
      lastHealthyFingerprint = null;
      changed = true;
    }
    if (pendingPoolAction === 'add') {
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      changed = true;
    }
    return changed;
  }

  function currentCadence() {
    return resolveAdaptiveCadence({
      config,
      inPool,
      poolMode: config.poolMode,
      lastOAuthSignal: isValidOAuthSignal(lastOAuthPoolSignal, now()) ? lastOAuthPoolSignal : null,
    });
  }

  function scheduleNextCheckFrom(baseAt, curStatus = status) {
    const cadence = currentCadence();
    lastCadenceTier = cadence.tier;
    const range = getNextCheckRange(config, cadence, curStatus);
    nextCheckAt = baseAt + randomRangeMs(range.minMinutes, range.maxMinutes);
    return cadence;
  }

  function reconcileCadenceTransitionLocked(prevTier, { allowPrecheck = true } = {}) {
    const nextCadence = currentCadence();
    const nextTier = nextCadence.tier;
    if (prevTier === nextTier) return { changed: false, triggeredPrecheck: false, cadence: nextCadence };
    lastCadenceTier = nextTier;
    const at = now();
    const prevRank = CADENCE_TIER_RANK[prevTier] ?? 2;
    const nextRank = CADENCE_TIER_RANK[nextTier] ?? 2;
    const isTightening = nextRank < prevRank || (prevTier === 'default' && nextTier === 'warn');
    const isSlowing = nextRank > prevRank;
    const prevNext = nextCheckAt;

    if (status === 'blocked') {
      const minCooldownFloor = getBlockedCooldownFloor(at);
      const baseAt = lastCheckedAt ?? blockedAt ?? at;
      const blockedRange = getBlockedRetryRange(config, nextCadence);
      if (isSlowing && (nextTier === 'sleep' || blockedRange.minMinutes > config.blockedRetryMinMinutes)) {
        nextCheckAt = Math.max(nextCheckAt ?? 0, baseAt + randomRangeMs(blockedRange.minMinutes, blockedRange.maxMinutes));
      } else if (isTightening) {
        const maxBound = baseAt + blockedRange.maxMinutes * MINUTE;
        if (nextCheckAt !== null && nextCheckAt > maxBound) {
          const target = minCooldownFloor !== null
            ? Math.max(minCooldownFloor, baseAt + randomRangeMs(blockedRange.minMinutes, blockedRange.maxMinutes))
            : baseAt + randomRangeMs(blockedRange.minMinutes, blockedRange.maxMinutes);
          nextCheckAt = Math.min(nextCheckAt, target);
        }
        if (minCooldownFloor !== null && nextCheckAt !== null && nextCheckAt < minCooldownFloor) {
          nextCheckAt = minCooldownFloor;
        }
      }
      return { changed: nextCheckAt !== prevNext, triggeredPrecheck: false, cadence: nextCadence };
    }

    if (isTightening) {
      const staleMs = config.cadencePrecheckStaleMinutes * MINUTE;
      if ((nextTier === 'warn' || nextTier === 'in_pool') && !isHealthyCheckFresh(staleMs, at)) {
        nextCheckAt = at;
        if (
          allowPrecheck &&
          config.enabled !== false &&
          !inFlight &&
          (unknownCheckTriggeredAt === 0 || (at - unknownCheckTriggeredAt) >= UNKNOWN_PROBE_THROTTLE_MS)
        ) {
          unknownCheckTriggeredAt = at;
          return { changed: nextCheckAt !== prevNext, triggeredPrecheck: true, cadence: nextCadence };
        }
        return { changed: nextCheckAt !== prevNext, triggeredPrecheck: false, cadence: nextCadence };
      }
      const maxBound = (lastCheckedAt ?? at) + nextCadence.maxMinutes * MINUTE;
      if (nextCheckAt !== null && nextCheckAt > maxBound) {
        const candidate = Math.max(at + MINUTE, (lastCheckedAt ?? at) + randomRangeMs(nextCadence.minMinutes, nextCadence.maxMinutes));
        nextCheckAt = Math.min(nextCheckAt, candidate);
      }
      return { changed: nextCheckAt !== prevNext, triggeredPrecheck: false, cadence: nextCadence };
    }

    if (isSlowing && status !== 'unknown' && inPool !== true && lastCheckedAt !== null && nextCheckAt !== null) {
      nextCheckAt = Math.max(nextCheckAt, lastCheckedAt + randomRangeMs(nextCadence.minMinutes, nextCadence.maxMinutes));
    }
    return { changed: nextCheckAt !== prevNext, triggeredPrecheck: false, cadence: nextCadence };
  }

  function emitLog(kind, message, meta = {}) {
    const safeMsg = String(message ?? '').replace(/[\r\n]+/g, ' ').trim();
    onLog({
      source: 'q1',
      kind,
      accountId: formatShortQ1AccountId(boundAccountId || accountId) || 'q1',
      message: safeMsg,
      at: now(),
      ...meta,
    });
  }

  function applyAccountDiscovery(codexAccounts, membersMap = null) {
    const localAccess = readLocalAccessSafe();
    const discovered = discoverQ1Account(codexAccounts, localAccess, config.accountId, { accountsListed: hasListedAccounts });
    accountId = discovered.accountId;
    accountSource = discovered.source;
    accountError = discovered.error;
    availableApiKeyAccounts = discovered.apiKeyAccounts.map((acc) => {
      const shortId = formatShortQ1AccountId(acc.id);
      const isBackup = discovered.backupIds.has(acc.id);
      const member = membersMap ? membersMap.get(acc.id) ?? null : undefined;
      return {
        id: acc.id,
        shortId,
        label: isBackup ? `${shortId} (保底)` : shortId,
        plan: 'API_KEY',
        inPool: membersMap ? Boolean(member) : null,
        paused: membersMap ? (member ? Boolean(member.paused) : null) : null,
        isBackup,
      };
    });
    return discovered;
  }

  function applyMembersToBoundAccount(targetId, membersRes) {
    if (!membersRes?.ok) {
      inPool = null;
      poolPaused = null;
      return;
    }
    if (!targetId) {
      inPool = null;
      poolPaused = null;
      return;
    }
    const member = membersRes.map.get(targetId) ?? null;
    inPool = Boolean(member);
    poolPaused = member ? Boolean(member.paused) : null;
  }

  function resetStateForAccountSwitch(nextId) {
    const prevId = boundAccountId;
    boundAccountId = nextId || null;
    hasPersistedBoundAccount = true;
    status = 'unknown';
    pendingPoolAction = null;
    pendingActionNextRetryAt = null;
    pendingActionFingerprint = null;
    manualPoolPin = null;
    standbyEnteredAt = null;
    blockedAt = null;
    nextCheckAt = null;
    lastCheckedAt = null;
    lastHealthyCheckedAt = null;
    lastHealthyFingerprint = null;
    lastSummary = null;
    lastPoolActionError = null;
    lastError = null;
    inPool = null;
    poolPaused = null;
    lastCadenceTier = null;
    stateEpoch += 1;
    if (prevId && nextId && prevId !== nextId) {
      emitLog('info', `q1 目标账号切换（${formatShortQ1AccountId(prevId)} → ${formatShortQ1AccountId(nextId)}），已清空旧账号状态`);
    } else if (prevId && !nextId) {
      emitLog('info', `q1 目标账号已解除绑定（原 ${formatShortQ1AccountId(prevId)}），已清空旧账号状态`);
    }
  }

  async function queryMembersSafe() {
    if (!cockpitCli?.listApiServiceMembers) {
      return { ok: false, reason: 'CLI_UNAVAILABLE: Cockpit CLI 未就绪', members: null, map: null };
    }
    try {
      const members = await cockpitCli.listApiServiceMembers();
      if (!Array.isArray(members)) {
        return { ok: false, reason: 'CLI_INVALID_MEMBERS: api-service members 返回非数组结构', members: null, map: null };
      }
      const map = new Map();
      for (const m of members) {
        if (!m || typeof m.accountId !== 'string' || !m.accountId.trim()) continue;
        const id = m.accountId.trim();
        map.set(id, {
          accountId: id,
          mode: typeof m.mode === 'string' && m.mode.trim() ? m.mode.trim() : 'codex',
          paused: Boolean(m.paused),
          sourceAccountId: typeof m.sourceAccountId === 'string' ? m.sourceAccountId : null,
        });
      }
      return { ok: true, reason: null, members: [...map.values()], map };
    } catch (err) {
      return { ok: false, reason: scrubError(err, null, 'CLI_MEMBERS_ERROR'), members: null, map: null };
    }
  }

  async function performPoolMutationLocked(action, targetAccountId, reason) {
    if (!cockpitCli) {
      lastPoolActionError = 'CLI_UNAVAILABLE: Cockpit CLI 未就绪，无法变更号池成员';
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }
    const listFn = cockpitCli.listApiServiceMembers;
    const mutateFn = action === 'add' ? cockpitCli.addApiServiceMembers : cockpitCli.removeApiServiceMembers;
    if (typeof mutateFn !== 'function' || typeof listFn !== 'function') {
      lastPoolActionError = 'CLI_UNAVAILABLE: Cockpit CLI 缺少号池成员管理接口';
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }

    if (listAccountsFailed) {
      lastPoolActionError = 'CLI_LIST_ERROR: 账号列表读取失败，已暂停号池写入直至恢复确认';
      inPool = null;
      poolPaused = null;
      emitLog('warn', `q1 ${action === 'add' ? '移回' : '移出'}号池已暂停：${lastPoolActionError}`);
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool: null, poolPaused: null };
    }

    const capturedId = typeof targetAccountId === 'string' ? targetAccountId.trim() : '';
    if (!capturedId) {
      lastPoolActionError = accountError || '未绑定合法的 q1 API_KEY 账号，已拒绝操作';
      emitLog('warn', `q1 ${action === 'add' ? '移回' : '移出'}号池已拦截：${lastPoolActionError}`);
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }

    // Critical safety guard: NEVER add/remove non-API_KEY (OAuth) accounts.
    if (!isAllowedQ1AccountId(capturedId, knownCodexAccounts)) {
      lastPoolActionError = 'SAFETY_GUARD: 目标账号不是 API_KEY 类型，严禁移出/移入普通 OAuth 账号';
      emitLog('warn', lastPoolActionError);
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }

    // Unified single gate for EVERY add entry (legacy loopback, unverified health, changed upstream/key).
    if (action === 'add') {
      const addGate = canAddToPoolLocked();
      if (!addGate.ok) {
        lastPoolActionError = `${addGate.code}: ${addGate.reason}`;
        emitLog('warn', `q1 入池已拦截：${lastPoolActionError}`);
        onChanged();
        return { ok: false, code: addGate.code, error: lastPoolActionError, inPool, poolPaused };
      }
    }

    const expectedInPool = action === 'add';
    try {
      await mutateFn([capturedId]);
    } catch (err) {
      lastPoolActionError = scrubError(err, null, action === 'add' ? 'CLI_POOL_ADD_ERROR' : 'CLI_POOL_REMOVE_ERROR');
      // Re-query real membership so we never lie or retain stale true!
      const recheck = await queryMembersSafe();
      lastPoolRefreshedAt = now();
      applyMembersToBoundAccount(capturedId, recheck);
      applyAccountDiscovery(knownCodexAccounts, recheck.ok ? recheck.map : null);
      emitLog('warn', `q1 ${action === 'add' ? '移回' : '移出'}号池失败（${reason}）：${lastPoolActionError}`);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }

    // Immediately verify real pool membership using the EXACT same capturedId.
    const verified = await queryMembersSafe();
    lastPoolRefreshedAt = now();
    applyMembersToBoundAccount(capturedId, verified);
    applyAccountDiscovery(knownCodexAccounts, verified.ok ? verified.map : null);
    if (!verified.ok) {
      lastPoolActionError = `已执行${action === 'add' ? '移回' : '移出'}命令，但复查号池失败：${verified.reason}`;
      emitLog('warn', lastPoolActionError);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }
    if (inPool !== expectedInPool) {
      lastPoolActionError = expectedInPool
        ? '已调用移入命令，但复查号池成员仍未包含 q1 账号'
        : '已调用移出命令，但复查号池成员仍包含 q1 账号';
      emitLog('warn', lastPoolActionError);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool, poolPaused };
    }

    lastPoolActionError = null;
    onPoolChanged();
    return { ok: true, error: null, inPool, poolPaused };
  }

  async function processPendingPoolActionLocked({ isBootLegacyReconcile = false } = {}) {
    if (disposed || config.enabled === false || !boundAccountId) return;
    clearStaleHealthAndPendingIfLegacyLocked();
    if (!pendingPoolAction && isBootLegacyReconcile && status === 'blocked' && inPool === true) {
      pendingPoolAction = 'remove';
      pendingActionNextRetryAt = null;
    }
    if (!pendingPoolAction) return;

    const action = pendingPoolAction;
    const at = now();
    if (action === 'remove' && inPool === false) {
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      if (lastPoolActionError) lastPoolActionError = null;
      await persist();
      return;
    }
    if (action === 'add' && inPool === true) {
      // Clear pending without rewriting unknown/blocked status to ok!
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      if (config.poolMode === 'on_demand' && !standbyEnteredAt) standbyEnteredAt = at;
      if (lastPoolActionError) lastPoolActionError = null;
      await persist();
      return;
    }

    const legacyNow = Boolean(resolveProviderInfoLive().legacyProxyUrlDetected);
    const hasFreshWater = lastCockpitManaged === true && isValidOAuthSignal(lastOAuthPoolSignal, at);

    if (action === 'add') {
      const hasValidTarget = Boolean(boundAccountId && !accountError && !listAccountsFailed);
      const addGate = canAddToPoolLocked();
      const fpMatches = Boolean(pendingActionFingerprint && addGate.ok && addGate.live.fingerprint === pendingActionFingerprint);
      const modeAllowsAdd = config.poolMode === 'always_in_pool'
        ? manualPoolPin !== 'out'
        : (manualPoolPin === 'in' || (hasFreshWater && isStandbyNeeded(lastOAuthPoolSignal, config)));
      if (!addGate.ok || !hasValidTarget || legacyNow || !fpMatches || !modeAllowsAdd) {
        pendingPoolAction = null;
        pendingActionNextRetryAt = null;
        pendingActionFingerprint = null;
        if (!fpMatches && (status === 'ok' || status === 'near_miss') && !legacyNow) {
          emitLog('info', 'q1 待办移回号池动作已因上游配置或密钥变更作废');
        }
        await persist();
        return;
      }
    } else if (action === 'remove' && status !== 'blocked') {
      // STOP-PATCH #1: positive allowlist for non-blocked exit-to-standby retry.
      const canReplayExit = (
        config.poolMode === 'on_demand' &&
        manualPoolPin !== 'in' &&
        hasFreshWater &&
        isOAuthRecoveredEnough(lastOAuthPoolSignal, config)
      );
      if (!canReplayExit) {
        pendingPoolAction = null;
        pendingActionNextRetryAt = null;
        pendingActionFingerprint = null;
        await persist();
        return;
      }
    }

    if (pendingActionNextRetryAt !== null && at < pendingActionNextRetryAt) return;

    const targetId = boundAccountId;
    const res = await performPoolMutationLocked(action, targetId, action === 'remove' ? '待办移出重试' : '待办移回重试');
    if (res.ok) {
      stateEpoch += 1; // Invalidate any in-flight check started before retry mutated the pool.
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      if (action === 'add') {
        if (config.poolMode === 'on_demand') standbyEnteredAt = now();
        scheduleNextCheckFrom(now(), status);
        const msg = config.poolMode === 'on_demand'
          ? `q1 已自动拉入号池兜底（${formatShortQ1AccountId(targetId)}）`
          : `q1 已恢复并移回号池（${formatShortQ1AccountId(targetId)}）`;
        emitLog('recover', msg);
        appendHistory({ kind: 'recover', status, outcome: 'pending_add_succeeded', inPool, message: msg });
        notify(config.poolMode === 'on_demand' ? 'q1 已拉入号池兜底' : 'q1 已移回 Cockpit 号池', msg);
      } else if (status === 'blocked') {
        standbyEnteredAt = null;
        const msg = `q1 降智已移出号池（${formatShortQ1AccountId(targetId)}）`;
        emitLog('block', msg);
        appendHistory({ kind: 'block', status, outcome: 'pending_remove_succeeded', inPool, message: msg });
        notify('q1 已移出 Cockpit 号池', msg);
      } else {
        standbyEnteredAt = null;
        scheduleNextCheckFrom(now(), status);
        const msg = `q1 已退回池外健康待命（${formatShortQ1AccountId(targetId)}）`;
        emitLog('pool', msg);
        appendHistory({ kind: 'pool', status, outcome: 'pending_exit_succeeded', inPool, message: msg });
      }
    } else {
      pendingActionNextRetryAt = now() + PENDING_ACTION_RETRY_MS;
      const msg = action === 'remove'
        ? (status === 'blocked'
            ? (inPool === true
                ? `q1 降智但移出失败（仍在池中，重试中）：${res.error}`
                : `q1 降智已触发移出（号池状态待核实）：${res.error}`)
            : `q1 退回池外待命失败（2m 后重试）：${res.error}`)
        : (config.poolMode === 'on_demand'
            ? `q1 入池兜底失败（2m 后重试）：${res.error}`
            : `q1 已恢复但移回号池失败（2m 后重试补回）：${res.error}`);
      appendHistory({ kind: 'warn', status, outcome: `pending_${action}_failed`, inPool, message: msg });
    }
    await persist();
  }

  async function refreshPoolStateLocked({ allowPendingRetry = false, isBootLegacyReconcile = false } = {}) {
    if (disposed) return { ok: false, inPool, poolPaused, accountId, reason: 'disposed' };
    if (!cockpitCli) {
      inPool = null;
      poolPaused = null;
      applyAccountDiscovery(knownCodexAccounts, null);
      return { ok: false, inPool: null, poolPaused: null, accountId, reason: 'unavailable' };
    }
    let listOk = true;
    if (typeof cockpitCli.listAccounts === 'function') {
      try {
        const listed = await cockpitCli.listAccounts('codex');
        if (Array.isArray(listed)) {
          knownCodexAccounts = listed;
          hasListedAccounts = true;
          listAccountsFailed = false;
        } else {
          listOk = false;
          listAccountsFailed = true;
        }
      } catch (err) {
        listOk = false;
        listAccountsFailed = true;
        const safeErr = scrubError(err, null, 'CLI_LIST_ERROR');
        lastPoolActionError = `读取账号列表失败：${safeErr}`;
        if (!boundAccountId && !config.accountId) accountError = lastPoolActionError;
      }
    }
    if (!listOk) {
      // Preserve boundAccountId / status / pendingPoolAction; set inPool=null and pause all pool writes.
      lastPoolRefreshedAt = now();
      inPool = null;
      poolPaused = null;
      if (!disposed) onChanged();
      return {
        ok: false,
        inPool: null,
        poolPaused: null,
        poolRoutable: false,
        listAccountsFailed: true,
        accountId: boundAccountId,
        accountShortId: formatShortQ1AccountId(boundAccountId),
        poolActionError: lastPoolActionError,
        availableApiKeyAccounts: [...availableApiKeyAccounts],
      };
    }
    const membersRes = await queryMembersSafe();
    lastPoolRefreshedAt = now();
    const discovered = applyAccountDiscovery(knownCodexAccounts, membersRes.ok ? membersRes.map : null);
    const nextAccountId = discovered.accountId;

    let accountSwitched = false;
    if (nextAccountId !== boundAccountId) {
      if (hasPersistedBoundAccount || boundAccountId !== null) {
        resetStateForAccountSwitch(nextAccountId);
        accountSwitched = true;
      } else {
        // Legacy persisted state without boundAccountId: adopt discovered account once without dropping blocked status.
        boundAccountId = nextAccountId;
        hasPersistedBoundAccount = true;
      }
    }

    applyMembersToBoundAccount(boundAccountId, membersRes);
    if (membersRes.ok) {
      if (lastPoolActionError && (lastPoolActionError.startsWith('读取号池成员失败：') || lastPoolActionError.startsWith('读取账号列表失败：'))) {
        lastPoolActionError = null;
      }
    } else {
      lastPoolActionError = `读取号池成员失败：${membersRes.reason}`;
    }

    const clearedLegacy = clearStaleHealthAndPendingIfLegacyLocked();
    if (accountSwitched || clearedLegacy) {
      await persist();
    }
    if (!accountSwitched && allowPendingRetry) {
      await processPendingPoolActionLocked({ isBootLegacyReconcile });
    }

    if (!disposed) onChanged();
    return {
      ok: membersRes.ok,
      inPool,
      poolPaused,
      poolRoutable: Boolean(inPool === true && poolPaused === false),
      listAccountsFailed: false,
      accountId: boundAccountId,
      accountShortId: formatShortQ1AccountId(boundAccountId),
      poolActionError: lastPoolActionError,
      availableApiKeyAccounts: [...availableApiKeyAccounts],
    };
  }

  async function refreshPoolState({ allowPendingRetry = true } = {}) {
    await ready;
    return withMutationLock(() => refreshPoolStateLocked({ allowPendingRetry }));
  }

  async function refreshPoolStateIfStale(minIntervalMs = Q1_POOL_REFRESH_THROTTLE_MS, { runPending = true } = {}) {
    await ready;
    if (disposed || !cockpitCli) return { ok: false, skipped: true };
    if ((now() - lastPoolRefreshedAt) < minIntervalMs) return { ok: true, skipped: true, inPool, poolPaused };
    return withMutationLock(async () => {
      if (disposed) return { ok: false, skipped: true };
      if ((now() - lastPoolRefreshedAt) < minIntervalMs) return { ok: true, skipped: true, inPool, poolPaused };
      return refreshPoolStateLocked({ allowPendingRetry: Boolean(runPending) });
    });
  }

  const ready = Promise.resolve()
    .then(() => storage?.get?.(STORAGE_KEY))
    .catch(() => null)
    .then(async (saved) => {
      let migrated = false;
      if (saved && typeof saved === 'object') {
        if (saved.config && (
          Object.hasOwn(saved.config, 'proxyPort') ||
          Object.hasOwn(saved.config, 'blockedModelPatterns') ||
          Object.hasOwn(saved.config, 'enterFiveHourPct') ||
          Object.hasOwn(saved.config, 'exitFiveHourPct')
        )) {
          migrated = true;
        }
        // Entry 1 (boot migration): strictly require explicit upstreamSource === 'manual' AND valid URL.
        const rawSavedUrl = saved.config?.upstreamBaseUrl;
        const explicitManual = saved.upstreamSource === 'manual' || saved.config?.upstreamSource === 'manual';
        let sanitizedSavedConfig = saved.config;
        let migrationErr = null;
        if (typeof rawSavedUrl === 'string' && rawSavedUrl.trim() !== '') {
          if (!explicitManual) {
            sanitizedSavedConfig = { ...saved.config, upstreamBaseUrl: '' };
            upstreamSource = 'auto';
            migrated = true;
          } else {
            const v = validateUpstreamBaseUrl(rawSavedUrl);
            if (!v.ok) {
              sanitizedSavedConfig = { ...saved.config, upstreamBaseUrl: '' };
              upstreamSource = 'auto';
              migrationErr = `${v.code}: 已清洗不安全的旧上游地址（${v.reason}）`;
              migrated = true;
            } else {
              upstreamSource = 'manual';
              if (v.normalizedUrl !== rawSavedUrl) {
                sanitizedSavedConfig = { ...saved.config, upstreamBaseUrl: v.normalizedUrl };
                migrated = true;
              }
            }
          }
        } else {
          upstreamSource = 'auto';
        }
        config = sanitizeQ1Config(sanitizedSavedConfig, initialConfig);
        if (saved.manualPoolPin === 'in' || saved.manualPoolPin === 'out') {
          manualPoolPin = saved.manualPoolPin;
        }
        standbyEnteredAt = Number.isFinite(saved.standbyEnteredAt) && saved.standbyEnteredAt > 0
          ? saved.standbyEnteredAt
          : null;
        if (Object.hasOwn(saved, 'boundAccountId')) {
          hasPersistedBoundAccount = true;
          boundAccountId = typeof saved.boundAccountId === 'string' && isSafeAccountIdSyntax(saved.boundAccountId)
            ? saved.boundAccountId.trim()
            : null;
        }
        status = normalizePersistedStatus(saved);
        pendingPoolAction = normalizePendingPoolAction(saved.pendingPoolAction);
        pendingActionNextRetryAt = Number.isFinite(saved.pendingActionNextRetryAt) && saved.pendingActionNextRetryAt > 0
          ? saved.pendingActionNextRetryAt
          : null;
        pendingActionFingerprint = typeof saved.pendingActionFingerprint === 'string' && saved.pendingActionFingerprint
          ? saved.pendingActionFingerprint
          : null;
        blockedAt = Number.isFinite(saved.blockedAt) && saved.blockedAt > 0 ? saved.blockedAt : null;
        nextCheckAt = Number.isFinite(saved.nextCheckAt) && saved.nextCheckAt > 0 ? saved.nextCheckAt : null;
        lastCheckedAt = Number.isFinite(saved.lastCheckedAt) && saved.lastCheckedAt > 0 ? saved.lastCheckedAt : null;
        lastHealthyCheckedAt = Number.isFinite(saved.lastHealthyCheckedAt) && saved.lastHealthyCheckedAt > 0 ? saved.lastHealthyCheckedAt : null;
        lastHealthyFingerprint = typeof saved.lastHealthyFingerprint === 'string' && saved.lastHealthyFingerprint ? saved.lastHealthyFingerprint : null;
        lastSummary = saved.lastSummary && typeof saved.lastSummary === 'object' ? saved.lastSummary : null;
        history = Array.isArray(saved.history)
          ? saved.history.map(sanitizeHistoryEntry).filter(Boolean).slice(0, HISTORY_LIMIT)
          : [];
        lastError = migrationErr || (typeof saved.lastError === 'string' ? scrubError(saved.lastError, null, 'Q1_ERROR') : null);
        lastPoolActionError = typeof saved.lastPoolActionError === 'string'
          ? scrubError(saved.lastPoolActionError, null, 'CLI_POOL_ERROR')
          : null;
      }
      // NOTE: NEVER persist auto-discovered Cockpit baseUrl into config.upstreamBaseUrl!
      if (cockpitCli && !disposed) {
        await withMutationLock(() => refreshPoolStateLocked({ allowPendingRetry: true, isBootLegacyReconcile: true }));
      }
      loaded = true;
      if (migrated) await persist();
    });

  async function runOneRound(captured, roundIndex) {
    const results = await runBatch({
      endpoint: captured.endpoint,
      model: captured.model,
      samples: captured.samplesPerRound,
      round: roundIndex,
      apiKey: captured.apiKey,
      env,
    });
    return evaluateQ1Round(results, captured.model);
  }

  function isCapturedCheckStillFresh(captured) {
    if (disposed) return false;
    if (stateEpoch !== captured.epoch) return false;
    if (boundAccountId !== captured.targetAccountId) return false;
    const live = resolveUpstreamAndKeyAtomic();
    if (!live.ok) return false;
    if (live.fingerprint !== captured.providerFingerprint) return false;
    return true;
  }

  async function executeCheck({ manual = false, trigger = manual ? 'manual' : 'scheduled', expectedEpoch = null } = {}) {
    await ready;

    // Phase 1: briefly hold lock to validate inputs, epoch, busy & schedule due, and snapshot atomically.
    const startSnap = await withMutationLock(async () => {
      if (disposed || inFlight) return { ok: false, ran: false, reason: inFlight ? 'busy' : 'disposed' };
      if (expectedEpoch !== null && expectedEpoch !== stateEpoch) {
        return { ok: true, ran: false, skipped: 'stale_epoch', reason: 'stale_epoch' };
      }
      if (trigger !== 'manual' && config.enabled === false) {
        return { ok: true, ran: false, skipped: 'auto_disabled', reason: 'auto_disabled' };
      }
      if (trigger !== 'manual' && status === 'blocked') {
        const floor = getBlockedCooldownFloor(now());
        if (floor !== null && now() < floor) {
          return { ok: true, ran: false, skipped: 'blocked_cooldown', reason: 'blocked_cooldown' };
        }
      }
      if (trigger === 'scheduled' && nextCheckAt !== null && now() < nextCheckAt) {
        return { ok: true, ran: false, skipped: 'not_due', reason: 'not_due' };
      }
      // Entry 3 (executeCheck): validate upstream URL and atomically pair (baseUrl, apiKey, fingerprint).
      const resolved = resolveUpstreamAndKeyAtomic();
      if (!resolved.ok) {
        lastError = `${resolved.code}: ${resolved.reason}`;
        onChanged();
        return { ok: false, ran: false, skipped: resolved.code, reason: resolved.code, error: lastError };
      }
      if (!resolved.apiKey) {
        lastError = 'MISSING_API_KEY: 未检测到 q1 API Key（仅从环境变量或 codex_model_providers.json 读取）';
        scheduleNextCheckFrom(now(), status);
        await persist();
        emitLog('inconclusive', `q1 测智跳过：${lastError}`);
        onChanged();
        return { ok: false, ran: false, reason: 'missing_api_key', error: lastError };
      }
      inFlight = true;
      lastError = null;
      onChanged();
      return {
        ok: true,
        captured: {
          epoch: stateEpoch,
          targetAccountId: boundAccountId,
          statusAtStart: status,
          upstreamMode: resolved.upstreamMode,
          endpoint: resolved.endpoint,
          apiKey: resolved.apiKey,
          providerFingerprint: resolved.fingerprint,
          model: config.model,
          samplesPerRound: config.samplesPerRound,
          normalRounds: config.normalRounds,
        },
      };
    });

    if (!startSnap.ok || !startSnap.captured) return startSnap;
    const { captured } = startSnap;

    try {
      // Phase 2: run async lmfpd batches OUTSIDE mutation lock so manualBlock/manualUnblock/setConfig remain responsive.
      if (captured.statusAtStart === 'blocked') {
        // Recovery strictly requires at least RECOVERY_MIN_ROUNDS (2) full-sample clean rounds (0 errors, 0 degraded).
        const requiredRounds = Math.max(2, RECOVERY_MIN_ROUNDS);
        const rounds = [];
        let allRoundsStrictPass = true;
        let sawDegraded = false;
        for (let i = 1; i <= requiredRounds; i += 1) {
          if (disposed || stateEpoch !== captured.epoch) break;
          const r = await runOneRound(captured, i);
          rounds.push(r);
          if (r.degradedCount > 0) sawDegraded = true;
          if (!isStrictRecoveryRoundPass(r, captured.samplesPerRound)) {
            allRoundsStrictPass = false;
            break; // Early stop on first incomplete/errored/degraded round.
          }
        }

        // Phase 3: commit strictly inside lock after validating epoch + boundAccountId + provider fingerprint.
        return await withMutationLock(async () => {
          if (!isCapturedCheckStillFresh(captured)) {
            emitLog('info', 'q1 恢复复测结果已过期（期间状态/账号/上游配置变更），已丢弃不落盘');
            return { ran: false, discarded: true, reason: 'stale_check_discarded' };
          }
          const endAt = now();
          lastCheckedAt = endAt;
          const totalValid = rounds.reduce((s, r) => s + r.validCount, 0);
          const totalPass = rounds.reduce((s, r) => s + r.passCount, 0);
          const totalDegraded = rounds.reduce((s, r) => s + r.degradedCount, 0);
          const totalErrors = rounds.reduce((s, r) => s + r.errorCount, 0);
          const degradedModels = Array.from(new Set(rounds.flatMap((r) => r.degradedModels)));
          const hitRate = totalValid > 0 ? Math.round((totalPass / totalValid) * 1000) / 1000 : null;

          if (allRoundsStrictPass && rounds.length === requiredRounds) {
            lastHealthyCheckedAt = endAt;
            lastHealthyFingerprint = captured.providerFingerprint;
            lastSummary = {
              outcome: 'recover',
              rounds: rounds.length,
              totalValid,
              totalPass,
              totalDegraded: 0,
              totalErrors: 0,
              hitRate: 1,
              degradedModels: [],
              at: endAt,
            };
            if (config.enabled === false) {
              status = 'ok';
              blockedAt = null;
              pendingPoolAction = null;
              pendingActionNextRetryAt = null;
              pendingActionFingerprint = null;
              scheduleNextCheckFrom(endAt, 'ok');
              const msg = `q1 恢复复测连续 ${rounds.length} 轮满样全真（${totalPass}/${totalValid}），自动移入移出已关闭`;
              emitLog('pass', msg);
              appendHistory({ kind: 'pass', status, outcome: 'recover', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
              await persist();
              return { ran: true, outcome: 'recover', status, inPool, poolPaused, poolActionError: lastPoolActionError };
            }

            if (config.poolMode === 'on_demand') {
              status = 'ok';
              blockedAt = null;
              const needFallbackNow = manualPoolPin !== 'out' &&
                lastCockpitManaged === true &&
                isValidOAuthSignal(lastOAuthPoolSignal, endAt) &&
                isStandbyNeeded(lastOAuthPoolSignal, config);
              if (!needFallbackNow) {
                pendingPoolAction = null;
                pendingActionNextRetryAt = null;
                pendingActionFingerprint = null;
                if (inPool === false) standbyEnteredAt = null;
                scheduleNextCheckFrom(endAt, 'ok');
                const msg = `q1 复测连续 ${rounds.length} 轮满样全真（${totalPass}/${totalValid}），当前 OAuth 充足，已进入健康待命（池外）`;
                emitLog('recover', msg);
                appendHistory({ kind: 'recover', status, outcome: 'recover_standby', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
                await persist();
                return { ran: true, outcome: 'recover', status, inPool, poolPaused, pendingPoolAction: null, poolActionError: lastPoolActionError };
              }
              pendingPoolAction = 'add';
              pendingActionFingerprint = captured.providerFingerprint;
              const poolRes = await performPoolMutationLocked('add', captured.targetAccountId, '恢复全真且 OAuth 见底，自动拉入号池兜底');
              if (poolRes.ok) {
                standbyEnteredAt = endAt;
                pendingPoolAction = null;
                pendingActionNextRetryAt = null;
                pendingActionFingerprint = null;
                scheduleNextCheckFrom(endAt, 'ok');
                const msg = `q1 复测连续 ${rounds.length} 轮满样全真且 OAuth 见底，已自动拉入号池兜底`;
                emitLog('recover', msg);
                notify('q1 已拉入号池兜底', msg);
                appendHistory({ kind: 'recover', status, outcome: 'recover', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
              } else {
                pendingActionNextRetryAt = endAt + PENDING_ACTION_RETRY_MS;
                scheduleNextCheckFrom(endAt, 'ok');
                const msg = `q1 复测恢复全真且 OAuth 见底，但入池兜底失败（2m 后重试）：${poolRes.error}`;
                emitLog('warn', msg);
                notify('q1 恢复但入池兜底失败', msg);
                appendHistory({ kind: 'warn', status, outcome: 'recover_add_failed', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
              }
              await persist();
              return { ran: true, outcome: 'recover', status, inPool, poolPaused, pendingPoolAction, poolActionError: lastPoolActionError };
            }

            // always_in_pool: recovery verified 2x clean -> status='ok', add to pool (keep pending 'add' with fingerprint if CLI temporarily fails so retry works without allowing blocked/unknown add replay).
            status = 'ok';
            blockedAt = null;
            pendingPoolAction = 'add';
            pendingActionFingerprint = captured.providerFingerprint;
            const poolRes = await performPoolMutationLocked('add', captured.targetAccountId, '复测连续全真自动移回号池');
            if (poolRes.ok) {
              pendingPoolAction = null;
              pendingActionNextRetryAt = null;
              pendingActionFingerprint = null;
              scheduleNextCheckFrom(endAt, 'ok');
              const msg = `q1 复测连续 ${rounds.length} 轮满样全真（${totalPass}/${totalValid}），已移回 Cockpit 号池`;
              emitLog('recover', msg);
              notify('q1 已移回 Cockpit 号池', msg);
              appendHistory({ kind: 'recover', status, outcome: 'recover', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
            } else {
              pendingActionNextRetryAt = endAt + PENDING_ACTION_RETRY_MS;
              scheduleNextCheckFrom(endAt, 'blocked');
              const msg = `q1 复测恢复全真，但移回号池失败（2m 后重试补回）：${poolRes.error}`;
              emitLog('warn', msg);
              notify('q1 已恢复但移回号池失败', msg);
              appendHistory({ kind: 'warn', status, outcome: 'recover_add_failed', inPool, hitRate: 1, totalPass, totalValid, totalDegraded: 0, message: msg });
            }
            await persist();
            return { ran: true, outcome: 'recover', status, inPool, poolPaused, pendingPoolAction, poolActionError: lastPoolActionError };
          }

          // Strict recovery NOT passed (degraded, error, timeout, or insufficient samples).
          const outcome = sawDegraded ? 'still_blocked' : 'blocked_inconclusive';
          if (sawDegraded) {
            lastHealthyCheckedAt = null;
            lastHealthyFingerprint = null;
            if (pendingPoolAction === 'add') {
              // Immediately revoke stale pending 'add' upon fresh degradation verdict.
              pendingPoolAction = (config.enabled !== false && inPool === true) ? 'remove' : null;
              pendingActionNextRetryAt = null;
              pendingActionFingerprint = null;
            }
          }
          scheduleNextCheckFrom(endAt, 'blocked');
          lastSummary = {
            outcome,
            rounds: rounds.length,
            totalValid,
            totalPass,
            totalDegraded,
            totalErrors,
            hitRate,
            degradedModels,
            at: endAt,
          };
          const msg = sawDegraded
            ? `q1 恢复复测检出降智（${totalDegraded}/${totalValid}，错误 ${totalErrors}），继续保持移出 2~3h`
            : `q1 恢复复测未满足 ${requiredRounds} 轮满样零错零降智（有效 ${totalValid}，错误 ${totalErrors}），继续保持移出`;
          emitLog(sawDegraded ? 'block' : 'inconclusive', msg);
          appendHistory({ kind: sawDegraded ? 'block' : 'inconclusive', status, outcome, inPool, hitRate, totalPass, totalValid, totalDegraded, message: msg });
          await persist();
          return { ran: true, outcome, status, inPool, poolPaused };
        });
      }

      // Normal check (non-blocked).
      const rounds = [];
      for (let i = 1; i <= captured.normalRounds; i += 1) {
        if (disposed || stateEpoch !== captured.epoch) break;
        rounds.push(await runOneRound(captured, i));
      }

      const initialDegraded = rounds.reduce((s, r) => s + r.degradedCount, 0);
      const initialValid = rounds.reduce((s, r) => s + r.validCount, 0);
      let confirmRound = null;
      if (!disposed && stateEpoch === captured.epoch && initialValid > 0 && initialDegraded > 0) {
        confirmRound = await runOneRound(captured, captured.normalRounds + 1);
      }

      return await withMutationLock(async () => {
        if (!isCapturedCheckStillFresh(captured)) {
          emitLog('info', 'q1 测智结果已过期（期间状态/账号/上游配置变更），已丢弃不落盘');
          return { ran: false, discarded: true, reason: 'stale_check_discarded' };
        }
        const allRounds = confirmRound ? [...rounds, confirmRound] : rounds;
        const totalValid = rounds.reduce((s, r) => s + r.validCount, 0);
        const totalPass = rounds.reduce((s, r) => s + r.passCount, 0);
        const totalDegraded = rounds.reduce((s, r) => s + r.degradedCount, 0);
        const totalErrors = rounds.reduce((s, r) => s + r.errorCount, 0);
        const degradedModels = Array.from(new Set(rounds.flatMap((r) => r.degradedModels)));
        const endAt = now();
        lastCheckedAt = endAt;

        if (totalValid === 0) {
          status = 'unknown';
          lastSummary = {
            outcome: 'inconclusive',
            rounds: rounds.length,
            totalValid,
            totalPass,
            totalDegraded,
            totalErrors,
            hitRate: null,
            degradedModels: [],
            at: endAt,
          };
          scheduleNextCheckFrom(endAt, status);
          const msg = `q1 ${manual ? '手动' : '常规'}测智无有效样本（错误 ${totalErrors}），不执行移出操作`;
          emitLog('inconclusive', msg);
          appendHistory({ kind: 'inconclusive', status, outcome: 'inconclusive', inPool, hitRate: null, totalPass, totalValid, totalDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'inconclusive', status, inPool, poolPaused };
        }

        if (totalDegraded === 0) {
          status = 'ok';
          lastHealthyCheckedAt = endAt;
          lastHealthyFingerprint = captured.providerFingerprint;
          lastSummary = {
            outcome: 'pass',
            rounds: rounds.length,
            totalValid,
            totalPass,
            totalDegraded,
            totalErrors,
            hitRate: 1,
            degradedModels: [],
            at: endAt,
          };
          const msg = `q1 测智全真（${rounds.length} 轮 ${totalPass}/${totalValid} 命中 ${captured.model}）`;
          emitLog('pass', msg);
          appendHistory({ kind: 'pass', status, outcome: 'pass', inPool, hitRate: 1, totalPass, totalValid, totalDegraded, message: msg });
          const wantOnDemandAdd = config.poolMode === 'on_demand' &&
            config.enabled !== false &&
            inPool === false &&
            manualPoolPin !== 'out' &&
            lastCockpitManaged === true &&
            isValidOAuthSignal(lastOAuthPoolSignal, endAt) &&
            isStandbyNeeded(lastOAuthPoolSignal, config);
          const wantAlwaysAdd = config.poolMode === 'always_in_pool' &&
            config.enabled !== false &&
            inPool === false &&
            manualPoolPin !== 'out' &&
            !resolveProviderInfoLive().legacyProxyUrlDetected;
          if (wantOnDemandAdd || wantAlwaysAdd) {
            pendingPoolAction = 'add';
            pendingActionFingerprint = captured.providerFingerprint;
            const reasonText = wantAlwaysAdd ? '常驻池内模式健康通过，自动补入号池' : '测智通过且 OAuth 见底，自动拉入号池兜底';
            const addRes = await performPoolMutationLocked('add', captured.targetAccountId, reasonText);
            if (addRes.ok) {
              if (wantOnDemandAdd) standbyEnteredAt = endAt;
              pendingPoolAction = null;
              pendingActionNextRetryAt = null;
              pendingActionFingerprint = null;
              const enterMsg = wantAlwaysAdd
                ? `q1 测智通过（常驻池内），已自动补入号池（${formatShortQ1AccountId(captured.targetAccountId)}）`
                : `q1 测智通过且 OAuth 见底，已自动拉入号池兜底（${formatShortQ1AccountId(captured.targetAccountId)}）`;
              emitLog('pool', enterMsg);
              notify(wantAlwaysAdd ? 'q1 已补入 Cockpit 号池' : 'q1 已拉入号池兜底', enterMsg);
              appendHistory({ kind: 'pool', status, outcome: wantAlwaysAdd ? 'always_in_pool_entered' : 'standby_entered', inPool, hitRate: 1, totalPass, totalValid, totalDegraded, message: enterMsg });
            } else {
              pendingActionNextRetryAt = endAt + PENDING_ACTION_RETRY_MS;
              const errMsg = wantAlwaysAdd
                ? `q1 测智通过但补入号池失败（2m 后重试）：${addRes.error}`
                : `q1 测智通过但拉入号池兜底失败（2m 后重试）：${addRes.error}`;
              emitLog('warn', errMsg);
              appendHistory({ kind: 'warn', status, outcome: 'standby_enter_failed', inPool, message: errMsg });
            }
          }
          scheduleNextCheckFrom(endAt, 'ok');
          await persist();
          return { ran: true, outcome: 'pass', status, inPool, poolPaused, pendingPoolAction, poolActionError: lastPoolActionError };
        }

        const allValid = totalValid + (confirmRound?.validCount ?? 0);
        const allPass = totalPass + (confirmRound?.passCount ?? 0);
        const allDegraded = totalDegraded + (confirmRound?.degradedCount ?? 0);
        const allErrors = totalErrors + (confirmRound?.errorCount ?? 0);
        const allDegModels = Array.from(new Set([...degradedModels, ...(confirmRound?.degradedModels ?? [])]));
        const hitRate = allValid > 0 ? Math.round((allPass / allValid) * 1000) / 1000 : null;

        if (!confirmRound || confirmRound.inconclusive) {
          lastSummary = {
            outcome: 'inconclusive',
            rounds: allRounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate,
            degradedModels: allDegModels,
            at: endAt,
          };
          nextCheckAt = endAt + Math.max(5, Math.min(config.intervalMinMinutes, 10)) * MINUTE;
          const msg = `q1 前两轮出现 ${totalDegraded} 次降智，但第 3 轮补测全错无定论，暂不移出号池并延后重试`;
          emitLog('inconclusive', msg);
          appendHistory({ kind: 'inconclusive', status, outcome: 'inconclusive', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'inconclusive', status, inPool, poolPaused };
        }

        if (confirmRound.degradedCount >= 1) {
          status = 'blocked';
          blockedAt = endAt;
          lastHealthyCheckedAt = null;
          lastHealthyFingerprint = null;
          manualPoolPin = null;
          standbyEnteredAt = null;
          pendingActionFingerprint = null;
          let poolRes = { ok: true, error: null, inPool, poolPaused };
          const alreadyOutInStandby = config.poolMode === 'on_demand' && inPool === false;
          if (config.enabled !== false && (!alreadyOutInStandby || inPool === true)) {
            pendingPoolAction = 'remove';
            poolRes = await performPoolMutationLocked('remove', captured.targetAccountId, '确认降智自动移出号池');
            if (poolRes.ok) {
              pendingPoolAction = null;
              pendingActionNextRetryAt = null;
            } else {
              pendingActionNextRetryAt = endAt + PENDING_ACTION_RETRY_MS;
            }
          } else {
            pendingPoolAction = null;
            pendingActionNextRetryAt = null;
          }
          scheduleNextCheckFrom(endAt, 'blocked');
          lastSummary = {
            outcome: 'blocked',
            rounds: allRounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate,
            degradedModels: allDegModels,
            at: endAt,
          };
          let msg;
          if (config.enabled === false) {
            msg = `q1 补测第 3 轮仍检出降智（${confirmRound.degradedCount}/${confirmRound.validCount}），自动移入移出已关闭，未改动号池`;
            emitLog('degraded', msg);
          } else if (alreadyOutInStandby) {
            msg = `q1 待命期间检出降智（补测 ${confirmRound.degradedCount}/${confirmRound.validCount}），维持池外隔离（2~3h 后复测）`;
            emitLog('block', msg);
            notify('q1 降智维持池外隔离', msg);
          } else if (poolRes.ok) {
            msg = `q1 降智已移出号池（补测 ${confirmRound.degradedCount}/${confirmRound.validCount}，2~3h 后复测）`;
            emitLog('block', msg);
            notify('q1 已移出 Cockpit 号池', `检测到持续降智（${allDegModels.join(' / ') || '异常'}），已将 q1 移出 Codex 号池。`);
          } else {
            msg = inPool === true
              ? `q1 降智但移出失败（仍在池中，重试中）：${poolRes.error}`
              : `q1 降智已触发移出（号池状态待核实）：${poolRes.error}`;
            emitLog('warn', msg);
            notify('q1 降智但移出号池失败', msg);
          }
          appendHistory({ kind: poolRes.ok ? 'block' : 'warn', status, outcome: 'blocked', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'blocked', status, inPool, poolPaused, pendingPoolAction, poolActionError: lastPoolActionError };
        }

        // Round 3 passed -> near_miss, NEVER remove from pool.
        status = 'near_miss';
        lastHealthyCheckedAt = endAt;
        lastHealthyFingerprint = captured.providerFingerprint;
        lastSummary = {
          outcome: 'near_miss',
          rounds: allRounds.length,
          totalValid: allValid,
          totalPass: allPass,
          totalDegraded: allDegraded,
          totalErrors: allErrors,
          hitRate,
          degradedModels: allDegModels,
          at: endAt,
        };
        scheduleNextCheckFrom(endAt, 'near_miss');
        const msg = `q1 复测通过（惊险告警）：前 ${captured.normalRounds} 轮降智 ${totalDegraded} 次，第 3 轮全真（${confirmRound.passCount}/${confirmRound.validCount}），未移出号池`;
        emitLog('near_miss', msg);
        appendHistory({ kind: 'near_miss', status, outcome: 'near_miss', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
        await persist();
        return { ran: true, outcome: 'near_miss', status, inPool, poolPaused };
      });
    } catch (err) {
      return await withMutationLock(async () => {
        if (!isCapturedCheckStillFresh(captured)) {
          return { ran: false, discarded: true, reason: 'stale_check_discarded' };
        }
        const safeErr = scrubError(err, captured.apiKey, 'LMFPD_BATCH_ERROR');
        lastError = safeErr;
        const retryAt = now() + randomRangeMs(errorRetryMinMinutes, errorRetryMaxMinutes);
        if (status === 'blocked') {
          const minCooldownFloor = getBlockedCooldownFloor(now());
          nextCheckAt = minCooldownFloor !== null ? Math.max(minCooldownFloor, retryAt) : retryAt;
        } else {
          nextCheckAt = retryAt;
        }
        emitLog('inconclusive', `q1 测智异常（不误封）：${safeErr}`);
        appendHistory({ kind: 'inconclusive', status, outcome: 'batch_error', inPool, message: `测智异常（不误移出）：${safeErr}` });
        await persist();
        return { ran: false, reason: 'batch_error', error: safeErr };
      });
    } finally {
      inFlight = false;
      onChanged();
    }
  }

  async function runTick() {
    await ready;
    if (disposed || inFlight) return { ran: false, reason: 'idle' };
    if (cockpitCli) {
      await withMutationLock(() => refreshPoolStateLocked({ allowPendingRetry: true }));
    }
    if (disposed || !config.enabled) return { ran: false, reason: 'idle' };
    const upstreamCheck = resolveUpstreamAndKeyAtomic();
    if (!upstreamCheck.ok) {
      lastError = `${upstreamCheck.code}: ${upstreamCheck.reason}`;
      return { ran: false, skipped: upstreamCheck.code, reason: upstreamCheck.code };
    }
    const at = now();
    if (nextCheckAt === null) {
      scheduleNextCheckFrom(at, status);
      await persist();
      return { ran: false, reason: 'scheduled_initial' };
    }
    if (at < nextCheckAt) return { ran: false, reason: 'not_due' };
    return executeCheck({ manual: false, trigger: 'scheduled' });
  }

  function scheduleLoop() {
    if (disposed || timerId !== null) return;
    timerId = scheduleOnce(async () => {
      timerId = null;
      if (disposed) return;
      try { await runTick(); } catch { /* Loop must stay alive. */ }
      scheduleLoop();
    }, 60_000);
    if (typeof timerId?.unref === 'function') timerId.unref();
  }

  async function testNow() {
    const res = await executeCheck({ manual: true });
    if (res.ran) {
      return { success: true, ...res };
    }
    if (res.reason === 'busy') {
      return { success: false, ...res, reason: 'q1 检测正在进行中，请稍候。' };
    }
    if (res.discarded) {
      return { success: false, ...res, reason: '检测结果已因状态或配置变更过期丢弃。' };
    }
    return {
      success: false,
      ...res,
      reason: res.error || (res.reason === 'missing_api_key' ? '未检测到 q1 API Key。' : 'q1 检测未能执行。'),
    };
  }

  function checkExpectedAccountId(expectedAccountId) {
    if (typeof expectedAccountId !== 'string' || expectedAccountId.trim() === '') return null;
    const expected = expectedAccountId.trim();
    const current = boundAccountId || accountId;
    if (expected !== current) {
      return {
        success: false,
        error: 'ACCOUNT_TARGET_CHANGED',
        reason: '目标 q1 账号已变化，已拒绝本次操作，请刷新确认后重试。',
        status,
        inPool,
        poolPaused,
      };
    }
    return null;
  }

  async function manualBlock(reason = null, opts = {}) {
    await ready;
    return withMutationLock(async () => {
      if (disposed) return { success: false, status, inPool, poolPaused, reason: 'disposed' };
      const targetMismatch = checkExpectedAccountId(opts?.expectedAccountId);
      if (targetMismatch) return targetMismatch;
      stateEpoch += 1; // Invalidate any in-flight check immediately!
      if (!boundAccountId && cockpitCli) {
        await refreshPoolStateLocked({ allowPendingRetry: false });
        const recheckMismatch = checkExpectedAccountId(opts?.expectedAccountId);
        if (recheckMismatch) return recheckMismatch;
      }
      const targetId = boundAccountId;
      const poolRes = await performPoolMutationLocked('remove', targetId, reason || '手动移出号池');
      if (!poolRes.ok) {
        await persist();
        onChanged();
        return {
          success: false,
          status,
          inPool,
          poolPaused,
          gptBlocked: Boolean(status === 'blocked' || inPool === false),
          poolActionError: lastPoolActionError,
          reason: poolRes.error,
        };
      }
      const at = now();
      status = 'blocked';
      blockedAt = at;
      lastHealthyCheckedAt = null;
      lastHealthyFingerprint = null;
      manualPoolPin = null;
      standbyEnteredAt = null;
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      scheduleNextCheckFrom(at, 'blocked');
      const msg = reason || `手动将 q1（${formatShortQ1AccountId(targetId) || 'q1'}）移出 Cockpit 号池`;
      emitLog('block', msg);
      appendHistory({ kind: 'block', status, outcome: 'manual_block', inPool, message: msg });
      await persist();
      onChanged();
      return { success: true, status, inPool, poolPaused, gptBlocked: true, poolActionError: null };
    });
  }

  async function manualUnblock(reason = null, opts = {}) {
    await ready;
    return withMutationLock(async () => {
      if (disposed) return { success: false, status, inPool, poolPaused, reason: 'disposed' };
      const targetMismatch = checkExpectedAccountId(opts?.expectedAccountId);
      if (targetMismatch) return targetMismatch;
      const addGate = canAddToPoolLocked();
      if (!addGate.ok) {
        return {
          success: false,
          error: addGate.code,
          reason: addGate.reason,
          status,
          inPool,
          poolPaused,
        };
      }
      stateEpoch += 1; // Invalidate any in-flight check immediately!
      if (!boundAccountId && cockpitCli) {
        await refreshPoolStateLocked({ allowPendingRetry: false });
        const recheckMismatch = checkExpectedAccountId(opts?.expectedAccountId);
        if (recheckMismatch) return recheckMismatch;
      }
      const targetId = boundAccountId;
      const poolRes = await performPoolMutationLocked('add', targetId, reason || '手动移回号池');
      if (!poolRes.ok) {
        await persist();
        onChanged();
        return {
          success: false,
          status,
          inPool,
          poolPaused,
          gptBlocked: Boolean(status === 'blocked' || inPool === false),
          poolActionError: lastPoolActionError,
          reason: poolRes.error,
        };
      }
      const at = now();
      blockedAt = null;
      if (config.poolMode === 'on_demand') {
        manualPoolPin = 'in';
        standbyEnteredAt = at;
      }
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      scheduleNextCheckFrom(at, status);
      const msg = reason || (config.poolMode === 'on_demand'
        ? `手动将 q1（${formatShortQ1AccountId(targetId) || 'q1'}）固定移入号池`
        : `手动将 q1（${formatShortQ1AccountId(targetId) || 'q1'}）移回 Cockpit 号池`);
      emitLog('recover', msg);
      appendHistory({ kind: 'recover', status, outcome: 'manual_unblock', inPool, message: msg });
      await persist();
      onChanged();
      return { success: true, status, inPool, poolPaused, manualPoolPin, gptBlocked: false, poolActionError: null };
    });
  }

  async function returnToStandby(reason = null, opts = {}) {
    await ready;
    return withMutationLock(async () => {
      if (disposed) return { success: false, status, inPool, poolPaused, reason: 'disposed' };
      const targetMismatch = checkExpectedAccountId(opts?.expectedAccountId);
      if (targetMismatch) return targetMismatch;
      stateEpoch += 1;
      if (!boundAccountId && cockpitCli) {
        await refreshPoolStateLocked({ allowPendingRetry: false });
        const recheckMismatch = checkExpectedAccountId(opts?.expectedAccountId);
        if (recheckMismatch) return recheckMismatch;
      }
      const prevTier = lastCadenceTier ?? currentCadence().tier;
      const targetId = boundAccountId;
      if (inPool !== false) {
        const poolRes = await performPoolMutationLocked('remove', targetId, reason || '手动退回池外待命');
        if (!poolRes.ok) {
          await persist();
          onChanged();
          return {
            success: false,
            status,
            inPool,
            poolPaused,
            manualPoolPin,
            poolActionError: lastPoolActionError,
            reason: poolRes.error,
          };
        }
      }
      manualPoolPin = null;
      standbyEnteredAt = null;
      pendingPoolAction = null;
      pendingActionNextRetryAt = null;
      pendingActionFingerprint = null;
      reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
      const msg = reason || `已手动将 q1（${formatShortQ1AccountId(targetId) || 'q1'}）退回池外待命`;
      emitLog('pool', msg);
      appendHistory({ kind: 'pool', status, outcome: 'manual_standby', inPool, message: msg });
      await persist();
      onChanged();
      const meta = computeStandbyMeta({
        config,
        status,
        inPool,
        poolPaused,
        pendingPoolAction,
        manualPoolPin,
        activeId: boundAccountId || accountId,
        accountError,
        listAccountsFailed,
        legacyProxyUrlDetected: Boolean(resolveProviderInfoLive().legacyProxyUrlDetected),
        lastCockpitManaged,
      });
      return {
        success: true,
        status,
        inPool,
        poolPaused,
        manualPoolPin,
        standbyState: meta.standbyState,
        standbyReady: meta.standbyReady,
        poolActionError: null,
      };
    });
  }

  async function syncStandbyWithOAuthPool(poolSignal) {
    await ready;
    let shouldTriggerProbe = false;
    let probeTriggerName = 'standby_probe';
    let probeExpectedEpoch = null;
    const outcome = await withMutationLock(async () => {
      if (disposed) return { ok: false, skipped: 'disposed', action: 'none', inPool, poolPaused };
      const prevTier = lastCadenceTier ?? currentCadence().tier;
      clearStaleHealthAndPendingIfLegacyLocked();
      if (!isValidOAuthSignal(poolSignal, null)) {
        lastCockpitManaged = Boolean(poolSignal?.cockpitManaged === true);
        lastOAuthPoolSignal = null;
        const rec = reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
        if (rec.changed) await persist();
        onChanged();
        return { ok: true, skipped: 'invalid_pool_signal', action: 'none', inPool, poolPaused };
      }
      lastCockpitManaged = true;
      lastOAuthPoolSignal = {
        cockpitManaged: true,
        fresh: true,
        totalOAuthPoolCount: Math.floor(poolSignal.totalOAuthPoolCount),
        usableOAuthCount: Math.max(0, Math.floor(poolSignal.usableOAuthCount)),
        remainingFiveHourTokens: Math.round(poolSignal.remainingFiveHourTokens),
        totalFiveHourCapTokens: Number.isFinite(poolSignal.totalFiveHourCapTokens) && poolSignal.totalFiveHourCapTokens > 0
          ? Math.round(poolSignal.totalFiveHourCapTokens)
          : null,
        at: now(),
      };
      if (config.poolMode !== 'on_demand') {
        lastCadenceTier = currentCadence().tier;
        if (pendingPoolAction) {
          await processPendingPoolActionLocked();
        }
        return { ok: true, skipped: 'not_on_demand', action: 'none', inPool, poolPaused };
      }
      if (listAccountsFailed) {
        return { ok: false, skipped: 'list_accounts_failed', action: 'none', inPool: null, poolPaused: null };
      }
      if (!boundAccountId || inPool === null) {
        return { ok: true, skipped: 'pool_state_unknown', action: 'none', inPool, poolPaused };
      }

      // 1. Degradation always takes highest priority: never enter pool when blocked (even when usable === 0)!
      if (status === 'blocked') {
        if (inPool === true && config.enabled !== false) {
          pendingPoolAction = 'remove';
          await processPendingPoolActionLocked();
          reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
          await persist();
          return { ok: inPool === false, action: 'remove_blocked', inPool, poolPaused };
        }
        const rec = reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
        if (rec.changed) {
          await persist();
          onChanged();
        }
        return { ok: true, action: 'blocked_stay_out', inPool, poolPaused };
      }

      if (config.enabled === false) {
        reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
        return { ok: true, skipped: 'auto_disabled', action: 'none', inPool, poolPaused };
      }

      const needEnter = isStandbyNeeded(lastOAuthPoolSignal, config);
      const canExit = isOAuthRecoveredEnough(lastOAuthPoolSignal, config);

      // 2. OAuth pool hit bottom -> pull healthy q1 into pool for standby fallback (with cliff freshness guardrail).
      if (inPool === false && manualPoolPin !== 'out' && needEnter) {
        if (status === 'ok' || status === 'near_miss') {
          if (pendingPoolAction === 'add' && pendingActionNextRetryAt !== null && now() < pendingActionNextRetryAt) {
            const rec = reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
            if (rec.changed) await persist();
            return { ok: true, action: 'enter_backoff', inPool, poolPaused };
          }
          const providerInfo = resolveProviderInfoLive();
          const addGate = canAddToPoolLocked(providerInfo);
          if (!addGate.ok) {
            if (addGate.code === 'LEGACY_PROXY_URL') {
              reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
              await persist();
              onChanged();
              return { ok: false, action: 'legacy_proxy_blocked', inPool, poolPaused, error: addGate.reason };
            }
            if (addGate.code === 'STALE_HEALTH_FINGERPRINT') {
              status = 'unknown';
              lastSummary = null;
              lastHealthyCheckedAt = null;
              lastHealthyFingerprint = null;
              pendingPoolAction = null;
              pendingActionNextRetryAt = null;
              pendingActionFingerprint = null;
              const atFp = now();
              reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
              if (!inFlight && (unknownCheckTriggeredAt === 0 || (atFp - unknownCheckTriggeredAt) >= UNKNOWN_PROBE_THROTTLE_MS)) {
                unknownCheckTriggeredAt = atFp;
                shouldTriggerProbe = true;
                probeTriggerName = 'standby_probe';
                probeExpectedEpoch = stateEpoch;
                emitLog('info', 'q1 上游配置或密钥已变化，已重置为待检测并触发测智，通过后再入池');
              }
              await persist();
              onChanged();
              return { ok: true, action: shouldTriggerProbe ? 'probe_triggered' : 'probe_throttled', inPool, poolPaused };
            }
          }
          const at = now();
          const cliffStaleMs = config.cliffFreshnessMaxMinutes * MINUTE;
          const isCliffStale = !isHealthyCheckFresh(cliffStaleMs, at);
          if (isCliffStale && lastOAuthPoolSignal.usableOAuthCount >= 1) {
            reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
            if (!inFlight && (unknownCheckTriggeredAt === 0 || (at - unknownCheckTriggeredAt) >= UNKNOWN_PROBE_THROTTLE_MS)) {
              unknownCheckTriggeredAt = at;
              shouldTriggerProbe = true;
              probeTriggerName = 'cliff_probe';
              probeExpectedEpoch = stateEpoch;
              emitLog('info', `OAuth 号池见底但 q1 有效健康测智已超 ${config.cliffFreshnessMaxMinutes}m，先快检通过后再入池`);
              await persist();
              onChanged();
              return { ok: true, action: 'cliff_probe_triggered', inPool, poolPaused };
            }
            await persist();
            return { ok: true, action: 'cliff_probe_throttled', inPool, poolPaused };
          }

          const res = await performPoolMutationLocked('add', boundAccountId, 'OAuth 号池见底自动拉入 q1 兜底');
          if (res.ok) {
            const enteredAt = now();
            standbyEnteredAt = enteredAt;
            pendingPoolAction = null;
            pendingActionNextRetryAt = null;
            pendingActionFingerprint = null;
            if (isCliffStale && lastOAuthPoolSignal.usableOAuthCount === 0 && !inFlight) {
              unknownCheckTriggeredAt = enteredAt;
              shouldTriggerProbe = true;
              probeTriggerName = 'cliff_recheck';
              probeExpectedEpoch = stateEpoch;
            }
            const msg = isCliffStale && lastOAuthPoolSignal.usableOAuthCount === 0
              ? `OAuth 彻底断粮（0 号可用 / 5h ${formatYiShort(lastOAuthPoolSignal.remainingFiveHourTokens)}），已先拉入 q1 兜底并触发立即补测`
              : `OAuth 号池见底（可用 ${lastOAuthPoolSignal.usableOAuthCount}/${lastOAuthPoolSignal.totalOAuthPoolCount}，5h ${formatYiShort(lastOAuthPoolSignal.remainingFiveHourTokens)}），已自动拉入 q1 兜底`;
            emitLog('pool', msg);
            appendHistory({ kind: 'pool', status, outcome: 'standby_entered', inPool, message: msg });
            notify('q1 已拉入号池兜底', msg);
            reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
            await persist();
            onChanged();
            return { ok: true, action: 'entered_fallback', inPool, poolPaused, recheckTriggered: shouldTriggerProbe };
          }
          pendingPoolAction = 'add';
          pendingActionNextRetryAt = now() + PENDING_ACTION_RETRY_MS;
          const fpSnap = resolveUpstreamAndKeyAtomic();
          pendingActionFingerprint = fpSnap.ok ? fpSnap.fingerprint : null;
          const msg = `OAuth 号池见底，但拉入 q1 兜底失败（2m 后重试）：${res.error}`;
          appendHistory({ kind: 'warn', status, outcome: 'standby_enter_failed', inPool, message: msg });
          reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
          await persist();
          onChanged();
          return { ok: false, action: 'enter_failed', inPool, poolPaused, error: res.error };
        }
        if (status === 'unknown') {
          const at = now();
          reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
          if (!inFlight && (unknownCheckTriggeredAt === 0 || at - unknownCheckTriggeredAt >= UNKNOWN_PROBE_THROTTLE_MS)) {
            unknownCheckTriggeredAt = at;
            shouldTriggerProbe = true;
            probeTriggerName = 'standby_probe';
            probeExpectedEpoch = stateEpoch;
            emitLog('info', 'OAuth 号池见底，但 q1 尚未测智；先触发测智确认健康后再决定入池');
            return { ok: true, action: 'probe_triggered', inPool, poolPaused };
          }
          return { ok: true, action: 'probe_throttled', inPool, poolPaused };
        }
      }

      // 3. OAuth pool recovered with hysteresis & dwell time -> exit back to standby outside pool (respect backoff).
      if (inPool === true && manualPoolPin !== 'in' && canExit) {
        if (pendingPoolAction === 'remove' && pendingActionNextRetryAt !== null && now() < pendingActionNextRetryAt) {
          return { ok: true, action: 'exit_backoff', inPool, poolPaused };
        }
        const elapsed = standbyEnteredAt ? (now() - standbyEnteredAt) : Infinity;
        if (standbyEnteredAt && elapsed < config.minStandbyDwellMs) {
          return { ok: true, action: 'exit_dwell_wait', remainingMs: config.minStandbyDwellMs - elapsed, inPool, poolPaused };
        }
        const res = await performPoolMutationLocked('remove', boundAccountId, 'OAuth 号池已回血，q1 退回池外待命');
        if (res.ok) {
          standbyEnteredAt = null;
          pendingPoolAction = null;
          pendingActionNextRetryAt = null;
          pendingActionFingerprint = null;
          const msg = `OAuth 号池已回血（可用 ${lastOAuthPoolSignal.usableOAuthCount}/${lastOAuthPoolSignal.totalOAuthPoolCount}，5h ${formatYiShort(lastOAuthPoolSignal.remainingFiveHourTokens)}），q1 已退回池外待命`;
          emitLog('pool', msg);
          appendHistory({ kind: 'pool', status, outcome: 'standby_exited', inPool, message: msg });
          reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: false });
          await persist();
          onChanged();
          return { ok: true, action: 'exited_to_standby', inPool, poolPaused };
        }
        pendingPoolAction = 'remove';
        pendingActionNextRetryAt = now() + PENDING_ACTION_RETRY_MS;
        const msg = `OAuth 号池已回血，但退回 q1 待命失败（2m 后重试）：${res.error}`;
        appendHistory({ kind: 'warn', status, outcome: 'standby_exit_failed', inPool, message: msg });
        await persist();
        onChanged();
        return { ok: false, action: 'exit_failed', inPool, poolPaused, error: res.error };
      }

      // 4. No pool action -> reconcile adaptive cadence transition & run eligible pending retry under fresh watermark.
      if (pendingPoolAction) {
        await processPendingPoolActionLocked();
      }
      const rec = reconcileCadenceTransitionLocked(prevTier, { allowPrecheck: true });
      if (rec.triggeredPrecheck) {
        shouldTriggerProbe = true;
        probeTriggerName = 'cadence_precheck';
        probeExpectedEpoch = stateEpoch;
        emitLog('info', `OAuth 水位切档至「${rec.cadence.label}」，已超 ${config.cadencePrecheckStaleMinutes}m 无有效健康测智，触发提前预检`);
      }
      if (rec.changed) {
        await persist();
        onChanged();
      }
      return { ok: true, action: 'none', inPool, poolPaused };
    });

    if (shouldTriggerProbe && !disposed) {
      queueMicrotask(() => {
        if (!disposed) void executeCheck({ manual: false, trigger: probeTriggerName, expectedEpoch: probeExpectedEpoch });
      });
    }
    return outcome;
  }

  async function setBlocked(blocked, reason = null, opts = {}) {
    return blocked ? manualBlock(reason, opts) : manualUnblock(reason, opts);
  }

  async function setConfig(patch) {
    await ready;
    return withMutationLock(async () => {
      if (disposed) return { success: false, reason: 'disposed', config: { ...config } };

      // Entry 2 (setConfig): strictly validate accountId and upstreamBaseUrl before mutating anything!
      if (patch && typeof patch === 'object' && typeof patch.accountId === 'string') {
        const candidate = patch.accountId.trim();
        if (candidate !== '' && !isAllowedQ1AccountId(candidate, knownCodexAccounts)) {
          const msg = 'SAFETY_GUARD: 目标账号必须是 API_KEY 类型账号（禁止绑定普通 OAuth 账号）';
          lastError = msg;
          onChanged();
          return { success: false, code: 'invalid_account_id', reason: msg, config: { ...config } };
        }
      }
      if (patch && typeof patch === 'object' && typeof patch.upstreamBaseUrl === 'string') {
        const rawUrl = patch.upstreamBaseUrl.trim();
        if (rawUrl !== '') {
          const checked = validateUpstreamBaseUrl(rawUrl);
          if (!checked.ok) {
            lastError = `${checked.code}: ${checked.reason}`;
            onChanged();
            return { success: false, code: checked.code, reason: checked.reason, config: { ...config } };
          }
        }
      }

      if (patch && typeof patch === 'object' && patch.poolMode !== undefined && patch.poolMode !== 'on_demand' && patch.poolMode !== 'always_in_pool') {
        const msg = 'INVALID_POOL_MODE: poolMode 仅支持 on_demand 或 always_in_pool';
        lastError = msg;
        onChanged();
        return { success: false, code: 'invalid_pool_mode', reason: msg, config: { ...config } };
      }

      const prevConfig = config;
      const prevSource = upstreamSource;
      const prevEffectiveId = boundAccountId || accountId;
      const prevEffectiveUpstream = resolveUpstreamAndKeyAtomic();
      config = sanitizeQ1Config(patch, config);
      if (patch && typeof patch === 'object' && typeof patch.upstreamBaseUrl === 'string') {
        upstreamSource = config.upstreamBaseUrl ? 'manual' : 'auto';
      }
      const nextEffectiveUpstream = resolveUpstreamAndKeyAtomic();
      const accountConfigChanged = config.accountId !== prevConfig.accountId;
      const modelChanged = config.model !== prevConfig.model;
      const poolModeChanged = config.poolMode !== prevConfig.poolMode;
      const upstreamChanged = config.upstreamBaseUrl !== prevConfig.upstreamBaseUrl || upstreamSource !== prevSource;
      const effectiveUpstreamChanged = prevEffectiveUpstream.ok !== nextEffectiveUpstream.ok ||
        prevEffectiveUpstream.endpoint !== nextEffectiveUpstream.endpoint;
      const enabledChanged = config.enabled !== prevConfig.enabled;
      const anyConfigChanged = upstreamChanged || JSON.stringify(config) !== JSON.stringify(prevConfig);

      // Determine whether the EFFECTIVE account actually changed (auto A -> explicit A keeps state & pin!).
      let nextEffectiveId = prevEffectiveId;
      if (accountConfigChanged) {
        const previewDiscovery = discoverQ1Account(knownCodexAccounts, readLocalAccessSafe(), config.accountId, { accountsListed: hasListedAccounts });
        nextEffectiveId = previewDiscovery.accountId;
      }
      const effectiveAccountChanged = accountConfigChanged && nextEffectiveId !== prevEffectiveId;

      const cadenceKeys = [
        'poolMode', 'autoScaleSmallPool', 'adaptiveCadence',
        'enterMaxUsableOAuth', 'enterMaxFiveHourTokens', 'exitMinUsableOAuth', 'exitMinFiveHourTokens',
        'intervalMinMinutes', 'intervalMaxMinutes',
        'cadenceWarnMaxUsableOAuth', 'cadenceWarnFiveHourTokens', 'cadenceWarnMinMinutes', 'cadenceWarnMaxMinutes',
        'cadenceNormalMinMinutes', 'cadenceNormalMaxMinutes',
        'cadenceSleepFiveHourTokens', 'cadenceSleepMinMinutes', 'cadenceSleepMaxMinutes',
        'cadencePrecheckStaleMinutes', 'cliffFreshnessMaxMinutes',
        'blockedRetryMinMinutes', 'blockedRetryMaxMinutes',
      ];
      const cadenceChanged = cadenceKeys.some((k) => config[k] !== prevConfig[k]);
      if (poolModeChanged || effectiveAccountChanged) {
        manualPoolPin = null;
        standbyEnteredAt = null;
      }
      if (modelChanged || effectiveUpstreamChanged || effectiveAccountChanged) {
        status = 'unknown';
        lastSummary = null;
        lastHealthyCheckedAt = null;
        lastHealthyFingerprint = null;
        pendingPoolAction = null;
        pendingActionNextRetryAt = null;
        pendingActionFingerprint = null;
      }
      if (anyConfigChanged) {
        stateEpoch += 1;
      }
      if (cadenceChanged && (nextCheckAt !== null || lastCheckedAt !== null || blockedAt !== null)) {
        const at = now();
        const nextCadence = currentCadence();
        lastCadenceTier = nextCadence.tier;
        if (status === 'blocked') {
          const baseAt = lastCheckedAt ?? blockedAt ?? at;
          const minCooldownFloor = baseAt + config.blockedRetryMinMinutes * MINUTE;
          const blockedRange = getBlockedRetryRange(config, nextCadence);
          nextCheckAt = Math.max(minCooldownFloor, baseAt + randomRangeMs(blockedRange.minMinutes, blockedRange.maxMinutes));
        } else {
          const baseAt = lastCheckedAt ?? at;
          nextCheckAt = baseAt + randomRangeMs(nextCadence.minMinutes, nextCadence.maxMinutes);
        }
      }
      if (upstreamChanged && config.upstreamBaseUrl === '') {
        // Explicit empty string selects auto-follow mode; never keep stale manual validation errors.
        if (lastError && !lastError.startsWith('SAFETY_GUARD')) lastError = null;
      } else if (!prevConfig.upstreamBaseUrl && config.upstreamBaseUrl) {
        if (lastError && !lastError.startsWith('SAFETY_GUARD')) lastError = null;
        if (nextCheckAt === null) {
          scheduleNextCheckFrom(now(), status);
        }
        scheduleLoop();
      }

      if (accountConfigChanged) {
        if (cockpitCli) {
          // NEVER trigger pending actions when switching target accounts!
          await refreshPoolStateLocked({ allowPendingRetry: false });
        } else {
          const discovered = applyAccountDiscovery(knownCodexAccounts, null);
          if (discovered.accountId !== boundAccountId) {
            resetStateForAccountSwitch(discovered.accountId);
          }
        }
      } else if (enabledChanged && config.enabled === true && cockpitCli) {
        await refreshPoolStateLocked({ allowPendingRetry: true });
      }

      // P1-9 & STOP-PATCH #4: switching back to always_in_pool only re-adds if unified add gate passes.
      if (
        poolModeChanged &&
        config.poolMode === 'always_in_pool' &&
        config.enabled !== false &&
        boundAccountId &&
        !accountError &&
        !listAccountsFailed &&
        manualPoolPin !== 'out' &&
        inPool === false
      ) {
        const addGate = canAddToPoolLocked();
        if (!addGate.ok) {
          if (addGate.code === 'STALE_HEALTH_FINGERPRINT') {
            status = 'unknown';
            lastSummary = null;
            lastHealthyCheckedAt = null;
            lastHealthyFingerprint = null;
            pendingPoolAction = null;
            pendingActionNextRetryAt = null;
            pendingActionFingerprint = null;
          }
        } else {
          const addRes = await performPoolMutationLocked('add', boundAccountId, '切回常驻池内模式，健康 q1 自动入池');
          if (addRes.ok) {
            stateEpoch += 1;
            pendingPoolAction = null;
            pendingActionNextRetryAt = null;
            pendingActionFingerprint = null;
            standbyEnteredAt = null;
            const enterMsg = `已切回常驻池内模式，健康 q1 已自动入池（${formatShortQ1AccountId(boundAccountId)}）`;
            emitLog('pool', enterMsg);
            appendHistory({ kind: 'pool', status, outcome: 'always_in_pool_entered', inPool, message: enterMsg });
          } else {
            pendingPoolAction = 'add';
            pendingActionNextRetryAt = now() + PENDING_ACTION_RETRY_MS;
            pendingActionFingerprint = addGate.live.fingerprint;
            const errMsg = `已切回常驻池内模式，但入池失败（2m 后重试）：${addRes.error}`;
            emitLog('warn', errMsg);
            appendHistory({ kind: 'warn', status, outcome: 'always_in_pool_enter_failed', inPool, message: errMsg });
          }
        }
      }

      await persist();
      onChanged();
      return {
        success: true,
        config: { ...config },
        accountId: boundAccountId,
        inPool,
        poolPaused,
        poolRoutable: Boolean(inPool === true && poolPaused === false),
      };
    });
  }

  function snapshot() {
    const providerInfo = resolveProviderInfoLive();
    const legacyProxyUrlDetected = Boolean(providerInfo.legacyProxyUrlDetected);
    const activeId = boundAccountId || accountId;
    const accountShortId = formatShortQ1AccountId(activeId);
    const upstreamMode = upstreamSource === 'manual' && config.upstreamBaseUrl ? 'manual' : 'auto';
    const { poolRoutable, standbyReady, standbyState } = computeStandbyMeta({
      config,
      status,
      inPool,
      poolPaused,
      pendingPoolAction,
      manualPoolPin,
      activeId,
      accountError,
      listAccountsFailed,
      legacyProxyUrlDetected,
      lastCockpitManaged,
    });
    const gptBlocked = config.poolMode === 'on_demand'
      ? Boolean(status === 'blocked' || (inPool === true && poolPaused === true) || (inPool === false && pendingPoolAction === 'add'))
      : Boolean(status === 'blocked' || inPool === false || poolPaused === true);
    const linked = config.poolMode === 'on_demand'
      ? Boolean(activeId && ((poolRoutable && status !== 'blocked') || standbyReady) && !legacyProxyUrlDetected)
      : Boolean(activeId && poolRoutable && !legacyProxyUrlDetected);
    const cadence = currentCadence();
    const oauthSignal = isValidOAuthSignal(lastOAuthPoolSignal, now())
      ? {
          totalOAuthPoolCount: lastOAuthPoolSignal.totalOAuthPoolCount,
          usableOAuthCount: lastOAuthPoolSignal.usableOAuthCount,
          remainingFiveHourTokens: lastOAuthPoolSignal.remainingFiveHourTokens,
          totalFiveHourCapTokens: lastOAuthPoolSignal.totalFiveHourCapTokens,
        }
      : null;
    return {
      loaded,
      status,
      poolMode: config.poolMode,
      standbyState,
      standbyReady,
      manualPoolPin,
      standbyEnteredAt,
      gptBlocked,
      running: inFlight,
      inPool,
      poolPaused,
      poolRoutable,
      pendingPoolAction,
      boundAccountId,
      accountId: activeId,
      accountShortId,
      accountSource,
      accountError,
      availableApiKeyAccounts: [...availableApiKeyAccounts],
      poolActionError: lastPoolActionError,
      lastPoolActionError,
      upstreamMode,
      upstreamSource,
      legacyProxyUrlDetected,
      cockpitBaseUrl: providerInfo.cockpitBaseUrl,
      cockpitProviderFound: Boolean(providerInfo.found),
      linked,
      blockedAt,
      nextCheckAt,
      lastCheckedAt,
      lastHealthyCheckedAt,
      lastHealthyFingerprint,
      degradedRate: computeDegradedRate(lastSummary),
      summary: buildSummaryText({
        status,
        inPool,
        poolPaused,
        pendingPoolAction,
        legacyProxyUrlDetected,
        poolMode: config.poolMode,
        standbyReady,
        manualPoolPin,
        enabled: config.enabled,
      }),
      lastSummary,
      history: [...history],
      validSampleCount: Number.isFinite(lastSummary?.totalValid) ? lastSummary.totalValid : 0,
      lastError,
      cadence,
      oauthSignal,
      config: { ...config },
    };
  }

  return {
    ready,
    start: scheduleLoop,
    runTick,
    runCheck: executeCheck,
    testNow,
    manualBlock,
    manualUnblock,
    returnToStandby,
    setBlocked,
    syncStandbyWithOAuthPool,
    refreshPoolState,
    refreshPoolStateIfStale,
    setConfig,
    snapshot,
    dispose() {
      disposed = true;
      stateEpoch += 1;
      if (timerId !== null) {
        cancelOnce(timerId);
        timerId = null;
      }
    },
  };
}
