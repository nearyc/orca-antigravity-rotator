import { execFile } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { LOW_QUOTA, UPGRADE_INTERVAL_MINUTES, chooseAutomaticTarget, rankAccounts } from './quota-policy.mjs';
import { CockpitError, createCockpitSource, normalizedEmail } from './cockpit-quota.mjs';

const exec = promisify(execFile);
const LIST = ['account', 'list', '--agent', 'antigravity', '--json'];
const PREF_KEY = 'account-panel-preferences';
const DAY = 86_400_000;

function loadConfig() {
  try { return JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')); }
  catch { return {}; }
}

const config = loadConfig();
const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
const POLL_SECONDS = Math.max(60, Math.min(3600, positive(config.native_refresh_seconds, 60)));
const COOLDOWN = positive(config.cooldown_seconds, 30) * 1000;
const CIRCUIT_WINDOW = positive(config.circuit_breaker_window_seconds, 180) * 1000;
const CIRCUIT_MAX = Math.ceil(positive(config.circuit_breaker_max_switches, 5));

export function resolveOrcaBinary(platform = process.platform, env = process.env, home = homedir(), exists = existsSync) {
  const override = env.ORCA_CLI_COMMAND;
  if (platform === 'win32') {
    const explicit = win32.isAbsolute(override || '') ? override.replace(/\.(cmd|bat)$/i, '.exe') : '';
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const dirs = (env.Path ?? env.PATH ?? '').split(';').map((dir) => dir.trim().replace(/^"|"$/g, ''));
    return [
      /\.exe$/i.test(explicit) && explicit,
      win32.join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      ...dirs.filter((dir) => win32.isAbsolute(dir)).map((dir) => win32.join(dir, 'orca.exe')),
    ].find((candidate) => candidate && exists(candidate)) ?? null;
  }
  return [
    override && isAbsolute(override) && override,
    join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
  ].find((candidate) => candidate && exists(candidate)) ?? (platform === 'linux' ? 'orca-ide' : 'orca');
}

class OrcaFailure extends Error {}

const cleanText = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';

export function defaultAgySettingsPath(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

export function readProviderState(settingsPath = defaultAgySettingsPath()) {
  let rawText;
  try {
    rawText = readFileSync(settingsPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, provider: null, mode: 'account', data: {}, error: null };
    return { exists: false, provider: null, mode: 'unknown', data: null, error: '无法读取 Antigravity CLI settings.json。' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { exists: true, provider: null, mode: 'unknown', data: null, error: 'Antigravity CLI settings.json 格式无效。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, provider: null, mode: 'unknown', data: null, error: 'Antigravity CLI settings.json 根节点必须为对象。' };
  }
  const provider = typeof parsed.modelProvider === 'string' && parsed.modelProvider.trim()
    ? parsed.modelProvider.trim() : null;
  return {
    exists: true,
    provider,
    mode: provider === 'gemini' ? 'api' : 'account',
    data: parsed,
    error: null,
  };
}

export function writeProviderMode(settingsPath = defaultAgySettingsPath(), targetMode) {
  if (targetMode !== 'api' && targetMode !== 'account') {
    throw new OrcaFailure('不支持的计费模式。');
  }
  const state = readProviderState(settingsPath);
  if (state.error) throw new OrcaFailure(state.error);
  const next = { ...state.data };
  if (targetMode === 'api') next.modelProvider = 'gemini';
  else delete next.modelProvider;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    throw new OrcaFailure('无法写入 Antigravity CLI settings.json。');
  }
  return readProviderState(settingsPath);
}

export function parseAccountResult(result) {
  const accounts = result?.accounts;
  const active = result?.activeAccountId;
  if (!Array.isArray(accounts) || (active !== null && typeof active !== 'string') ||
    !accounts.every((item) => typeof item?.id === 'string' && item.id.length > 0 && !item.id.startsWith('-') && item.id !== 'system') ||
    new Set(accounts.map((item) => item.id)).size !== accounts.length ||
    (active !== null && !accounts.some((item) => item.id === active))) {
    throw new OrcaFailure('Orca 返回的账号数据格式不正确。');
  }
  const selectedRaw = result.selectedAccountId;
  const selectedAccountId = selectedRaw === undefined
    ? active
    : typeof selectedRaw === 'string' && accounts.some((item) => item.id === selectedRaw)
      ? selectedRaw
      : null;
  let routeStatus;
  if (result.chatKeyOnAgy === true) routeStatus = 'key-or-non-personal';
  else if (result.agyInstalled === false) routeStatus = 'not-installed';
  else if (result.chatAgySignedOut === true) routeStatus = 'signed-out';
  else if (result.chatUsesAgy === true) routeStatus = 'ready';
  else if (result.chatUsesAgy === false) routeStatus = 'unsupported';
  else routeStatus = 'probing';
  const runningSessions = result.runningSessions && typeof result.runningSessions === 'object'
    ? {
        restarting: Number.isInteger(result.runningSessions.restarting) ? result.runningSessions.restarting : 0,
        notMoved: Number.isInteger(result.runningSessions.notMoved) ? result.runningSessions.notMoved : 0,
        fresh: Number.isInteger(result.runningSessions.fresh) ? result.runningSessions.fresh : 0,
      }
    : null;
  return {
    accounts: accounts.map(({ id, email, usage }) => ({ id, email: cleanText(email) || null, usage })),
    activeAccountId: active,
    selectedAccountId,
    currentEmail: result.currentAccount?.identityKnown === true
      ? normalizedEmail(result.currentAccount.email) || null : null,
    currentUnread: result.currentAccount?.unread === true,
    tokenExpired: Number.isFinite(result.currentAccount?.expiredAt),
    cannotRefresh: result.currentAccount?.cannotRefresh === true,
    chatUsesAgy: result.chatUsesAgy === true && result.chatKeyOnAgy !== true,
    chatHostUsesAgy: result.chatUsesAgy === true,
    chatKeyOnAgy: result.chatKeyOnAgy === true,
    routeStatus,
    runningSessions,
  };
}

export function orcaCommandEnv(platform = process.platform, inherited = process.env, home = homedir()) {
  const env = { ...inherited };
  // Orca's Windows worker allowlist omits APPDATA, but its CLI needs it to find the local runtime.
  if (platform === 'win32' && !env.APPDATA) env.APPDATA = win32.join(home, 'AppData', 'Roaming');
  delete env.ORCA_ENVIRONMENT;
  delete env.ORCA_PAIRING_CODE;
  return env;
}

async function runOrca(args) {
  const bin = resolveOrcaBinary();
  if (!bin) throw new OrcaFailure('找不到 Orca 的原生命令行程序（orca.exe）。');
  const env = orcaCommandEnv();
  // Account commands resolve their runtime from cwd; never inherit a focused WSL workspace.
  const cwd = isAbsolute(bin) ? dirname(bin) : homedir();
  let stdout;
  try {
    ({ stdout } = await exec(bin, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 12_000, maxBuffer: 2 * 1024 * 1024 }));
  } catch (error) {
    throw new OrcaFailure(error.killed ? 'Orca 命令超时。' : 'Orca 账号命令执行失败，请确认 Orca 正在运行且支持账号管理。');
  }
  let reply;
  try { reply = JSON.parse(stdout); } catch { throw new OrcaFailure('无法解析 Orca 的返回结果。'); }
  if (reply?.ok !== true) throw new OrcaFailure('Orca 拒绝执行账号操作。');
  return reply.result;
}

function createTelemetry(now) {
  const dir = join(homedir(), '.config', 'orca', 'antigravity-chat', 'antigravity-acp', 'brain');
  let cached;
  let pending;
  async function scan() {
    const time = now();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) { return { status: error.code === 'ENOENT' ? 'empty' : 'error' }; }
    let input = 0, output = 0, cache = 0, records = 0, partial = false;
    const nonnegative = (n) => Number.isFinite(n) && n > 0 ? n : 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = join(dir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      const stream = createReadStream(file, { encoding: 'utf8' });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.includes('input_tokens')) continue;
          try {
            const row = JSON.parse(line);
            const at = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
            if (!Number.isFinite(at) || at < time - DAY || at > time) continue;
            const i = nonnegative(row.input_tokens);
            const o = nonnegative(row.output_tokens);
            const c = nonnegative(row.cache_read_tokens);
            if (i + o + c === 0) continue;
            input += i; output += o; cache += c; records++;
          } catch { /* Ignore incomplete transcript lines. */ }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') partial = true;
      } finally {
        lines.close();
        stream.destroy();
      }
    }
    if (!records) return { status: partial ? 'error' : 'empty' };
    const prices = config.pricing ?? {};
    const cost = (input * (prices.input_per_million ?? 1.25) +
      output * (prices.output_per_million ?? 5) + cache * (prices.cache_read_per_million ?? 0.30)) / 1_000_000;
    return { status: 'ok', input, output, cache, records, total: input + output + cache, partial, cost };
  }
  return async () => {
    if (cached && now() - cached.at < POLL_SECONDS * 1000) return cached.value;
    if (!pending) pending = scan().then((value) => {
      cached = { value, at: now() };
      return value;
    }).finally(() => { pending = null; });
    return pending;
  };
}

const refusal = (reason) => ({ success: false, reason });
const explain = (err, fallback) => err instanceof OrcaFailure ? err.message : fallback;

function withOrcaIdentity(cockpit, orca) {
  const unique = new Map();
  const orcaCounts = new Map();
  const orcaLabels = new Map();
  for (const { id, email } of orca?.accounts ?? []) {
    const key = normalizedEmail(email);
    orcaLabels.set(id, key || null);
    if (key) {
      orcaCounts.set(key, (orcaCounts.get(key) ?? 0) + 1);
      unique.set(key, unique.has(key) ? null : id);
    }
  }
  const counts = new Map();
  for (const { email } of cockpit.accounts) if (email) counts.set(email, (counts.get(email) ?? 0) + 1);
  const accounts = cockpit.accounts.map((account) => {
    let unswitchableReason = null;
    if (!orca) unswitchableReason = 'orca_unavailable';
    else if (!account.email) unswitchableReason = 'missing_email';
    else if (counts.get(account.email) > 1) unswitchableReason = 'duplicate_cockpit';
    else if ((orcaCounts.get(account.email) ?? 0) > 1) unswitchableReason = 'duplicate_orca';
    else if (!unique.get(account.email)) unswitchableReason = 'not_in_orca';
    const orcaId = unswitchableReason === null ? unique.get(account.email) ?? null : null;
    // Only use the actual login, never Cockpit's selected row or a saved-but-inactive Orca account.
    const active = unswitchableReason === null && account.email === orca?.currentEmail;
    const selected = unswitchableReason === null && orcaId !== null && orcaId === orca?.selectedAccountId;
    return { ...account, active, selected, orcaId, switchable: Boolean(orcaId), unswitchableReason };
  });
  const activeAccountId = accounts.find(({ active }) => active)?.id ?? null;
  const orcaActiveId = orca?.activeAccountId ?? null;
  const orcaSelectedId = orca?.selectedAccountId ?? null;
  return {
    accounts,
    activeAccountId,
    selectedAccountId: accounts.find(({ selected }) => selected)?.id ?? null,
    orcaAvailable: Boolean(orca),
    orcaActiveId,
    orcaSelectedId,
    orcaActiveEmail: orca?.currentEmail ?? (orcaActiveId ? orcaLabels.get(orcaActiveId) ?? null : null),
    orcaSelectedEmail: orcaSelectedId ? orcaLabels.get(orcaSelectedId) ?? null : null,
    selectionMismatch: Boolean(orcaActiveId && orcaSelectedId !== orcaActiveId),
    currentUnread: orca?.currentUnread === true,
    tokenExpired: orca?.tokenExpired === true,
    cannotRefresh: orca?.cannotRefresh === true,
    chatUsesAgy: orca?.chatUsesAgy === true,
    chatHostUsesAgy: orca?.chatHostUsesAgy === true,
    chatKeyOnAgy: orca?.chatKeyOnAgy === true,
    routeStatus: orca?.routeStatus ?? null,
    identityUnavailable: !activeAccountId,
  };
}

function maskableLabel(masked, email, fallback) {
  return masked ? fallback : email || fallback;
}

function buildSyncIssue(raw, source, masked) {
  if (!raw) return null;
  const activeId = source === 'cockpit' ? raw.orcaActiveId : raw.activeAccountId;
  const selectedId = source === 'cockpit' ? raw.orcaSelectedId : raw.selectedAccountId;
  const activeEmail = source === 'cockpit' ? raw.orcaActiveEmail : raw.currentEmail;
  const selectedEmail = source === 'cockpit'
    ? raw.orcaSelectedEmail
    : raw.accounts.find((account) => account.id === selectedId)?.email ?? null;
  if (activeId && selectedId !== activeId) {
    return {
      kind: 'orca_desynced',
      canSync: true,
      activeId,
      activeLabel: maskableLabel(masked, activeEmail, '本机当前账号'),
      selectedLabel: maskableLabel(masked, selectedEmail, 'Orca 原选中账号'),
    };
  }
  if ((source !== 'cockpit' || raw.orcaAvailable) && !activeId && activeEmail) {
    return {
      kind: 'active_not_in_orca',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '当前登录账号'),
    };
  }
  if (raw.tokenExpired && raw.cannotRefresh) {
    return {
      kind: 'token_expired',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '当前登录账号'),
    };
  }
  if (source === 'cockpit' && raw.orcaAvailable && raw.identityUnavailable && activeEmail) {
    return {
      kind: 'active_not_in_cockpit',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '本机当前账号'),
    };
  }
  return null;
}

function routePausePolicy(routeStatus) {
  switch (routeStatus) {
    case 'key-or-non-personal':
      return '未确认本机聊天使用这组账号（Orca 当前为 API 密钥或非 Google 个人登录），自动轮换暂停';
    case 'signed-out':
      return '未确认本机聊天使用这组账号（本机 agy 尚未登录），自动轮换暂停';
    case 'not-installed':
      return '未确认本机聊天使用这组账号（未检测到 agy CLI），自动轮换暂停';
    case 'probing':
      return '未确认本机聊天使用这组账号（Orca 正在探测 agy 状态，稍后自动重试），自动轮换暂停';
    default:
      return '未确认本机聊天使用这组账号，自动轮换暂停';
  }
}

function routeSummaryText(routeStatus, source, raw, providerMode) {
  if (!raw) return null;
  if (providerMode === 'api') return 'API 保底模式（使用 GEMINI_API_KEY，不消耗账号池额度）';
  if (source === 'cockpit' && !raw.orcaAvailable) return '未连接到 Orca，仅展示 Cockpit 额度';
  switch (routeStatus) {
    case 'ready': return 'Google 账户 · agy 聊天与终端可跟随切号';
    case 'probing': return 'Orca 正在冷探测 agy 聊天状态（冷启动可能需数秒）';
    case 'key-or-non-personal': return 'Orca 当前使用 API 密钥或非个人 Google 登录';
    case 'signed-out': return '本机 agy 尚未登录';
    case 'not-installed': return '未检测到 agy CLI';
    case 'unsupported': return '未确认本机聊天使用 agy Google 账号';
    default: return null;
  }
}

function formatSwitchOutcome(targetLabel, selection) {
  const sessions = selection?.runningSessions;
  const parts = [`已切换至 ${targetLabel}。空闲聊天会在下次发消息（如“继续”）时自动以新账号恢复对话`];
  if (sessions?.restarting > 0) parts.push(`已安排重启 ${sessions.restarting} 个终端会话`);
  if (sessions?.notMoved > 0) parts.push(`另有 ${sessions.notMoved} 个终端保持原账号`);
  return `${parts.join('；')}。`;
}

export function createWorker(orca, { run = runOrca, now = Date.now, schedule = setInterval, cancel = clearInterval,
  scheduleOnce = setTimeout, cancelOnce = clearTimeout, probeRetryMs = 4000,
  readCockpit = createCockpitSource({ now }), settingsPath = defaultAgySettingsPath(),
  env = process.env } = {}) {
  let prefs = { auto: false, masked: false, source: 'orca', apiFallback: false, autoFallbackActive: false };
  let raw = null;
  let providerState = readProviderState(settingsPath);
  let activeSince = null;
  let syncedAt = null;
  let error = null;
  let switching = false;
  let operation = null;
  let saving = false;
  let paused = false;
  let disposed = false;
  let revision = 0;
  let history = [];
  let trippedUntil = 0;
  let statusQueue = Promise.resolve();
  let probeTimer = null;
  let probeRetries = 0;
  let lastSwitchNotice = null;
  let noticeSeq = 0;
  const telemetry = createTelemetry(now);

  function clearProbeRetry() {
    if (probeTimer !== null) {
      cancelOnce(probeTimer);
      probeTimer = null;
    }
  }

  const ready = Promise.resolve().then(() => orca.storage.get(PREF_KEY)).then((saved) => {
    // A previously enabled Claude/GPT policy must not silently enable Gemini rotation.
    prefs = {
      auto: saved?.auto === true && (saved.pool === undefined || saved.pool === 'gemini'),
      masked: saved?.masked === true,
      source: saved?.source === 'cockpit' ? 'cockpit' : 'orca',
      apiFallback: saved?.apiFallback === true,
      autoFallbackActive: saved?.autoFallbackActive === true && providerState.mode === 'api',
    };
  }).catch(() => orca.log('无法读取面板偏好，已使用安全默认值。'));

  async function savePrefs(next) {
    prefs = next;
    try {
      await orca.storage.set(PREF_KEY, next);
      return true;
    } catch {
      return false;
    }
  }

  function syncProviderState() {
    providerState = readProviderState(settingsPath);
    if (providerState.mode === 'account' && prefs.autoFallbackActive) {
      void savePrefs({ ...prefs, autoFallbackActive: false });
    }
    return providerState;
  }

  function recordSwitch(at) {
    history = history.filter((time) => at - time < Math.max(CIRCUIT_WINDOW, COOLDOWN));
    history.push(at);
    if (history.filter((time) => at - time < CIRCUIT_WINDOW).length >= CIRCUIT_MAX) trippedUntil = at + CIRCUIT_WINDOW;
  }

  function limitation(at) {
    if (trippedUntil > at) return `切换过于频繁，已暂停（还需 ${Math.ceil((trippedUntil - at) / 1000)} 秒）。`;
    const last = history.at(-1);
    return last !== undefined && at - last < COOLDOWN
      ? `切换冷却中（还需 ${Math.ceil((COOLDOWN - at + last) / 1000)} 秒）。` : null;
  }

  function snapshot() {
    const at = now();
    const { accounts, current, best, alternative, allLow } = raw
      ? rankAccounts(raw, at)
      : { accounts: [], current: null, best: null, alternative: null, allLow: false };
    const limit = limitation(at);
    const inApiMode = providerState.mode === 'api';
    const autoFallbackActive = inApiMode && prefs.autoFallbackActive;
    const syncIssue = buildSyncIssue(raw, prefs.source, prefs.masked);
    const unswitchableCount = prefs.source === 'cockpit'
      ? accounts.filter((account) => !account.switchable).length : 0;
    let policy;
    if (providerState.error) policy = providerState.error;
    else if (inApiMode) {
      if (!autoFallbackActive) policy = '当前为手动 API 模式 · 不会自动切回账号，需手动切回';
      else if (!prefs.auto) policy = '当前为自动 API 保底模式（自动轮换未开启）';
      else if (!prefs.apiFallback) policy = '当前为自动 API 保底模式（未开启全低切 API 与自动恢复）';
      else if (paused) policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
      else if (error || !raw) policy = '当前为自动 API 保底模式 · 等待成功读取账号';
      else if (!raw.chatHostUsesAgy && !raw.chatUsesAgy) policy = '当前为自动 API 保底模式 · 未确认本机聊天使用 Antigravity';
      else if (limit) policy = `当前为自动 API 保底模式 · ${limit}`;
      else if (best) policy = `当前为自动 API 保底模式 · 检测到可用账号恢复至 ≥ ${LOW_QUOTA}%，等待下一次自动切回`;
      else policy = `当前为自动 API 保底模式 · 正在监控，任一可用账号恢复至 ≥ ${LOW_QUOTA}% 将自动切回`;
    } else if (!prefs.auto) policy = '自动轮换未开启';
    else if (paused) policy = '上次切换未确认；关闭后重新开启可恢复自动轮换';
    else if (error || !raw) policy = '等待成功读取账号';
    else if (raw.identityUnavailable) policy = '未确认本机聊天使用这组账号，自动轮换暂停';
    else if (!raw.chatUsesAgy) policy = routePausePolicy(raw.routeStatus);
    else if (!current?.valid) policy = '等待当前账号的有效额度';
    else if (limit) policy = limit;
    else if (current.low && !alternative) {
      policy = prefs.apiFallback
        ? (allLow ? `所有可用账号额度均低于 ${LOW_QUOTA}%，等待切换 API 保底模式` : '当前额度低，但仍有账号额度未知或过期，暂不切 API 保底')
        : '当前额度低，暂无可切换且额度充足的备用账号';
    } else if (chooseAutomaticTarget({ current, alternative }, activeSince, at)) policy = '已找到符合轮换条件的账号，等待下一次自动检查';
    else policy = `监控中：低于 ${LOW_QUOTA}% 可提前切换，满 ${UPGRADE_INTERVAL_MINUTES} 分钟后有更高分才切换`;
    const recommendedId = !error && !limit && !raw?.identityUnavailable && best && !best.active ? best.id : null;
    const recommendation = error ? '账号读取失败，无法推荐。'
      : !raw ? '正在读取账号。'
      : !accounts.length ? '所选来源尚未保存账号。'
      : inApiMode ? (
        !autoFallbackActive ? '当前处于手动 API 模式，可随时点击「切回账号模式」。'
          : best ? `已处于自动 API 保底模式；${best.active ? '当前账号' : '备用账号'}额度已恢复至 ≥ ${LOW_QUOTA}%。`
            : '当前处于自动 API 保底模式，暂无额度充足的可用账号。'
      )
      : raw.identityUnavailable ? '无法确认本机 agy 登录身份，暂停切换。'
      : limit ?? (!best ? '暂无可切换且额度充足的账号。'
        : best.active ? '当前账号评分最高，无需立即切换。' : null);
    const selectedAccountId = raw?.selectedAccountId ?? null;
    return {
      revision, syncedAt, error, switching, auto: prefs.auto, masked: prefs.masked,
      source: prefs.source, apiFallback: prefs.apiFallback,
      autoFallbackActive,
      providerMode: providerState.mode, providerError: providerState.error, allLow,
      identityUnavailable: raw?.identityUnavailable === true,
      routeStatus: raw?.routeStatus ?? null,
      routeSummary: routeSummaryText(raw?.routeStatus ?? null, prefs.source, raw, providerState.mode),
      syncIssue, unswitchableCount, selectedAccountId, lastSwitchNotice,
      intervalSeconds: POLL_SECONDS, lowQuota: LOW_QUOTA, upgradeMinutes: UPGRADE_INTERVAL_MINUTES,
      policy, model: null, recommendedId, recommendation,
      nextId: !error && !raw?.identityUnavailable && current ? alternative?.id ?? null : null,
      accounts: accounts.map(({ id, email, index, active, updatedAt, fiveHour, weekly, valid, low, score, switchable }) => {
        const rawEntry = raw?.accounts.find((item) => item.id === id);
        return {
          id, label: prefs.masked ? `账号 ${index + 1}` : email || `账号 ${index + 1}（邮箱未提供）`,
          active, selected: rawEntry?.selected ?? active,
          updatedAt, fiveHour, weekly, valid, low, score, switchable,
          unswitchableReason: rawEntry?.unswitchableReason ?? null,
        };
      }),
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
    if (result.activeAccountId !== raw?.activeAccountId) activeSince = result.activeAccountId ? at : null;
    raw = result;
  }

  function accept(result) {
    syncedAt = now();
    observe(result, syncedAt);
    error = null;
  }

  async function readOrcaIdentity() {
    try { return parseAccountResult(await run(LIST)); }
    catch { return null; }
  }

  function scheduleProbeRetryIfNeeded() {
    if (disposed || !raw || raw.accounts.length === 0 || raw.routeStatus !== 'probing' || probeRetries >= 2) {
      return;
    }
    clearProbeRetry();
    probeTimer = scheduleOnce(() => {
      probeTimer = null;
      if (disposed) return;
      probeRetries++;
      void refresh(prefs.auto, false);
    }, probeRetryMs);
    probeTimer?.unref?.();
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

  async function select(targetId, automatically, { skipNotify = false, recovering = false } = {}) {
    const cockpitMode = prefs.source === 'cockpit';
    const target = raw.accounts.find(({ id }) => id === targetId);
    if (!target) return refusal('找不到所选账号。');
    if (cockpitMode && (raw.identityUnavailable || !target.orcaId)) {
      return refusal('无法确认本机登录或目标账号的 Orca 切换路径。');
    }
    const orcaId = cockpitMode ? target.orcaId : targetId;
    switching = true;
    publish();
    try {
      if (cockpitMode) {
        // A Cockpit refresh can take seconds; check for external account changes before writing.
        const identity = await readOrcaIdentity();
        if (disposed) return refusal('插件已停止。');
        const checked = withOrcaIdentity(raw, identity);
        const chatOk = recovering
          ? (checked.chatHostUsesAgy || checked.chatUsesAgy || checked.routeStatus === 'probing')
          : checked.chatUsesAgy;
        if (checked.activeAccountId !== raw.activeAccountId || checked.identityUnavailable ||
          checked.accounts.find(({ id }) => id === targetId)?.orcaId !== orcaId ||
          (automatically && !chatOk)) {
          observe(checked, now());
          return refusal('本机账号或聊天路由已变化，请刷新后重试。');
        }
        if (automatically) {
          const at = now();
          const rankedChecked = rankAccounts(checked, at);
          const expectedId = recovering ? rankedChecked.best?.id : chooseAutomaticTarget(rankedChecked, activeSince, at)?.id;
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
      recordSwitch(now());
      const targetIndex = raw.accounts.findIndex((item) => item.id === targetId);
      const targetLabel = prefs.masked ? `账号 ${targetIndex + 1}` : target.email || `账号 ${targetIndex + 1}`;
      const message = formatSwitchOutcome(targetLabel, verified);
      lastSwitchNotice = { id: ++noticeSeq, text: message };
      if (automatically && !skipNotify) {
        notify('已自动切换 Antigravity 账号', message);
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
      if (!disposed) orca.log(message);
      return refusal(message);
    } finally {
      switching = false;
    }
  }

  async function switchProviderMode(targetMode, automatically, { quietNotice = false } = {}) {
    switching = true;
    publish();
    try {
      providerState = writeProviderMode(settingsPath, targetMode);
      const nextAutoFallbackActive = targetMode === 'api' && automatically;
      if (prefs.autoFallbackActive !== nextAutoFallbackActive) {
        await savePrefs({ ...prefs, autoFallbackActive: nextAutoFallbackActive });
      }
      if (!quietNotice) {
        const hasEnvKey = Boolean(env?.GEMINI_API_KEY?.trim());
        if (targetMode === 'api') {
          const keyHint = hasEnvKey ? '' : '（未在当前环境变量检测到 GEMINI_API_KEY，请确认已在系统或 Orca 全局环境变量中配置）';
          const text = `已写入 API 保底模式（modelProvider: gemini）。已打开的聊天/终端不会自动重启，若仍受限流请新建聊天或重开会话${keyHint}。`;
          lastSwitchNotice = { id: ++noticeSeq, text };
          if (automatically) {
            recordSwitch(now());
            notify('已自动切换至 API 保底模式', `所有可用账号 Gemini 额度均低于 10%，已写入 modelProvider: gemini。新开聊天或重开会话生效${keyHint}。`);
          }
        } else {
          const text = '已移除 modelProvider 并切回账号模式。若原对话仍在 API 模式运行，请新建聊天或重开会话以使用账号额度。';
          lastSwitchNotice = { id: ++noticeSeq, text };
          if (automatically) {
            recordSwitch(now());
            notify('已自动恢复 Antigravity 账号模式', text);
          }
        }
      }
      return { success: true };
    } catch (err) {
      if (automatically) paused = true;
      const message = explain(err, '无法更新 Antigravity CLI settings.json。');
      if (!disposed) orca.log(message);
      return refusal(message);
    } finally {
      switching = false;
    }
  }

  async function recoverToAccountMode(best, automatically) {
    if (!best) return refusal('没有额度充足的可用账号可恢复。');
    // Remove modelProvider BEFORE running `orca account select` so restarted terminals/chats read account mode.
    const modeRes = await switchProviderMode('account', false, { quietNotice: true });
    if (!modeRes?.success) return modeRes;
    if (!best.active) {
      const switched = await select(best.id, automatically, { skipNotify: true, recovering: true });
      if (!switched?.success) {
        // Best-effort rollback so settings.json stays aligned with auto-fallback state on switch failure.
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
      recordSwitch(now());
    }
    const label = maskableLabel(prefs.masked, best.email, '可用账号');
    const noticeText = best.active
      ? `已移除 modelProvider 并切回账号模式（${label}）。若原对话仍在 API 模式运行，请新建聊天或重开会话以切回账号额度。`
      : `已移回账号模式并切换至 ${label}。空闲聊天将在下次发消息时自动恢复为账号模式。`;
    lastSwitchNotice = { id: ++noticeSeq, text: noticeText };
    if (automatically) {
      notify(
        '已自动切回 Antigravity 账号模式',
        `检测到 ${label} 额度恢复至 ≥ ${LOW_QUOTA}%，已移除 modelProvider 并优先使用账号额度。`,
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
      if (!identity.activeAccountId) {
        return refusal('本机当前登录账号尚未保存到 Orca，请先在 Orca「设置 → Antigravity」添加账户。');
      }
      switching = true;
      publish();
      try {
        const selection = await run(['account', 'select', '--agent', 'antigravity', '--account', identity.activeAccountId, '--json']);
        if (disposed) return refusal('插件已停止。');
        const verified = parseAccountResult(selection);
        await readAccounts(false, false);
        const label = maskableLabel(prefs.masked, verified.currentEmail, '当前登录账号');
        return { success: true, message: formatSwitchOutcome(label, verified), runningSessions: verified.runningSessions };
      } catch (err) {
        return refusal(explain(err, '无法将当前账号对齐给 Orca。'));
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
      if (disposed || !(await readAccounts(true, forceQuota)) || !checkAuto || !prefs.auto ||
        paused || saving || providerState.error || limitation(now())) return;
      const at = now();
      const ranked = rankAccounts(raw, at);
      if (providerState.mode === 'api') {
        const canRecoverRoute = raw.chatHostUsesAgy || raw.chatUsesAgy ||
          (raw.routeStatus === 'probing' && (prefs.source !== 'cockpit' || raw.orcaAvailable));
        if (!prefs.autoFallbackActive || !prefs.apiFallback || !canRecoverRoute) return;
        if (ranked.best) await recoverToAccountMode(ranked.best, true);
        return;
      }
      if (!raw.chatUsesAgy || raw.identityUnavailable) return;
      const target = chooseAutomaticTarget(ranked, activeSince, at);
      if (target) {
        await select(target.id, true);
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
      const force = mode === 'recommended' && prefs.source === 'cockpit';
      if (disposed || !(await readAccounts(force, force))) return refusal(error ?? '插件已停止。');
      if (saving) return refusal('正在更新偏好，请稍后再试。');
      const limit = limitation(now());
      if (limit) return refusal(limit);
      if (raw.identityUnavailable) return refusal('无法确认本机 agy 登录身份，暂停切换。');
      if (mode === 'recommended') {
        if (!raw.accounts.length) return refusal(prefs.source === 'cockpit' ? '尚未在 Cockpit 中保存账号。' : '尚未在 Orca 中保存账号。');
        const { best } = rankAccounts(raw, now());
        if (!best) return refusal('没有额度数据有效且充足的账号。');
        if (best.active) return refusal('当前账号已经是最合适的账号。');
        targetId = best.id;
      }
      if (!raw.accounts.some((account) => account.id === targetId)) return refusal('找不到所选账号。');
      if (raw.activeAccountId === targetId) return refusal('所选账号已是当前账号。');
      return select(targetId, false);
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
        const { current, best } = rankAccounts(raw, now());
        if ((!current?.valid || current.low) && best && !best.active && !raw.identityUnavailable) {
          return recoverToAccountMode(best, false);
        }
      }
      return switchProviderMode(targetMode, false);
    });
  }

  async function setPreferences(input) {
    await ready;
    if (saving || switching || disposed) return refusal('当前无法更新偏好。');
    const next = { ...prefs };
    if (typeof input?.masked === 'boolean') next.masked = input.masked;
    if (typeof input?.auto === 'boolean') next.auto = input.auto;
    if (typeof input?.apiFallback === 'boolean') next.apiFallback = input.apiFallback;
    const changeSource = (input?.source === 'orca' || input?.source === 'cockpit') && input.source !== prefs.source;
    if (changeSource) {
      if (operation) return refusal('正在同步账号，请稍后更换来源。');
      next.source = input.source;
      next.auto = false;
    }
    saving = true;
    try {
      await orca.storage.set(PREF_KEY, next);
      if (!next.auto || !prefs.auto) paused = false;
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
    return { success: true };
  }

  const subscriptions = [
    orca.commands.register('rotate-now', () => manualSelect('recommended')),
    // This contribution wakes the worker; it does not start another polling path.
    orca.events.on('workspace.changed', () => {}),
    orca.panels.handle('accounts.read', async () => { await ready; syncProviderState(); return snapshot(); }),
    orca.panels.handle('accounts.refresh', () => refresh(false, true)),
    orca.panels.handle('accounts.rotateNow', () => manualSelect('recommended')),
    orca.panels.handle('accounts.selectTarget', (input) => manualSelect('explicit', input?.id)),
    orca.panels.handle('accounts.syncOrca', syncOrca),
    orca.panels.handle('provider.set', (input) => manualSetProvider(input?.mode)),
    orca.panels.handle('preferences.set', setPreferences),
    orca.panels.handle('telemetry.read', telemetry),
  ];

  void refresh(false, false);
  const timer = schedule(() => refresh(true, false), POLL_SECONDS * 1000);
  return {
    dispose() {
      disposed = true;
      clearProbeRetry();
      cancel(timer);
      for (const subscription of subscriptions) subscription?.dispose();
    },
  };
}

export default function activate(orca) {
  return createWorker(orca);
}
