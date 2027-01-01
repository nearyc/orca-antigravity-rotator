import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from '../../core/switch-history.mjs';
import {
  defaultCockpitLocalAccessPath,
  defaultCockpitProvidersPath,
  isNonLoopbackHttpUrl,
  readCockpitLocalAccess,
  readQ1ProviderInfo,
} from './cockpit-local-access.mjs';
import { findLatestLmfpdPackageDir } from './lmfpd-batch-runner.mjs';

const MINUTE = 60_000;
const STORAGE_KEY = 'codex-q1-state';
const HISTORY_LIMIT = 20;
const RUNNER_PATH = fileURLToPath(new URL('./lmfpd-batch-runner.mjs', import.meta.url));
const NOT_MODEL_RE = /\bnot_model\b/i;
const API_KEY_ID_RE = /^codex_apikey_[A-Za-z0-9_-]+$/;
const SAFE_ACCOUNT_ID_RE = /^[\w.-]{1,160}$/;

export const DEFAULT_Q1_CONFIG = Object.freeze({
  enabled: true,
  accountId: '',
  model: 'gpt-6.3-astra',
  upstreamBaseUrl: '',
  samplesPerRound: 5,
  normalRounds: 2,
  intervalMinMinutes: 30,
  intervalMaxMinutes: 60,
  blockedRetryMinMinutes: 120,
  blockedRetryMaxMinutes: 180,
});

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

export function discoverQ1Account(codexAccounts, localAccess = null, configuredAccountId = '') {
  const list = Array.isArray(codexAccounts) ? codexAccounts : [];
  const apiKeyAccounts = list.filter(isQ1ApiKeyAccountRecord);
  const rules = Array.isArray(localAccess?.customRoutingRules) ? localAccess.customRoutingRules : [];
  const backupIds = new Set(rules.filter((r) => r && r.isBackup === true && r.accountId).map((r) => r.accountId));
  const manualId = typeof configuredAccountId === 'string' ? configuredAccountId.trim() : '';

  if (manualId) {
    if (!isAllowedQ1AccountId(manualId, list)) {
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

function buildSummaryText({ status, inPool, legacyProxyUrlDetected }) {
  if (status === 'blocked') {
    if (inPool === false) return '降智已移出号池';
    if (inPool === true) return '降智（待移出号池）';
    return '降智（号池状态未知）';
  }
  if (inPool === false) return '已移出号池';
  if (status === 'near_miss') return '惊险告警（复测通过）';
  if (status === 'ok') {
    return legacyProxyUrlDetected ? '正常（待改回上游URL）' : '正常';
  }
  return '未检/样本不足';
}

export function sanitizeQ1Config(input, prev = DEFAULT_Q1_CONFIG) {
  const base = { ...DEFAULT_Q1_CONFIG, ...(prev && typeof prev === 'object' ? prev : {}) };
  // Strip legacy proxy fields if present in persisted state.
  delete base.proxyPort;
  delete base.blockedModelPatterns;
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  if (typeof input.accountId === 'string') {
    const trimmed = input.accountId.trim();
    if (trimmed === '') next.accountId = '';
    else if (isSafeAccountIdSyntax(trimmed)) next.accountId = trimmed;
  }
  if (typeof input.model === 'string' && cleanText(input.model)) next.model = cleanText(input.model);
  if (typeof input.upstreamBaseUrl === 'string') {
    const trimmed = input.upstreamBaseUrl.trim();
    if (trimmed === '') next.upstreamBaseUrl = '';
    else if (/^https?:\/\//i.test(trimmed)) next.upstreamBaseUrl = trimmed;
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
  if (!providersPath) return null;
  try {
    const parsed = JSON.parse(readFileSync(providersPath, 'utf8'));
    if (!Array.isArray(parsed)) return null;
    const provider = parsed.find((p) =>
      p && typeof p === 'object' &&
      !p.deletedAt &&
      typeof p.name === 'string' &&
      p.name.trim().toLowerCase() === 'q1');
    if (!provider || !Array.isArray(provider.apiKeys)) return null;
    for (const entry of provider.apiKeys) {
      const candidate = typeof entry === 'string'
        ? entry.trim()
        : typeof entry?.apiKey === 'string'
          ? entry.apiKey.trim()
          : '';
      if (candidate) return candidate;
    }
    return null;
  } catch {
    return null;
  }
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
  const scrub = (text) => String(text ?? '').replaceAll(apiKey, '[redacted]');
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
    throw new Error(`lmfpd 批测返回无效 JSON：${scrub(lastLine.slice(0, 160))}`);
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

function sanitizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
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
    message: typeof entry.message === 'string' ? entry.message.slice(0, 240) : '',
  };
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
} = {}) {
  let config = { ...DEFAULT_Q1_CONFIG };
  let status = 'unknown'; // 'ok' | 'near_miss' | 'blocked' | 'unknown'
  let inPool = null; // true | false | null
  let accountId = null;
  let accountSource = null;
  let accountError = null;
  let knownCodexAccounts = [];
  let availableApiKeyAccounts = [];
  let lastPoolActionError = null;
  let reconcileBlockedAttempted = false;
  let blockedAt = null;
  let nextCheckAt = null;
  let lastCheckedAt = null;
  let lastSummary = null;
  let history = [];
  let lastError = null;
  let inFlight = false;
  let poolRefreshInFlight = null;
  let disposed = false;
  let timerId = null;
  let loaded = false;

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

  function scrubPossibleKey(text, apiKey = null) {
    const raw = String(text ?? '');
    return apiKey ? raw.replaceAll(apiKey, '[redacted]') : raw;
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
        status,
        blockedAt,
        nextCheckAt,
        lastCheckedAt,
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

  function emitLog(kind, message, meta = {}) {
    onLog({
      source: 'q1',
      kind,
      accountId: formatShortQ1AccountId(accountId) || 'q1',
      message,
      at: now(),
      ...meta,
    });
  }

  function applyAccountDiscovery(codexAccounts, membersSet = null) {
    const localAccess = readLocalAccessSafe();
    const discovered = discoverQ1Account(codexAccounts, localAccess, config.accountId);
    accountId = discovered.accountId;
    accountSource = discovered.source;
    accountError = discovered.error;
    availableApiKeyAccounts = discovered.apiKeyAccounts.map((acc) => {
      const shortId = formatShortQ1AccountId(acc.id);
      const isBackup = discovered.backupIds.has(acc.id);
      return {
        id: acc.id,
        shortId,
        label: isBackup ? `${shortId} (保底)` : shortId,
        plan: 'API_KEY',
        inPool: membersSet ? membersSet.has(acc.id) : null,
        isBackup,
      };
    });
    return discovered;
  }

  async function queryMembersSafe() {
    if (!cockpitCli?.listApiServiceMembers) {
      return { ok: false, reason: 'unavailable', members: null, set: null };
    }
    try {
      const members = await cockpitCli.listApiServiceMembers();
      const normalized = Array.isArray(members) ? members : [];
      const set = new Set(normalized.map((m) => m?.accountId).filter((id) => typeof id === 'string' && id));
      return { ok: true, reason: null, members: normalized, set };
    } catch (err) {
      return { ok: false, reason: err?.message || 'MEMBERS_READ_FAILED', members: null, set: null };
    }
  }

  async function performPoolMutation(action, reason) {
    if (!cockpitCli) {
      lastPoolActionError = 'Cockpit CLI 未就绪，无法变更号池成员';
      return { ok: false, error: lastPoolActionError, inPool };
    }
    const listFn = cockpitCli.listApiServiceMembers;
    const mutateFn = action === 'add' ? cockpitCli.addApiServiceMembers : cockpitCli.removeApiServiceMembers;
    if (typeof mutateFn !== 'function' || typeof listFn !== 'function') {
      lastPoolActionError = 'Cockpit CLI 缺少号池成员管理接口';
      return { ok: false, error: lastPoolActionError, inPool };
    }

    if (!accountId && cockpitCli.listAccounts) {
      try {
        knownCodexAccounts = await cockpitCli.listAccounts('codex');
      } catch { /* Handled by discovery / guard below. */ }
      applyAccountDiscovery(knownCodexAccounts, null);
    }

    if (!accountId) {
      lastPoolActionError = accountError || '未绑定合法的 q1 API_KEY 账号，已拒绝操作';
      emitLog('warn', `q1 ${action === 'add' ? '移回' : '移出'}号池已拦截：${lastPoolActionError}`);
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool };
    }

    // Critical safety guard: NEVER add/remove non-API_KEY (OAuth) accounts.
    if (!isAllowedQ1AccountId(accountId, knownCodexAccounts)) {
      lastPoolActionError = '安全护栏拦截：目标账号不是 API_KEY 类型，严禁移出/移入普通 OAuth 账号';
      emitLog('warn', lastPoolActionError);
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool };
    }

    const expectedInPool = action === 'add';
    try {
      await mutateFn([accountId]);
    } catch (err) {
      lastPoolActionError = scrubPossibleKey(err?.message || (action === 'add' ? '移回号池失败' : '移出号池失败'));
      // Re-query real membership so we never lie about pool state.
      const recheck = await queryMembersSafe();
      if (recheck.ok) {
        inPool = recheck.set.has(accountId);
        applyAccountDiscovery(knownCodexAccounts, recheck.set);
      }
      emitLog('warn', `q1 ${action === 'add' ? '移回' : '移出'}号池失败（${reason}）：${lastPoolActionError}`);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool };
    }

    // Immediately verify real pool membership after mutation.
    const verified = await queryMembersSafe();
    if (!verified.ok) {
      lastPoolActionError = `已执行${action === 'add' ? '移回' : '移出'}命令，但复查号池失败：${scrubPossibleKey(verified.reason)}`;
      emitLog('warn', lastPoolActionError);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool };
    }
    inPool = verified.set.has(accountId);
    applyAccountDiscovery(knownCodexAccounts, verified.set);
    if (inPool !== expectedInPool) {
      lastPoolActionError = expectedInPool
        ? '已调用移入命令，但复查号池成员仍未包含 q1 账号'
        : '已调用移出命令，但复查号池成员仍包含 q1 账号';
      emitLog('warn', lastPoolActionError);
      onPoolChanged();
      onChanged();
      return { ok: false, error: lastPoolActionError, inPool };
    }

    lastPoolActionError = null;
    onPoolChanged();
    return { ok: true, error: null, inPool };
  }

  async function refreshPoolStateInternal({ reconcile = false } = {}) {
    if (disposed) return { ok: false, inPool, accountId, reason: 'disposed' };
    if (!cockpitCli) {
      inPool = null;
      applyAccountDiscovery(knownCodexAccounts, null);
      return { ok: false, inPool: null, accountId, reason: 'unavailable' };
    }
    if (typeof cockpitCli.listAccounts === 'function') {
      try {
        const listed = await cockpitCli.listAccounts('codex');
        if (Array.isArray(listed)) knownCodexAccounts = listed;
      } catch (err) {
        // Retain prior known list; still attempt members read if accountId is manually set.
        if (!accountId && !config.accountId) {
          accountError = `读取 Cockpit Codex 账号列表失败：${scrubPossibleKey(err?.message || 'LIST_FAILED')}`;
        }
      }
    }
    const membersRes = await queryMembersSafe();
    applyAccountDiscovery(knownCodexAccounts, membersRes.ok ? membersRes.set : null);
    if (membersRes.ok) {
      inPool = accountId ? membersRes.set.has(accountId) : null;
      if (lastPoolActionError && lastPoolActionError.startsWith('读取号池成员失败：')) {
        lastPoolActionError = null;
      }
    } else {
      inPool = null;
      lastPoolActionError = `读取号池成员失败：${scrubPossibleKey(membersRes.reason)}`;
    }

    // Startup/refresh idempotent reconciliation: if persisted status is blocked,
    // auto-management is enabled, and live check shows q1 is still in pool, remove it once.
    if (
      reconcile &&
      !reconcileBlockedAttempted &&
      config.enabled !== false &&
      status === 'blocked' &&
      inPool === true &&
      accountId
    ) {
      reconcileBlockedAttempted = true;
      const recRes = await performPoolMutation('remove', '启动/对账补移出');
      if (recRes.ok) {
        emitLog('block', `q1 状态对账：持久态为降智已移出但实查仍在号池，已补移出 ${formatShortQ1AccountId(accountId)}`);
        appendHistory({
          kind: 'block',
          status,
          outcome: 'reconcile_removed',
          inPool,
          message: '对账发现仍在号池，已自动补移出',
        });
      }
      await persist();
    }

    if (!disposed) onChanged();
    return {
      ok: membersRes.ok,
      inPool,
      accountId,
      accountShortId: formatShortQ1AccountId(accountId),
      poolActionError: lastPoolActionError,
      availableApiKeyAccounts: [...availableApiKeyAccounts],
    };
  }

  async function refreshPoolState({ reconcile = true } = {}) {
    await ready;
    if (poolRefreshInFlight) return poolRefreshInFlight;
    poolRefreshInFlight = refreshPoolStateInternal({ reconcile }).finally(() => {
      poolRefreshInFlight = null;
    });
    return poolRefreshInFlight;
  }

  const ready = Promise.resolve()
    .then(() => storage?.get?.(STORAGE_KEY))
    .catch(() => null)
    .then(async (saved) => {
      let migrated = false;
      let explicitlyCleared = false;
      if (saved && typeof saved === 'object') {
        explicitlyCleared = typeof saved.config?.upstreamBaseUrl === 'string' && saved.config.upstreamBaseUrl.trim() === '';
        if (saved.config && (Object.hasOwn(saved.config, 'proxyPort') || Object.hasOwn(saved.config, 'blockedModelPatterns'))) {
          migrated = true;
        }
        config = sanitizeQ1Config(saved.config, DEFAULT_Q1_CONFIG);
        status = normalizePersistedStatus(saved);
        blockedAt = Number.isFinite(saved.blockedAt) && saved.blockedAt > 0 ? saved.blockedAt : null;
        nextCheckAt = Number.isFinite(saved.nextCheckAt) && saved.nextCheckAt > 0 ? saved.nextCheckAt : null;
        lastCheckedAt = Number.isFinite(saved.lastCheckedAt) && saved.lastCheckedAt > 0 ? saved.lastCheckedAt : null;
        lastSummary = saved.lastSummary && typeof saved.lastSummary === 'object' ? saved.lastSummary : null;
        history = Array.isArray(saved.history)
          ? saved.history.map(sanitizeHistoryEntry).filter(Boolean).slice(0, HISTORY_LIMIT)
          : [];
        lastError = typeof saved.lastError === 'string' ? saved.lastError : null;
        lastPoolActionError = typeof saved.lastPoolActionError === 'string' ? saved.lastPoolActionError : null;
      }
      if (!config.upstreamBaseUrl && !explicitlyCleared) {
        const providerInfo = resolveProviderInfoLive();
        if (isNonLoopbackHttpUrl(providerInfo?.currentBaseUrl)) {
          config = { ...config, upstreamBaseUrl: providerInfo.currentBaseUrl };
        }
      }
      if (cockpitCli && !disposed) {
        await refreshPoolStateInternal({ reconcile: true });
      }
      loaded = true;
      if (migrated) await persist();
    });

  async function runOneRound(roundIndex, apiKey) {
    const results = await runBatch({
      endpoint: config.upstreamBaseUrl,
      model: config.model,
      samples: config.samplesPerRound,
      round: roundIndex,
      apiKey,
      env,
    });
    return evaluateQ1Round(results, config.model);
  }

  async function executeCheck({ manual = false } = {}) {
    await ready;
    if (disposed || inFlight) return { ok: false, ran: false, reason: inFlight ? 'busy' : 'disposed' };
    if (!config.upstreamBaseUrl) {
      lastError = '请先在面板 q1 卡片填写上游 Base URL';
      onChanged();
      return { ok: false, ran: false, skipped: 'missing_upstream', reason: 'missing_upstream_url', error: lastError };
    }
    const at = now();
    const apiKey = resolveApiKey ? resolveApiKey() : readQ1ApiKey({ env, providersPath: resolvedProvidersPath() });
    if (!apiKey) {
      lastError = '未检测到 q1 API Key（仅从环境变量或 codex_model_providers.json 读取）';
      nextCheckAt = at + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
      await persist();
      emitLog('inconclusive', `q1 测智跳过：${lastError}`);
      onChanged();
      return { ran: false, reason: 'missing_api_key' };
    }

    inFlight = true;
    lastError = null;
    onChanged();
    try {
      const rounds = [];
      for (let i = 1; i <= config.normalRounds; i++) {
        rounds.push(await runOneRound(i, apiKey));
      }

      const totalValid = rounds.reduce((s, r) => s + r.validCount, 0);
      const totalPass = rounds.reduce((s, r) => s + r.passCount, 0);
      const totalDegraded = rounds.reduce((s, r) => s + r.degradedCount, 0);
      const totalErrors = rounds.reduce((s, r) => s + r.errorCount, 0);
      const degradedModels = Array.from(new Set(rounds.flatMap((r) => r.degradedModels)));
      const endAt = now();
      lastCheckedAt = endAt;

      if (status !== 'blocked') {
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
          nextCheckAt = endAt + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
          const msg = `q1 ${manual ? '手动' : '常规'}测智无有效样本（错误 ${totalErrors}），不执行移出操作`;
          emitLog('inconclusive', msg);
          appendHistory({ kind: 'inconclusive', status, outcome: 'inconclusive', inPool, hitRate: null, totalPass, totalValid, totalDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'inconclusive', status, inPool };
        }

        if (totalDegraded === 0) {
          status = 'ok';
          reconcileBlockedAttempted = false;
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
          nextCheckAt = endAt + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
          const msg = `q1 测智全真（${rounds.length} 轮 ${totalPass}/${totalValid} 命中 ${config.model}）`;
          emitLog('pass', msg);
          appendHistory({ kind: 'pass', status, outcome: 'pass', inPool, hitRate: 1, totalPass, totalValid, totalDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'pass', status, inPool };
        }

        // At least 1 degradation detected in the first normal rounds -> immediately run confirmation round 3!
        const confirmRound = await runOneRound(config.normalRounds + 1, apiKey);
        rounds.push(confirmRound);
        const allValid = totalValid + confirmRound.validCount;
        const allPass = totalPass + confirmRound.passCount;
        const allDegraded = totalDegraded + confirmRound.degradedCount;
        const allErrors = totalErrors + confirmRound.errorCount;
        const allDegModels = Array.from(new Set([...degradedModels, ...confirmRound.degradedModels]));
        const confirmAt = now();
        lastCheckedAt = confirmAt;
        const hitRate = allValid > 0 ? Math.round((allPass / allValid) * 1000) / 1000 : null;

        if (confirmRound.inconclusive) {
          lastSummary = {
            outcome: 'inconclusive',
            rounds: rounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate,
            degradedModels: allDegModels,
            at: confirmAt,
          };
          nextCheckAt = confirmAt + Math.max(5, Math.min(config.intervalMinMinutes, 10)) * MINUTE;
          const msg = `q1 前两轮出现 ${totalDegraded} 次降智，但第 3 轮补测全错无定论，暂不移出号池并延后重试`;
          emitLog('inconclusive', msg);
          appendHistory({ kind: 'inconclusive', status, outcome: 'inconclusive', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'inconclusive', status, inPool };
        }

        if (confirmRound.degradedCount >= 1) {
          status = 'blocked';
          blockedAt = confirmAt;
          reconcileBlockedAttempted = false;
          let poolRes = { ok: true, error: null, inPool };
          if (config.enabled !== false) {
            reconcileBlockedAttempted = true;
            poolRes = await performPoolMutation('remove', '确认降智自动移出号池');
          }
          nextCheckAt = confirmAt + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
          lastSummary = {
            outcome: 'blocked',
            rounds: rounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate,
            degradedModels: allDegModels,
            at: confirmAt,
          };
          let msg;
          if (config.enabled === false) {
            msg = `q1 补测第 3 轮仍检出降智（${confirmRound.degradedCount}/${confirmRound.validCount}），自动移入移出已关闭，未改动号池`;
            emitLog('degraded', msg);
          } else if (poolRes.ok) {
            msg = `q1 补测第 3 轮仍检出降智（${confirmRound.degradedCount}/${confirmRound.validCount}），已移出 Cockpit 号池（2~3h 后复测）`;
            emitLog('block', msg);
            notify('q1 已移出 Cockpit 号池', `检测到持续降智（${allDegModels.join(' / ') || '异常'}），已将 q1 移出 Codex 号池。`);
          } else {
            msg = `q1 补测第 3 轮仍检出降智（${confirmRound.degradedCount}/${confirmRound.validCount}），但移出号池失败：${poolRes.error}`;
            emitLog('warn', msg);
            notify('q1 降智但移出号池失败', `${msg}（请在面板手动处理）`);
          }
          appendHistory({ kind: poolRes.ok ? 'block' : 'warn', status, outcome: 'blocked', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
          await persist();
          return { ran: true, outcome: 'blocked', status, inPool, poolActionError: lastPoolActionError };
        }

        // Round 3 was 0 degraded (all true) -> do NOT remove from pool!
        status = 'near_miss';
        lastSummary = {
          outcome: 'near_miss',
          rounds: rounds.length,
          totalValid: allValid,
          totalPass: allPass,
          totalDegraded: allDegraded,
          totalErrors: allErrors,
          hitRate,
          degradedModels: allDegModels,
          at: confirmAt,
        };
        nextCheckAt = confirmAt + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
        const msg = `q1 复测通过（惊险告警）：前 ${config.normalRounds} 轮降智 ${totalDegraded} 次，第 3 轮全真（${confirmRound.passCount}/${confirmRound.validCount}），未移出号池`;
        emitLog('near_miss', msg);
        appendHistory({ kind: 'near_miss', status, outcome: 'near_miss', inPool, hitRate, totalPass: allPass, totalValid: allValid, totalDegraded: allDegraded, message: msg });
        await persist();
        return { ran: true, outcome: 'near_miss', status, inPool };
      }

      // Blocked recovery check: requires 2 rounds with 0 degradation (and at least 1 valid sample).
      if (totalValid === 0) {
        lastSummary = {
          outcome: 'blocked_inconclusive',
          rounds: rounds.length,
          totalValid,
          totalPass,
          totalDegraded,
          totalErrors,
          hitRate: null,
          degradedModels: [],
          at: endAt,
        };
        nextCheckAt = endAt + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
        const msg = `q1 移出期间复测无有效样本（错误 ${totalErrors}），继续保持移出状态`;
        emitLog('inconclusive', msg);
        appendHistory({ kind: 'inconclusive', status, outcome: 'blocked_inconclusive', inPool, hitRate: null, totalPass, totalValid, totalDegraded, message: msg });
        await persist();
        return { ran: true, outcome: 'blocked_inconclusive', status, inPool };
      }

      if (totalDegraded === 0) {
        let poolRes = { ok: true, error: null, inPool };
        if (config.enabled !== false) {
          poolRes = await performPoolMutation('add', '复测恢复正常自动移回号池');
        }
        status = 'ok';
        blockedAt = null;
        reconcileBlockedAttempted = false;
        nextCheckAt = endAt + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
        lastSummary = {
          outcome: 'recover',
          rounds: rounds.length,
          totalValid,
          totalPass,
          totalDegraded,
          totalErrors,
          hitRate: 1,
          degradedModels: [],
          at: endAt,
        };
        let msg;
        if (config.enabled === false) {
          msg = `q1 复测连续 ${rounds.length} 轮全真（${totalPass}/${totalValid}），自动移入移出已关闭，未改动号池`;
          emitLog('pass', msg);
        } else if (poolRes.ok) {
          msg = `q1 复测连续 ${rounds.length} 轮全真（${totalPass}/${totalValid}），已移回 Cockpit 号池`;
          emitLog('recover', msg);
          notify('q1 已移回 Cockpit 号池', `连续 ${rounds.length} 轮检测均命中 ${config.model}，已将 q1 移回 Codex 号池。`);
        } else {
          msg = `q1 复测连续 ${rounds.length} 轮全真（${totalPass}/${totalValid}），但移回号池失败：${poolRes.error}`;
          emitLog('warn', msg);
          notify('q1 已恢复但移回号池失败', `${msg}（请在面板手动移回）`);
        }
        appendHistory({ kind: poolRes.ok ? 'recover' : 'warn', status, outcome: 'recover', inPool, hitRate: 1, totalPass, totalValid, totalDegraded, message: msg });
        await persist();
        return { ran: true, outcome: 'recover', status, inPool, poolActionError: lastPoolActionError };
      }

      nextCheckAt = endAt + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
      const hitRate = totalValid > 0 ? Math.round((totalPass / totalValid) * 1000) / 1000 : null;
      lastSummary = {
        outcome: 'still_blocked',
        rounds: rounds.length,
        totalValid,
        totalPass,
        totalDegraded,
        totalErrors,
        hitRate,
        degradedModels,
        at: endAt,
      };
      const msg = `q1 复测仍检出降智（${totalDegraded}/${totalValid}），继续保持移出 2~3h`;
      emitLog('block', msg);
      appendHistory({ kind: 'block', status, outcome: 'still_blocked', inPool, hitRate, totalPass, totalValid, totalDegraded, message: msg });
      await persist();
      return { ran: true, outcome: 'still_blocked', status, inPool };
    } catch (err) {
      const safeErr = scrubPossibleKey(err?.message || 'ERROR', apiKey);
      lastError = safeErr;
      nextCheckAt = now() + randomRangeMs(errorRetryMinMinutes, errorRetryMaxMinutes);
      emitLog('inconclusive', `q1 测智异常（不误封）：${safeErr}`);
      appendHistory({ kind: 'inconclusive', status, outcome: 'batch_error', inPool, message: `测智异常（不误移出）：${safeErr}` });
      await persist();
      return { ran: false, reason: 'batch_error', error: safeErr };
    } finally {
      inFlight = false;
      onChanged();
    }
  }

  async function runTick() {
    await ready;
    if (disposed || inFlight || !config.enabled) return { ran: false, reason: 'idle' };
    if (!config.upstreamBaseUrl) return { ran: false, skipped: 'missing_upstream', reason: 'missing_upstream_url' };
    const at = now();
    if (nextCheckAt === null) {
      nextCheckAt = at + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
      await persist();
      return { ran: false, reason: 'scheduled_initial' };
    }
    if (at < nextCheckAt) return { ran: false, reason: 'not_due' };
    return executeCheck({ manual: false });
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
    return {
      success: false,
      ...res,
      reason: res.error || (res.reason === 'missing_api_key' ? '未检测到 q1 API Key。' : 'q1 检测未能执行。'),
    };
  }

  async function manualBlock(reason = null) {
    await ready;
    const poolRes = await performPoolMutation('remove', reason || '手动移出号池');
    if (!poolRes.ok) {
      await persist();
      onChanged();
      return {
        success: false,
        status,
        inPool,
        gptBlocked: Boolean(status === 'blocked' || inPool === false),
        poolActionError: lastPoolActionError,
        reason: poolRes.error,
      };
    }
    const at = now();
    status = 'blocked';
    blockedAt = at;
    reconcileBlockedAttempted = true;
    nextCheckAt = at + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
    const msg = reason || `手动将 q1（${formatShortQ1AccountId(accountId) || 'q1'}）移出 Cockpit 号池`;
    emitLog('block', msg);
    appendHistory({ kind: 'block', status, outcome: 'manual_block', inPool, message: msg });
    await persist();
    onChanged();
    return { success: true, status, inPool, gptBlocked: true, poolActionError: null };
  }

  async function manualUnblock(reason = null) {
    await ready;
    const poolRes = await performPoolMutation('add', reason || '手动移回号池');
    if (!poolRes.ok) {
      await persist();
      onChanged();
      return {
        success: false,
        status,
        inPool,
        gptBlocked: Boolean(status === 'blocked' || inPool === false),
        poolActionError: lastPoolActionError,
        reason: poolRes.error,
      };
    }
    const at = now();
    status = 'ok';
    blockedAt = null;
    reconcileBlockedAttempted = false;
    nextCheckAt = at + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
    const msg = reason || `手动将 q1（${formatShortQ1AccountId(accountId) || 'q1'}）移回 Cockpit 号池`;
    emitLog('recover', msg);
    appendHistory({ kind: 'recover', status, outcome: 'manual_unblock', inPool, message: msg });
    await persist();
    onChanged();
    return { success: true, status, inPool, gptBlocked: false, poolActionError: null };
  }

  async function setBlocked(blocked, reason = null) {
    return blocked ? manualBlock(reason) : manualUnblock(reason);
  }

  async function setConfig(patch) {
    await ready;
    if (patch && typeof patch === 'object' && typeof patch.accountId === 'string') {
      const candidate = patch.accountId.trim();
      if (candidate !== '' && !isAllowedQ1AccountId(candidate, knownCodexAccounts)) {
        const msg = '目标账号必须是 API_KEY 类型账号（禁止绑定普通 OAuth 账号）。';
        lastError = msg;
        onChanged();
        return { success: false, reason: msg, config: { ...config } };
      }
    }
    const prevConfig = config;
    config = sanitizeQ1Config(patch, config);
    const accountChanged = config.accountId !== prevConfig.accountId;
    const enabledTurnedOn = prevConfig.enabled === false && config.enabled === true;
    if (!prevConfig.upstreamBaseUrl && config.upstreamBaseUrl) {
      if (lastError === '请先在面板 q1 卡片填写上游 Base URL') lastError = null;
      if (nextCheckAt === null) {
        nextCheckAt = now() + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
      }
      scheduleLoop();
    }
    if (accountChanged || enabledTurnedOn) {
      reconcileBlockedAttempted = false;
      if (lastError?.startsWith('目标账号必须是')) lastError = null;
      if (cockpitCli) {
        await refreshPoolStateInternal({ reconcile: config.enabled === true });
      } else {
        applyAccountDiscovery(knownCodexAccounts, null);
      }
    }
    await persist();
    onChanged();
    return { success: true, config: { ...config }, accountId, inPool };
  }

  function snapshot() {
    const providerInfo = resolveProviderInfoLive();
    const legacyProxyUrlDetected = Boolean(providerInfo.legacyProxyUrlDetected);
    const accountShortId = formatShortQ1AccountId(accountId);
    return {
      loaded,
      status,
      gptBlocked: Boolean(status === 'blocked' || inPool === false),
      running: inFlight,
      inPool,
      accountId,
      accountShortId,
      accountSource,
      accountError,
      availableApiKeyAccounts: [...availableApiKeyAccounts],
      poolActionError: lastPoolActionError,
      lastPoolActionError,
      legacyProxyUrlDetected,
      cockpitBaseUrl: providerInfo.cockpitBaseUrl,
      cockpitProviderFound: Boolean(providerInfo.found),
      linked: Boolean(accountId && inPool === true && !legacyProxyUrlDetected),
      blockedAt,
      nextCheckAt,
      lastCheckedAt,
      degradedRate: computeDegradedRate(lastSummary),
      summary: buildSummaryText({ status, inPool, legacyProxyUrlDetected }),
      lastSummary,
      history: [...history],
      validSampleCount: Number.isFinite(lastSummary?.totalValid) ? lastSummary.totalValid : 0,
      lastError,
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
    setBlocked,
    refreshPoolState,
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
