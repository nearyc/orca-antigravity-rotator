import { CockpitError, createCockpitSource, normalizedEmail } from '../../clients/cockpit-client.mjs';
import { executeAntigravityCockpitSync, previewAntigravityCockpitSync } from '../../clients/cockpit-orca-sync.mjs';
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
import { chooseAutomaticTarget, DEFAULT_SWITCH_STRATEGY, rankAccounts } from '../../core/quota-policy.mjs';
import { createSafetyTracker } from '../../core/safety.mjs';
import { createHistoryStore, maskableLabel, sanitizeExcluded } from '../../core/switch-history.mjs';
import {
  buildSyncIssue,
  formatSwitchOutcome,
  parseAccountResult,
  routePausePolicy,
  routeSummaryText,
  withOrcaIdentity,
} from './accounts.mjs';
import { defaultAgySettingsPath, readProviderState, writeProviderMode } from './fallback.mjs';
import {
  checkTcpPortDetailed,
  DEFAULT_AGY_PROXY_POOL,
  getProxyPoolOptions,
  mergeProxyOverrides,
  normalizeProxyPool,
  pickProxyForAccount,
  resolveDefaultProxyUrl,
  sanitizeProxyOverrides,
  syncActiveAgyProxy,
} from './proxy-pool.mjs';

const LIST = ['account', 'list', '--agent', 'antigravity', '--json'];
const PREF_KEY = 'account-panel-preferences';
const HISTORY_KEY = 'account-switch-history';

export function createAntigravityController(orca, {
  run = runOrca,
  now = Date.now,
  scheduleOnce = setTimeout,
  cancelOnce = clearTimeout,
  probeRetryMs = 4000,
  readCockpit = createCockpitSource({ now }),
  settingsPath = defaultAgySettingsPath(),
  env = process.env,
  previewSyncFromCockpit = (opts) => previewAntigravityCockpitSync({ env, ...opts }),
  runSyncFromCockpit = (opts) => executeAntigravityCockpitSync({ env, ...opts }),
  checkPort = undefined,
  probeProxyHealthOnRefresh = undefined,
} = {}) {
  const hasCustomCheckPort = typeof checkPort === 'function';
  const portChecker = hasCustomCheckPort ? checkPort : checkTcpPortDetailed;
  const shouldProbeProxyOnRefresh = probeProxyHealthOnRefresh ?? (hasCustomCheckPort || run === runOrca);
  let prefs = {
    auto: false,
    masked: false,
    source: 'orca',
    apiFallback: false,
    autoFallbackActive: false,
    fiveHourLow: FIVE_HOUR_THRESHOLD,
    weeklyLow: WEEKLY_THRESHOLD,
    switchStrategy: DEFAULT_SWITCH_STRATEGY,
    upgradeMinutes: UPGRADE_MINUTES,
    autoContinue: false,
    excludedKeys: [],
    proxyOverrides: sanitizeProxyOverrides(config.agy_proxy_overrides),
    proxyPool: null,
    defaultProxyUrl: undefined,
  };
  let proxyHealth = {};
  let proxyHealthAt = 0;
  let proxyHealthInFlight = null;
  let proxyTimeoutStreak = {};
  let proxyProbes = {};

  function computeUnhealthyProxyKeys() {
    const bad = new Set();
    if (!raw?.accounts?.length) return bad;
    const pool = effectiveProxyPool();
    const overrides = effectiveProxyOverrides();
    const defUrl = effectiveDefaultProxyUrl();
    for (const acc of raw.accounts) {
      const proxy = pickProxyForAccount({ id: acc.id, email: acc.email }, pool, overrides, defUrl);
      if (!proxy?.url) continue;
      const tcpOk = proxyHealth[proxy.url];
      const probe = proxyProbes[proxy.url];
      const probeBad = probe && (probe.ok === false || probe.googleSupported === false);
      if (tcpOk === false || probeBad) {
        if (acc.id) bad.add(acc.id);
        const mail = normalizedEmail(acc.email);
        if (mail) bad.add(mail);
        if (acc.identityKey) bad.add(acc.identityKey);
      }
    }
    return bad;
  }

  function setProxyProbes(nextMap = {}) {
    if (!nextMap || typeof nextMap !== 'object') return;
    proxyProbes = { ...nextMap };
    publish();
  }
  let raw = null;
  let providerState = readProviderState(settingsPath);
  let activeSince = null;
  let syncedAt = null;
  let error = null;
  let switching = false;
  let saving = false;
  let paused = false;
  let disposed = false;
  let operation = null;
  let revision = 0;
  let statusQueue = Promise.resolve();
  let probeRetryTimer = null;
  let probeRetries = 0;
  let noticeSeq = 0;
  let lastSwitchNotice = null;

  const safety = createSafetyTracker({
    cooldownMs: COOLDOWN,
    circuitWindowMs: CIRCUIT_WINDOW,
    circuitMax: CIRCUIT_MAX,
  });

  const autoContinuer = createAutoContinueRunner({
    agent: 'antigravity',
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
  const historyStore = createHistoryStore({
    storage: orca.storage,
    key: HISTORY_KEY,
    limit: HISTORY_LIMIT,
    now,
    log: (msg) => orca.log(msg),
    modeLabels: { 'mode:api': 'API 保底模式' },
  });

  function clearProbeRetry() {
    if (probeRetryTimer !== null) {
      cancelOnce(probeRetryTimer);
      probeRetryTimer = null;
    }
  }

  function scheduleProbeRetryIfNeeded() {
    clearProbeRetry();
    if (disposed || raw?.routeStatus !== 'probing' || probeRetries >= 2) return;
    probeRetries++;
    probeRetryTimer = scheduleOnce(() => {
      probeRetryTimer = null;
      if (!disposed) void refresh(false, false);
    }, probeRetryMs);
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

  const ready = Promise.all([
    Promise.resolve().then(() => orca.storage.get(PREF_KEY)).catch(() => null),
    Promise.resolve().then(() => orca.storage.get(HISTORY_KEY)).catch(() => null),
  ]).then(([saved, savedHistory]) => {
    providerState = readProviderState(settingsPath);
    // A previously enabled Claude/GPT policy must not silently enable Gemini rotation.
    prefs = {
      auto: saved?.auto === true && (saved.pool === undefined || saved.pool === 'gemini'),
      masked: saved?.masked === true,
      source: saved?.source === 'cockpit' ? 'cockpit' : 'orca',
      apiFallback: saved?.apiFallback === true,
      autoFallbackActive: saved?.autoFallbackActive === true && providerState.mode === 'api',
      fiveHourLow: clampThreshold(saved?.fiveHourLow, FIVE_HOUR_THRESHOLD),
      weeklyLow: clampThreshold(saved?.weeklyLow, WEEKLY_THRESHOLD),
      switchStrategy: saved?.switchStrategy === 'periodic-upgrade' ? 'periodic-upgrade' : DEFAULT_SWITCH_STRATEGY,
      upgradeMinutes: clampUpgradeMinutes(saved?.upgradeMinutes, UPGRADE_MINUTES),
      autoContinue: saved?.autoContinue === true,
      apiFallbackStats: normalizeApiStats(saved?.apiFallbackStats, providerState.mode === 'api', now()),
      excludedKeys: sanitizeExcluded(saved?.excludedKeys),
      proxyOverrides: sanitizeProxyOverrides(saved?.proxyOverrides),
      proxyPool: Array.isArray(saved?.proxyPool) ? normalizeProxyPool(saved.proxyPool, { allowEmpty: true }) : null,
      defaultProxyUrl: saved?.defaultProxyUrl === '' ? '' : (typeof saved?.defaultProxyUrl === 'string' ? saved.defaultProxyUrl : undefined),
    };
    historyStore.load(savedHistory);
  });

  function effectiveProxyPool() {
    return Array.isArray(prefs.proxyPool)
      ? prefs.proxyPool
      : getProxyPoolOptions(config.agy_proxy_pool?.length ? config.agy_proxy_pool : DEFAULT_AGY_PROXY_POOL);
  }

  function effectiveDefaultProxyUrl() {
    return resolveDefaultProxyUrl(effectiveProxyPool(), prefs.defaultProxyUrl);
  }

  function effectiveProxyOverrides() {
    return mergeProxyOverrides(config.agy_proxy_overrides, prefs.proxyOverrides);
  }

  function normalizePortCheckResult(res) {
    if (res && typeof res === 'object') {
      const ok = res.ok === true;
      const reason = typeof res.reason === 'string' && res.reason
        ? res.reason
        : (ok ? 'ok' : 'error');
      return { ok, reason };
    }
    return res ? { ok: true, reason: 'ok' } : { ok: false, reason: 'error' };
  }

  function hasProxyHealthChanged(prev, next) {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length !== nextKeys.length) return true;
    for (const k of nextKeys) {
      if (prev[k] !== next[k]) return true;
    }
    return false;
  }

  async function refreshProxyHealth(force = false) {
    if (proxyHealthInFlight) return proxyHealthInFlight;
    const at = now();
    const hasOffline = Object.values(proxyHealth).some((v) => v === false);
    if (!force && at - proxyHealthAt < 10_000 && !hasOffline) return proxyHealth;
    const task = (async () => {
      const pool = effectiveProxyPool();
      const urls = Array.from(new Set(pool.map((p) => p.url).filter(Boolean)));
      const urlSet = new Set(urls);
      for (const oldUrl of Object.keys(proxyTimeoutStreak)) {
        if (!urlSet.has(oldUrl)) delete proxyTimeoutStreak[oldUrl];
      }
      const next = {};
      await Promise.all(urls.map(async (url) => {
        let rawRes;
        try {
          rawRes = await portChecker(url);
        } catch {
          rawRes = { ok: false, reason: 'error' };
        }
        const { ok, reason } = normalizePortCheckResult(rawRes);
        if (ok) {
          next[url] = true;
          proxyTimeoutStreak[url] = 0;
        } else if (reason === 'refused' || reason === 'invalid') {
          next[url] = false;
          proxyTimeoutStreak[url] = 0;
        } else if (proxyHealth[url] === false) {
          next[url] = false;
          proxyTimeoutStreak[url] = Math.max(proxyTimeoutStreak[url] || 0, 2);
        } else {
          const streak = (proxyTimeoutStreak[url] || 0) + 1;
          proxyTimeoutStreak[url] = streak;
          next[url] = streak >= 2 ? false : true;
        }
      }));
      const changed = hasProxyHealthChanged(proxyHealth, next);
      proxyHealth = next;
      proxyHealthAt = now();
      if (changed && !disposed) publish();
      return proxyHealth;
    })().finally(() => {
      proxyHealthInFlight = null;
    });
    proxyHealthInFlight = task;
    return task;
  }

  function rankingOptions() {
    return {
      fiveHourLow: prefs.fiveHourLow,
      weeklyLow: prefs.weeklyLow,
      excludedKeys: new Set(prefs.excludedKeys),
      unhealthyProxyKeys: computeUnhealthyProxyKeys(),
    };
  }

  function accountKey(account) {
    const mail = normalizedEmail(account?.email);
    return mail || account?.id || null;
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

  function toStorablePrefs(value) {
    return JSON.parse(JSON.stringify(value));
  }

  async function savePrefs(next) {
    prefs = next;
    try {
      await orca.storage.set(PREF_KEY, toStorablePrefs(next));
      return true;
    } catch {
      return false;
    }
  }

  function syncProviderState() {
    providerState = readProviderState(settingsPath);
    const inApi = providerState.mode === 'api';
    const nextStats = normalizeApiStats(prefs.apiFallbackStats, inApi, now());
    const statsChanged =
      nextStats.totalMs !== prefs.apiFallbackStats?.totalMs ||
      nextStats.sessionStartedAt !== prefs.apiFallbackStats?.sessionStartedAt ||
      nextStats.entries !== prefs.apiFallbackStats?.entries;
    if ((!inApi && prefs.autoFallbackActive) || statsChanged) {
      void savePrefs({
        ...prefs,
        autoFallbackActive: inApi ? prefs.autoFallbackActive : false,
        apiFallbackStats: nextStats,
      });
    }
    return providerState;
  }

  function snapshot() {
    const at = now();
    const { accounts, current, best, alternative, allLow, eligibleCount, usableCount, nextRecovery } = raw
      ? rankAccounts(raw, at, rankingOptions())
      : { accounts: [], current: null, best: null, alternative: null, allLow: false, eligibleCount: 0, usableCount: 0, nextRecovery: null };
    const limit = safety.limitation(at);
    const inApiMode = providerState.mode === 'api';
    const autoFallbackActive = inApiMode && prefs.autoFallbackActive;
    const syncIssue = buildSyncIssue(raw, prefs.source, prefs.masked);
    const unswitchableCount = prefs.source === 'cockpit'
      ? accounts.filter((account) => !account.switchable).length : 0;
    const unsyncedCockpitCount = prefs.source === 'cockpit'
      ? accounts.filter((account) => {
          if (account.excluded || !account.valid) return false;
          const rawEntry = raw?.accounts.find((item) => item.id === account.id);
          return rawEntry?.unswitchableReason === 'not_in_orca';
        }).length
      : 0;
    const stats = prefs.apiFallbackStats ?? { totalMs: 0, sessionStartedAt: null, entries: 0 };
    const activeApiMs = inApiMode && Number.isFinite(stats.sessionStartedAt) ? Math.max(0, at - stats.sessionStartedAt) : 0;
    const apiFallbackStats = {
      totalMs: (stats.totalMs || 0) + activeApiMs,
      activeMs: activeApiMs,
      sessionStartedAt: inApiMode ? stats.sessionStartedAt : null,
      entries: stats.entries || 0,
    };
    const recoveryLabel = nextRecovery
      ? maskableLabel(prefs.masked, nextRecovery.email, `账号 ${nextRecovery.index + 1}`)
      : null;
    const validSummaryAccounts = accounts.filter((account) => !account.excluded && account.valid);
    const poolSummary = {
      eligibleCount,
      usableCount,
      validCount: validSummaryAccounts.length,
      fiveHourTotal: Math.round(validSummaryAccounts.reduce(
        (sum, account) => sum + (Number.isFinite(account.fiveHour?.remaining) ? account.fiveHour.remaining : 0),
        0,
      )),
      weeklyTotal: Math.round(validSummaryAccounts.reduce(
        (sum, account) => sum + (Number.isFinite(account.weekly?.remaining) ? account.weekly.remaining : 0),
        0,
      )),
      nextRecoveryAt: nextRecovery?.at ?? null,
      nextRecoveryLabel: recoveryLabel,
    };
    let policy;
    if (providerState.error) policy = providerState.error;
    else if (inApiMode) {
      if (!autoFallbackActive) policy = '当前为手动 API 模式 · 不会自动切回账号，需手动切回';
      else if (!prefs.auto) policy = '当前为自动 API 保底模式（自动轮换未开启）';
      else if (!prefs.apiFallback) policy = '当前为自动 API 保底模式（未开启全低切 API 与自动恢复）';
      else if (paused) policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
      else if (error || !raw) policy = '当前为自动 API 保底模式 · 等待成功读取账号';
      else if (!raw.chatHostUsesAgy && !raw.chatUsesAgy && raw.routeStatus !== 'probing') policy = '当前为自动 API 保底模式 · 未确认本机聊天使用 Antigravity';
      else if (limit) policy = `当前为自动 API 保底模式 · ${limit}`;
      else if (best) policy = '当前为自动 API 保底模式 · 检测到可用账号恢复，等待下一次自动切回';
      else policy = `当前为自动 API 保底模式 · 正在监控，任一可用账号恢复至 5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}% 将自动切回`;
    } else if (!prefs.auto) policy = '自动轮换未开启';
    else if (paused) policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
    else if (error || !raw) policy = '等待成功读取账号';
    else if (raw.identityUnavailable) policy = '未确认本机聊天使用这组账号，自动轮换暂停';
    else if (!raw.chatUsesAgy) policy = routePausePolicy(raw.routeStatus);
    else if (!current?.valid) policy = '等待当前账号的有效额度';
    else if (limit) policy = limit;
    else if (current.low && !alternative) {
      policy = prefs.apiFallback
        ? (allLow ? `所有可用账号额度均低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），等待切 API 保底` : '当前额度低，但仍有账号额度未知或过期，暂不切 API 保底')
        : '当前额度低，暂无可切换且额度充足的备用账号';
    } else if (chooseAutomaticTarget({ current, alternative }, activeSince, at, autoTargetOptions())) policy = '已找到符合轮换条件的账号，等待下一次自动检查';
    else if (prefs.switchStrategy === 'low-and-expiry') policy = `监控中：5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}% 切换，24h 临期号出现可提前抢占`;
    else policy = `监控中：5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}% 提前切换，满 ${prefs.upgradeMinutes} 分钟有更高分才切换`;
    const recommendedId = !error && !limit && !raw?.identityUnavailable && best && !best.active ? best.id : null;
    const recommendation = error ? '账号读取失败，无法推荐。'
      : !raw ? '正在读取账号。'
      : !accounts.length ? '所选来源尚未保存账号。'
      : inApiMode ? (
        !autoFallbackActive ? '当前处于手动 API 模式，可随时点击「切回账号模式」。'
          : best ? `已处于自动 API 保底模式；${best.active ? '当前账号' : '备用账号'}额度已恢复。`
            : '当前处于自动 API 保底模式，暂无额度充足的可用账号。'
      )
      : raw.identityUnavailable ? '无法确认本机 agy 登录身份，暂停切换。'
      : limit ?? (!best ? '暂无可切换且额度充足的账号。'
        : best.active ? '当前账号评分最高，无需立即切换。' : null);
    const selectedAccountId = raw?.selectedAccountId ?? null;
    return {
      revision, syncedAt, error, switching, paused, auto: prefs.auto, masked: prefs.masked,
      source: prefs.source, apiFallback: prefs.apiFallback,
      autoContinue: prefs.autoContinue,
      autoFallbackActive,
      providerMode: providerState.mode, providerError: providerState.error, allLow,
      identityUnavailable: raw?.identityUnavailable === true,
      routeStatus: raw?.routeStatus ?? null,
      routeSummary: routeSummaryText(raw?.routeStatus ?? null, prefs.source, raw, providerState.mode),
      syncIssue, unswitchableCount, unsyncedCockpitCount, apiFallbackStats, selectedAccountId,
      lastSwitchNotice: lastSwitchNotice
        ? { id: lastSwitchNotice.id, text: prefs.masked ? (lastSwitchNotice.maskedText ?? lastSwitchNotice.text) : lastSwitchNotice.text }
        : null,
      poolSummary, switchHistory: historyStore.project(raw?.accounts, prefs.masked),
      intervalSeconds: POLL_SECONDS, lowQuota: prefs.fiveHourLow,
      fiveHourLow: prefs.fiveHourLow, weeklyLow: prefs.weeklyLow,
      switchStrategy: prefs.switchStrategy,
      upgradeMinutes: prefs.upgradeMinutes,
      policy, model: null, recommendedId, recommendation,
      nextId: !error && !raw?.identityUnavailable && current ? alternative?.id ?? null : null,
      accounts: accounts.map(({ id, email, index, active, updatedAt, fiveHour, weekly, valid, low, score, scoreBreakdown, switchable, excluded, proxyUnhealthy }) => {
        const rawEntry = raw?.accounts.find((item) => item.id === id);
        const proxy = pickProxyForAccount({ id, email }, effectiveProxyPool(), effectiveProxyOverrides(), effectiveDefaultProxyUrl());
        const online = proxy.url ? (proxyHealth[proxy.url] ?? true) : true;
        const probe = proxy.url ? (proxyProbes[proxy.url] ?? null) : null;
        return {
          id, label: prefs.masked ? `账号 ${index + 1}` : email || `账号 ${index + 1}（邮箱未提供）`,
          planType: rawEntry?.planType ?? null,
          active, selected: rawEntry?.selected ?? active, excluded,
          updatedAt, fiveHour, weekly, valid, low, score, scoreBreakdown, switchable,
          unswitchableReason: rawEntry?.unswitchableReason ?? null,
          proxy: { ...proxy, online, probe, unhealthy: Boolean(proxyUnhealthy) },
        };
      }),
      proxyPool: effectiveProxyPool(),
      defaultProxyUrl: effectiveDefaultProxyUrl(),
      proxyHealth,
      proxyProbes,
    };
  }

  function publish() {
    if (disposed) return;
    revision++;
    const state = snapshot();
    orca.panels.post('accounts.changed', state);
    statusQueue = statusQueue.then(async () => {
      if (disposed || state.revision !== revision) return;
      const current = state.accounts.find((account) => account.active);
      const inApiMode = state.providerMode === 'api';
      const desynced = state.syncIssue?.kind === 'orca_desynced';
      const label = state.error ? '读取失败'
        : inApiMode ? 'API 保底模式'
        : state.syncedAt === null ? '读取中' : current?.label ?? '无当前账号';
      const quota = !inApiMode && !state.error && current?.fiveHour?.valid ? ` · 5 小时余 ${current.fiveHour.remaining}%` : '';
      const text = desynced && !inApiMode
        ? `Antigravity：需对齐 Orca · ${label.slice(0, 20)}`.slice(0, 64)
        : `Antigravity：${label.slice(0, 32)}${quota}`.slice(0, 64);
      const tooltipExtra = desynced && !inApiMode ? '检测到外部切号与 Orca 不一致，点击打开面板一键对齐' : state.policy;
      const tooltip = `Antigravity：${label.slice(0, 80)}${quota} · ${tooltipExtra}`.slice(0, 256);
      await orca.host.call('statusBar.update', {
        id: 'agy-status',
        text,
        tooltip,
        tone: state.error || desynced || current?.low || inApiMode ? 'warning' : 'neutral',
      });
    }).catch(() => orca.log('无法更新 Antigravity 状态栏。'));
  }

  function observe(result, at) {
    if (!result.activeAccountId) activeSince = null;
    else if (result.activeAccountId !== raw?.activeAccountId) activeSince = at;
    raw = result;
  }

  function accept(result) {
    const at = now();
    observe(result, at);
    const active = result?.accounts?.find((item) => item.id === result.activeAccountId) ?? null;
    if (active) {
      syncActiveAgyProxy(active, result?.accounts ?? [], {
        pool: effectiveProxyPool(),
        overrides: effectiveProxyOverrides(),
        defaultUrl: effectiveDefaultProxyUrl(),
      });
    }
    syncedAt = at;
    error = null;
  }

  async function readOrcaIdentity() {
    try { return parseAccountResult(await run(LIST)); } catch { return null; }
  }

  async function readAccounts(refreshQuota = false, forceQuota = false) {
    clearProbeRetry();
    try {
      let result;
      if (prefs.source === 'cockpit') {
        const orcaIdentity = await readOrcaIdentity();
        if (disposed) return false;
        const cockpit = await readCockpit({ activeEmail: orcaIdentity?.currentEmail, refresh: refreshQuota, force: forceQuota });
        result = withOrcaIdentity(cockpit, orcaIdentity);
      } else {
        result = parseAccountResult(await run(LIST));
      }
      if (!disposed) {
        accept(result);
        if (result.routeStatus !== 'probing') probeRetries = 0;
        scheduleProbeRetryIfNeeded();
      }
      return !disposed;
    } catch (err) {
      if (disposed) return false;
      const message = err instanceof CockpitError ? err.message
        : prefs.source === 'cockpit' ? '无法读取 Cockpit 账号。' : explain(err, '无法读取 Orca 账号。');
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
      .catch(() => orca.log('无法发送账号切换通知。'));
  }

  async function select(targetId, automatically, { skipNotify = false, recovering = false, reason = null } = {}) {
    const cockpitMode = prefs.source === 'cockpit';
    const target = raw.accounts.find(({ id }) => id === targetId);
    if (!target) return refusal('找不到所选账号。');
    if (cockpitMode && (raw.identityUnavailable || !target.orcaId)) {
      return refusal('无法确认本机登录或目标账号的 Orca 切换路径。');
    }
    const fromAccount = raw.accounts.find((item) => item.id === raw.activeAccountId) ?? null;
    const fromId = fromAccount?.id ?? raw.activeAccountId ?? null;
    const fromEmail = fromAccount?.email ?? raw.currentEmail ?? null;
    const orcaId = cockpitMode ? target.orcaId : targetId;
    switching = true;
    publish();
    try {
      if (cockpitMode) {
        const identity = await readOrcaIdentity();
        if (disposed) return refusal('插件已停止。');
        const checked = withOrcaIdentity(raw, identity);
        const chatOk = recovering
          ? (checked.chatHostUsesAgy || checked.chatUsesAgy || checked.routeStatus === 'probing')
          : checked.chatUsesAgy;
        if ((!recovering && checked.activeAccountId !== raw.activeAccountId) || checked.identityUnavailable ||
          checked.accounts.find(({ id }) => id === targetId)?.orcaId !== orcaId ||
          (automatically && !chatOk)) {
          observe(checked, now());
          return refusal('本机账号或聊天路由已变化，请刷新后重试。');
        }
        if (automatically) {
          const at = now();
          const rankedChecked = rankAccounts(checked, at, rankingOptions());
          const expectedId = recovering ? rankedChecked.best?.id : chooseAutomaticTarget(rankedChecked, activeSince, at, autoTargetOptions())?.id;
          if (expectedId !== targetId) {
            return refusal('额度状态已变化，已取消自动切换。');
          }
        }
      }
      const selection = await run(['account', 'select', '--agent', 'antigravity', '--account', orcaId, '--json']);
      if (disposed) return refusal('插件已停止。');
      const verified = parseAccountResult(selection);
      const result = cockpitMode ? withOrcaIdentity(raw, verified) : verified;
      if (verified.activeAccountId !== orcaId || result.activeAccountId !== targetId) {
        throw new OrcaFailure('Orca 未确认目标账号已激活。');
      }
      accept(result);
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
      const targetIndex = raw.accounts.findIndex((item) => item.id === targetId);
      const maskedLabel = `账号 ${targetIndex + 1}`;
      const rawLabel = target.email || maskedLabel;
      const message = formatSwitchOutcome(prefs.masked ? maskedLabel : rawLabel, verified);
      lastSwitchNotice = {
        id: ++noticeSeq,
        text: formatSwitchOutcome(rawLabel, verified),
        maskedText: formatSwitchOutcome(maskedLabel, verified),
      };
      if (automatically && !skipNotify) {
        notify('已自动切换 Antigravity 账号', message);
      }
      if (prefs.autoContinue) {
        void autoContinuer.trigger({ reason: '切换 Antigravity 账号' });
      }
      return { success: true };
    } catch (err) {
      paused = true;
      const checked = cockpitMode && !disposed ? await readOrcaIdentity() : null;
      if (cockpitMode && !disposed) observe(withOrcaIdentity(raw, checked), now());
      const readable = !disposed && (cockpitMode ? !raw.identityUnavailable : await readAccounts());
      const status = readable && raw.activeAccountId === targetId
        ? '重新读取时目标已是当前账号，但切换命令的结果无法确认。'
        : readable ? '重新读取时目标不是当前账号。' : '无法确认当前账号。';
      const message = `${explain(err, '切换命令未确认成功。')}${status}`;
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
      return refusal(message);
    } finally {
      switching = false;
    }
  }

  async function switchProviderMode(targetMode, automatically, { quietNotice = false, reason = null } = {}) {
    const activeAccount = raw?.accounts?.find((item) => item.id === raw?.activeAccountId) ?? null;
    const accountId = activeAccount?.id ?? raw?.activeAccountId ?? null;
    const accountEmail = activeAccount?.email ?? raw?.currentEmail ?? null;
    switching = true;
    publish();
    try {
      providerState = writeProviderMode(settingsPath, targetMode);
      const nextAutoFallbackActive = targetMode === 'api' && automatically;
      const nextApiStats = normalizeApiStats(prefs.apiFallbackStats, targetMode === 'api', now());
      await savePrefs({ ...prefs, autoFallbackActive: nextAutoFallbackActive, apiFallbackStats: nextApiStats });
      if (!quietNotice) {
        const hasEnvKey = Boolean(env?.GEMINI_API_KEY?.trim());
        if (targetMode === 'api') {
          const keyHint = hasEnvKey ? '' : '（未在当前环境变量检测到 GEMINI_API_KEY，请确认已在系统或 Orca 全局环境变量中配置）';
          const text = `已写入 API 保底模式（modelProvider: gemini）。已打开的聊天/终端不会自动重启，若仍受限流请新建聊天或重开会话${keyHint}。`;
          lastSwitchNotice = { id: ++noticeSeq, text };
          historyStore.append({
            kind: automatically ? 'api_fallback' : 'provider_manual',
            fromId: accountId,
            fromEmail: accountEmail,
            toId: 'mode:api',
            toEmail: null,
            reason: reason || (automatically
              ? `所有可用账号均低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），切至 API 保底`
              : '手动切至 API 模式'),
            success: true,
          });
          if (automatically) {
            safety.recordSwitch(now());
            notify('已自动切换至 API 保底模式', `所有可用账号 Gemini 额度均低于阈值（5h < ${prefs.fiveHourLow}% 或周 < ${prefs.weeklyLow}%），已写入 modelProvider: gemini。新开聊天或重开会话生效${keyHint}。`);
          }
          if (targetMode === 'api' && prefs.autoContinue) {
            void autoContinuer.trigger({ reason: '切入 Antigravity API 保底' });
          }
        } else {
          const text = '已移除 modelProvider 并切回账号模式。若原对话仍在 API 模式运行，请新建聊天或重开会话以使用账号额度。';
          lastSwitchNotice = { id: ++noticeSeq, text };
          historyStore.append({
            kind: 'provider_manual',
            fromId: 'mode:api',
            fromEmail: null,
            toId: accountId,
            toEmail: accountEmail,
            reason: reason || '手动切回账号模式',
            success: true,
          });
          if (automatically) {
            safety.recordSwitch(now());
            notify('已自动恢复 Antigravity 账号模式', text);
          }
        }
      }
      return { success: true };
    } catch (err) {
      if (automatically) paused = true;
      const message = explain(err, '无法更新 Antigravity CLI settings.json。');
      if (!disposed) {
        orca.log(message);
        historyStore.append({
          kind: 'error',
          fromId: targetMode === 'api' ? accountId : 'mode:api',
          fromEmail: targetMode === 'api' ? accountEmail : null,
          toId: targetMode === 'api' ? 'mode:api' : accountId,
          toEmail: targetMode === 'api' ? null : accountEmail,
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
    if (!best) return refusal('没有额度充足的可用账号可恢复。');
    const modeRes = await switchProviderMode('account', false, { quietNotice: true });
    if (!modeRes?.success) return modeRes;
    if (!best.active) {
      const switched = await select(best.id, automatically, { skipNotify: true, recovering: true });
      if (!switched?.success) {
        try {
          providerState = writeProviderMode(settingsPath, 'api');
          if (automatically && !prefs.autoFallbackActive) {
            await savePrefs({ ...prefs, autoFallbackActive: true });
          }
        } catch { /* Keep the original select failure as the primary refusal. */ }
        return switched;
      }
      if (disposed) return refusal('插件已停止。');
    } else if (automatically) {
      safety.recordSwitch(now());
    }
    historyStore.append({
      kind: 'api_recover',
      fromId: 'mode:api',
      fromEmail: null,
      toId: best.id,
      toEmail: best.email ?? null,
      reason: automatically
        ? `检测到可用账号额度恢复（5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}%），自动切回`
        : '手动切回账号模式并选中可用账号',
      success: true,
    });
    const formatRecoverNotice = (name) => best.active
      ? `已移除 modelProvider 并切回账号模式（${name}）。若原对话仍在 API 模式运行，请新建聊天或重开会话以切回账号额度。`
      : `已移回账号模式并切换至 ${name}。空闲聊天将在下次发消息时自动恢复为账号模式。`;
    const label = maskableLabel(prefs.masked, best.email, '可用账号');
    lastSwitchNotice = {
      id: ++noticeSeq,
      text: formatRecoverNotice(maskableLabel(false, best.email, '可用账号')),
      maskedText: formatRecoverNotice('可用账号'),
    };
    if (automatically) {
      notify(
        '已自动切回 Antigravity 账号模式',
        `检测到 ${label} 额度恢复至 5h ≥ ${prefs.fiveHourLow}% 且周 ≥ ${prefs.weeklyLow}%，已移除 modelProvider 并优先使用账号额度。`,
      );
    }
    return { success: true };
  }

  function syncOrca() {
    if (operation || saving) return refusal('正在读取或切换，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncProviderState();
      if (disposed) return refusal('插件已停止。');
      const identity = await readOrcaIdentity();
      if (!identity) return refusal('无法读取 Orca 当前登录状态。');
      const isDriftRestore = Boolean(identity.restoresSelectionAtLaunch && identity.credentialDrifted && identity.selectedAccountId);
      const targetOrcaId = isDriftRestore ? identity.selectedAccountId : identity.activeAccountId;
      if (!targetOrcaId) {
        return refusal('本机当前登录账号尚未保存到 Orca，请先在 Orca「设置 → Antigravity」添加账户。');
      }
      switching = true;
      publish();
      try {
        const selection = await run(['account', 'select', '--agent', 'antigravity', '--account', targetOrcaId, '--json']);
        if (disposed) return refusal('插件已停止。');
        const verified = parseAccountResult(selection);
        await readAccounts(false, false);
        historyStore.append({
          kind: 'sync',
          fromId: null,
          fromEmail: null,
          toId: targetOrcaId,
          toEmail: verified.currentEmail ?? null,
          reason: isDriftRestore ? '恢复 Windows 系统凭据至 Orca 选中账号' : '手工将本机当前账号对齐给 Orca',
          success: true,
        });
        const label = maskableLabel(prefs.masked, verified.currentEmail, '当前登录账号');
        const msg = isDriftRestore
          ? `已将本机系统凭据恢复为 ${label}。`
          : formatSwitchOutcome(label, verified);
        return { success: true, message: msg, runningSessions: verified.runningSessions };
      } catch (err) {
        const message = explain(err, isDriftRestore ? '无法恢复系统凭据。' : '无法将当前账号对齐给 Orca。');
        historyStore.append({
          kind: 'error',
          fromId: null,
          fromEmail: null,
          toId: targetOrcaId,
          toEmail: null,
          reason: message,
          success: false,
        });
        return refusal(message);
      } finally {
        switching = false;
      }
    });
  }

  function refresh(checkAuto, forceQuota = false) {
    if (operation) return operation.then(snapshot);
    if (saving || disposed) return Promise.resolve(snapshot());
    return exclusive(async () => {
      await ready;
      syncProviderState();
      const readOk = !disposed && (await readAccounts(true, forceQuota));
      if (readOk && !disposed && shouldProbeProxyOnRefresh) {
        await refreshProxyHealth(forceQuota).catch(() => {});
      }
      if (disposed || !readOk || !checkAuto || !prefs.auto ||
        paused || saving || providerState.error || safety.limitation(now())) return;
      const at = now();
      const ranked = rankAccounts(raw, at, rankingOptions());
      if (providerState.mode === 'api') {
        const canRecoverRoute = raw.chatHostUsesAgy || raw.chatUsesAgy ||
          (raw.routeStatus === 'probing' && (prefs.source !== 'cockpit' || raw.orcaAvailable));
        if (!prefs.autoFallbackActive || !prefs.apiFallback || !canRecoverRoute) return;
        if (ranked.best) await recoverToAccountMode(ranked.best, true);
        return;
      }
      if (!raw.chatUsesAgy || raw.identityUnavailable) return;
      const target = chooseAutomaticTarget(ranked, activeSince, at, autoTargetOptions());
      if (target) {
        await select(target.id, true, { reason: describeAutoReason(ranked, target) });
      } else if (prefs.apiFallback && ranked.allLow) {
        await switchProviderMode('api', true);
      }
    }).then(snapshot);
  }

  function manualSelect(mode, targetId) {
    if (operation || saving) return refusal('正在读取或切换，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncProviderState();
      const force = (mode === 'recommended' || mode === 'next') && prefs.source === 'cockpit';
      if (disposed || !(await readAccounts(force, force))) return refusal(error ?? '插件已停止。');
      if (saving) return refusal('正在更新偏好，请稍后再试。');
      const limit = safety.limitation(now());
      if (limit) return refusal(limit);
      if (raw.identityUnavailable) return refusal('无法确认本机 agy 登录身份，暂停切换。');
      let reason = '面板指定切换账号';
      if (mode === 'recommended') {
        if (!raw.accounts.length) return refusal(prefs.source === 'cockpit' ? '尚未在 Cockpit 中保存账号。' : '尚未在 Orca 中保存账号。');
        const { best } = rankAccounts(raw, now(), rankingOptions());
        if (!best) return refusal('没有额度数据有效且充足的账号。');
        if (best.active) return refusal('当前账号已经是最合适的账号。');
        targetId = best.id;
        reason = '点击「切换推荐账号」';
      } else if (mode === 'next') {
        if (!raw.accounts.length) return refusal(prefs.source === 'cockpit' ? '尚未在 Cockpit 中保存账号。' : '尚未在 Orca 中保存账号。');
        const { alternative } = rankAccounts(raw, now(), rankingOptions());
        if (!alternative) return refusal('当前没有可切换的备用候选账号。');
        targetId = alternative.id;
        reason = '点击「换下一号」';
      }
      if (!raw.accounts.some((account) => account.id === targetId)) return refusal('找不到所选账号。');
      if (raw.activeAccountId === targetId) return refusal('所选账号已是当前账号。');
      return select(targetId, false, { reason });
    });
  }

  function manualSetProvider(targetMode) {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    if (targetMode !== 'api' && targetMode !== 'account') return refusal('不支持的计费模式。');
    return exclusive(async () => {
      await ready;
      syncProviderState();
      if (providerState.error) return refusal(providerState.error);
      if (targetMode === 'account' && raw) {
        const { current, best } = rankAccounts(raw, now(), rankingOptions());
        if ((!current?.valid || current.low) && best && !best.active && !raw.identityUnavailable) {
          return recoverToAccountMode(best, false);
        }
      }
      return switchProviderMode(targetMode, false);
    });
  }

  async function toggleSkip(targetId) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新跳过列表。');
    const account = raw?.accounts?.find((item) => item.id === targetId);
    const key = account ? accountKey(account) : null;
    if (!key) return refusal('找不到目标账号。');
    const matches = (entry) => entry === key || entry === account.id || (account.orcaId && entry === account.orcaId);
    const wasExcluded = prefs.excludedKeys.some(matches);
    const excludedKeys = wasExcluded
      ? prefs.excludedKeys.filter((entry) => !matches(entry))
      : Array.from(new Set([...prefs.excludedKeys, key]));
    const next = { ...prefs, excludedKeys };
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, toStorablePrefs(next));
      prefs = next;
      publish();
      return { success: true, excluded: !wasExcluded };
    } catch {
      return refusal('无法保存跳过设置。');
    } finally {
      saving = false;
    }
  }

  async function setAccountProxy(targetId, proxyUrl) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新代理绑定。');
    const account = raw?.accounts?.find((item) => item.id === targetId);
    const key = String(account?.email || account?.id || '').trim().toLowerCase();
    if (!key) return refusal('找不到目标账号。');
    const rawUrl = typeof proxyUrl === 'string' ? proxyUrl.trim() : '';
    if (rawUrl && !/^https?:\/\/|^socks5h?:\/\//i.test(rawUrl)) {
      return refusal('代理地址格式不正确。');
    }
    const nextOverrides = { ...(prefs.proxyOverrides || {}) };
    if (rawUrl) nextOverrides[key] = rawUrl;
    else nextOverrides[key] = '';
    const next = { ...prefs, proxyOverrides: nextOverrides };
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, toStorablePrefs(next));
      prefs = next;
    } catch (err) {
      saving = false;
      return refusal(`无法保存代理绑定：${err?.message || err}`);
    }
    try {
      const active = raw?.accounts?.find((item) => item.id === raw.activeAccountId) ?? null;
      const chosen = syncActiveAgyProxy(active, raw?.accounts ?? [], {
        pool: effectiveProxyPool(),
        overrides: effectiveProxyOverrides(),
        defaultUrl: effectiveDefaultProxyUrl(),
      });
      await refreshProxyHealth(true).catch(() => {});
      publish();
      return {
        success: true,
        proxy: pickProxyForAccount(account, effectiveProxyPool(), effectiveProxyOverrides(), effectiveDefaultProxyUrl()),
        activeProxy: chosen,
      };
    } catch (err) {
      publish();
      return {
        success: true,
        proxy: pickProxyForAccount(account, effectiveProxyPool(), effectiveProxyOverrides(), effectiveDefaultProxyUrl()),
        warning: String(err?.message || err),
      };
    } finally {
      saving = false;
    }
  }

  async function setProxyPoolConfig({ pool, defaultUrl, reset = false } = {}) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新出口池配置。');
    const nextPool = reset
      ? DEFAULT_AGY_PROXY_POOL.map(({ url, label }) => ({ url, label }))
      : normalizeProxyPool(pool, { allowEmpty: true });
    const nextDefault = reset
      ? resolveDefaultProxyUrl(nextPool, undefined)
      : (defaultUrl === '' ? '' : resolveDefaultProxyUrl(nextPool, defaultUrl));
    const next = { ...prefs, proxyPool: nextPool, defaultProxyUrl: nextDefault };
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, toStorablePrefs(next));
      prefs = next;
    } catch (err) {
      saving = false;
      return refusal(`无法保存出口池配置：${err?.message || err}`);
    }
    try {
      const active = raw?.accounts?.find((item) => item.id === raw.activeAccountId) ?? null;
      syncActiveAgyProxy(active, raw?.accounts ?? [], {
        pool: nextPool,
        overrides: effectiveProxyOverrides(),
        defaultUrl: nextDefault,
      });
      await refreshProxyHealth(true).catch(() => {});
    } catch { /* ignore health errors */ } finally {
      saving = false;
    }
    publish();
    return { success: true, proxyPool: nextPool, defaultProxyUrl: nextDefault, proxyHealth };
  }

  function getProxyConfig() {
    return {
      proxyPool: effectiveProxyPool(),
      defaultProxyUrl: effectiveDefaultProxyUrl(),
      proxyHealth,
      proxyProbes,
    };
  }

  async function clearSwitchHistory() {
    await ready;
    if (disposed) return refusal('插件已停止。');
    try {
      await historyStore.clear();
      publish();
      return { success: true };
    } catch {
      return refusal('无法清空切换历史。');
    }
  }

  async function setPreferences(input) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新偏好。');
    const next = { ...prefs };
    if (typeof input?.masked === 'boolean') next.masked = input.masked;
    if (typeof input?.auto === 'boolean') next.auto = input.auto;
    if (typeof input?.apiFallback === 'boolean') next.apiFallback = input.apiFallback;
    if (typeof input?.autoContinue === 'boolean') next.autoContinue = input.autoContinue;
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
    if (input?.resetApiStats === true) {
      next.apiFallbackStats = {
        totalMs: 0,
        sessionStartedAt: providerState.mode === 'api' ? now() : null,
        entries: providerState.mode === 'api' ? 1 : 0,
      };
    }
    const changeSource = (input?.source === 'orca' || input?.source === 'cockpit') && input.source !== prefs.source;
    if (changeSource) {
      if (operation) return refusal('正在同步账号，请稍后更换来源。');
      next.source = input.source;
      next.auto = false;
    }
    const shouldResume = input?.resume === true;
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, toStorablePrefs(next));
      if (shouldResume || !next.auto || !prefs.auto) paused = false;
      if (next.auto && !prefs.auto) activeSince = raw?.activeAccountId ? now() : null;
      prefs = next;
      if (changeSource) {
        clearProbeRetry();
        probeRetries = 0;
        lastSwitchNotice = null;
        raw = null;
        activeSince = null;
        syncedAt = null;
        error = null;
      }
      publish();
    } catch {
      return refusal('无法保存面板偏好。');
    } finally { saving = false; }
    if (changeSource && !disposed) await refresh(false, false);
    else if ((shouldResume || ((thresholdChanged || strategyChanged || upgradeMinutesChanged) && next.auto)) && !disposed) await refresh(true, false);
    return { success: true };
  }

  function autoFallbackNow(reason) {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncProviderState();
      if (providerState.error) return refusal(providerState.error);
      if (!prefs.apiFallback) return refusal('未开启「全低切 API」保底。');
      return switchProviderMode('api', true, { reason });
    });
  }

  function buildSyncFilter() {
    const excludedKeys = new Set(prefs.excludedKeys);
    const expiredKeys = new Set();
    if (raw) {
      const ranked = rankAccounts(raw, now(), rankingOptions());
      for (const acc of ranked.accounts) {
        if (!acc.valid) {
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
    if (operation || saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    try {
      const plan = await previewSyncFromCockpit(buildSyncFilter());
      const formatList = (items) => items.map((item, i) => maskableLabel(prefs.masked, item?.email, `账号 ${i + 1}`));
      return {
        success: true,
        platform: 'antigravity',
        cockpitCount: plan.cockpitCount,
        orcaCount: plan.orcaCount,
        toAdd: formatList(plan.toAdd),
        toRemove: formatList(plan.toRemove),
        ignoredExcludedCount: plan.ignoredExcludedCount ?? 0,
        ignoredExpiredCount: plan.ignoredExpiredCount ?? 0,
        alreadySynced: plan.alreadySynced,
      };
    } catch (err) {
      return refusal(explain(err, '无法对比 Cockpit 与 Orca 的 Antigravity 账号。'));
    }
  }

  function syncFromCockpit() {
    if (operation || saving || switching || disposed) return refusal('正在读取或切换，请稍后再试。');
    return exclusive(async () => {
      await ready;
      syncProviderState();
      switching = true;
      publish();
      try {
        const res = await runSyncFromCockpit(buildSyncFilter());
        await readAccounts(true, false);
        const summary = `已从 Cockpit 同步 Antigravity 账号至 Orca：新增 ${res.added} 个，移除 ${res.removed} 个。`;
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
        return refusal(explain(err, '同步 Antigravity 账号到 Orca 失败。'));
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
      ? `已续跑 ${res.resumed} 个因额度/限流暂停的 Antigravity 会话。`
      : res.checked > 0
        ? `已检查 ${res.checked} 个近期空闲会话，未发现因限流暂停的 Antigravity 聊天。`
        : '近期 30 分钟内未发现空闲的 Antigravity 聊天。';
    lastSwitchNotice = { id: ++noticeSeq, text: message };
    publish();
    return { success: true, ...res, message };
  }

  return {
    read: async () => { await ready; syncProviderState(); return snapshot(); },
    refresh,
    manualSelect,
    manualSetProvider,
    autoFallbackNow,
    resumePausedChats,
    previewCockpitSync,
    syncFromCockpit,
    toggleSkip,
    setAccountProxy,
    setProxyPoolConfig,
    setProxyProbes,
    getProxyConfig,
    refreshProxyHealth,
    syncOrca,
    setPreferences,
    clearSwitchHistory,
    dispose() {
      disposed = true;
      clearProbeRetry();
    },
  };
}
