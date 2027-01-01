import { randomUUID } from 'node:crypto';
import { createCockpitCli } from '../../clients/cockpit-cli.mjs';
import { CockpitError, createCockpitCodexSource, normalizedEmail } from '../../clients/cockpit-client.mjs';
import { executeCodexCockpitSync, previewCodexCockpitSync } from '../../clients/cockpit-orca-sync.mjs';
import { explain, OrcaFailure, refusal, runOrca } from '../../clients/orca-cli.mjs';
import { createAutoContinueRunner } from '../../core/auto-continue.mjs';
import {
  CIRCUIT_MAX,
  CIRCUIT_WINDOW,
  clampThreshold,
  clampUpgradeMinutes,
  config,
  COOLDOWN,
  FIVE_HOUR_THRESHOLD,
  HISTORY_LIMIT,
  POLL_SECONDS,
  UPGRADE_MINUTES,
  WEEKLY_THRESHOLD,
} from '../../core/config.mjs';
import { chooseAutomaticTarget, DEFAULT_SWITCH_STRATEGY, extractCodexWindows, rankAccounts } from '../../core/quota-policy.mjs';
import { createSafetyTracker } from '../../core/safety.mjs';
import { cleanText, createHistoryStore, maskableLabel, sanitizeExcluded } from '../../core/switch-history.mjs';
import { DEFAULT_QUOTA_CALIBRATION, estimatePoolCapacity, resolveCodexPlanSpec } from '../../core/usage-estimator.mjs';
import {
  isCodexApiKeyAccount,
  parseCodexOrcaSnapshot,
  parseCodexSelectResult,
  withCodexOrcaIdentity,
} from './accounts.mjs';
import {
  defaultCockpitLocalAccessPath,
  detectCockpitManagedMode,
  ensureCockpitSilentGroup,
  readCockpitLocalAccess,
} from './cockpit-local-access.mjs';
import { createCodexIqMonitor } from './iq-monitor.mjs';
import { createQ1Monitor } from './q1-monitor.mjs';
import {
  applyCustomProviderFallback,
  applyOpenAiRelayFallback,
  defaultCodexConfigPath,
  readCodexConfigState,
  restoreCustomProviderFallback,
  restoreOpenAiRelayFallback,
  sanitizeFallbackOrigin,
  validateRelayBaseUrl,
} from './fallback.mjs';
import {
  AUTO_REDEEM_WINDOW_MS,
  consumeCodexResetCredit,
  findExpiringResetCreditCandidate,
  resolveCodexAccountHome,
} from './reset-credits.mjs';
import { createCodexSseRelay, isLoopbackRelayUrl } from './sse-relay.mjs';

const LIST_ALL = ['account', 'list', '--json'];
const PREF_KEY = 'codex-panel-preferences';
const HISTORY_KEY = 'codex-switch-history';
const RESET_LEDGER_KEY = 'codex-reset-credit-ledger';
const IQ_LOGS_KEY = 'codex-iq-logs';
const IQ_LOGS_LIMIT = 50;
const LOW_CAPACITY_ALERT_COOLDOWN_MS = 30 * 60_000;
const RESET_LEDGER_LIMIT = 40;
const MAX_AUTO_REDEEM_ATTEMPTS = 2;

function formatHostLabel(rawUrl) {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return 'API 网关';
  try {
    return new URL(cleaned).host || cleaned;
  } catch {
    return cleaned;
  }
}

function isOriginStillActive(origin, cfg) {
  if (!origin || cfg.error) return false;
  if (origin.kind === 'openai-relay') {
    return Boolean(
      origin.appliedBaseUrl &&
      cfg.openaiBaseUrl === origin.appliedBaseUrl &&
      cfg.currentAuthMode === 'apikey' &&
      (!cfg.modelProvider || cfg.modelProvider === 'openai'),
    );
  }
  return cfg.modelProvider === origin.appliedProvider;
}

function resolveRelayBaseUrl(prefsObj, cfg) {
  const direct = validateRelayBaseUrl(prefsObj?.fallbackBaseUrl);
  if (direct) return direct;
  const list = Array.isArray(cfg?.customProviders) ? cfg.customProviders : [];
  if (prefsObj?.fallbackProvider) {
    const matched = list.find((p) => p.id === prefsObj.fallbackProvider && validateRelayBaseUrl(p.baseUrl));
    if (matched) return validateRelayBaseUrl(matched.baseUrl);
  }
  const withUrl = list.filter((p) => validateRelayBaseUrl(p.baseUrl));
  if (withUrl.length === 1) return validateRelayBaseUrl(withUrl[0].baseUrl);
  return null;
}

function accountDisplayFallback(index, isSystemDefault) {
  return isSystemDefault ? 'System Default' : `账号 ${index + 1}`;
}

function formatCodexLabel(account, index, masked) {
  if (masked) return accountDisplayFallback(index, account.isSystemDefault);
  return account.displayName || account.email || accountDisplayFallback(index, account.isSystemDefault);
}

export function buildOAuthStandbySignal({
  cockpitManaged,
  raw,
  error = null,
  rankedAccounts = [],
  localAccessState = null,
  iqSnapshot = null,
  checkedAt = null,
  at = Date.now(),
  calibration = DEFAULT_QUOTA_CALIBRATION,
} = {}) {
  if (!cockpitManaged) return { cockpitManaged: false, fresh: false };
  if (!raw || error || !Array.isArray(rankedAccounts)) return { cockpitManaged: true, fresh: false };
  const poolIdsSync = new Set(Array.isArray(localAccessState?.accountIds) ? localAccessState.accountIds : []);
  const degTag = typeof iqSnapshot?.config?.degradedTag === 'string' && iqSnapshot.config.degradedTag.trim()
    ? iqSnapshot.config.degradedTag.trim()
    : '弱智';
  const qTag = typeof iqSnapshot?.config?.quarantineTag === 'string' && iqSnapshot.config.quarantineTag.trim()
    ? iqSnapshot.config.quarantineTag.trim()
    : '隔离3天';
  const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  const rawById = new Map(rawAccounts.map((entry) => [entry?.id, entry]));

  const validOAuth = [];
  const usableOAuth = [];
  for (const item of rankedAccounts) {
    if (!item || item.excluded) continue;
    const rawEntry = rawById.get(item.id);
    if (!poolIdsSync.has(item.id) || isCodexApiKeyAccount(rawEntry)) continue;
    const iqSt = iqSnapshot?.accounts?.[item.id]?.status;
    const tags = Array.isArray(rawEntry?.tags) ? rawEntry.tags : [];
    const quarantined = iqSt === 'quarantined' || iqSt === 'retesting' || iqSt === 'reviving' || tags.includes(degTag) || tags.includes(qTag);
    if (quarantined) continue;

    const planType = rawEntry?.planType ?? item.planType ?? null;
    const spec = resolveCodexPlanSpec(planType);
    const fhValid = item.fiveHour && item.fiveHour.valid !== false && Number.isFinite(item.fiveHour.remaining);
    const wkValid = item.weekly && item.weekly.valid !== false && Number.isFinite(item.weekly.remaining);

    const planValid = spec.hasFiveHourLimit ? Boolean(fhValid && wkValid) : Boolean(wkValid);
    if (!planValid) continue;

    const enriched = { ...item, planType };
    validOAuth.push(enriched);

    const isUsable = spec.hasFiveHourLimit
      ? (item.fiveHour.remaining > 0 && item.weekly.remaining > 0 && !item.low)
      : (item.weekly.remaining > 0);
    if (isUsable) usableOAuth.push(enriched);
  }

  const oauthCap = estimatePoolCapacity('codex', validOAuth, calibration ?? DEFAULT_QUOTA_CALIBRATION);
  const fresh = Boolean(checkedAt !== null && (at - checkedAt) <= 10 * 60_000 && validOAuth.length > 0);
  if (!fresh) return { cockpitManaged: true, fresh: false };
  return {
    cockpitManaged: true,
    fresh: true,
    totalOAuthPoolCount: validOAuth.length,
    usableOAuthCount: usableOAuth.length,
    remainingFiveHourTokens: oauthCap.remainingFiveHourTokens,
    totalFiveHourCapTokens: oauthCap.totalFiveHourCapTokens,
  };
}

export function createCodexController(orca, {
  run = runOrca,
  now = Date.now,
  readCockpit = createCockpitCodexSource({ now }),
  codexConfigPath = defaultCodexConfigPath(),
  localAccessPath = undefined,
  readLocalAccess = null,
  env = process.env,
  redeemResetCredit = consumeCodexResetCredit,
  resolveAccountHome = resolveCodexAccountHome,
  sseRelay = null,
  cockpitCli = null,
  iqMonitor: injectedIqMonitor = null,
  ensureSilentGroup = undefined,
  q1Monitor: injectedQ1Monitor = null,
  q1RunBatch = undefined,
  q1ApiKey = undefined,
  q1ProvidersPath = undefined,
  enableIqMonitor = false,
  enableQ1Monitor = false,
  getQuotaCalibration = () => DEFAULT_QUOTA_CALIBRATION,
  previewSyncFromCockpit = (opts) => previewCodexCockpitSync({ env, ...opts }),
  runSyncFromCockpit = (opts) => executeCodexCockpitSync({ env, ...opts }),
} = {}) {
  const relay = sseRelay ?? createCodexSseRelay({ log: (msg) => orca.log(msg) });
  const resolvedLocalAccessPath = localAccessPath === undefined ? defaultCockpitLocalAccessPath({ env }) : localAccessPath;
  const loadLocalAccess = readLocalAccess ?? (() => readCockpitLocalAccess(resolvedLocalAccessPath));
  const resolvedCli = cockpitCli ?? ((enableIqMonitor || enableQ1Monitor) ? createCockpitCli({ env }) : null);
  let prefs = {
    auto: false,
    automationMode: 'plugin',
    masked: false,
    source: 'orca',
    cockpitActiveRefresh: false,
    fallbackMode: 'off',
    fallbackProvider: '',
    fallbackBaseUrl: '',
    fallbackModel: '',
    apiFallback: false,
    autoFallbackActive: false,
    autoRedeemExpiringCredit: false,
    fiveHourLow: FIVE_HOUR_THRESHOLD,
    weeklyLow: WEEKLY_THRESHOLD,
    switchStrategy: DEFAULT_SWITCH_STRATEGY,
    upgradeMinutes: UPGRADE_MINUTES,
    autoContinue: false,
    fallbackOrigin: null,
    excludedKeys: [],
  };
  let resetLedger = {};
  let lastCreditRedeemedByAccount = {};
  let iqLogs = [];
  let lowCapacityNotifiedAt = 0;
  let raw = null;
  let configState = readCodexConfigState(codexConfigPath);
  let localAccessState = loadLocalAccess();
  let activeSince = null;
  let checkedAt = null;
  let error = null;
  let switching = false;
  let saving = false;
  let paused = false;
  let disposed = false;
  let operation = null;
  let revision = 0;
  let statusQueue = Promise.resolve();
  let noticeSeq = 0;
  let lastSwitchNotice = null;

  function appendIqLog(entry) {
    if (!entry || typeof entry !== 'object') return;
    const item = {
      id: `${now()}-${Math.random().toString(16).slice(2, 8)}`,
      source: entry.source || 'codex-iq',
      kind: entry.kind || 'info',
      accountId: entry.accountId || null,
      message: cleanText(entry.message) || '',
      at: Number.isFinite(entry.at) ? entry.at : now(),
      ...(entry.batchId ? { batchId: entry.batchId } : {}),
    };
    iqLogs = [item, ...iqLogs].slice(0, IQ_LOGS_LIMIT);
    void Promise.resolve().then(() => orca.storage.set(IQ_LOGS_KEY, iqLogs)).catch(() => {});
  }

  function isCockpitManaged() {
    return detectCockpitManagedMode(configState, localAccessState);
  }

  function getAccountsForIq() {
    if (!raw?.accounts?.length) return [];
    const at = now();
    const ranked = rankAccounts(raw, at, rankingOptions());
    const poolIds = new Set(localAccessState?.accountIds || []);
    return ranked.accounts.map((item, idx) => {
      const rawEntry = raw.accounts.find((entry) => entry.id === item.id);
      return {
        id: item.id,
        email: rawEntry?.email ?? null,
        label: formatCodexLabel(rawEntry ?? { id: item.id }, idx, prefs.masked),
        inApiPool: poolIds.has(item.id),
        isApiKeyAccount: isCodexApiKeyAccount(rawEntry),
        tags: Array.isArray(rawEntry?.tags) ? rawEntry.tags : [],
        excluded: item.excluded,
        fiveHour: item.fiveHour,
        weekly: item.weekly,
        valid: item.valid,
      };
    });
  }

  const resolvedEnsureSilentGroup = ensureSilentGroup !== undefined
    ? ensureSilentGroup
    : (cockpitCli ? null : (opts) => ensureCockpitSilentGroup({ env, ...opts }));

  const iqMonitor = injectedIqMonitor ?? ((resolvedCli)
    ? createCodexIqMonitor({
        storage: orca.storage,
        cli: resolvedCli,
        now,
        getAccounts: getAccountsForIq,
        isManaged: isCockpitManaged,
        ensureSilentGroup: resolvedEnsureSilentGroup,
        onChanged: () => { if (!disposed) publish(); },
        onLog: appendIqLog,
        onPoolChanged: () => {
          localAccessState = loadLocalAccess();
          if (!disposed) publish();
          if (!disposed && !operation && !saving) {
            void refresh(false, false);
          }
        },
        notify: (title, body) => notify(title, body),
      })
    : null);

  const q1Monitor = injectedQ1Monitor ?? ((enableQ1Monitor || q1RunBatch || q1ApiKey !== undefined)
    ? createQ1Monitor({
        storage: orca.storage,
        cockpitCli: resolvedCli,
        loadLocalAccess,
        ...(q1RunBatch ? { runBatch: q1RunBatch } : {}),
        ...(q1ApiKey !== undefined ? { resolveApiKey: () => q1ApiKey } : {}),
        ...(q1ProvidersPath !== undefined ? { providersPath: q1ProvidersPath } : {}),
        env,
        now,
        onChanged: () => { if (!disposed) publish(); },
        onPoolChanged: () => {
          localAccessState = loadLocalAccess();
          if (!disposed) publish();
        },
        onLog: appendIqLog,
        notify: (title, body) => notify(title, body),
      })
    : null);

  const autoContinuer = createAutoContinueRunner({
    agent: 'codex',
    run,
    now,
    log: (msg) => orca.log(msg),
    onResumed: ({ reason, resumed, sessions }) => {
      const titles = sessions.slice(0, 3).map((s) => s.title).join('、');
      const more = sessions.length > 3 ? ` 等 ${resumed} 个` : '';
      historyStore.append({
        kind: 'auto_continue',
        fromId: null,
        fromEmail: null,
        toId: null,
        toEmail: null,
        reason: `${reason} · 续跑 ${resumed} 个限流会话（${titles}${more}）`,
        success: true,
      });
      publish();
    },
  });

  const safety = createSafetyTracker({
    cooldownMs: COOLDOWN,
    circuitWindowMs: CIRCUIT_WINDOW,
    circuitMax: CIRCUIT_MAX,
  });

  const historyStore = createHistoryStore({
    storage: orca.storage,
    key: HISTORY_KEY,
    limit: HISTORY_LIMIT,
    now,
    log: (msg) => orca.log(msg),
    modeLabels: {
      'mode:api': 'API 保底模式',
      'mode:system-api': 'System Default API',
    },
  });

  async function ensureRelayForActiveOrigin(origin, fallbackUrlHint = null) {
    if (disposed || origin?.kind !== 'openai-relay') return origin;
    const targetUrl = validateRelayBaseUrl(origin.targetBaseUrl)
      || validateRelayBaseUrl(fallbackUrlHint)
      || (!isLoopbackRelayUrl(origin.appliedBaseUrl) ? validateRelayBaseUrl(origin.appliedBaseUrl) : null);
    if (!targetUrl) return origin;
    try {
      const relayInfo = await relay.ensureStarted(targetUrl, {
        preferredPort: origin.localProxyPort ?? undefined,
      });
      if (disposed) {
        await relay.stop();
        return origin;
      }
      if (
        relayInfo.localBaseUrl !== origin.appliedBaseUrl ||
        relayInfo.port !== origin.localProxyPort ||
        targetUrl !== origin.targetBaseUrl
      ) {
        const applied = applyOpenAiRelayFallback(codexConfigPath, {
          fallbackBaseUrl: relayInfo.localBaseUrl,
          targetBaseUrl: targetUrl,
          localProxyPort: relayInfo.port,
          fallbackModel: origin.appliedModel,
          savedOrigin: origin,
          now,
        });
        configState = applied.state;
        orca.log(`已将 Codex API 保底切换至本地 HTTP SSE 转发（127.0.0.1:${relayInfo.port} → ${formatHostLabel(targetUrl)}），规避上游 WebSocket 兼容问题。`);
        return applied.origin;
      }
      return origin;
    } catch (err) {
      orca.log(explain(err, '无法启动 Codex 本地 HTTP SSE 转发。'));
      return origin;
    }
  }

  const ready = Promise.all([
    Promise.resolve().then(() => orca.storage.get(PREF_KEY)).catch(() => null),
    Promise.resolve().then(() => orca.storage.get(HISTORY_KEY)).catch(() => null),
    Promise.resolve().then(() => orca.storage.get(RESET_LEDGER_KEY)).catch(() => null),
    Promise.resolve().then(() => orca.storage.get(IQ_LOGS_KEY)).catch(() => null),
    iqMonitor?.ready ?? Promise.resolve(),
    q1Monitor?.ready ?? Promise.resolve(),
  ]).then(async ([saved, savedHistory, savedLedger, savedIqLogs]) => {
    configState = readCodexConfigState(codexConfigPath);
    localAccessState = loadLocalAccess();
    const origin = sanitizeFallbackOrigin(saved?.fallbackOrigin);
    const fallbackMode = saved?.fallbackMode === 'openai-relay' ||
      saved?.fallbackMode === 'custom-provider' ||
      saved?.fallbackMode === 'system-default-api'
      ? saved.fallbackMode
      : 'off';
    const originStillActive = isOriginStillActive(origin, configState);
    const autoFallbackActive = saved?.autoFallbackActive === true && (
      fallbackMode === 'system-default-api' || originStillActive
    );
    const managedAtBoot = detectCockpitManagedMode(configState, localAccessState);
    const rawSavedStats = saved?.apiFallbackStats;
    const bootApiStats = managedAtBoot && !originStillActive
      ? {
          totalMs: Number.isFinite(rawSavedStats?.totalMs) && rawSavedStats.totalMs >= 0 ? rawSavedStats.totalMs : 0,
          sessionStartedAt: null,
          entries: Number.isFinite(rawSavedStats?.entries) && rawSavedStats.entries >= 0 ? Math.floor(rawSavedStats.entries) : 0,
        }
      : normalizeApiStats(rawSavedStats, !managedAtBoot && originStillActive, now());
    prefs = {
      auto: saved?.auto === true,
      automationMode: saved?.automationMode === 'orca-native' ? 'orca-native' : 'plugin',
      masked: saved?.masked === true,
      source: saved?.source === 'cockpit' ? 'cockpit' : 'orca',
      cockpitActiveRefresh: saved?.cockpitActiveRefresh === true,
      fallbackMode,
      fallbackProvider: cleanText(saved?.fallbackProvider) || '',
      fallbackBaseUrl: cleanText(saved?.fallbackBaseUrl) || '',
      fallbackModel: cleanText(saved?.fallbackModel) || '',
      apiFallback: saved?.apiFallback === true,
      autoFallbackActive,
      autoRedeemExpiringCredit: saved?.autoRedeemExpiringCredit === true,
      preferCreditBeforeApi: saved?.preferCreditBeforeApi === true,
      creditMaxDaysBeforeApi: Number.isFinite(Number(saved?.creditMaxDaysBeforeApi))
        ? Math.max(0, Math.min(365, Math.round(Number(saved.creditMaxDaysBeforeApi))))
        : 7,
      fiveHourLow: clampThreshold(saved?.fiveHourLow, FIVE_HOUR_THRESHOLD),
      weeklyLow: clampThreshold(saved?.weeklyLow, WEEKLY_THRESHOLD),
      switchStrategy: saved?.switchStrategy === 'periodic-upgrade' ? 'periodic-upgrade' : DEFAULT_SWITCH_STRATEGY,
      upgradeMinutes: clampUpgradeMinutes(saved?.upgradeMinutes, UPGRADE_MINUTES),
      autoContinue: saved?.autoContinue === true,
      apiFallbackStats: bootApiStats,
      fallbackOrigin: originStillActive ? origin : null,
      excludedKeys: sanitizeExcluded(saved?.excludedKeys),
    };
    if (savedLedger && typeof savedLedger === 'object' && !Array.isArray(savedLedger)) {
      resetLedger = { ...savedLedger };
      for (const entry of Object.values(resetLedger)) {
        if (
          entry &&
          typeof entry === 'object' &&
          entry.accountId &&
          entry.status === 'done' &&
          (entry.outcome === 'reset' || entry.outcome === 'alreadyRedeemed') &&
          Number.isFinite(entry.at)
        ) {
          const prevAt = lastCreditRedeemedByAccount[entry.accountId] ?? 0;
          if (entry.at > prevAt) lastCreditRedeemedByAccount[entry.accountId] = entry.at;
        }
      }
    }
    if (Array.isArray(savedIqLogs)) {
      iqLogs = savedIqLogs.filter((entry) => entry && typeof entry === 'object').slice(0, IQ_LOGS_LIMIT);
    }
    historyStore.load(savedHistory);

    if (originStillActive && origin?.kind === 'openai-relay' && !disposed) {
      const updatedOrigin = await ensureRelayForActiveOrigin(origin, prefs.fallbackBaseUrl);
      if (updatedOrigin !== origin && !disposed) {
        await savePrefs({ ...prefs, fallbackOrigin: updatedOrigin });
      }
    }

    if (!disposed && enableIqMonitor && iqMonitor) iqMonitor.start();
    if (!disposed && enableQ1Monitor && q1Monitor) q1Monitor.start();
  });

  async function saveResetLedger(next) {
    const entries = Object.entries(next)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, RESET_LEDGER_LIMIT);
    resetLedger = Object.fromEntries(entries);
    try {
      await orca.storage.set(RESET_LEDGER_KEY, resetLedger);
    } catch { /* Non-fatal; in-memory ledger still prevents duplicate attempts in this session. */ }
  }

  function rankingOptions() {
    return {
      fiveHourLow: prefs.fiveHourLow,
      weeklyLow: prefs.weeklyLow,
      excludedKeys: new Set(prefs.excludedKeys),
      extractWindows: extractCodexWindows,
    };
  }

  function accountKey(account) {
    return account?.identityKey || normalizedEmail(account?.email) || account?.id || null;
  }

  function autoTargetOptions() {
    return { strategy: prefs.switchStrategy, upgradeMinutes: prefs.upgradeMinutes };
  }

  function describeAutoReason(ranked, target) {
    const cur = ranked.current;
    if (cur?.low) {
      if (cur.lowReason === 'weekly') return `周额度低于 ${prefs.weeklyLow}%（余 ${cur.weekly.remaining}%）`;
      return `5h 额度低于 ${prefs.fiveHourLow}%（余 ${cur.fiveHour.remaining}%）`;
    }
    const scores = cur?.score != null && target?.score != null
      ? `评分 ${(cur.score * 100).toFixed(1)} → ${(target.score * 100).toFixed(1)}`
      : null;
    if (prefs.switchStrategy === 'low-and-expiry' && target?.expiringSoon) {
      const h = target.scoreBreakdown?.hoursLeft;
      const leftText = Number.isFinite(h) ? `周额度剩 ${h < 10 ? Number(h.toFixed(1)) : Math.round(h)}h` : '周额度即将重置';
      return scores ? `临期抢占（${leftText}，${scores}）` : `临期抢占（${leftText}）`;
    }
    return scores
      ? `用满 ${prefs.upgradeMinutes} 分钟均衡轮换（${scores}）`
      : `用满 ${prefs.upgradeMinutes} 分钟均衡轮换`;
  }

  async function savePrefs(next) {
    prefs = next;
    try {
      await orca.storage.set(PREF_KEY, next);
      return true;
    } catch {
      return false;
    }
  }

  function resolveProviderStatus() {
    if (configState.error) {
      return { mode: 'unknown', activeFallbackKind: null, providerLabel: null, error: configState.error };
    }
    if (isOriginStillActive(prefs.fallbackOrigin, configState)) {
      if (prefs.fallbackOrigin.kind === 'openai-relay') {
        return {
          mode: 'api',
          activeFallbackKind: 'openai-relay',
          providerLabel: formatHostLabel(prefs.fallbackOrigin.targetBaseUrl || configState.openaiBaseUrl),
          error: null,
        };
      }
      return {
        mode: 'api',
        activeFallbackKind: 'custom-provider',
        providerLabel: configState.modelProvider,
        error: null,
      };
    }
    if (configState.modelProvider && configState.modelProvider !== 'openai') {
      return {
        mode: 'api',
        activeFallbackKind: 'external-provider',
        providerLabel: configState.modelProvider,
        error: null,
      };
    }
    if (configState.openaiBaseUrl && configState.currentAuthMode === 'apikey') {
      return {
        mode: 'api',
        activeFallbackKind: 'external-provider',
        providerLabel: formatHostLabel(configState.openaiBaseUrl),
        error: null,
      };
    }
    if (raw?.runningOnSystemApiKey) {
      return {
        mode: 'api',
        activeFallbackKind: 'system-default-api',
        providerLabel: 'System Default (API Key)',
        error: null,
      };
    }
    return { mode: 'account', activeFallbackKind: null, providerLabel: 'ChatGPT OAuth', error: null };
  }

  function normalizeApiStats(rawStats, inApiMode, at) {
    let totalMs = Number.isFinite(rawStats?.totalMs) && rawStats.totalMs >= 0 ? rawStats.totalMs : 0;
    let sessionStartedAt = Number.isFinite(rawStats?.sessionStartedAt) ? rawStats.sessionStartedAt : null;
    let entries = Number.isFinite(rawStats?.entries) && rawStats.entries >= 0 ? Math.floor(rawStats.entries) : 0;
    if (inApiMode && sessionStartedAt === null) {
      sessionStartedAt = at;
      entries += 1;
    } else if (!inApiMode && sessionStartedAt !== null) {
      totalMs += Math.max(0, at - sessionStartedAt);
      sessionStartedAt = null;
    }
    return { totalMs, sessionStartedAt, entries };
  }

  function syncConfigState() {
    configState = readCodexConfigState(codexConfigPath);
    localAccessState = loadLocalAccess();
    let nextPrefs = prefs;
    let dirty = false;
    if (nextPrefs.fallbackOrigin && !configState.error && !isOriginStillActive(nextPrefs.fallbackOrigin, configState)) {
      if (nextPrefs.fallbackOrigin.kind === 'openai-relay') void relay.stop();
      nextPrefs = { ...nextPrefs, autoFallbackActive: false, fallbackOrigin: null };
      dirty = true;
    } else if (
      nextPrefs.autoFallbackActive &&
      nextPrefs.fallbackMode === 'system-default-api' &&
      raw && !raw.runningOnSystemApiKey
    ) {
      nextPrefs = { ...nextPrefs, autoFallbackActive: false };
      dirty = true;
    }
    const managed = isCockpitManaged();
    const originActive = isOriginStillActive(nextPrefs.fallbackOrigin, configState);
    const inApiNow = !managed && (
      originActive ||
      Boolean(configState.modelProvider && configState.modelProvider !== 'openai') ||
      Boolean(configState.openaiBaseUrl && configState.currentAuthMode === 'apikey') ||
      Boolean(raw?.runningOnSystemApiKey)
    );
    const nextStats = managed && !originActive
      ? {
          totalMs: Number.isFinite(nextPrefs.apiFallbackStats?.totalMs) && nextPrefs.apiFallbackStats.totalMs >= 0
            ? nextPrefs.apiFallbackStats.totalMs
            : 0,
          sessionStartedAt: null,
          entries: Number.isFinite(nextPrefs.apiFallbackStats?.entries) && nextPrefs.apiFallbackStats.entries >= 0
            ? Math.floor(nextPrefs.apiFallbackStats.entries)
            : 0,
        }
      : normalizeApiStats(nextPrefs.apiFallbackStats, inApiNow, now());
    if (
      nextStats.totalMs !== nextPrefs.apiFallbackStats?.totalMs ||
      nextStats.sessionStartedAt !== nextPrefs.apiFallbackStats?.sessionStartedAt ||
      nextStats.entries !== nextPrefs.apiFallbackStats?.entries
    ) {
      nextPrefs = { ...nextPrefs, apiFallbackStats: nextStats };
      dirty = true;
    }
    if (dirty) void savePrefs(nextPrefs);
    return configState;
  }

  function refreshPolicyText() {
    if (prefs.source === 'orca') return 'Orca 原生节流（当前号约 5 分钟缓存，备用号 60 秒防抖）';
    return prefs.cockpitActiveRefresh
      ? 'Cockpit 主动刷新（当前号 60 秒 / 备用号 180 秒；请关闭 Cockpit 自身自动切号）'
      : 'Cockpit 缓存模式（只读 Cockpit 缓存，不触发 Cockpit 自动切号）';
  }

  function buildDiagnostics(providerStatus, ranked, managed = false) {
    const items = [];
    if (prefs.automationMode === 'orca-native' && !managed) {
      items.push({
        tone: 'info',
        title: '当前处于「Orca 原生自动切号」协调模式',
        body: '插件仅提供额度监控、综合评分、回血倒计时与手动切换；触限自动切号和终端续接由 Orca 设置中的「Switch accounts automatically」负责。',
      });
    }
    if (raw?.systemDefaultDuplicateOf && raw?.rawActiveHostId === null && !managed) {
      items.push({
        tone: 'info',
        title: 'System Default 与托管账号已自动去重',
        body: 'Orca 当前选中 System Default（~/.codex），其底层 ChatGPT 账号与已保存的托管账号相同，插件已合并去重避免无效切号。',
      });
    }
    if (providerStatus.activeFallbackKind === 'openai-relay' && !relay.status().running && !managed) {
      items.push({
        tone: 'warn',
        title: '本地 HTTP SSE 转发尚未就绪',
        body: 'Codex 已指向 API 保底模式，但本地 SSE 转发服务未运行。请点击刷新或重新切入 API 保底以恢复转发。',
      });
    }
    if (providerStatus.activeFallbackKind === 'custom-provider' && prefs.source === 'orca' && !managed &&
      (raw?.orcaOAuthUsageBlocked || !ranked.accounts.some((item) => item.valid))) {
      items.push({
        tone: 'warn',
        title: '自定义 Provider 期间 Orca 可能无法读取 OAuth 额度',
        body: '因为 ~/.codex/config.toml 的 model_provider 会被 Orca 镜像至各托管目录，建议切到「Cockpit 数据源」以持续监控 OAuth 账号回血并自动恢复。',
      });
    }
    if (providerStatus.activeFallbackKind === 'external-provider' && !managed) {
      items.push({
        tone: 'warn',
        title: `检测到 ~/.codex/config.toml 外部固定了 Provider「${providerStatus.providerLabel}」`,
        body: '该 Provider 并非由本插件写入，插件不会自动覆盖你的配置；如需恢复 OAuth 自动轮换，请手动将 model_provider 改回 "openai"。',
      });
    }
    if (prefs.source === 'cockpit' && prefs.cockpitActiveRefresh) {
      items.push({
        tone: 'warn',
        title: '已开启 Cockpit 主动刷新',
        body: 'Cockpit 刷新 Codex 配额后会执行其内部自动切号检查，请确认已在 Cockpit 客户端关闭 Codex 自动切号，避免双控冲突。',
      });
    }
    if (raw?.wslCount > 0) {
      items.push({
        tone: 'info',
        title: `已隔离 ${raw.wslCount} 个 WSL 账号`,
        body: '宿主自动轮换仅操作 Windows Host 泳道账号，已自动跳过 WSL 账号避免跨运行时冲突或唤醒已停止的发行版。',
      });
    }
    return items;
  }

  function isFallbackReady() {
    if (prefs.fallbackMode === 'openai-relay') {
      return Boolean(resolveRelayBaseUrl(prefs, configState) && configState.fallbackAuthReady);
    }
    if (prefs.fallbackMode === 'custom-provider') {
      return Boolean(prefs.fallbackProvider && configState.customProviders.some((p) => p.id === prefs.fallbackProvider));
    }
    if (prefs.fallbackMode === 'system-default-api') {
      return Boolean(raw?.systemDefaultApiKey);
    }
    return false;
  }

  function snapshot() {
    const at = now();
    const ranked = raw
      ? rankAccounts(raw, at, rankingOptions())
      : { accounts: [], current: null, best: null, alternative: null, allLow: false, eligibleCount: 0, usableCount: 0, nextRecovery: null };
    const { accounts, current, best, alternative, allLow, eligibleCount, usableCount, nextRecovery } = ranked;
    const providerStatus = resolveProviderStatus();
    const cockpitManaged = isCockpitManaged();
    const poolIds = new Set(Array.isArray(localAccessState?.accountIds) ? localAccessState.accountIds : []);
    const iqSnap = iqMonitor?.snapshot?.() ?? null;
    const q1Snap = q1Monitor?.snapshot?.() ?? null;
    const limit = safety.limitation(at);
    const inApiMode = providerStatus.mode === 'api';
    const autoFallbackActive = inApiMode && prefs.autoFallbackActive && providerStatus.activeFallbackKind !== 'external-provider';
    const unswitchableCount = accounts.filter((account) => !account.switchable).length;
    const recoveryLabel = nextRecovery
      ? maskableLabel(prefs.masked, nextRecovery.email, `账号 ${nextRecovery.index + 1}`)
      : null;

    const annotatedAccounts = accounts.map(({ id, index, active, updatedAt, fiveHour, weekly, monthly, monthlyOnly, valid, low, score, scoreBreakdown, switchable, excluded }) => {
      const rawEntry = raw?.accounts.find((item) => item.id === id);
      const isApiKeyAccount = isCodexApiKeyAccount(rawEntry);
      const inApiPool = poolIds.has(id);
      const tags = Array.isArray(rawEntry?.tags) ? rawEntry.tags : [];
      const iqState = iqSnap?.accounts?.[id] ?? null;
      const lastCreditRedeemedAt = Number.isFinite(lastCreditRedeemedByAccount[id]) ? lastCreditRedeemedByAccount[id] : null;
      const resetCreditRedeemed = lastCreditRedeemedAt !== null && (at - lastCreditRedeemedAt) >= 0 && (at - lastCreditRedeemedAt) <= 2 * 60 * 60_000;
      return {
        id,
        label: formatCodexLabel(rawEntry ?? { id }, index, prefs.masked),
        workspaceLabel: rawEntry?.workspaceLabel ?? null,
        planType: rawEntry?.planType ?? null,
        resetCredits: rawEntry?.resetCredits ?? null,
        lastCreditRedeemedAt,
        resetCreditRedeemed,
        isSystemDefault: Boolean(rawEntry?.isSystemDefault),
        activeViaSystemDefault: Boolean(rawEntry?.activeViaSystemDefault),
        active,
        excluded,
        updatedAt,
        fiveHour,
        weekly,
        monthly,
        monthlyOnly,
        valid,
        low,
        score,
        scoreBreakdown,
        switchable,
        unswitchableReason: rawEntry?.unswitchableReason ?? null,
        inApiPool,
        isApiKeyAccount,
        tags,
        cockpitManaged,
        iq: iqState,
      };
    });

    const summaryEligible = cockpitManaged
      ? annotatedAccounts.filter((account) => account.inApiPool && !account.isApiKeyAccount && !account.excluded && account.valid)
      : annotatedAccounts.filter((account) => !account.excluded && account.valid);
    const validCount = summaryEligible.length;
    const fiveHourTotal = Math.round(summaryEligible.reduce(
      (sum, account) => sum + (Number.isFinite(account.fiveHour?.remaining) ? account.fiveHour.remaining : 0),
      0,
    ));
    const weeklyTotal = Math.round(summaryEligible.reduce(
      (sum, account) => sum + (Number.isFinite(account.weekly?.remaining) ? account.weekly.remaining : 0),
      0,
    ));
    const poolOAuthAccounts = annotatedAccounts.filter((account) => account.inApiPool && !account.isApiKeyAccount);
    const poolAvailableOAuthCount = poolOAuthAccounts.filter((account) =>
      !account.excluded && account.valid && !account.low && account.iq?.status !== 'quarantined',
    ).length;
    const poolTotalCount = poolIds.size;
    const quarantinedCount = annotatedAccounts.filter((account) =>
      account.iq?.status === 'quarantined' ||
      account.iq?.status === 'retesting' ||
      account.iq?.status === 'reviving' ||
      (Array.isArray(account.tags) && (account.tags.includes(iqSnap?.config?.degradedTag || '弱智') || account.tags.includes(iqSnap?.config?.quarantineTag || '隔离3天'))),
    ).length;

    const poolSummary = {
      eligibleCount,
      usableCount,
      validCount,
      fiveHourTotal,
      weeklyTotal,
      poolTotalCount,
      poolOAuthCount: poolOAuthAccounts.length,
      poolAvailableOAuthCount,
      totalAccountsCount: annotatedAccounts.length,
      quarantinedCount,
      nextRecoveryAt: nextRecovery?.at ?? null,
      nextRecoveryLabel: recoveryLabel,
    };

    const q1HasStandbyFallback = Boolean(
      q1Snap &&
      q1Snap.status !== 'blocked' &&
      q1Snap.gptBlocked !== true &&
      !q1Snap.legacyProxyUrlDetected &&
      (
        (q1Snap.poolMode === 'on_demand' && q1Snap.standbyReady === true) ||
        (q1Snap.inPool === true && q1Snap.poolPaused !== true && q1Snap.poolRoutable !== false && (q1Snap.status === 'ok' || q1Snap.status === 'near_miss'))
      ),
    );
    const q1Blocked = Boolean(
      q1Snap?.gptBlocked ||
      q1Snap?.status === 'blocked' ||
      q1Snap?.poolPaused === true ||
      q1Snap?.legacyProxyUrlDetected ||
      (q1Snap?.poolMode !== 'on_demand' && q1Snap?.inPool === false) ||
      (q1Snap?.poolMode === 'on_demand' && !q1HasStandbyFallback && q1Snap?.inPool === false && (q1Snap?.pendingPoolAction === 'add' || q1Snap?.manualPoolPin === 'out')),
    );
    const q1StatusText = q1Snap?.status === 'blocked'
      ? (q1Snap.inPool === false
          ? 'q1 降智已移出号池'
          : (q1Snap.inPool === true
              ? 'q1 降智但移出失败（仍在池中，重试中）'
              : 'q1 降智已触发移出（号池状态待核实）'))
      : q1Snap?.legacyProxyUrlDetected
        ? 'q1 仍指向旧本地代理地址，请改回上游'
        : q1Snap?.poolMode === 'on_demand' && q1Snap?.pendingPoolAction === 'add' && q1Snap?.inPool === false
          ? 'q1 入池兜底失败（重试中）'
          : (q1Snap?.inPool === true && q1Snap?.poolPaused === true
              ? 'q1 已在号池中暂停，不可保底'
              : (q1Snap?.inPool === false ? 'q1 保底已移出号池' : 'q1 号池状态待核实'));
    const noFallbackLowAlert = cockpitManaged && q1Blocked && (poolAvailableOAuthCount <= 2 || fiveHourTotal < 150)
      ? {
          active: true,
          poolAvailableOAuthCount,
          fiveHourTotal,
          message: `${q1StatusText}，且托管池仅剩 ${poolAvailableOAuthCount} 个可用 OAuth（5h 汇总 ${fiveHourTotal}%），请立即关注或补充账号！`,
        }
      : null;
    if (noFallbackLowAlert && at - lowCapacityNotifiedAt >= LOW_CAPACITY_ALERT_COOLDOWN_MS) {
      lowCapacityNotifiedAt = at;
      notify('Codex 无 API 保底低水位告警', noFallbackLowAlert.message);
    } else if (!noFallbackLowAlert && lowCapacityNotifiedAt > 0 && !q1Blocked) {
      lowCapacityNotifiedAt = 0;
    }

    const canAutoSwitch = prefs.auto && prefs.automationMode === 'plugin' && !cockpitManaged;
    let policy;
    if (providerStatus.error) policy = providerStatus.error;
    else if (cockpitManaged) {
      policy = `当前由 Cockpit 托管路由（localhost:${localAccessState?.port ?? '—'}），插件仅提供汇总监控与测智隔离`;
    } else if (prefs.automationMode === 'orca-native') {
      policy = 'Orca 原生模式：插件仅监控与推荐，由 Orca 原生自动切号接管';
    } else if (inApiMode) {
      if (providerStatus.activeFallbackKind === 'external-provider') {
        policy = `外部自定义 Provider（${providerStatus.providerLabel}）· 插件不会自动改回`;
      } else if (!autoFallbackActive) {
        policy = `当前为手动 API 模式（${providerStatus.providerLabel}）· 不会自动切回账号`;
      } else if (!prefs.auto) {
        policy = '当前为自动 API 保底模式（自动轮换未开启）';
      } else if (!prefs.apiFallback || prefs.fallbackMode === 'off') {
        policy = '当前为自动 API 保底模式（未开启全低切 API 与自动恢复）';
      } else if (paused) {
        policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
      } else if (error || !raw) {
        policy = '当前为自动 API 保底模式 · 等待成功读取账号';
      } else if (limit) {
        policy = `当前为自动 API 保底模式 · ${limit}`;
      } else if (best) {
        policy = '当前为自动 API 保底模式 · 检测到可用账号恢复，等待下一次自动切回';
      } else {
        policy = `当前为自动 API 保底模式 · 正在监控，任一可用账号恢复至 5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}% 将自动切回`;
      }
    } else if (!canAutoSwitch) policy = '自动轮换未开启';
    else if (paused) policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
    else if (error || !raw) policy = '等待成功读取账号';
    else if (raw.identityUnavailable) policy = '未识别到当前 Codex 账号，自动轮换暂停';
    else if (!current?.valid) policy = current?.monthlyOnly ? '当前为月度额度账号，暂不参与双窗口自动轮换' : '等待当前账号的有效双窗口额度';
    else if (limit) policy = limit;
    else if (current.low && !alternative) {
      if (prefs.apiFallback && prefs.fallbackMode !== 'off') {
        if (!allLow) {
          policy = '当前额度低，但仍有账号额度未知或过期，暂不切 API 保底';
        } else if (!isFallbackReady()) {
          if (prefs.fallbackMode === 'openai-relay') {
            policy = !configState.fallbackAuthReady
              ? '所有可用账号已低于阈值，请先准备 ~/.codex/auth.api-fallback.json'
              : '所有可用账号已低于阈值，请先在设置中填写 API 网关地址';
          } else if (prefs.fallbackMode === 'custom-provider') {
            policy = '所有可用账号已低于阈值，请先在上方选定自定义保底 Provider';
          } else {
            policy = '所有可用账号已低于阈值，但 System Default 当前不是 API Key 登录';
          }
        } else {
          policy = `所有可用账号额度均低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），等待切 API 保底`;
        }
      } else {
        policy = '当前额度低，暂无可切换且额度充足的备用账号';
      }
    } else if (chooseAutomaticTarget({ current, alternative }, activeSince, at, autoTargetOptions())) {
      policy = '已找到符合轮换条件的账号，等待下一次自动检查';
    } else if (prefs.switchStrategy === 'low-and-expiry') {
      policy = `监控中：5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}% 切换，24h 临期号出现可提前抢占`;
    } else {
      policy = `监控中：5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}% 提前切换，满 ${prefs.upgradeMinutes} 分钟有更高分才切换`;
    }

    const recommendedId = !error && !limit && !raw?.identityUnavailable && best && !best.active ? best.id : null;
    const recommendation = error ? '账号读取失败，无法推荐。'
      : !raw ? '正在读取 Codex 账号。'
      : !accounts.length ? (inApiMode ? '当前处于 API 模式，尚无 OAuth 托管账号。' : '所选来源尚未保存 Codex 账号。')
      : inApiMode ? (
        providerStatus.activeFallbackKind === 'external-provider'
          ? `当前为外部 Provider（${providerStatus.providerLabel}），插件不自动切回。`
          : !autoFallbackActive ? '当前处于手动 API 模式，可随时点击「切回账号模式」。'
            : best ? '已处于自动 API 保底模式；已有账号额度恢复。'
              : '当前处于自动 API 保底模式，暂无额度充足的可用账号。'
      )
      : raw.identityUnavailable ? '未识别到当前 Codex 登录账号，暂停切换。'
      : limit ?? (!best ? '暂无可切换且额度充足的账号。'
        : best.active ? '当前账号评分最高，无需立即切换。' : null);

    return {
      platform: 'codex',
      revision,
      checkedAt,
      syncedAt: checkedAt,
      quotaUpdatedAt: raw?.latestQuotaUpdatedAt ?? null,
      refreshPolicy: refreshPolicyText(),
      error,
      switching,
      paused,
      auto: prefs.auto,
      automationMode: prefs.automationMode,
      masked: prefs.masked,
      source: prefs.source,
      cockpitActiveRefresh: prefs.cockpitActiveRefresh,
      fallbackMode: prefs.fallbackMode,
      fallbackProvider: prefs.fallbackProvider,
      fallbackBaseUrl: prefs.fallbackBaseUrl,
      resolvedRelayBaseUrl: resolveRelayBaseUrl(prefs, configState),
      fallbackAuthReady: Boolean(configState.fallbackAuthReady),
      fallbackModel: prefs.fallbackModel,
      customProviders: configState.customProviders,
      currentConfigProvider: configState.modelProvider,
      currentConfigBaseUrl: configState.openaiBaseUrl,
      currentConfigModel: configState.model,
      apiFallback: prefs.apiFallback,
      autoFallbackActive,
      autoRedeemExpiringCredit: prefs.autoRedeemExpiringCredit,
      preferCreditBeforeApi: prefs.preferCreditBeforeApi,
      creditMaxDaysBeforeApi: prefs.creditMaxDaysBeforeApi,
      autoContinue: prefs.autoContinue,
      autoRedeemWindowMinutes: Math.round(AUTO_REDEEM_WINDOW_MS / 60_000),
      apiFallbackStats: (() => {
        const stats = prefs.apiFallbackStats ?? { totalMs: 0, sessionStartedAt: null, entries: 0 };
        const activeMs = !cockpitManaged && providerStatus.mode === 'api' && Number.isFinite(stats.sessionStartedAt)
          ? Math.max(0, at - stats.sessionStartedAt)
          : 0;
        return {
          totalMs: (stats.totalMs || 0) + activeMs,
          activeMs,
          sessionStartedAt: (!cockpitManaged && providerStatus.mode === 'api') ? stats.sessionStartedAt : null,
          entries: stats.entries || 0,
        };
      })(),
      providerMode: providerStatus.mode,
      activeFallbackKind: providerStatus.activeFallbackKind,
      providerLabel: providerStatus.providerLabel,
      providerError: providerStatus.error,
      relayActive: Boolean(relay.status().running),
      relayPort: relay.status().port,
      systemDefaultApiKey: Boolean(raw?.systemDefaultApiKey),
      systemDefaultAuthKind: raw?.systemDefault?.authKind ?? null,
      allLow,
      identityUnavailable: raw?.identityUnavailable === true,
      wslCount: raw?.wslCount ?? 0,
      unswitchableCount,
      cockpitManaged,
      cockpitManagedPort: cockpitManaged ? localAccessState?.port ?? null : null,
      localAccess: localAccessState
        ? {
            enabled: Boolean(localAccessState.enabled),
            port: localAccessState.port ?? null,
            accountIds: [...(localAccessState.accountIds || [])],
            customRoutingRules: localAccessState.customRoutingRules || [],
            accountModelRules: localAccessState.accountModelRules || [],
          }
        : null,
      noFallbackLowAlert,
      iq: iqSnap,
      q1: q1Snap,
      iqLogs: [...iqLogs],
      unsyncedCockpitCount: !cockpitManaged && prefs.source === 'cockpit'
        ? accounts.filter((account) => {
            const rawEntry = raw?.accounts.find((item) => item.id === account.id);
            return rawEntry?.unswitchableReason === 'not_in_orca';
          }).length
        : 0,
      diagnostics: buildDiagnostics(providerStatus, ranked, cockpitManaged),
      lastSwitchNotice: lastSwitchNotice
        ? { id: lastSwitchNotice.id, text: prefs.masked ? (lastSwitchNotice.maskedText ?? lastSwitchNotice.text) : lastSwitchNotice.text }
        : null,
      poolSummary,
      switchHistory: historyStore.project(raw?.accounts, prefs.masked),
      intervalSeconds: POLL_SECONDS,
      lowQuota: prefs.fiveHourLow,
      fiveHourLow: prefs.fiveHourLow,
      weeklyLow: prefs.weeklyLow,
      switchStrategy: prefs.switchStrategy,
      upgradeMinutes: prefs.upgradeMinutes,
      policy,
      recommendedId: cockpitManaged ? null : recommendedId,
      recommendation: cockpitManaged ? '当前由 Cockpit 托管路由，请使用「加池/移池」调整服务池。' : recommendation,
      nextId: cockpitManaged ? null : (!error && !raw?.identityUnavailable && current ? alternative?.id ?? null : null),
      accounts: annotatedAccounts,
    };
  }

  function publish() {
    if (disposed) return;
    revision++;
    const state = snapshot();
    orca.panels.post('codex.changed', state);
    statusQueue = statusQueue.then(async () => {
      if (disposed || state.revision !== revision) return;
      const current = state.accounts.find((account) => account.active);
      const inApiMode = state.providerMode === 'api';
      const label = state.error ? '读取失败'
        : state.cockpitManaged ? `托管 :${state.cockpitManagedPort ?? ''}`
        : inApiMode ? (state.providerLabel || 'API 模式')
        : state.checkedAt === null ? '读取中' : current?.label ?? '无当前账号';
      const quota = !inApiMode && !state.error && current?.fiveHour?.valid ? ` · 5h ${current.fiveHour.remaining}%` : '';
      const text = `Codex：${label.slice(0, 28)}${quota}`.slice(0, 64);
      const tooltip = `Codex：${label.slice(0, 80)}${quota} · ${state.policy}`.slice(0, 256);
      await orca.host.call('statusBar.update', {
        id: 'codex-status',
        text,
        tooltip,
        tone: state.error || current?.low || inApiMode ? 'warning' : 'neutral',
      });
    }).catch(() => orca.log('无法更新 Codex 状态栏。'));
  }

  function observe(result, at) {
    if (!result.activeAccountId) activeSince = null;
    else if (result.activeAccountId !== raw?.activeAccountId) activeSince = at;
    raw = result;
  }

  function accept(result) {
    const at = now();
    observe(result, at);
    checkedAt = at;
    error = null;
  }

  async function readOrcaFull() {
    try { return parseCodexOrcaSnapshot(await run(LIST_ALL)); } catch { return null; }
  }

  async function readAccounts(refreshQuota = false, forceQuota = false) {
    const useCockpitSource = prefs.source === 'cockpit' || isCockpitManaged();
    try {
      let result;
      if (useCockpitSource) {
        const orcaSnapshot = await readOrcaFull();
        if (disposed) return false;
        const activeRow = orcaSnapshot?.accounts.find((item) => item.id === orcaSnapshot.activeAccountId) ?? null;
        const cockpit = await readCockpit({
          activeEmail: normalizedEmail(activeRow?.email) || null,
          activeWorkspaceLabel: activeRow?.workspaceLabel ?? null,
          refresh: refreshQuota,
          force: forceQuota,
          allowActiveRefresh: prefs.cockpitActiveRefresh,
        });
        result = withCodexOrcaIdentity(cockpit, orcaSnapshot);
      } else {
        result = parseCodexOrcaSnapshot(await run(LIST_ALL));
      }
      if (!disposed) accept(result);
      return !disposed;
    } catch (err) {
      if (disposed) return false;
      const message = err instanceof CockpitError ? err.message
        : useCockpitSource ? '无法读取 Cockpit Codex 账号。' : explain(err, '无法读取 Orca Codex 账号。');
      if (error !== message) orca.log(message);
      error = message;
      return false;
    }
  }

  function exclusive(fn) {
    const task = Promise.resolve().then(fn).finally(() => {
      operation = null;
      publish();
    });
    operation = task;
    return task;
  }

  function notify(title, body) {
    if (config.notifications_enabled === false) return;
    void Promise.resolve().then(() => orca.host.call('notifications.show', { title, body }))
      .catch(() => orca.log('无法发送 Codex 账号切换通知。'));
  }

  function formatCodexSwitchNotice(label) {
    return `已切换 Codex 至 ${label}。新聊天与新终端立即生效；已打开的原生聊天将在下次发消息时自动迁移至新账号，已运行终端可按 Orca 提示重启。`;
  }

  async function select(targetId, automatically, { skipNotify = false, recovering = false, reason = null } = {}) {
    const cockpitMode = prefs.source === 'cockpit';
    const target = raw?.accounts.find(({ id }) => id === targetId);
    if (!target) return refusal('找不到所选 Codex 账号。');
    if (!target.switchable || !target.orcaAccountArg) {
      return refusal('该 Codex 账号暂未关联到 Orca 宿主槽位，无法切换。');
    }
    const fromAccount = raw.accounts.find((item) => item.id === raw.activeAccountId) ?? null;
    const fromId = fromAccount?.id ?? raw.activeAccountId ?? null;
    const fromEmail = fromAccount?.email ?? null;
    const targetArg = target.orcaAccountArg;
    switching = true;
    publish();
    try {
      if (cockpitMode && automatically) {
        const orcaFresh = await readOrcaFull();
        if (disposed) return refusal('插件已停止。');
        const checked = withCodexOrcaIdentity(raw, orcaFresh);
        const freshTargetArg = checked.accounts.find(({ id }) => id === targetId)?.orcaAccountArg;
        // During API-fallback recovery we just restored ~/.codex/auth.json from API key back to OAuth,
        // so checked.activeAccountId legitimately changes from API/null to the restored OAuth account.
        if ((!recovering && checked.activeAccountId !== raw.activeAccountId) || freshTargetArg !== targetArg) {
          observe(checked, now());
          return refusal('Codex 本机选中账号已变化，请刷新后重试。');
        }
        const at = now();
        const rankedChecked = rankAccounts(checked, at, rankingOptions());
        if (recovering) {
          const targetStillHealthy = rankedChecked.accounts.some((acc) => acc.id === targetId && acc.switchable && acc.valid && !acc.low);
          if (!targetStillHealthy) {
            return refusal('Codex 目标恢复账号额度已变化，已取消自动切回。');
          }
        } else {
          const expectedId = chooseAutomaticTarget(rankedChecked, activeSince, at, autoTargetOptions())?.id;
          if (expectedId !== targetId) {
            return refusal('Codex 额度状态已变化，已取消自动切换。');
          }
        }
      }
      const selection = await run(['account', 'select', '--agent', 'codex', '--account', targetArg, '--json']);
      if (disposed) return refusal('插件已停止。');
      const verified = parseCodexSelectResult(selection);
      const expectedHostId = targetArg === 'system' ? null : targetArg;
      if (verified.activeHostId !== expectedHostId) {
        throw new OrcaFailure('Orca 未确认目标 Codex 账号已激活。');
      }
      await readAccounts(false, false);
      safety.recordSwitch(now());
      if (!recovering) {
        historyStore.append({
          kind: automatically ? 'auto' : 'manual',
          fromId,
          fromEmail,
          toId: targetId,
          toEmail: target.email ?? null,
          reason: reason || (automatically ? '自动轮换切换' : '面板手动切换'),
          success: true,
        });
      }
      const targetIndex = Math.max(0, raw.accounts.findIndex((item) => item.id === targetId));
      const maskedLabel = accountDisplayFallback(targetIndex, target.isSystemDefault);
      const rawLabel = formatCodexLabel(target, targetIndex, false);
      lastSwitchNotice = {
        id: ++noticeSeq,
        text: formatCodexSwitchNotice(rawLabel),
        maskedText: formatCodexSwitchNotice(maskedLabel),
      };
      if (automatically && !skipNotify) {
        notify('已自动切换 Codex 账号', formatCodexSwitchNotice(prefs.masked ? maskedLabel : rawLabel));
      }
      if (prefs.autoContinue) {
        void autoContinuer.trigger({ reason: '切换 Codex 账号' });
      }
      return { success: true };
    } catch (err) {
      paused = true;
      const rechecked = !disposed ? await readOrcaFull() : null;
      const expectedHostId = targetArg === 'system' ? null : targetArg;
      const committed = Boolean(rechecked && rechecked.rawActiveHostId === expectedHostId);
      if (!disposed) await readAccounts(false, false);
      const status = committed
        ? '重新读取时 Orca 已保存目标账号，但配置同步或命令回执未确认。'
        : rechecked ? '重新读取时目标不是当前账号。' : '无法确认当前 Codex 账号。';
      const message = `${explain(err, 'Codex 切换命令未确认成功。')}${status}`;
      if (!disposed) {
        orca.log(message);
        historyStore.append({
          kind: 'error',
          fromId,
          fromEmail,
          toId: targetId,
          toEmail: target.email ?? null,
          reason: reason ? `${reason}（失败：${message}）` : message,
          success: false,
        });
      }
      return { success: false, reason: message, committed };
    } finally {
      switching = false;
    }
  }

  async function switchToApiMode(automatically, { reason = null } = {}) {
    if (prefs.fallbackMode === 'off') {
      return refusal('Codex API 保底未配置，请先选择「自定义 Provider」或「System Default API」。');
    }
    const activeAccount = raw?.accounts?.find((item) => item.id === raw?.activeAccountId) ?? null;
    const fromId = activeAccount?.id ?? raw?.activeAccountId ?? null;
    const fromEmail = activeAccount?.email ?? null;
    switching = true;
    publish();
    try {
      if (prefs.fallbackMode === 'system-default-api') {
        if (!raw?.systemDefaultApiKey) {
          return refusal('当前 System Default（~/.codex）不是 API Key 登录，已拒绝切换以保护你的 OAuth 登录。');
        }
        const selection = await run(['account', 'select', '--agent', 'codex', '--account', 'system', '--json']);
        if (disposed) return refusal('插件已停止。');
        const verified = parseCodexSelectResult(selection);
        if (verified.activeHostId !== null) {
          throw new OrcaFailure('Orca 未确认切回 System Default API 槽位。');
        }
        await savePrefs({ ...prefs, autoFallbackActive: automatically });
        await readAccounts(false, false);
        const text = '已切至 System Default（API Key）保底模式。新会话立即生效，已打开的原生聊天将在下次发消息时自动迁移。';
        lastSwitchNotice = { id: ++noticeSeq, text };
        historyStore.append({
          kind: automatically ? 'api_fallback' : 'provider_manual',
          fromId,
          fromEmail,
          toId: 'mode:system-api',
          toEmail: null,
          reason: reason || (automatically
            ? `所有可用 Codex 账号低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），切至 System Default API`
            : '手动切至 System Default API 保底'),
          success: true,
        });
        if (automatically) {
          safety.recordSwitch(now());
          notify('Codex 已自动切至 API 保底', text);
        }
        if (prefs.autoContinue) {
          void autoContinuer.trigger({ reason: '切入 Codex System API 保底' });
        }
        return { success: true };
      }

      // openai-relay or custom-provider mode: patch ~/.codex + switch Orca to `system`.
      // `openai-relay` keeps model_provider="openai", runs a local loopback HTTP SSE relay (rejecting WebSocket
      // upgrades with 426 so Codex falls back cleanly to HTTP SSE), points openai_base_url at the local relay,
      // and swaps auth.json atomically so BOTH resumed chats and new chats work reliably against third-party relays.
      const isRelay = prefs.fallbackMode === 'openai-relay';
      const previousHostId = raw?.rawActiveHostId ?? null;
      const bounceArg = previousHostId === null
        ? (raw?.accounts?.find((item) => item.switchable && !item.isSystemDefault && item.orcaAccountArg)?.orcaAccountArg ?? null)
        : null;
      let applied;
      let startedRelayHere = false;
      if (isRelay) {
        const targetUrl = resolveRelayBaseUrl(prefs, configState);
        if (!targetUrl) {
          throw new OrcaFailure('请先配置有效的 API 网关地址（以 http:// 或 https:// 开头）。');
        }
        const wasRunning = relay.status().running;
        const relayInfo = await relay.ensureStarted(targetUrl, {
          preferredPort: prefs.fallbackOrigin?.localProxyPort ?? undefined,
        });
        startedRelayHere = !wasRunning;
        try {
          applied = applyOpenAiRelayFallback(codexConfigPath, {
            fallbackBaseUrl: relayInfo.localBaseUrl,
            targetBaseUrl: targetUrl,
            localProxyPort: relayInfo.port,
            fallbackModel: prefs.fallbackModel,
            savedOrigin: prefs.fallbackOrigin,
            previousAccountId: previousHostId,
            now,
          });
        } catch (applyErr) {
          if (startedRelayHere) await relay.stop();
          throw applyErr;
        }
      } else {
        applied = applyCustomProviderFallback(codexConfigPath, {
          fallbackProvider: prefs.fallbackProvider,
          fallbackModel: prefs.fallbackModel,
          savedOrigin: prefs.fallbackOrigin,
          previousAccountId: previousHostId,
          now,
        });
      }
      const { state, origin } = applied;
      configState = state;

      let switchedHome = false;
      if (previousHostId !== null || bounceArg) {
        try {
          if (bounceArg) {
            await run(['account', 'select', '--agent', 'codex', '--account', bounceArg, '--json']);
            if (disposed) return refusal('插件已停止。');
          }
          const selection = await run(['account', 'select', '--agent', 'codex', '--account', 'system', '--json']);
          if (disposed) return refusal('插件已停止。');
          const verified = parseCodexSelectResult(selection);
          if (verified.activeHostId !== null) {
            throw new OrcaFailure('Orca 未确认切至系统默认（API）目录。');
          }
          switchedHome = true;
        } catch (selectErr) {
          let committed = false;
          try {
            committed = parseCodexOrcaSnapshot(await run(LIST_ALL)).rawActiveHostId === null;
          } catch { /* Treat unreadable state as uncommitted for rollback safety. */ }
          if (committed) {
            await savePrefs({
        ...prefs,
        autoFallbackActive: automatically,
        fallbackOrigin: origin,
        apiFallbackStats: normalizeApiStats(prefs.apiFallbackStats, true, now()),
      });
            await readAccounts(false, false);
          } else {
            try {
              const rolled = isRelay
                ? restoreOpenAiRelayFallback(codexConfigPath, origin)
                : restoreCustomProviderFallback(codexConfigPath, origin);
              configState = rolled.state;
              if (startedRelayHere) await relay.stop();
            } catch { /* Preserve primary select error. */ }
          }
          throw selectErr;
        }
      }

      await savePrefs({
        ...prefs,
        autoFallbackActive: automatically,
        fallbackOrigin: origin,
        apiFallbackStats: normalizeApiStats(prefs.apiFallbackStats, true, now()),
      });
      if (switchedHome) await readAccounts(false, false);
      const modelNote = origin.appliedModel ? `（模型：${origin.appliedModel}）` : '';
      const targetName = isRelay ? formatHostLabel(origin.targetBaseUrl || origin.appliedBaseUrl) : origin.appliedProvider;
      const text = isRelay
        ? (switchedHome
          ? `已切至 API 网关保底（${targetName}）${modelNote}并切至 Orca「系统默认」；新老空闲会话将在下次发消息时自动迁移重启走 API。`
          : `已切至 API 网关保底（${targetName}）${modelNote}（暂无托管账号可触发热切换，已打开的会话请重开生效）。`)
        : (switchedHome
          ? `已切至自定义 Provider「${targetName}」${modelNote}并将 Orca 切到「系统默认」；新会话立即生效，已打开的空闲聊天将在下次发消息时自动迁移并重启生效。`
          : `已将 ~/.codex/config.toml 切至自定义 Provider「${targetName}」${modelNote}（暂无托管账号可触发热切换，已打开的会话请重开生效）。`);
      lastSwitchNotice = { id: ++noticeSeq, text };
      historyStore.append({
        kind: automatically ? 'api_fallback' : 'provider_manual',
        fromId,
        fromEmail,
        toId: 'mode:api',
        toEmail: null,
        reason: reason || (automatically
          ? `所有可用 Codex 账号低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），切至 ${isRelay ? `API 网关「${targetName}」` : `自定义 Provider「${targetName}」`}`
          : `手动切至 ${isRelay ? `API 网关「${targetName}」` : `自定义 Provider「${targetName}」`}`),
        success: true,
      });
      if (automatically) {
        safety.recordSwitch(now());
        notify(isRelay ? 'Codex 已自动切至 API 网关保底' : 'Codex 已自动切至自定义 Provider 保底', text);
      }
      if (prefs.autoContinue) {
        void autoContinuer.trigger({ reason: '切入 Codex API 保底' });
      }
      return { success: true };
    } catch (err) {
      if (automatically) paused = true;
      const message = explain(err, '无法切入 Codex API 保底模式。');
      if (!disposed) {
        orca.log(message);
        historyStore.append({
          kind: 'error',
          fromId,
          fromEmail,
          toId: prefs.fallbackMode === 'system-default-api' ? 'mode:system-api' : 'mode:api',
          toEmail: null,
          reason: message,
          success: false,
        });
      }
      return refusal(message);
    } finally {
      switching = false;
    }
  }

  async function recoverToAccountMode(best, automatically) {
    const providerStatus = resolveProviderStatus();
    if (providerStatus.activeFallbackKind === 'external-provider') {
      return refusal(`当前 ~/.codex/config.toml 为外部手动配置的 Provider（${providerStatus.providerLabel}），插件不会自动覆盖。`);
    }
    if (providerStatus.activeFallbackKind === 'system-default-api') {
      const target = best ?? raw?.accounts.find((item) => item.switchable && !item.isSystemDefault);
      if (!target) return refusal('没有可切回的 Codex 托管账号。');
      const switched = await select(target.id, automatically, { skipNotify: true, recovering: true });
      if (!switched?.success) return switched;
      await savePrefs({ ...prefs, autoFallbackActive: false });
      const idx = Math.max(0, raw.accounts.findIndex((item) => item.id === target.id));
      const label = formatCodexLabel(target, idx, prefs.masked);
      historyStore.append({
        kind: 'api_recover',
        fromId: 'mode:system-api',
        fromEmail: null,
        toId: target.id,
        toEmail: target.email ?? null,
        reason: automatically
          ? `检测到 Codex 账号额度恢复（5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}%），自动切回托管账号`
          : '手动从 System Default API 切回托管账号',
        success: true,
      });
      const formatNotice = (name) => `已从 System Default API 切回 Codex 托管账号 ${name}。新会话立即生效，已打开的原生聊天将在下次发消息时迁移。`;
      lastSwitchNotice = {
        id: ++noticeSeq,
        text: formatNotice(formatCodexLabel(target, idx, false)),
        maskedText: formatNotice(accountDisplayFallback(idx, target.isSystemDefault)),
      };
      if (automatically) notify('Codex 已自动切回账号模式', formatNotice(label));
      return { success: true };
    }

    // openai-relay or custom-provider restore path (with user-edit check & re-read-before-rollback safety!)
    const originBefore = prefs.fallbackOrigin;
    const isRelayOrigin = originBefore?.kind === 'openai-relay' || providerStatus.activeFallbackKind === 'openai-relay';
    switching = true;
    publish();
    let restored;
    try {
      restored = isRelayOrigin
        ? restoreOpenAiRelayFallback(codexConfigPath, originBefore)
        : restoreCustomProviderFallback(codexConfigPath, originBefore);
      configState = restored.state;
    } catch (err) {
      switching = false;
      if (automatically) paused = true;
      const message = explain(err, '无法恢复 ~/.codex 配置。');
      historyStore.append({
        kind: 'error',
        fromId: 'mode:api',
        fromEmail: null,
        toId: best?.id ?? null,
        toEmail: best?.email ?? null,
        reason: message,
        success: false,
      });
      return refusal(message);
    }
    switching = false;

    if (restored.userModified) {
      if (isRelayOrigin) await relay.stop();
      await savePrefs({ ...prefs, autoFallbackActive: false, fallbackOrigin: null });
      const text = isRelayOrigin
        ? '检测到 ~/.codex/config.toml 的 openai_base_url 已被手动修改，已取消自动覆盖并清除插件保底状态。'
        : `检测到 ~/.codex/config.toml 已被手动修改为「${configState.modelProvider ?? '默认'}」，已取消自动覆盖并清除插件保底状态。`;
      lastSwitchNotice = { id: ++noticeSeq, text };
      return refusal(text);
    }

    const currentHostId = raw?.rawActiveHostId ?? null;
    let recoveryTarget = (best && best.switchable && best.orcaId !== currentHostId) ? best : null;
    if (!recoveryTarget) {
      const prevId = originBefore?.previousAccountId;
      const prevMatch = prevId
        ? raw?.accounts?.find((item) => item.switchable && !item.isSystemDefault && (item.orcaId === prevId || item.id === prevId))
        : null;
      if (prevMatch && prevMatch.orcaId !== currentHostId) {
        recoveryTarget = prevMatch;
      } else if (currentHostId === null) {
        recoveryTarget = raw?.accounts?.find((item) => item.switchable && !item.isSystemDefault) ?? null;
      }
    }

    if (recoveryTarget) {
      const switched = await select(recoveryTarget.id, automatically, { skipNotify: true, recovering: true });
      if (!switched?.success) {
        if (switched?.reason) orca.log(`Codex 自动恢复切回账号失败：${switched.reason}`);
        // Problem 5 fix: ONLY roll back config/auth if Orca did NOT commit the account switch!
        if (!switched?.committed && originBefore) {
          try {
            const rolled = isRelayOrigin
              ? applyOpenAiRelayFallback(codexConfigPath, {
                  fallbackBaseUrl: originBefore.appliedBaseUrl,
                  targetBaseUrl: originBefore.targetBaseUrl,
                  localProxyPort: originBefore.localProxyPort,
                  fallbackModel: originBefore.appliedModel,
                  savedOrigin: originBefore,
                  now,
                })
              : applyCustomProviderFallback(codexConfigPath, {
                  fallbackProvider: originBefore.appliedProvider,
                  fallbackModel: originBefore.appliedModel,
                  savedOrigin: originBefore,
                  now,
                });
            configState = rolled.state;
          } catch { /* Preserve primary select error as refusal. */ }
        } else {
          // Orca already saved the new account selection; keep restored OAuth config and pause automation.
          if (isRelayOrigin) await relay.stop();
          await savePrefs({ ...prefs, autoFallbackActive: false, fallbackOrigin: null });
        }
        return switched;
      }
    } else if (currentHostId) {
      // Already on a managed account (e.g. upgraded from older plugin): re-select it so Orca mirrors restored config.toml.
      try {
        await run(['account', 'select', '--agent', 'codex', '--account', currentHostId, '--json']);
        await readAccounts(false, false);
      } catch { /* Config is already restored; next launch mirrors it as well. */ }
      if (automatically) safety.recordSwitch(now());
    } else if (automatically) {
      safety.recordSwitch(now());
    }

    if (isRelayOrigin) await relay.stop();
    await savePrefs({
      ...prefs,
      autoFallbackActive: false,
      fallbackOrigin: null,
      apiFallbackStats: normalizeApiStats(prefs.apiFallbackStats, false, now()),
    });
    const targetAccount = recoveryTarget ?? best ?? raw?.accounts?.find((item) => item.id === raw?.activeAccountId) ?? null;
    const idx = targetAccount ? Math.max(0, raw.accounts.findIndex((item) => item.id === targetAccount.id)) : 0;
    historyStore.append({
      kind: 'api_recover',
      fromId: 'mode:api',
      fromEmail: null,
      toId: targetAccount?.id ?? null,
      toEmail: targetAccount?.email ?? null,
      reason: automatically
        ? `检测到 Codex 账号额度恢复（5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}%），已还原 ${isRelayOrigin ? 'openai_base_url 与 auth.json' : 'config.toml'}`
        : `手动还原 ${isRelayOrigin ? '~/.codex 配置与 auth.json' : '~/.codex/config.toml'} 并切回账号模式`,
      success: true,
    });
    const formatNotice = (name) => isRelayOrigin
      ? `已还原 ~/.codex/config.toml 与 OAuth auth.json 并切回 Codex 账号模式${name ? `（${name}）` : ''}。`
      : `已还原 ~/.codex/config.toml（model_provider: ${configState.modelProvider ?? '默认'}）并切回 Codex 账号模式${name ? `（${name}）` : ''}。`;
    const rawName = targetAccount ? formatCodexLabel(targetAccount, idx, false) : '';
    const maskedName = targetAccount ? accountDisplayFallback(idx, targetAccount.isSystemDefault) : '';
    lastSwitchNotice = {
      id: ++noticeSeq,
      text: formatNotice(rawName),
      maskedText: formatNotice(maskedName),
    };
    if (automatically) {
      notify('Codex 已自动切回账号模式', formatNotice(prefs.masked ? maskedName : rawName));
    }
    return { success: true };
  }

  async function executeRedeemResetCredit(account, { automatically = false, ledgerKey = null, reason = '' } = {}) {
    if (!account) return refusal('找不到目标 Codex 账号。');
    if (!account.switchable || !account.orcaAccountArg) {
      return refusal('该 Codex 账号未绑定本机 Orca 目录，无法兑换重置券。');
    }
    if (!(account.resetCredits?.availableCount > 0)) {
      return refusal('该 Codex 账号当前没有可用的重置券。');
    }
    const idx = Math.max(0, (raw?.accounts ?? []).findIndex((item) => item.id === account.id));
    const rawName = formatCodexLabel(account, idx, false);
    const maskedName = accountDisplayFallback(idx, account.isSystemDefault);
    const displayName = prefs.masked ? maskedName : rawName;

    let idempotencyKey = randomUUID();
    let prevAttempts = 0;
    if (ledgerKey) {
      const existing = resetLedger[ledgerKey];
      if (existing?.idempotencyKey) idempotencyKey = existing.idempotencyKey;
      prevAttempts = Number.isFinite(existing?.attempts) ? existing.attempts : 0;
      await saveResetLedger({
        ...resetLedger,
        [ledgerKey]: { idempotencyKey, status: 'pending', outcome: null, attempts: prevAttempts + 1, at: now() },
      });
    }

    switching = true;
    publish();
    try {
      const codexHomePath = resolveAccountHome(account.orcaAccountArg, { env, codexConfigPath });
      const { outcome } = await redeemResetCredit({ codexHomePath, idempotencyKey, env });
      if (disposed) return refusal('插件已停止。');
      const redeemAt = now();
      if (ledgerKey) {
        await saveResetLedger({
          ...resetLedger,
          [ledgerKey]: { idempotencyKey, accountId: account.id, status: 'done', outcome, attempts: prevAttempts + 1, at: redeemAt },
        });
      }
      if (outcome === 'reset' || outcome === 'alreadyRedeemed') {
        lastCreditRedeemedByAccount[account.id] = redeemAt;
        if (!ledgerKey) {
          await saveResetLedger({
            ...resetLedger,
            [`manual:${account.id}:${redeemAt}`]: { idempotencyKey, accountId: account.id, status: 'done', outcome, attempts: 1, at: redeemAt },
          });
        }
        await readAccounts(true, true);
        const verb = outcome === 'reset' ? '消耗 1 张重置券并重置额度' : '确认重置券已兑换';
        const fmt = (name) => `${automatically ? '重置券即将过期，已自动' : '已'}为 ${name} ${verb}。`;
        lastSwitchNotice = { id: ++noticeSeq, text: fmt(rawName), maskedText: fmt(maskedName) };
        historyStore.append({
          kind: 'reset_credit',
          fromId: account.id,
          fromEmail: account.email ?? null,
          toId: account.id,
          toEmail: account.email ?? null,
          reason: reason || (automatically ? '重置券距过期不足 10 分钟且额度未满，自动兑换防浪费' : '手动点击确认兑换 1 张重置券'),
          success: true,
        });
        if (automatically) notify('Codex 已自动兑换即将过期的重置券', fmt(displayName));
        return { success: true, outcome, message: fmt(displayName) };
      }
      if (outcome === 'nothingToReset') {
        const msg = `${displayName} 当前额度已满，无需重置（未消耗重置券）。`;
        if (!automatically) {
          lastSwitchNotice = {
            id: ++noticeSeq,
            text: `${rawName} 当前额度已满，无需重置（未消耗重置券）。`,
            maskedText: `${maskedName} 当前额度已满，无需重置（未消耗重置券）。`,
          };
        }
        return { success: true, outcome, message: msg };
      }
      return refusal(`${displayName} 当前没有可用的重置券。`);
    } catch (err) {
      const message = explain(err, '兑换 Codex 重置券失败。');
      if (ledgerKey) {
        const exhausted = prevAttempts + 1 >= MAX_AUTO_REDEEM_ATTEMPTS;
        await saveResetLedger({
          ...resetLedger,
          [ledgerKey]: {
            idempotencyKey,
            status: exhausted ? 'failed' : 'pending',
            outcome: null,
            attempts: prevAttempts + 1,
            at: now(),
          },
        });
      }
      if (!disposed) {
        orca.log(message);
        historyStore.append({
          kind: 'error',
          fromId: account.id,
          fromEmail: account.email ?? null,
          toId: account.id,
          toEmail: account.email ?? null,
          reason: message,
          success: false,
        });
      }
      return refusal(message);
    } finally {
      switching = false;
    }
  }

  function manualRedeemResetCredit(targetId) {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换 Codex 账号，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncConfigState();
      if (!raw) await readAccounts(false, false);
      if (disposed || !raw) return refusal(error ?? '无法读取 Codex 账号。');
      const account = raw.accounts.find((item) => item.id === targetId);
      return executeRedeemResetCredit(account, { automatically: false });
    });
  }

  function refresh(checkAuto, forceQuota = false) {
    if (operation) return operation.then(snapshot);
    if (saving || disposed) return Promise.resolve(snapshot());
    return exclusive(async () => {
      await ready;
      syncConfigState();
      // STOP-PATCH #2: revoke stale OAuth watermark immediately when leaving managed mode (before readAccounts!).
      if (!isCockpitManaged() && q1Monitor?.syncStandbyWithOAuthPool) {
        try {
          await q1Monitor.syncStandbyWithOAuthPool({ cockpitManaged: false, fresh: false });
        } catch { /* Non-fatal */ }
      }
      if (prefs.fallbackOrigin?.kind === 'openai-relay' && isOriginStillActive(prefs.fallbackOrigin, configState) && !relay.status().running) {
        const updatedOrigin = await ensureRelayForActiveOrigin(prefs.fallbackOrigin, prefs.fallbackBaseUrl);
        if (updatedOrigin !== prefs.fallbackOrigin && !disposed) {
          await savePrefs({ ...prefs, fallbackOrigin: updatedOrigin });
        }
      }
      if (disposed) return;
      const readOk = await readAccounts(true, forceQuota);
      if (disposed) return;
      // STOP-PATCH #8: Step 1 -> read-only refresh target binding & membership; Step 2 -> sync fresh OAuth watermark & run controlled writes/retries.
      if (readOk && isCockpitManaged() && q1Monitor?.refreshPoolStateIfStale) {
        try {
          await q1Monitor.refreshPoolStateIfStale(forceQuota ? 0 : 15_000, { runPending: false });
        } catch { /* Non-fatal; q1Monitor already records sanitized errors. */ }
      }
      if (q1Monitor?.syncStandbyWithOAuthPool) {
        try {
          const managedNow = isCockpitManaged();
          const atSync = now();
          if (!readOk || !managedNow || !raw || error) {
            await q1Monitor.syncStandbyWithOAuthPool({ cockpitManaged: managedNow, fresh: false });
          } else {
            const rankedSync = rankAccounts(raw, atSync, rankingOptions());
            const calibration = (typeof getQuotaCalibration === 'function' ? getQuotaCalibration() : null) ?? DEFAULT_QUOTA_CALIBRATION;
            const signal = buildOAuthStandbySignal({
              cockpitManaged: true,
              raw,
              error,
              rankedAccounts: rankedSync.accounts,
              localAccessState,
              iqSnapshot: iqMonitor?.snapshot?.() ?? null,
              checkedAt,
              at: atSync,
              calibration,
            });
            await q1Monitor.syncStandbyWithOAuthPool(signal);
          }
        } catch { /* Non-fatal; never stalls main refresh loop. */ }
      }
      if (!readOk) return;
      if (checkAuto && prefs.autoRedeemExpiringCredit && !saving && !disposed) {
        const atRedeem = now();
        const rankedForCredits = rankAccounts(raw, atRedeem, rankingOptions());
        const enriched = rankedForCredits.accounts.map((item) => {
          const rawEntry = raw.accounts.find((a) => a.id === item.id);
          return { ...item, orcaAccountArg: rawEntry?.orcaAccountArg ?? null, resetCredits: rawEntry?.resetCredits ?? null };
        });
        const expiring = findExpiringResetCreditCandidate(enriched, {
          now: atRedeem,
          windowMs: AUTO_REDEEM_WINDOW_MS,
          getKey: accountKey,
          ledger: resetLedger,
        });
        if (expiring) {
          const rawTarget = raw.accounts.find((a) => a.id === expiring.account.id);
          const minsLeft = Math.max(1, Math.ceil(expiring.msLeft / 60_000));
          await executeRedeemResetCredit(rawTarget, {
            automatically: true,
            ledgerKey: expiring.ledgerKey,
            reason: `重置券将在约 ${minsLeft} 分钟内过期且当前非满额，自动兑换防浪费`,
          });
          if (disposed) return;
        }
      }
      if (isCockpitManaged()) return;
      if (!checkAuto || !prefs.auto || prefs.automationMode !== 'plugin' ||
        paused || saving || configState.error || safety.limitation(now())) return;
      const at = now();
      const ranked = rankAccounts(raw, at, rankingOptions());
      const providerStatus = resolveProviderStatus();
      if (providerStatus.mode === 'api') {
        if (!prefs.autoFallbackActive || !prefs.apiFallback || providerStatus.activeFallbackKind === 'external-provider') return;
        if (ranked.best) await recoverToAccountMode(ranked.best, true);
        return;
      }
      if (raw.identityUnavailable) return;
      const target = chooseAutomaticTarget(ranked, activeSince, at, autoTargetOptions());
      if (target) {
        await select(target.id, true, { reason: describeAutoReason(ranked, target) });
      } else if (prefs.apiFallback && prefs.fallbackMode !== 'off' && ranked.allLow && isFallbackReady()) {
        let redeemedBeforeApi = false;
        if (prefs.preferCreditBeforeApi) {
          const maxDaysMs = prefs.creditMaxDaysBeforeApi > 0 ? prefs.creditMaxDaysBeforeApi * 86_400_000 : Infinity;
          const creditCandidates = ranked.accounts
            .filter((acc) => {
              if (!acc.switchable || acc.excluded) return false;
              const rawAcc = raw.accounts.find((r) => r.id === acc.id);
              const credits = rawAcc?.resetCredits;
              if (!credits || !(credits.availableCount > 0)) return false;
              if (Number.isFinite(maxDaysMs)) {
                if (!Number.isFinite(credits.nextExpiresAt)) return false;
                if (credits.nextExpiresAt - at > maxDaysMs) return false;
              }
              return true;
            })
            .map((acc) => {
              const rawAcc = raw.accounts.find((r) => r.id === acc.id);
              return { rawAcc, expiresAt: rawAcc?.resetCredits?.nextExpiresAt ?? Infinity };
            })
            .sort((a, b) => a.expiresAt - b.expiresAt);

          if (creditCandidates.length > 0) {
            const chosen = creditCandidates[0].rawAcc;
            const res = await executeRedeemResetCredit(chosen, {
              automatically: true,
              reason: '全低切 API 前优先消耗重置券回血',
            });
            if (res?.success && !disposed) {
              redeemedBeforeApi = true;
              if (raw?.activeAccountId !== chosen.id && chosen.switchable) {
                await select(chosen.id, true, { reason: '已兑换重置券回血，切至该账号跳过 API 保底' });
              }
            }
          }
        }
        if (!redeemedBeforeApi && !disposed) {
          await switchToApiMode(true);
        }
      }
    }).then(snapshot);
  }

  function manualSelect(mode, targetId) {
    if (operation || saving) return refusal('正在读取或切换 Codex 账号，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncConfigState();
      if (isCockpitManaged()) {
        return refusal('当前由 Cockpit 托管路由，请使用「加池/移池」或 Cockpit 客户端调整路由。');
      }
      const force = (mode === 'recommended' || mode === 'next') && prefs.source === 'cockpit' && prefs.cockpitActiveRefresh;
      if (disposed || !(await readAccounts(force, force))) return refusal(error ?? '插件已停止。');
      if (saving) return refusal('正在更新偏好，请稍后再试。');
      const limit = safety.limitation(now());
      if (limit) return refusal(limit);
      let reason = '面板指定切换 Codex 账号';
      if (mode === 'recommended') {
        if (!raw.accounts.length) return refusal(prefs.source === 'cockpit' ? '尚未在 Cockpit 中保存 Codex 账号。' : '尚未在 Orca 中保存 Codex 账号。');
        const { best } = rankAccounts(raw, now(), rankingOptions());
        if (!best) return refusal('没有额度数据有效且充足的 Codex 账号。');
        if (best.active) return refusal('当前 Codex 账号已经是最合适的账号。');
        targetId = best.id;
        reason = '点击「切换推荐账号」';
      } else if (mode === 'next') {
        if (!raw.accounts.length) return refusal(prefs.source === 'cockpit' ? '尚未在 Cockpit 中保存 Codex 账号。' : '尚未在 Orca 中保存 Codex 账号。');
        const { alternative } = rankAccounts(raw, now(), rankingOptions());
        if (!alternative) return refusal('当前没有可切换的备用 Codex 候选账号。');
        targetId = alternative.id;
        reason = '点击「换下一号」';
      }
      if (!raw.accounts.some((account) => account.id === targetId)) return refusal('找不到所选 Codex 账号。');
      if (raw.activeAccountId === targetId) return refusal('所选 Codex 账号已是当前账号。');
      return select(targetId, false, { reason });
    });
  }

  function manualSetProvider(targetMode) {
    if (saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    if (targetMode !== 'api' && targetMode !== 'account') return refusal('不支持的计费模式。');
    const waitOp = operation ? operation.catch(() => {}) : Promise.resolve();
    return waitOp.then(() => {
      if (saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
      return exclusive(async () => {
        await ready;
        syncConfigState();
        if (isCockpitManaged()) {
          return refusal('当前由 Cockpit 托管路由，暂不使用插件 API 保底切换。');
        }
        if (configState.error) return refusal(configState.error);
        if (!raw) await readAccounts(false, false);
        if (targetMode === 'account') {
          const ranked = raw ? rankAccounts(raw, now(), rankingOptions()) : null;
          const best = ranked?.best ?? null;
          return recoverToAccountMode(best, false);
        }
        return switchToApiMode(false);
      });
    });
  }

  async function toggleSkip(targetId) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新 Codex 跳过列表。');
    const account = raw?.accounts?.find((item) => item.id === targetId);
    const key = account ? accountKey(account) : null;
    if (!key) return refusal('找不到目标 Codex 账号。');
    const matches = (entry) => entry === key || entry === account.id ||
      (account.orcaId && entry === account.orcaId) ||
      (account.email && entry === normalizedEmail(account.email));
    const wasExcluded = prefs.excludedKeys.some(matches);
    const excludedKeys = wasExcluded
      ? prefs.excludedKeys.filter((entry) => !matches(entry))
      : Array.from(new Set([...prefs.excludedKeys, key]));
    const next = { ...prefs, excludedKeys };
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, next);
      prefs = next;
      publish();
      return { success: true, excluded: !wasExcluded };
    } catch {
      return refusal('无法保存 Codex 跳过设置。');
    } finally {
      saving = false;
    }
  }

  async function clearSwitchHistory() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    try {
      await historyStore.clear();
      publish();
      return { success: true };
    } catch {
      return refusal('无法清空 Codex 切换历史。');
    }
  }

  async function setPreferences(input) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新 Codex 偏好。');
    const next = { ...prefs };
    if (typeof input?.masked === 'boolean') next.masked = input.masked;
    if (typeof input?.auto === 'boolean') next.auto = input.auto;
    if (input?.automationMode === 'plugin' || input?.automationMode === 'orca-native') {
      next.automationMode = input.automationMode;
    }
    if (typeof input?.cockpitActiveRefresh === 'boolean') next.cockpitActiveRefresh = input.cockpitActiveRefresh;
    if (input?.fallbackMode === 'off' ||
      input?.fallbackMode === 'openai-relay' ||
      input?.fallbackMode === 'custom-provider' ||
      input?.fallbackMode === 'system-default-api') {
      next.fallbackMode = input.fallbackMode;
      if (next.fallbackMode === 'off') next.apiFallback = false;
    }
    if (typeof input?.fallbackProvider === 'string') next.fallbackProvider = cleanText(input.fallbackProvider);
    if (typeof input?.fallbackBaseUrl === 'string') next.fallbackBaseUrl = cleanText(input.fallbackBaseUrl);
    if (typeof input?.fallbackModel === 'string') next.fallbackModel = cleanText(input.fallbackModel);
    if (typeof input?.apiFallback === 'boolean') next.apiFallback = input.apiFallback;
    if (typeof input?.autoRedeemExpiringCredit === 'boolean') {
      next.autoRedeemExpiringCredit = input.autoRedeemExpiringCredit;
    }
    if (typeof input?.preferCreditBeforeApi === 'boolean') {
      next.preferCreditBeforeApi = input.preferCreditBeforeApi;
    }
    if (input?.creditMaxDaysBeforeApi !== undefined) {
      const days = Math.round(Number(input.creditMaxDaysBeforeApi));
      if (Number.isFinite(days)) next.creditMaxDaysBeforeApi = Math.max(0, Math.min(365, days));
    }
    if (typeof input?.autoContinue === 'boolean') {
      next.autoContinue = input.autoContinue;
    }
    if (input?.resetApiStats === true) {
      const inApi = resolveProviderStatus().mode === 'api';
      next.apiFallbackStats = {
        totalMs: 0,
        sessionStartedAt: inApi ? now() : null,
        entries: inApi ? 1 : 0,
      };
    }
    const thresholdChanged = input?.fiveHourLow !== undefined || input?.weeklyLow !== undefined;
    if (input?.fiveHourLow !== undefined) next.fiveHourLow = clampThreshold(input.fiveHourLow, next.fiveHourLow);
    if (input?.weeklyLow !== undefined) next.weeklyLow = clampThreshold(input.weeklyLow, next.weeklyLow);
    const strategyChanged = (input?.switchStrategy === 'low-and-expiry' || input?.switchStrategy === 'periodic-upgrade') &&
      input.switchStrategy !== prefs.switchStrategy;
    if (strategyChanged) next.switchStrategy = input.switchStrategy;
    const upgradeMinutesChanged = input?.upgradeMinutes !== undefined &&
      clampUpgradeMinutes(input.upgradeMinutes, prefs.upgradeMinutes) !== prefs.upgradeMinutes;
    if (input?.upgradeMinutes !== undefined) {
      next.upgradeMinutes = clampUpgradeMinutes(input.upgradeMinutes, next.upgradeMinutes);
    }
    if (next.fallbackMode === 'custom-provider' && !next.fallbackProvider) {
      configState = readCodexConfigState(codexConfigPath);
      if (configState.customProviders.length === 1) {
        next.fallbackProvider = configState.customProviders[0].id;
      }
    }
    if (next.fallbackMode === 'openai-relay' && !next.fallbackBaseUrl) {
      configState = readCodexConfigState(codexConfigPath);
      const inferredUrl = resolveRelayBaseUrl(next, configState);
      if (inferredUrl) next.fallbackBaseUrl = inferredUrl;
    }

    const changeSource = (input?.source === 'orca' || input?.source === 'cockpit') && input.source !== prefs.source;
    if (changeSource) {
      if (operation) return refusal('正在同步 Codex 账号，请稍后更换来源。');
      next.source = input.source;
      next.auto = false;
    }
    const shouldResume = input?.resume === true;
    const clearPause = shouldResume || !next.auto || !prefs.auto ||
      input?.fallbackProvider !== undefined || input?.fallbackBaseUrl !== undefined ||
      input?.fallbackMode !== undefined || input?.apiFallback === true;
    const fallbackJustArmed = !changeSource && next.auto && next.automationMode === 'plugin' &&
      next.apiFallback && next.fallbackMode !== 'off' &&
      (input?.fallbackProvider !== undefined || input?.fallbackBaseUrl !== undefined ||
        input?.apiFallback === true || input?.fallbackMode !== undefined);
    saving = true;
    try {
      if (
        next.fallbackOrigin?.kind === 'openai-relay' &&
        isOriginStillActive(next.fallbackOrigin, configState) &&
        input?.fallbackBaseUrl !== undefined
      ) {
        const nextTarget = validateRelayBaseUrl(next.fallbackBaseUrl);
        if (nextTarget && nextTarget !== next.fallbackOrigin.targetBaseUrl) {
          const relayInfo = await relay.ensureStarted(nextTarget, {
            preferredPort: next.fallbackOrigin.localProxyPort ?? undefined,
          });
          next.fallbackOrigin = {
            ...next.fallbackOrigin,
            targetBaseUrl: nextTarget,
            localProxyPort: relayInfo.port,
          };
        }
      }
      await orca.storage.set(PREF_KEY, next);
      if (clearPause) paused = false;
      if (next.auto && !prefs.auto) activeSince = raw?.activeAccountId ? now() : null;
      prefs = next;
      if (changeSource) {
        lastSwitchNotice = null;
        raw = null;
        activeSince = null;
        checkedAt = null;
        error = null;
      }
      publish();
    } catch {
      return refusal('无法保存 Codex 面板偏好。');
    } finally { saving = false; }
    if (changeSource && !disposed) await refresh(false, false);
    else if ((shouldResume || input?.autoRedeemExpiringCredit === true || (fallbackJustArmed && isFallbackReady()) || ((thresholdChanged || strategyChanged || upgradeMinutesChanged) && next.auto)) && !disposed) {
      await refresh(true, false);
    }
    return { success: true };
  }

  function autoFallbackNow(reason) {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncConfigState();
      if (configState.error) return refusal(configState.error);
      if (!prefs.apiFallback || prefs.fallbackMode === 'off') return refusal('未开启「全低切 API」保底。');
      if (!raw) await readAccounts(false, false);
      return switchToApiMode(true, { reason });
    });
  }

  function buildSyncFilter() {
    const excludedKeys = new Set(prefs.excludedKeys);
    const expiredKeys = new Set();
    if (raw) {
      const ranked = rankAccounts(raw, now(), rankingOptions());
      for (const acc of ranked.accounts) {
        if (!acc.valid && !acc.monthlyOnly) {
          if (acc.id) expiredKeys.add(String(acc.id).toLowerCase());
          const mail = normalizedEmail(acc.email);
          if (mail) expiredKeys.add(mail);
        }
      }
    }
    return { excludedKeys, expiredKeys };
  }

  async function previewCockpitSync() {
    await ready;
    if (operation || saving || switching || disposed) return refusal('正在读取或切换 Codex 账号，请稍后再试。');
    try {
      const plan = await previewSyncFromCockpit(buildSyncFilter());
      const formatList = (items) => items.map((item, i) => maskableLabel(prefs.masked, item?.email, `账号 ${i + 1}`));
      return {
        success: true,
        platform: 'codex',
        cockpitCount: plan.cockpitCount,
        orcaCount: plan.orcaCount,
        toAdd: formatList(plan.toAdd),
        toRemove: formatList(plan.toRemove),
        ignoredExcludedCount: plan.ignoredExcludedCount ?? 0,
        ignoredExpiredCount: plan.ignoredExpiredCount ?? 0,
        alreadySynced: plan.alreadySynced,
      };
    } catch (err) {
      return refusal(explain(err, '无法对比 Cockpit 与 Orca 的 Codex 账号。'));
    }
  }

  function syncFromCockpit() {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换 Codex 账号，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncConfigState();
      switching = true;
      publish();
      try {
        const res = await runSyncFromCockpit(buildSyncFilter());
        await readAccounts(true, false);
        const summary = `已从 Cockpit 同步 Codex 账号至 Orca：新增 ${res.added} 个，移除 ${res.removed} 个。`;
        lastSwitchNotice = { id: ++noticeSeq, text: res.errors.length ? `${summary}（部分失败：${res.errors[0]}）` : summary };
        historyStore.append({
          kind: 'manual',
          fromId: null,
          fromEmail: null,
          toId: null,
          toEmail: null,
          reason: summary,
          success: res.errors.length === 0,
        });
        if (res.errors.length > 0 && res.added === 0 && res.removed === 0) {
          return refusal(res.errors[0]);
        }
        return { success: true, added: res.added, removed: res.removed, errors: res.errors, message: lastSwitchNotice.text };
      } catch (err) {
        return refusal(explain(err, '同步 Codex 账号到 Orca 失败。'));
      } finally {
        switching = false;
      }
    });
  }

  async function resumePausedChats() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    const res = await autoContinuer.trigger({ reason: '手动续跑', force: true });
    const message = res.resumed > 0
      ? `已续跑 ${res.resumed} 个因额度/限流暂停的 Codex 会话。`
      : res.checked > 0
        ? `已检查 ${res.checked} 个近期空闲会话，未发现因限流暂停的 Codex 聊天。`
        : '近期 30 分钟内未发现空闲的 Codex 聊天。';
    lastSwitchNotice = { id: ++noticeSeq, text: message };
    publish();
    return { success: true, ...res, message };
  }

  async function iqTestAccount(targetId) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor) return refusal('Codex 测智模块未启用。');
    return iqMonitor.testAccountNow(targetId);
  }

  async function iqTogglePool(targetId, inPool) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor) return refusal('Codex 测智模块未启用。');
    const nextInPool = typeof inPool === 'boolean'
      ? inPool
      : !(localAccessState?.accountIds || []).includes(targetId);
    const res = await iqMonitor.togglePool(targetId, nextInPool);
    localAccessState = loadLocalAccess();
    publish();
    return res;
  }

  async function iqReviveNow(targetId) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor) return refusal('Codex 测智模块未启用。');
    return iqMonitor.reviveNow(targetId);
  }

  async function iqSetConfig(patch) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor) return refusal('Codex 测智模块未启用。');
    return iqMonitor.setConfig(patch);
  }

  async function iqClearLogs() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    iqLogs = [];
    try { await orca.storage.set(IQ_LOGS_KEY, []); } catch { /* ignore */ }
    publish();
    return { success: true };
  }

  async function iqEnsureSilentGroup() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor?.ensureSilentGroupNow) return refusal('Codex 测智模块未启用。');
    return iqMonitor.ensureSilentGroupNow();
  }

  async function iqRetestAllDegraded(opts = {}) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!iqMonitor?.retestAllDegraded) return refusal('Codex 测智模块未启用。');
    return iqMonitor.retestAllDegraded(opts);
  }

  async function q1TestNow() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!q1Monitor) return refusal('q1 测智模块未启用。');
    return q1Monitor.testNow();
  }

  async function q1SetBlocked(blocked, expectedAccountId = undefined) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!q1Monitor) return refusal('q1 测智模块未启用。');
    return q1Monitor.setBlocked(Boolean(blocked), null, expectedAccountId !== undefined ? { expectedAccountId } : undefined);
  }

  async function q1ReturnToStandby(expectedAccountId = undefined) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!q1Monitor?.returnToStandby) return refusal('q1 测智模块未启用。');
    return q1Monitor.returnToStandby(null, expectedAccountId !== undefined ? { expectedAccountId } : undefined);
  }

  async function q1RefreshPoolState() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!q1Monitor?.refreshPoolState) return refusal('q1 测智模块未启用。');
    const res = await q1Monitor.refreshPoolState({ reconcile: true });
    return { success: Boolean(res?.ok), ...res };
  }

  async function q1SetConfig(patch) {
    await ready;
    if (disposed) return refusal('插件已停止。');
    if (!q1Monitor) return refusal('q1 测智模块未启用。');
    return q1Monitor.setConfig(patch);
  }

  return {
    read: async () => {
      await ready;
      syncConfigState();
      if (!isCockpitManaged() && q1Monitor?.syncStandbyWithOAuthPool) {
        try {
          await q1Monitor.syncStandbyWithOAuthPool({ cockpitManaged: false, fresh: false });
        } catch { /* Non-fatal */ }
      }
      return snapshot();
    },
    refresh,
    manualSelect,
    manualSetProvider,
    autoFallbackNow,
    resumePausedChats,
    previewCockpitSync,
    syncFromCockpit,
    manualRedeemResetCredit,
    toggleSkip,
    setPreferences,
    clearSwitchHistory,
    iqTestAccount,
    iqTogglePool,
    iqReviveNow,
    iqSetConfig,
    iqClearLogs,
    iqEnsureSilentGroup,
    iqRetestAllDegraded,
    q1TestNow,
    q1SetBlocked,
    q1ReturnToStandby,
    q1RefreshPoolState,
    q1SetConfig,
    dispose() {
      disposed = true;
      iqMonitor?.dispose?.();
      q1Monitor?.dispose?.();
      void relay.stop();
    },
  };
}
