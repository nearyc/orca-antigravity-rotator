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
import { createControlServer, DEFAULT_CONTROL_PORT } from './core/control-server.mjs';
import { parseAccountResult } from './providers/antigravity/accounts.mjs';
import { createAntigravityController } from './providers/antigravity/controller.mjs';
import { defaultAgySettingsPath, readProviderState, writeProviderMode } from './providers/antigravity/fallback.mjs';
import { parseCodexOrcaSnapshot, parseCodexSelectResult, withCodexOrcaIdentity } from './providers/codex/accounts.mjs';
import { createCodexController } from './providers/codex/controller.mjs';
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
  applyCustomProviderFallback,
  applyOpenAiRelayFallback,
  AUTO_REDEEM_WINDOW_MS,
  captureDshSnapshot,
  codexAuthPaths,
  consumeCodexResetCredit,
  createAutoContinueRunner,
  createCodexController,
  createCodexSseRelay,
  createControlServer,
  createDeepSeekController,
  decryptCockpitAccountFile,
  DEFAULT_CONTROL_PORT,
  defaultAgySettingsPath,
  defaultCodexConfigPath,
  defaultDshProfilesDir,
  deleteDshModel,
  executeAntigravityCockpitSync,
  executeCodexCockpitSync,
  executeDshSync,
  findExpiringResetCreditCandidate,
  isRateLimitPausedTurn,
  mergeCordisPatchEntries,
  mergeProfilePackageJson,
  orcaCommandEnv,
  parseAccountResult,
  parseCodexOrcaSnapshot,
  parseCodexSelectResult,
  parseCordisPatchYaml,
  patchCodexConfigPreamble,
  planAntigravityCockpitSync,
  planCodexCockpitSync,
  planDshSync,
  previewAntigravityCockpitSync,
  previewCodexCockpitSync,
  probeDshModel,
  readCodexConfigState,
  readDshProfileSnapshot,
  readProviderState,
  resolveCodexAccountHome,
  resolveCodexCliCommand,
  resolveOrcaBinary,
  restoreCustomProviderFallback,
  restoreDshSnapshot,
  restoreOpenAiRelayFallback,
  serializeCordisPatchYaml,
  setDshDefaultModel,
  toggleDshModel,
  updateDshQuickSettings,
  upsertDshModel,
  withCodexOrcaIdentity,
  writeProviderMode,
};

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
  env = process.env,
  enableCodex = undefined,
  redeemResetCredit = undefined,
  resolveAccountHome = undefined,
  codexSseRelay = undefined,
  enableControlServer = undefined,
  controlPort = DEFAULT_CONTROL_PORT,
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
    env,
    ...(redeemResetCredit ? { redeemResetCredit } : {}),
    ...(resolveAccountHome ? { resolveAccountHome } : {}),
    ...(codexSseRelay ? { sseRelay: codexSseRelay } : {}),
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
  const controlServer = controlActive
    ? createControlServer({
        antigravity,
        codex,
        preferredPort: controlPort,
        log: (msg) => orca.log(msg),
      })
    : null;
  if (controlServer) void controlServer.start();

  const subscriptions = [
    orca.commands.register('rotate-now', () => antigravity.manualSelect('recommended')),
    orca.commands.register('rotate-codex-now', () => codex.manualSelect('recommended')),
    // This contribution wakes the worker; it does not start another polling path.
    orca.events.on('workspace.changed', () => {}),
    orca.panels.handle('accounts.read', () => antigravity.read()),
    orca.panels.handle('accounts.refresh', () => antigravity.refresh(false, true)),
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
  ];

  void antigravity.refresh(false, false);
  if (codexAutoActive) void codex.refresh(false, false);
  if (run === runOrca || dshProfilesDir) void deepseek.refresh();

  const timer = schedule(() => {
    const agyTask = antigravity.refresh(true, false);
    if (codexAutoActive) void codex.refresh(true, false);
    return agyTask;
  }, POLL_SECONDS * 1000);

  return {
    dispose() {
      antigravity.dispose();
      codex.dispose();
      deepseek.dispose();
      proxyMonitor.dispose();
      void controlServer?.stop();
      cancel(timer);
      for (const subscription of subscriptions) subscription?.dispose();
    },
  };
}

export default function activate(orca) {
  return createWorker(orca);
}
