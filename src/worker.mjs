import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createCockpitCli, resolveCockpitCliPath, sanitizeSafeErrorMessage } from './clients/cockpit-cli.mjs';
import { createCockpitCodexSource, createCockpitSource } from './clients/cockpit-client.mjs';
import {
  decryptCockpitAccountFile,
  executeAntigravityCockpitSync,
  executeCodexCockpitSync,
  planAntigravityCockpitSync,
  planCodexCockpitSync,
  previewAntigravityCockpitSync,
  previewCodexCockpitSync,
} from './clients/cockpit-orca-sync.mjs';
import { orcaCommandEnv, resolveOrcaBinary, runOrca } from './clients/orca-cli.mjs';
import { createAutoContinueRunner, isRateLimitPausedTurn } from './core/auto-continue.mjs';
import { POLL_SECONDS } from './core/config.mjs';
import {
  createConcurrencyPolicy,
  createPoolMonitor,
  DEFAULT_POLICY_CONFIG,
  DEFAULT_POLICY_SNAPSHOT_PATH,
  DEFAULT_RECOMMENDATION,
  evaluateConcurrencyPolicy,
  evaluatePoolMonitor,
  HEALTH_LABELS,
  RECOMMENDATION_SCOPE_NOTE,
  sanitizePolicyConfig,
  selectMonitorEligibleAccounts,
  summarizePlatformPool,
} from './core/concurrency-policy.mjs';
import { createControlServer, DEFAULT_CONTROL_PORT } from './core/control-server.mjs';
import { createLiveSessionsMonitor, LIVE_SESSIONS_CACHE_TTL_MS } from './core/live-sessions.mjs';
import {
  createModelRegistryStore,
  DEFAULT_MODEL_REGISTRY,
  MODEL_REGISTRY_STORAGE_KEY,
  resolveModelFromRegistry,
  sanitizeModelRegistryOverrides,
} from './core/model-registry.mjs';
import { sanitizeSafeUrl } from './core/redact.mjs';
import {
  classifyIntelEvent,
  createResetIntel,
  INTEL_SOURCES,
  parseCodexResetRecords,
  parseGeminiResetEvents,
  parseSiResetSummary,
} from './core/reset-intel.mjs';
import {
  createSessionDispatcher,
  DEFAULT_DISPATCH_CONFIG,
  formatAlertPushBody,
  formatManualOverridePushBody,
} from './core/session-dispatcher.mjs';
import {
  AGY_USAGE_MANUAL_THROTTLE_MS,
  AGY_USAGE_REFRESH_MS,
  computeEstimatedDaysLeft,
  createAgyLiveScannerState,
  createLocalUsageReader,
  DEFAULT_QUOTA_CALIBRATION,
  estimatePoolCapacity,
  readLocalTokenUsage,
  resolveAgyPlanSpec,
  resolveAgySessionDirs,
  resolveCodexPlanSpec,
  sanitizeQuotaCalibration,
} from './core/usage-estimator.mjs';
import { parseAccountResult } from './providers/antigravity/accounts.mjs';
import { createAntigravityController } from './providers/antigravity/controller.mjs';
import { defaultAgySettingsPath, readProviderState, writeProviderMode } from './providers/antigravity/fallback.mjs';
import {
  annotateCodexManagedAccounts,
  isCodexApiKeyAccount,
  parseCodexOrcaSnapshot,
  parseCodexSelectResult,
  withCodexOrcaIdentity,
} from './providers/codex/accounts.mjs';
import {
  defaultCockpitAccountGroupsPath,
  defaultCockpitLocalAccessPath,
  defaultCockpitProvidersPath,
  detectCockpitManagedMode,
  ensureCockpitSilentGroup,
  isLoopbackHttpUrl,
  isNonLoopbackHttpUrl,
  readCockpitLocalAccess,
  readQ1ProviderInfo,
  readQ1ProviderSnapshot,
  resolveCockpitDataDir,
  validateUpstreamBaseUrl,
} from './providers/codex/cockpit-local-access.mjs';
import { createCodexController } from './providers/codex/controller.mjs';
import { classifyPelicanItem, createCodexIqMonitor, DEFAULT_IQ_CONFIG, sanitizeIqConfig } from './providers/codex/iq-monitor.mjs';
import {
  classifyLmfpdSample,
  createQ1Monitor,
  DEFAULT_Q1_CONFIG,
  discoverQ1Account,
  evaluateQ1Round,
  formatShortQ1AccountId,
  isAllowedQ1AccountId,
  isQ1ApiKeyAccountRecord,
  readQ1ApiKey,
  sanitizeQ1Config,
} from './providers/codex/q1-monitor.mjs';
import { createDeepSeekController } from './providers/deepseek/controller.mjs';
import { createProxyMonitorController } from './providers/proxy-monitor/controller.mjs';
import {
  captureDshSnapshot,
  defaultDshProfilesDir,
  deleteDshModel,
  executeDshSync,
  mergeCordisPatchEntries,
  mergeProfilePackageJson,
  parseCordisPatchYaml,
  planDshSync,
  probeDshModel,
  readDshProfileSnapshot,
  restoreDshSnapshot,
  serializeCordisPatchYaml,
  setDshDefaultModel,
  toggleDshModel,
  updateDshQuickSettings,
  upsertDshModel,
} from './providers/deepseek/profiles.mjs';
import {
  applyCustomProviderFallback,
  applyOpenAiRelayFallback,
  codexAuthPaths,
  defaultCodexConfigPath,
  patchCodexConfigPreamble,
  readCodexConfigState,
  restoreCustomProviderFallback,
  restoreOpenAiRelayFallback,
} from './providers/codex/fallback.mjs';
import {
  AUTO_REDEEM_WINDOW_MS,
  consumeCodexResetCredit,
  findExpiringResetCreditCandidate,
  resolveCodexAccountHome,
  resolveCodexCliCommand,
} from './providers/codex/reset-credits.mjs';
import { createCodexSseRelay } from './providers/codex/sse-relay.mjs';

export {
  AGY_USAGE_MANUAL_THROTTLE_MS,
  AGY_USAGE_REFRESH_MS,
  annotateCodexManagedAccounts,
  applyCustomProviderFallback,
  applyOpenAiRelayFallback,
  AUTO_REDEEM_WINDOW_MS,
  captureDshSnapshot,
  classifyIntelEvent,
  classifyLmfpdSample,
  classifyPelicanItem,
  codexAuthPaths,
  computeEstimatedDaysLeft,
  consumeCodexResetCredit,
  createAgyLiveScannerState,
  createAutoContinueRunner,
  createCockpitCli,
  createCodexController,
  createCodexIqMonitor,
  createCodexSseRelay,
  createConcurrencyPolicy,
  createControlServer,
  createDeepSeekController,
  createLiveSessionsMonitor,
  createLocalUsageReader,
  createModelRegistryStore,
  createPoolMonitor,
  createQ1Monitor,
  createResetIntel,
  createSessionDispatcher,
  decryptCockpitAccountFile,
  DEFAULT_CONTROL_PORT,
  DEFAULT_DISPATCH_CONFIG,
  DEFAULT_IQ_CONFIG,
  DEFAULT_MODEL_REGISTRY,
  DEFAULT_POLICY_CONFIG,
  DEFAULT_POLICY_SNAPSHOT_PATH,
  DEFAULT_Q1_CONFIG,
  DEFAULT_QUOTA_CALIBRATION,
  DEFAULT_RECOMMENDATION,
  defaultAgySettingsPath,
  defaultCockpitAccountGroupsPath,
  defaultCockpitLocalAccessPath,
  defaultCockpitProvidersPath,
  defaultCodexConfigPath,
  defaultDshProfilesDir,
  deleteDshModel,
  detectCockpitManagedMode,
  discoverQ1Account,
  ensureCockpitSilentGroup,
  estimatePoolCapacity,
  evaluateConcurrencyPolicy,
  evaluatePoolMonitor,
  evaluateQ1Round,
  executeAntigravityCockpitSync,
  executeCodexCockpitSync,
  executeDshSync,
  findExpiringResetCreditCandidate,
  formatAlertPushBody,
  formatManualOverridePushBody,
  formatShortQ1AccountId,
  HEALTH_LABELS,
  INTEL_SOURCES,
  isAllowedQ1AccountId,
  isCodexApiKeyAccount,
  isLoopbackHttpUrl,
  isNonLoopbackHttpUrl,
  isQ1ApiKeyAccountRecord,
  isRateLimitPausedTurn,
  LIVE_SESSIONS_CACHE_TTL_MS,
  mergeCordisPatchEntries,
  mergeProfilePackageJson,
  MODEL_REGISTRY_STORAGE_KEY,
  orcaCommandEnv,
  parseAccountResult,
  parseCodexOrcaSnapshot,
  parseCodexResetRecords,
  parseCodexSelectResult,
  parseCordisPatchYaml,
  parseGeminiResetEvents,
  parseSiResetSummary,
  patchCodexConfigPreamble,
  planAntigravityCockpitSync,
  planCodexCockpitSync,
  planDshSync,
  previewAntigravityCockpitSync,
  previewCodexCockpitSync,
  probeDshModel,
  readCockpitLocalAccess,
  readCodexConfigState,
  readDshProfileSnapshot,
  readLocalTokenUsage,
  readProviderState,
  readQ1ApiKey,
  readQ1ProviderInfo,
  readQ1ProviderSnapshot,
  RECOMMENDATION_SCOPE_NOTE,
  resolveAgyPlanSpec,
  resolveAgySessionDirs,
  resolveCockpitCliPath,
  resolveCockpitDataDir,
  resolveCodexAccountHome,
  resolveCodexCliCommand,
  resolveCodexPlanSpec,
  resolveModelFromRegistry,
  resolveOrcaBinary,
  restoreCustomProviderFallback,
  restoreDshSnapshot,
  restoreOpenAiRelayFallback,
  sanitizeIqConfig,
  sanitizeModelRegistryOverrides,
  sanitizePolicyConfig,
  sanitizeQ1Config,
  sanitizeQuotaCalibration,
  sanitizeSafeErrorMessage,
  selectMonitorEligibleAccounts,
  serializeCordisPatchYaml,
  setDshDefaultModel,
  summarizePlatformPool,
  toggleDshModel,
  updateDshQuickSettings,
  upsertDshModel,
  validateUpstreamBaseUrl,
  withCodexOrcaIdentity,
  writeProviderMode,
};

const EXTERNAL_URL_MAX_LEN = 2048;
const EXTERNAL_URL_FORBIDDEN_RE = /[\u0000-\u001f\u007f\s`"'<>]/;

export function openExternalBrowserUrl(rawUrl, { platform = process.platform, spawnFn = spawn } = {}) {
  if (typeof rawUrl !== 'string') return { ok: false, reason: 'invalid_url' };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > EXTERNAL_URL_MAX_LEN) return { ok: false, reason: 'invalid_url' };
  if (EXTERNAL_URL_FORBIDDEN_RE.test(trimmed)) return { ok: false, reason: 'unsafe_url_chars' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsupported_protocol' };
  if (!parsed.hostname) return { ok: false, reason: 'invalid_url' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'credentials_not_allowed' };
  const normalizedUrl = parsed.toString();
  if (normalizedUrl.length > EXTERNAL_URL_MAX_LEN || EXTERNAL_URL_FORBIDDEN_RE.test(normalizedUrl)) {
    return { ok: false, reason: 'invalid_url' };
  }
  if (!sanitizeSafeUrl(normalizedUrl)) return { ok: false, reason: 'rejected_url' };

  let cmd;
  let args;
  let opts;
  if (platform === 'win32') {
    cmd = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', normalizedUrl];
    opts = { detached: true, stdio: 'ignore', windowsHide: true, shell: false };
  } else if (platform === 'darwin') {
    cmd = 'open';
    args = [normalizedUrl];
    opts = { detached: true, stdio: 'ignore', shell: false };
  } else {
    cmd = 'xdg-open';
    args = [normalizedUrl];
    opts = { detached: true, stdio: 'ignore', shell: false };
  }
  try {
    const child = spawnFn(cmd, args, opts);
    child?.unref?.();
    return { ok: true, url: normalizedUrl };
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'open_failed').slice(0, 120) };
  }
}

export function createWorker(orca, {
  run = runOrca,
  runCodex = undefined,
  now = Date.now,
  schedule = setInterval,
  cancel = clearInterval,
  scheduleOnce = setTimeout,
  cancelOnce = clearTimeout,
  probeRetryMs = 4000,
  readCockpit = createCockpitSource({ now }),
  readCockpitCodex = undefined,
  settingsPath = defaultAgySettingsPath(),
  codexConfigPath = defaultCodexConfigPath(),
  cockpitLocalAccessPath = undefined,
  readLocalAccess = undefined,
  cockpitCli = undefined,
  ensureSilentGroup = undefined,
  iqMonitor = undefined,
  q1Monitor = undefined,
  q1RunBatch = undefined,
  q1ApiKey = undefined,
  q1ProvidersPath = undefined,
  enableIqMonitor = undefined,
  enableQ1Monitor = undefined,
  env = process.env,
  enableCodex = undefined,
  redeemResetCredit = undefined,
  resolveAccountHome = undefined,
  codexSseRelay = undefined,
  enableControlServer = undefined,
  controlPort = DEFAULT_CONTROL_PORT,
  enablePolicyEngine = undefined,
  policyFetch = undefined,
  policySnapshotPath = undefined,
  policyExecOrca = undefined,
  cockpitUsageDir = undefined,
  agySessionDirs = undefined,
  dshProfilesDir = undefined,
  dshFetch = undefined,
} = {}) {
  const antigravity = createAntigravityController(orca, {
    run,
    now,
    scheduleOnce,
    cancelOnce,
    probeRetryMs,
    readCockpit,
    settingsPath,
    env,
  });

  const codex = createCodexController(orca, {
    run: runCodex ?? run,
    now,
    readCockpit: readCockpitCodex ?? createCockpitCodexSource({ now }),
    codexConfigPath,
    ...(cockpitLocalAccessPath !== undefined ? { localAccessPath: cockpitLocalAccessPath } : {}),
    ...(readLocalAccess !== undefined ? { readLocalAccess } : {}),
    env,
    ...(redeemResetCredit ? { redeemResetCredit } : {}),
    ...(resolveAccountHome ? { resolveAccountHome } : {}),
    ...(codexSseRelay ? { sseRelay: codexSseRelay } : {}),
    ...(cockpitCli ? { cockpitCli } : {}),
    ...(ensureSilentGroup !== undefined ? { ensureSilentGroup } : {}),
    ...(iqMonitor ? { iqMonitor } : {}),
    ...(q1Monitor ? { q1Monitor } : {}),
    ...(q1RunBatch ? { q1RunBatch } : {}),
    ...(q1ApiKey !== undefined ? { q1ApiKey } : {}),
    ...(q1ProvidersPath !== undefined ? { q1ProvidersPath } : {}),
    enableIqMonitor: enableIqMonitor ?? (run === runOrca),
    enableQ1Monitor: enableQ1Monitor ?? (run === runOrca),
    getQuotaCalibration: () => policyEngine?.getConfig?.()?.quotaCalibration ?? DEFAULT_QUOTA_CALIBRATION,
  });

  const deepseek = createDeepSeekController(orca, {
    profilesDir: dshProfilesDir,
    env,
    now,
    ...(dshFetch ? { fetchFn: dshFetch } : {}),
  });
  const proxyMonitor = createProxyMonitorController(orca, { antigravity });

  // In production (`run === runOrca`) both platforms run concurrently on the shared timer.
  // Legacy Antigravity-only unit test harnesses pass a mock `run` without Codex options.
  const codexAutoActive = enableCodex ?? (run === runOrca || Boolean(runCodex) || Boolean(readCockpitCodex));
  const controlActive = enableControlServer ?? (run === runOrca);
  const policyActive = enablePolicyEngine ?? (run === runOrca);
  let controlServer = null;
  let policyEngine = null;
  let usageReader = null;
  let modelRegistryStore = null;
  let liveSessionsMonitor = null;
  let liveSessionsDebounceTimer = null;
  let intelTimer = null;
  let intelTimerMs = null;
  let usageTimer = null;
  let workerDisposed = false;

  const resolvedSnapshotPath = policySnapshotPath !== undefined
    ? policySnapshotPath
    : (run === runOrca ? DEFAULT_POLICY_SNAPSHOT_PATH : null);
  const resolvedUsageDir = cockpitUsageDir !== undefined
    ? cockpitUsageDir
    : (run === runOrca ? resolveCockpitDataDir(homedir(), env) : null);
  const resolvedAgySessionDirs = agySessionDirs !== undefined
    ? agySessionDirs
    : (run === runOrca ? resolveAgySessionDirs({ home: homedir(), env }) : null);

  function triggerBackgroundUsageRefresh() {
    if (workerDisposed || !policyEngine || !usageReader) return false;
    if (!policyEngine.getConfig()?.enabled) return false;
    return usageReader.requestBackgroundRefresh({
      minIntervalMs: AGY_USAGE_MANUAL_THROTTLE_MS,
      onComplete: () => {
        if (!workerDisposed && policyEngine) {
          void policyEngine.evaluate({ allowDispatch: false });
        }
      },
    });
  }

  function scheduleLiveSessionsRefresh({ delayMs = 600, force = true } = {}) {
    if (workerDisposed || !liveSessionsMonitor) return;
    if (liveSessionsDebounceTimer !== null) {
      cancelOnce(liveSessionsDebounceTimer);
      liveSessionsDebounceTimer = null;
    }
    liveSessionsDebounceTimer = scheduleOnce(() => {
      liveSessionsDebounceTimer = null;
      if (workerDisposed || !liveSessionsMonitor) return;
      void liveSessionsMonitor.read({ force }).then((snap) => {
        if (!workerDisposed && snap) {
          orca.panels.post('liveSessions.changed', snap);
        }
      }).catch(() => {});
    }, delayMs);
  }

  modelRegistryStore = createModelRegistryStore({
    storage: orca.storage,
    execOrca: policyExecOrca ?? run,
    now,
    onChanged: () => {
      if (workerDisposed) return;
      if (policyEngine) orca.panels.post('policy.changed', policyEngine.snapshot());
      scheduleLiveSessionsRefresh({ delayMs: 80, force: true });
    },
  });
  liveSessionsMonitor = createLiveSessionsMonitor({
    execOrca: policyExecOrca ?? run,
    getRegistry: () => modelRegistryStore.getRegistry(),
    getBoundSessions: () => {
      const cfg = policyEngine?.getConfig?.();
      if (!cfg) return null;
      return {
        mainBotId: cfg.mainBotId,
        mainBotName: cfg.mainBotName,
        mainChatId: cfg.mainChatId,
        auxBotId: cfg.auxBotId,
        auxBotName: cfg.auxBotName,
        auxChatId: cfg.auxChatId,
      };
    },
    now,
    onLog: (msg) => orca.log(msg),
  });

  if (policyActive) {
    const resetIntel = createResetIntel({
      storage: orca.storage,
      fetchFn: policyFetch ?? globalThis.fetch,
      now,
      onLog: (msg) => {
        policyEngine?.appendLog?.('intel', msg);
        orca.log(msg);
      },
    });
    const sessionDispatcher = createSessionDispatcher({
      storage: orca.storage,
      execOrca: policyExecOrca ?? run,
      now,
      getConfig: () => policyEngine?.getConfig?.() ?? DEFAULT_POLICY_CONFIG,
      getModelRegistry: () => modelRegistryStore.getRegistry(),
      onLog: (msg) => {
        policyEngine?.appendLog?.('dispatch', msg);
        orca.log(msg);
      },
    });
    usageReader = createLocalUsageReader({
      cockpitDir: resolvedUsageDir,
      agySessionDirs: resolvedAgySessionDirs,
      cacheTtlMs: AGY_USAGE_REFRESH_MS,
      now,
    });
    policyEngine = createPoolMonitor({
      storage: orca.storage,
      antigravity,
      codex,
      intel: resetIntel,
      dispatcher: sessionDispatcher,
      usageReader,
      modelRegistryStore,
      liveSessionsMonitor,
      snapshotPath: resolvedSnapshotPath,
      getControlPort: () => controlServer?.getPort?.() ?? null,
      now,
      onChanged: () => {
        if (!workerDisposed) orca.panels.post('policy.changed', policyEngine.snapshot());
      },
    });
  }

  function rescheduleIntelTimer() {
    if (!policyActive || !policyEngine || workerDisposed) return;
    const pollMinutes = Math.max(5, Number(policyEngine.getConfig()?.intelPollMinutes) || 15);
    const nextMs = pollMinutes * 60_000;
    if (intelTimer !== null && intelTimerMs === nextMs) return;
    if (intelTimer !== null) {
      cancel(intelTimer);
      intelTimer = null;
    }
    intelTimerMs = nextMs;
    policyEngine.setNextCheckAt(now() + nextMs);
    intelTimer = schedule(() => {
      if (workerDisposed || !policyEngine) return;
      policyEngine.setNextCheckAt(now() + nextMs);
      if (policyEngine.getConfig()?.enabled) {
        return policyEngine.refreshIntel();
      }
      return undefined;
    }, nextMs);
  }

  controlServer = controlActive
    ? createControlServer({
        antigravity,
        codex,
        policyEngine,
        preferredPort: controlPort,
        log: (msg) => orca.log(msg),
      })
    : null;
  if (controlServer) void controlServer.start();

  const disabledPolicySnapshot = () => ({
    updatedAt: null,
    nextCheckAt: null,
    stale: true,
    stalePlatforms: ['codex', 'antigravity'],
    health: 'degraded',
    healthLabel: HEALTH_LABELS.degraded,
    highlights: ['监控引擎未启用'],
    platforms: { codex: null, antigravity: null },
    recommendationVersion: 0,
    recommendation: { ...DEFAULT_RECOMMENDATION },
    recommendationHistory: [],
    intel: { lastFetchedAt: null, fetching: false, sources: [], events: [], localJumps: [] },
    config: { ...DEFAULT_POLICY_CONFIG, quotaCalibration: { ...DEFAULT_QUOTA_CALIBRATION } },
    dispatchStats: null,
    logs: [],
    controlPort: null,
  });

  const subscriptions = [
    orca.commands.register('rotate-now', () => antigravity.manualSelect('recommended')),
    orca.commands.register('rotate-codex-now', () => codex.manualSelect('recommended')),
    // This contribution wakes the worker; it does not start another polling path.
    orca.events.on('workspace.changed', () => {}),
    orca.events.on('agent.status.changed', (payload) => {
      liveSessionsMonitor?.recordStatusChange?.(payload);
      if (policyActive || liveSessionsMonitor) scheduleLiveSessionsRefresh({ delayMs: 600, force: true });
    }),
    orca.panels.handle('accounts.read', () => antigravity.read()),
    orca.panels.handle('accounts.refresh', () => {
      triggerBackgroundUsageRefresh();
      return antigravity.refresh(false, true);
    }),
    orca.panels.handle('accounts.rotateNow', () => antigravity.manualSelect('recommended')),
    orca.panels.handle('accounts.switchNext', () => antigravity.manualSelect('next')),
    orca.panels.handle('accounts.selectTarget', (input) => antigravity.manualSelect('explicit', input?.id)),
    orca.panels.handle('accounts.toggleSkip', (input) => antigravity.toggleSkip(input?.id)),
    orca.panels.handle('accounts.setProxy', (input) => antigravity.setAccountProxy(input?.id, input?.url)),
    orca.panels.handle('accounts.syncOrca', () => antigravity.syncOrca()),
    orca.panels.handle('accounts.previewCockpitSync', () => antigravity.previewCockpitSync()),
    orca.panels.handle('accounts.syncFromCockpit', () => antigravity.syncFromCockpit()),
    orca.panels.handle('accounts.resumePausedChats', () => antigravity.resumePausedChats()),
    orca.panels.handle('provider.set', (input) => antigravity.manualSetProvider(input?.mode)),
    orca.panels.handle('preferences.set', (input) => antigravity.setPreferences(input)),
    orca.panels.handle('history.clear', () => antigravity.clearSwitchHistory()),
    orca.panels.handle('codex.read', () => codex.read()),
    orca.panels.handle('codex.refresh', () => codex.refresh(false, true)),
    orca.panels.handle('codex.rotateNow', () => codex.manualSelect('recommended')),
    orca.panels.handle('codex.switchNext', () => codex.manualSelect('next')),
    orca.panels.handle('codex.selectTarget', (input) => codex.manualSelect('explicit', input?.id)),
    orca.panels.handle('codex.toggleSkip', (input) => codex.toggleSkip(input?.id)),
    orca.panels.handle('codex.providerSet', (input) => codex.manualSetProvider(input?.mode)),
    orca.panels.handle('codex.redeemResetCredit', (input) => codex.manualRedeemResetCredit(input?.id)),
    orca.panels.handle('codex.previewCockpitSync', () => codex.previewCockpitSync()),
    orca.panels.handle('codex.syncFromCockpit', () => codex.syncFromCockpit()),
    orca.panels.handle('codex.resumePausedChats', () => codex.resumePausedChats()),
    orca.panels.handle('codex.preferencesSet', (input) => codex.setPreferences(input)),
    orca.panels.handle('codex.historyClear', () => codex.clearSwitchHistory()),
    orca.panels.handle('codex.iqTestAccount', (input) => codex.iqTestAccount(input?.id)),
    orca.panels.handle('codex.iqTogglePool', (input) => codex.iqTogglePool(input?.id, input?.inPool)),
    orca.panels.handle('codex.iqReviveNow', (input) => codex.iqReviveNow(input?.id)),
    orca.panels.handle('codex.iqConfigSet', (input) => codex.iqSetConfig(input)),
    orca.panels.handle('codex.iqClearLogs', () => codex.iqClearLogs()),
    orca.panels.handle('codex.iqEnsureSilentGroup', () => codex.iqEnsureSilentGroup()),
    orca.panels.handle('codex.iqRetestAllDegraded', (input) => codex.iqRetestAllDegraded({ includeQuarantined: Boolean(input?.includeQuarantined) })),
    orca.panels.handle('codex.q1TestNow', () => codex.q1TestNow()),
    orca.panels.handle('codex.q1SetBlocked', (input) => codex.q1SetBlocked(input?.blocked, input?.expectedAccountId)),
    orca.panels.handle('codex.q1ReturnToStandby', (input) => codex.q1ReturnToStandby(input?.expectedAccountId)),
    orca.panels.handle('codex.q1RefreshPoolState', () => codex.q1RefreshPoolState()),
    orca.panels.handle('codex.q1ConfigSet', (input) => codex.q1SetConfig(input)),
    orca.panels.handle('deepseek.read', () => deepseek.read()),
    orca.panels.handle('deepseek.refresh', () => deepseek.refresh()),
    orca.panels.handle('deepseek.toggleModel', (input) => deepseek.toggleModel(input?.providerId, input?.modelId, input?.enabled)),
    orca.panels.handle('deepseek.saveModel', (input) => deepseek.saveModel(input)),
    orca.panels.handle('deepseek.deleteModel', (input) => deepseek.removeModel(input?.providerId, input?.modelId)),
    orca.panels.handle('deepseek.probeModel', (input) => deepseek.probeModel(input?.providerId, input?.modelId)),
    orca.panels.handle('deepseek.setDefaultModel', (input) => deepseek.setDefaultModel(input?.providerId, input?.modelId, input?.reasoningEffort)),
    orca.panels.handle('deepseek.updateQuickSettings', (input) => deepseek.updateQuickSettings(input)),
    orca.panels.handle('deepseek.previewSync', (input) => deepseek.previewSync(input)),
    orca.panels.handle('deepseek.syncAll', (input) => deepseek.syncAll(input)),
    orca.panels.handle('deepseek.restoreSnapshot', (input) => deepseek.restoreSnapshot(input?.snapshotId)),
    orca.panels.handle('deepseek.preferencesSet', (input) => deepseek.setPreferences(input)),
    orca.panels.handle('proxyMonitor.read', () => proxyMonitor.read()),
    orca.panels.handle('proxyMonitor.saveSettings', (input) => proxyMonitor.saveSettings(input)),
    orca.panels.handle('proxyMonitor.startAndOpen', () => proxyMonitor.startAndOpen()),
    orca.panels.handle('proxyMonitor.openOnly', () => proxyMonitor.openOnly()),
    orca.panels.handle('proxyMonitor.stopDashboard', () => proxyMonitor.stopDashboard()),
    orca.panels.handle('proxyMonitor.saveProxyPool', (input) => proxyMonitor.saveProxyPool(input)),
    orca.panels.handle('proxyMonitor.probeProxy', (input) => proxyMonitor.probePoolProxy(input?.url)),
    orca.panels.handle('proxyMonitor.probeMihomoListeners', () => proxyMonitor.probeMihomoListeners()),
    orca.panels.handle('proxyMonitor.scanMihomoNodes', (input) => proxyMonitor.scanMihomoNodes(input)),
    orca.panels.handle('proxyMonitor.applyMihomoNodes', (input) => proxyMonitor.applyMihomoNodes(input)),
    orca.panels.handle('proxyMonitor.autoAssignMihomoNodes', (input) => proxyMonitor.autoAssignMihomoNodes(input)),
    orca.panels.handle('proxyMonitor.setProxyBridgeTarget', (input) => proxyMonitor.setProxyBridgeTarget(input?.configId)),
    orca.panels.handle('proxyMonitor.controlProxyBridge', (input) => proxyMonitor.controlProxyBridge(input?.action)),
    orca.panels.handle('proxyMonitor.readProxyBridgeLog', () => proxyMonitor.readProxyBridgeLog()),
    orca.panels.handle('proxyMonitor.startMihomo', () => proxyMonitor.startMihomo()),
    orca.panels.handle('proxyMonitor.updateMihomo', () => proxyMonitor.updateMihomo()),
    orca.panels.handle('policy.read', () => {
      triggerBackgroundUsageRefresh();
      return policyEngine ? policyEngine.read() : disabledPolicySnapshot();
    }),
    orca.panels.handle('policy.refreshAll', () => (
      policyEngine ? policyEngine.refreshAll() : { success: false, snapshot: disabledPolicySnapshot() }
    )),
    orca.panels.handle('policy.refreshIntel', () => (
      policyEngine ? policyEngine.refreshIntel() : { success: false, snapshot: disabledPolicySnapshot(), errors: ['监控引擎未启用'] }
    )),
    orca.panels.handle('policy.setConfig', async (input) => {
      if (!policyEngine) return { success: false, reason: '监控引擎未启用', snapshot: disabledPolicySnapshot() };
      const res = await policyEngine.setConfig(input);
      if (res?.success) rescheduleIntelTimer();
      return res;
    }),
    orca.panels.handle('policy.setRecommendation', (input) => {
      if (!policyEngine) {
        return {
          success: false,
          pushedToMain: false,
          pushError: '监控引擎未启用',
          reason: '监控引擎未启用',
          recommendation: { ...DEFAULT_RECOMMENDATION },
          snapshot: disabledPolicySnapshot(),
        };
      }
      // Panel IPC is the ONLY trusted manual override caller.
      const manualInput = input && typeof input === 'object' && !Array.isArray(input)
        ? {
            ...(input.astra !== undefined ? { astra: input.astra } : {}),
            ...(input.helium !== undefined ? { helium: input.helium } : {}),
            ...(input.neon !== undefined ? { neon: input.neon } : {}),
            ...(input.webNeon !== undefined ? { webNeon: input.webNeon } : {}),
            ...(input.slots && typeof input.slots === 'object' && !Array.isArray(input.slots) ? { slots: input.slots } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(input.updatedBy !== undefined ? { updatedBy: input.updatedBy } : {}),
            ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
            source: 'manual',
            notifyMain: true,
          }
        : input;
      return policyEngine.setRecommendation(manualInput, { allowManualOverride: true });
    }),
    orca.panels.handle('policy.reportIntel', (input) => (
      policyEngine ? policyEngine.reportIntel(input) : { success: false, snapshot: disabledPolicySnapshot() }
    )),
    orca.panels.handle('policy.listOrcaSessions', (input) => (
      policyEngine ? policyEngine.listOrcaSessions({ force: Boolean(input?.refresh) }) : { ok: false, checkedAt: now(), bots: [], error: '监控引擎未启用' }
    )),
    orca.panels.handle('policy.wakeAuxNow', () => (
      policyEngine ? policyEngine.wakeAuxNow() : { success: false, error: '监控引擎未启用', snapshot: disabledPolicySnapshot() }
    )),
    orca.panels.handle('policy.clearAuxIntel', (input) => {
      if (!policyEngine) return { success: false, reason: '监控引擎未启用', snapshot: disabledPolicySnapshot() };
      const target = input && typeof input === 'object' && !Array.isArray(input)
        ? (Object.hasOwn(input, 'platform') ? input.platform : (Object.hasOwn(input, 'provider') ? input.provider : 'all'))
        : input;
      return policyEngine.clearAuxIntel(target);
    }),
    orca.panels.handle('policy.testMainPush', () => (
      policyEngine ? policyEngine.testMainPush() : { success: false, error: '监控引擎未启用', snapshot: disabledPolicySnapshot() }
    )),
    orca.panels.handle('policy.clearLogs', () => (
      policyEngine ? policyEngine.clearLogs() : { success: false, snapshot: disabledPolicySnapshot() }
    )),
    orca.panels.handle('policy.openExternalUrl', (input) => openExternalBrowserUrl(input?.url)),
    orca.panels.handle('policy.getLiveSessions', (input) => (
      liveSessionsMonitor
        ? liveSessionsMonitor.read({ force: Boolean(input?.refresh), includeDone: Boolean(input?.includeDone) })
        : { updatedAt: null, totalWorking: 0, totalWaiting: 0, byModel: [], sessions: [], stale: true }
    )),
    orca.panels.handle('policy.focusSession', (input) => (
      liveSessionsMonitor
        ? liveSessionsMonitor.focusSession(input, orca.host)
        : { ok: false, reason: '实时会话模块未启用' }
    )),
    orca.panels.handle('policy.getModelRegistry', async () => {
      await modelRegistryStore.ready;
      return {
        ok: true,
        registry: modelRegistryStore.getSummary(),
        overrides: modelRegistryStore.getOverrides(),
      };
    }),
    orca.panels.handle('policy.saveModelRegistry', (input) => modelRegistryStore.saveOverrides(input)),
    orca.panels.handle('policy.discoverAgentModels', (input) => modelRegistryStore.discoverAgentModels({
      agents: Array.isArray(input?.agents) ? input.agents : undefined,
      force: Boolean(input?.force),
    })),
  ];

  const agyInit = antigravity.refresh(false, false);
  const codexInit = codexAutoActive ? codex.refresh(false, false) : null;
  if (run === runOrca || dshProfilesDir) void deepseek.refresh();
  if (policyEngine) {
    void policyEngine.ready.then(async () => {
      if (workerDisposed) return;
      rescheduleIntelTimer();
      await Promise.allSettled(codexInit ? [agyInit, codexInit] : [agyInit]);
      if (workerDisposed) return;
      await policyEngine.evaluate({ allowDispatch: false });
      if (run === runOrca && policyEngine.getConfig()?.enabled) {
        void policyEngine.refreshIntel();
      }
    });
  }

  const timer = schedule(() => {
    const agyTask = antigravity.refresh(true, false);
    const codexTask = codexAutoActive ? codex.refresh(true, false) : null;
    if (policyEngine) {
      const waitList = codexTask ? [agyTask, codexTask] : [agyTask];
      void Promise.allSettled(waitList).then(() => {
        if (!workerDisposed) void policyEngine.evaluate({ allowDispatch: true });
      });
    }
    return agyTask;
  }, POLL_SECONDS * 1000);

  if (policyEngine && usageReader) {
    usageTimer = schedule(() => {
      if (workerDisposed || !policyEngine || !usageReader) return undefined;
      if (!policyEngine.getConfig()?.enabled) return undefined;
      return usageReader.read({ force: true })
        .then(() => {
          if (!workerDisposed && policyEngine) {
            return policyEngine.evaluate({ allowDispatch: false });
          }
          return undefined;
        })
        .catch(() => undefined);
    }, AGY_USAGE_REFRESH_MS);
  }

  return {
    dispose() {
      workerDisposed = true;
      if (liveSessionsDebounceTimer !== null) {
        cancelOnce(liveSessionsDebounceTimer);
        liveSessionsDebounceTimer = null;
      }
      policyEngine?.dispose?.();
      modelRegistryStore?.dispose?.();
      liveSessionsMonitor?.dispose?.();
      antigravity.dispose();
      codex.dispose();
      deepseek.dispose();
      proxyMonitor.dispose();
      void controlServer?.stop();
      if (intelTimer !== null) {
        cancel(intelTimer);
        intelTimer = null;
      }
      if (usageTimer !== null) {
        cancel(usageTimer);
        usageTimer = null;
      }
      cancel(timer);
      for (const subscription of subscriptions) subscription?.dispose();
    },
  };
}

export default function activate(orca) {
  return createWorker(orca);
}
