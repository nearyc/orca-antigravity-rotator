import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

const DEFAULT_TIMEOUT_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 4_000;
const NEGATIVE_CACHE_MS = 5 * 60_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SAFE_ID_RE = /^[\w.-]{1,160}$/;
const SAFE_PLATFORM_RE = /^[a-z][a-z0-9_-]{0,39}$/i;
const CLI_NAMES_WIN = ['cockpit-cli-bundled.exe', 'cockpit-cli.exe'];
const CLI_NAMES_POSIX = ['cockpit-cli-bundled', 'cockpit-cli'];
const CLI_NOT_FOUND_MESSAGE = '未找到 Cockpit CLI（cockpit-cli-bundled.exe）：请将 Cockpit Tools 升级至最新版（≥1.7），或在环境变量 COCKPIT_CLI_PATH 中指定自定义安装路径。';

function assertSafeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('缺少账号 ID。');
  }
  const clean = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || id === '.' || id === '..' || id.startsWith('-') || !SAFE_ID_RE.test(id)) {
      throw new Error(`无效的账号 ID：${String(raw).slice(0, 40)}`);
    }
    clean.push(id);
  }
  return clean;
}

function cleanArg(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.startsWith('-') || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`无效的 ${label} 参数。`);
  }
  return text;
}

function cliNamesForPlatform(platform) {
  return platform === 'win32' ? CLI_NAMES_WIN : CLI_NAMES_POSIX;
}

function isExecutableTarget(target, exists) {
  if (!exists(target)) return false;
  if (exists !== existsSync) return true;
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function findCliInDir(dir, p, names, exists) {
  const cleaned = typeof dir === 'string' ? dir.trim().replace(/^"(.*)"$/, '$1') : '';
  if (!cleaned) return null;
  for (const name of names) {
    const candidate = p.join(cleaned, name);
    if (isExecutableTarget(candidate, exists)) return candidate;
  }
  return null;
}

function resolveExplicitTarget(rawTarget, p, names, exists) {
  const cleaned = typeof rawTarget === 'string' ? rawTarget.trim().replace(/^"(.*)"$/, '$1') : '';
  if (!cleaned) return null;
  const inDir = findCliInDir(cleaned, p, names, exists);
  if (inDir) return inDir;
  return isExecutableTarget(cleaned, exists) ? cleaned : null;
}

export function resolveCockpitCliPath({
  cliPath = null,
  env = process.env,
  exists = existsSync,
  platform = process.platform,
  extraDirs = [],
} = {}) {
  const isWin = platform === 'win32';
  const p = isWin ? win32 : posix;
  const names = cliNamesForPlatform(platform);

  if (typeof cliPath === 'string' && cliPath.trim()) {
    return resolveExplicitTarget(cliPath, p, names, exists);
  }
  const envPath = env?.COCKPIT_CLI_PATH?.trim();
  if (envPath) {
    const resolvedEnv = resolveExplicitTarget(envPath, p, names, exists);
    if (resolvedEnv) return resolvedEnv;
  }

  const candidateDirs = [];
  if (Array.isArray(extraDirs)) {
    for (const d of extraDirs) {
      if (typeof d === 'string' && d.trim()) candidateDirs.push(d.trim());
    }
  }
  if (isWin) {
    const localAppData = env?.LOCALAPPDATA?.trim();
    if (localAppData) candidateDirs.push(p.join(localAppData, 'Cockpit Tools'));
    const userProfile = env?.USERPROFILE?.trim();
    if (userProfile) candidateDirs.push(p.join(userProfile, 'AppData', 'Local', 'Cockpit Tools'));
    const progFiles = env?.PROGRAMFILES?.trim() || env?.ProgramFiles?.trim();
    if (progFiles) candidateDirs.push(p.join(progFiles, 'Cockpit Tools'));
    const progFiles86 = env?.['PROGRAMFILES(X86)']?.trim() || env?.['ProgramFiles(x86)']?.trim();
    if (progFiles86) candidateDirs.push(p.join(progFiles86, 'Cockpit Tools'));
  }
  const rawPath = isWin ? (env?.PATH || env?.Path || '') : (env?.PATH || '');
  for (const dir of rawPath.split(isWin ? ';' : ':')) {
    if (dir.trim()) candidateDirs.push(dir.trim());
  }

  const seen = new Set();
  for (const dir of candidateDirs) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = findCliInDir(dir, p, names, exists);
    if (found) return found;
  }
  return null;
}

const WIN_DISCOVER_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$dirs = @()',
  "Get-Process -Name 'cockpit-tools' | ForEach-Object { if ($_.Path) { $dirs += (Split-Path $_.Path -Parent) } }",
  "if (-not $dirs) { Get-CimInstance Win32_Process -Filter \"Name='cockpit-tools.exe'\" | ForEach-Object { if ($_.ExecutablePath) { $dirs += (Split-Path $_.ExecutablePath -Parent) } } }",
  "$roots = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
  "Get-ItemProperty -Path $roots | Where-Object { $_.DisplayName -like '*Cockpit*' } | ForEach-Object {",
  "  if ($_.InstallLocation) { $dirs += $_.InstallLocation.Trim('\"') }",
  "  elseif ($_.UninstallString) { $u = $_.UninstallString.Trim(); if ($u.StartsWith('\"')) { $u = ($u -replace '^\"([^\"]+)\".*$','$1') } else { $u = ($u -replace '\\s+.*$','') }; if ($u) { $dirs += (Split-Path $u -Parent) } }",
  '}',
  "$dirs | Where-Object { $_ -and $_.Trim() } | ForEach-Object { $_.Trim().Trim('\"') } | Select-Object -Unique",
].join('; ');

export async function discoverCockpitInstallDirsWindows({
  execProc = null,
  platform = process.platform,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
} = {}) {
  if (platform !== 'win32' && !execProc) return [];
  try {
    const out = execProc
      ? await execProc('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', WIN_DISCOVER_SCRIPT], { timeoutMs })
      : await defaultExecCli('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', WIN_DISCOVER_SCRIPT], { timeoutMs });
    const stdout = typeof out === 'string' ? out : out?.stdout ?? '';
    return Array.from(new Set(
      String(stdout)
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/^"(.*)"$/, '$1').trim())
        .filter(Boolean),
    ));
  } catch {
    return [];
  }
}

const ABS_WIN_PATH_RE = /[A-Za-z]:\\(?:[^"'`<>|*?\r\n\\:]+\\)*[^\s"'`<>|*?\r\n\\:]+/g;
const ABS_POSIX_PATH_RE = /(^|[\s([{"'`:])(\/(?:Users|home|tmp|var|etc|opt|usr|Applications|Volumes|root|mnt)\/[^\s"'`<>|]+)/g;
const SECRET_PAIR_RE = /\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*(?:Bearer\s+)?[^\s,;'"`}\]]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;

export function sanitizeSafeErrorMessage(err, fallbackCode = 'CLI_EXEC_ERROR') {
  const codeRaw = err?.code !== undefined && err?.code !== null ? String(err.code).trim() : '';
  const safeCode = /^[A-Za-z0-9_.-]{1,40}$/.test(codeRaw) ? codeRaw : '';
  const isTimeout = Boolean(err?.killed) || safeCode === 'ETIMEDOUT' || err?.signal === 'SIGTERM' || /timed?\s*out|killed=true|signal=SIGTERM/i.test(String(err?.message || ''));
  if (isTimeout) {
    return fallbackCode.startsWith('LMFPD')
      ? 'LMFPD_TIMEOUT: lmfpd 批测执行超时'
      : 'CLI_TIMEOUT: cockpit-cli 执行超时';
  }
  if (safeCode === 'ENOENT') {
    return 'CLI_NOT_FOUND: cockpit-cli 可执行文件不存在';
  }
  const stderrText = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  const stdoutText = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
  const rawMessage = typeof err === 'string' ? err.trim() : (typeof err?.message === 'string' ? err.message.trim() : '');
  const candidate = stderrText || stdoutText || rawMessage;
  if (!candidate) {
    return safeCode ? `${fallbackCode}: cockpit-cli 执行失败 (code=${safeCode})` : `${fallbackCode}: cockpit-cli 执行失败`;
  }
  // If raw message looks like Node's "Command failed: <path> ..." with no stderr/stdout, emit a fixed safe code.
  if (!stderrText && !stdoutText && /^Command failed:/i.test(candidate)) {
    return safeCode ? `${fallbackCode}: cockpit-cli 执行失败 (code=${safeCode})` : `${fallbackCode}: cockpit-cli 执行失败`;
  }
  let cleaned = candidate
    .replace(ABS_WIN_PATH_RE, '[path]')
    .replace(ABS_POSIX_PATH_RE, '$1[path]')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(SECRET_PAIR_RE, '$1=[redacted]')
    .replace(SK_KEY_RE, '[redacted]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://[redacted]@')
    .replace(/\?[^\s"'`<>)]+/g, '?[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned || cleaned === '[path]') {
    return safeCode ? `${fallbackCode}: cockpit-cli 执行失败 (code=${safeCode})` : `${fallbackCode}: cockpit-cli 执行失败`;
  }
  if (cleaned.length > 180) cleaned = `${cleaned.slice(0, 177)}...`;
  return cleaned;
}

export function defaultExecCli(binaryPath, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: MAX_BUFFER_BYTES,
    }, (error, stdout, stderr) => {
      if (error) {
        const stderrText = String(stderr || '').trim();
        const stdoutText = String(stdout || '').trim();
        const safeMsg = sanitizeSafeErrorMessage({
          code: error.code,
          killed: error.killed,
          signal: error.signal,
          message: error.message,
          stderr: stderrText,
          stdout: stdoutText,
        }, 'CLI_EXEC_ERROR');
        const wrapped = new Error(safeMsg);
        wrapped.code = error.code;
        wrapped.killed = error.killed;
        wrapped.signal = error.signal;
        wrapped.stdout = '';
        wrapped.stderr = '';
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function parseJsonOutput(raw, { allowNull = false, requireNonEmpty = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) {
    if (requireNonEmpty) throw new Error('CLI_EMPTY_OUTPUT: Cockpit CLI 返回空输出');
    return allowNull ? null : {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('CLI_INVALID_JSON: Cockpit CLI 返回了非 JSON 输出');
  }
}

function normalizeApiServiceMember(raw) {
  if (typeof raw === 'string') {
    const accountId = raw.trim();
    return accountId ? { accountId, mode: 'codex', paused: false, sourceAccountId: null } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const accountId = typeof raw.accountId === 'string'
    ? raw.accountId.trim()
    : (typeof raw.id === 'string' ? raw.id.trim() : '');
  if (!accountId) return null;
  return {
    accountId,
    mode: typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : 'codex',
    paused: Boolean(raw.paused),
    sourceAccountId: typeof raw.sourceAccountId === 'string' && raw.sourceAccountId.trim()
      ? raw.sourceAccountId.trim()
      : null,
  };
}

function normalizeListedAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id === '.' || id === '..' || id.startsWith('-') || !SAFE_ID_RE.test(id)) return null;
  const email = typeof raw.email === 'string' ? raw.email.trim() : '';
  const plan = typeof raw.plan === 'string'
    ? raw.plan.trim()
    : (typeof raw.planType === 'string' ? raw.planType.trim() : '');
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean).join(',')
    : (typeof raw.tags === 'string' ? raw.tags.trim() : '');
  return { id, email, plan, tags };
}

export function createCockpitCli({
  cliPath = null,
  env = process.env,
  execCli = null,
  exists = existsSync,
  platform = process.platform,
  discoverInstallDirs = null,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const pathHelper = platform === 'win32' ? win32 : posix;
  let cachedDiscoveredDir = null;
  let lastDiscoveryFailAt = 0;
  let discoveryInFlight = null;

  function resolveSyncBinary() {
    if (cachedDiscoveredDir) {
      const fromCache = resolveCockpitCliPath({ cliPath, env, exists, platform, extraDirs: [cachedDiscoveredDir] });
      if (fromCache) return fromCache;
      cachedDiscoveredDir = null;
    }
    return resolveCockpitCliPath({ cliPath, env, exists, platform });
  }

  async function discoverAsyncBinary() {
    const canDiscover = Boolean(discoverInstallDirs) || platform === 'win32';
    if (!canDiscover) return null;
    if (lastDiscoveryFailAt > 0 && (now() - lastDiscoveryFailAt) < NEGATIVE_CACHE_MS) {
      return null;
    }
    if (!discoveryInFlight) {
      discoveryInFlight = (async () => {
        try {
          const dirs = discoverInstallDirs
            ? await discoverInstallDirs()
            : await discoverCockpitInstallDirsWindows({ platform });
          const found = resolveCockpitCliPath({
            cliPath,
            env,
            exists,
            platform,
            extraDirs: Array.isArray(dirs) ? dirs : [],
          });
          if (found) {
            cachedDiscoveredDir = pathHelper.dirname(found);
            lastDiscoveryFailAt = 0;
          } else {
            cachedDiscoveredDir = null;
            lastDiscoveryFailAt = now();
          }
          return found;
        } catch {
          cachedDiscoveredDir = null;
          lastDiscoveryFailAt = now();
          return null;
        } finally {
          discoveryInFlight = null;
        }
      })();
    }
    return discoveryInFlight;
  }

  async function invoke(args, { allowNull = false, requireNonEmpty = false, callTimeoutMs = timeoutMs } = {}) {
    let binary = null;
    if (execCli && !discoverInstallDirs) {
      binary = cliPath || 'cockpit-cli-bundled.exe';
    } else {
      binary = resolveSyncBinary();
      if (!binary) binary = await discoverAsyncBinary();
    }
    if (!binary) {
      throw new Error(CLI_NOT_FOUND_MESSAGE);
    }
    const runner = execCli ?? defaultExecCli;
    let result;
    try {
      result = await runner(binary, args, { timeoutMs: callTimeoutMs, env });
    } catch (err) {
      const wrapped = new Error(sanitizeSafeErrorMessage(err, 'CLI_EXEC_ERROR'));
      wrapped.code = err?.code;
      wrapped.killed = err?.killed;
      wrapped.signal = err?.signal;
      throw wrapped;
    }
    const stdout = typeof result === 'string' ? result : result?.stdout ?? '';
    return parseJsonOutput(stdout, { allowNull, requireNonEmpty });
  }

  async function listAccounts(platform = 'codex') {
    const safePlatform = cleanArg(platform, 'platform').toLowerCase();
    if (!SAFE_PLATFORM_RE.test(safePlatform)) {
      throw new Error(`无效的 platform 参数：${safePlatform.slice(0, 40)}`);
    }
    const data = await invoke(['list', safePlatform, '--json'], { allowNull: true });
    const rows = Array.isArray(data)
      ? data
      : (Array.isArray(data?.accounts) ? data.accounts : (Array.isArray(data?.items) ? data.items : []));
    return rows.map(normalizeListedAccount).filter(Boolean);
  }

  async function listApiServiceMembers() {
    const data = await invoke(['api-service', 'members', '--json'], { allowNull: false, requireNonEmpty: true });
    let rows;
    if (Array.isArray(data)) {
      rows = data;
    } else if (data && typeof data === 'object' && Array.isArray(data.members)) {
      rows = data.members;
    } else if (data && typeof data === 'object' && Array.isArray(data.accountIds)) {
      rows = data.accountIds;
    } else {
      throw new Error('CLI_INVALID_MEMBERS: api-service members 返回非数组结构');
    }
    return rows.map(normalizeApiServiceMember).filter(Boolean);
  }

  async function addApiServiceMembers(accountIds) {
    const safeIds = assertSafeIds(accountIds);
    return invoke(['api-service', 'add', ...safeIds, '--json']);
  }

  async function removeApiServiceMembers(accountIds) {
    const safeIds = assertSafeIds(accountIds);
    return invoke(['api-service', 'remove', ...safeIds, '--json']);
  }

  return {
    isAvailable: () => Boolean((execCli && !discoverInstallDirs) || resolveSyncBinary()),

    listAccounts,
    listApiServiceMembers,
    addApiServiceMembers,
    removeApiServiceMembers,

    async pelicanStartFingerprint(accountId, { model = 'gpt-6.3-astra', concurrency = 1 } = {}) {
      const [id] = assertSafeIds([accountId]);
      const safeModel = cleanArg(model, 'model');
      const conc = Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10 ? concurrency : 1;
      return invoke([
        'pelican', 'start', '--json',
        '--mode', 'fingerprint',
        '--model', safeModel,
        '--concurrency', String(conc),
        id,
      ], { callTimeoutMs: 45_000 });
    },

    async pelicanGet(batchId) {
      const safeBatchId = cleanArg(batchId, 'batchId');
      return invoke(['pelican', 'get', '--json', safeBatchId]);
    },

    async pelicanActive() {
      return invoke(['pelican', 'active', '--json'], { allowNull: true });
    },

    apiServiceMembers: listApiServiceMembers,
    apiServiceAdd: addApiServiceMembers,
    apiServiceRemove: removeApiServiceMembers,

    async accountTagsUpdate(ids, { add = [], remove = [] } = {}) {
      const safeIds = assertSafeIds(ids);
      const args = ['account', 'tags', '--json'];
      for (const tag of add) {
        const cleaned = typeof tag === 'string' ? tag.trim() : '';
        if (cleaned) args.push('--add', cleaned);
      }
      for (const tag of remove) {
        const cleaned = typeof tag === 'string' ? tag.trim() : '';
        if (cleaned) args.push('--remove', cleaned);
      }
      if (args.length === 3) return { ok: true, skipped: true };
      args.push(...safeIds);
      return invoke(args);
    },

    async accountGroupsList() {
      try {
        const data = await invoke(['account', 'groups', '--json'], { allowNull: true });
        if (Array.isArray(data?.groups)) return { supported: true, groups: data.groups };
        if (Array.isArray(data)) return { supported: true, groups: data };
        return { supported: true, groups: [] };
      } catch (err) {
        return { supported: false, groups: [], reason: err?.message || 'unsupported' };
      }
    },

    async accountGroupAdd(group, ids) {
      const safeGroup = typeof group === 'string' ? group.trim() : '';
      if (!safeGroup) return { ok: false, skipped: true, reason: 'empty_group' };
      try {
        const safeIds = assertSafeIds(ids);
        const res = await invoke(['account', 'group', 'add', '--json', safeGroup, ...safeIds]);
        return { ok: true, result: res };
      } catch (err) {
        // Safe degradation: groups may not exist yet or older CLI builds may not support it.
        return { ok: false, skipped: true, reason: err?.message || 'group_add_failed' };
      }
    },

    async accountGroupRemove(group, ids) {
      const safeGroup = typeof group === 'string' ? group.trim() : '';
      if (!safeGroup) return { ok: false, skipped: true, reason: 'empty_group' };
      try {
        const safeIds = assertSafeIds(ids);
        const res = await invoke(['account', 'group', 'remove', '--json', safeGroup, ...safeIds]);
        return { ok: true, result: res };
      } catch (err) {
        return { ok: false, skipped: true, reason: err?.message || 'group_remove_failed' };
      }
    },
  };
}
