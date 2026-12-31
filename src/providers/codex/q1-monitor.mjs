import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from '../../core/switch-history.mjs';
import { defaultCockpitProvidersPath, readQ1ProviderRoutingStatus } from './cockpit-local-access.mjs';
import { findLatestLmfpdPackageDir } from './lmfpd-batch-runner.mjs';
import { DEFAULT_BLOCKED_PATTERNS, DEFAULT_Q1_PROXY_PORT, DEFAULT_Q1_UPSTREAM_URL, normalizeBlockedPatterns } from './q1-proxy.mjs';

const MINUTE = 60_000;
const STORAGE_KEY = 'codex-q1-state';
const RUNNER_PATH = fileURLToPath(new URL('./lmfpd-batch-runner.mjs', import.meta.url));
const NOT_MODEL_RE = /\bnot_model\b/i;

export const DEFAULT_Q1_CONFIG = Object.freeze({
  enabled: true,
  model: 'gpt-6.3-astra',
  upstreamBaseUrl: DEFAULT_Q1_UPSTREAM_URL,
  proxyPort: DEFAULT_Q1_PROXY_PORT,
  samplesPerRound: 5,
  normalRounds: 2,
  intervalMinMinutes: 30,
  intervalMaxMinutes: 60,
  blockedRetryMinMinutes: 120,
  blockedRetryMaxMinutes: 180,
  blockedModelPatterns: [...DEFAULT_BLOCKED_PATTERNS],
});

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function isNonLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

export function sanitizeQ1Config(input, prev = DEFAULT_Q1_CONFIG) {
  const base = { ...DEFAULT_Q1_CONFIG, ...(prev && typeof prev === 'object' ? prev : {}) };
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  if (typeof input.model === 'string' && cleanText(input.model)) next.model = cleanText(input.model);
  if (typeof input.upstreamBaseUrl === 'string') {
    const trimmed = input.upstreamBaseUrl.trim();
    if (trimmed === '') next.upstreamBaseUrl = '';
    else if (/^https?:\/\//i.test(trimmed)) next.upstreamBaseUrl = trimmed;
  }
  if (input.proxyPort !== undefined) next.proxyPort = clampInt(input.proxyPort, 1024, 65535, next.proxyPort);
  if (input.samplesPerRound !== undefined) next.samplesPerRound = clampInt(input.samplesPerRound, 1, 10, next.samplesPerRound);
  if (input.normalRounds !== undefined) next.normalRounds = clampInt(input.normalRounds, 1, 5, next.normalRounds);
  if (input.intervalMinMinutes !== undefined) next.intervalMinMinutes = clampInt(input.intervalMinMinutes, 5, 1440, next.intervalMinMinutes);
  if (input.intervalMaxMinutes !== undefined) next.intervalMaxMinutes = clampInt(input.intervalMaxMinutes, 5, 1440, next.intervalMaxMinutes);
  if (next.intervalMaxMinutes < next.intervalMinMinutes) next.intervalMaxMinutes = next.intervalMinMinutes;
  if (input.blockedRetryMinMinutes !== undefined) next.blockedRetryMinMinutes = clampInt(input.blockedRetryMinMinutes, 5, 1440, next.blockedRetryMinMinutes);
  if (input.blockedRetryMaxMinutes !== undefined) next.blockedRetryMaxMinutes = clampInt(input.blockedRetryMaxMinutes, 5, 1440, next.blockedRetryMaxMinutes);
  if (next.blockedRetryMaxMinutes < next.blockedRetryMinMinutes) next.blockedRetryMaxMinutes = next.blockedRetryMinMinutes;
  if (input.blockedModelPatterns !== undefined) {
    next.blockedModelPatterns = normalizeBlockedPatterns(input.blockedModelPatterns);
  }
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

export function createQ1Monitor({
  storage,
  proxy,
  runBatch = defaultRunLmfpdBatch,
  resolveApiKey = null,
  env = process.env,
  providersPath = undefined,
  now = Date.now,
  random = Math.random,
  scheduleOnce = setTimeout,
  cancelOnce = clearTimeout,
  onChanged = () => {},
  onLog = () => {},
  notify = () => {},
  errorRetryMinMinutes = 10,
  errorRetryMaxMinutes = 15,
} = {}) {
  let config = { ...DEFAULT_Q1_CONFIG };
  let status = 'healthy'; // 'healthy' | 'blocked'
  let blockedAt = null;
  let nextCheckAt = null;
  let lastCheckedAt = null;
  let lastSummary = null;
  let lastError = null;
  let inFlight = false;
  let disposed = false;
  let timerId = null;
  let loaded = false;

  const ready = Promise.resolve()
    .then(() => storage?.get?.(STORAGE_KEY))
    .catch(() => null)
    .then(async (saved) => {
      let migrated = false;
      let explicitlyCleared = false;
      if (saved && typeof saved === 'object') {
        explicitlyCleared = typeof saved.config?.upstreamBaseUrl === 'string' && saved.config.upstreamBaseUrl.trim() === '';
        config = sanitizeQ1Config(saved.config, DEFAULT_Q1_CONFIG);
        // Migrate the legacy 18473 default (often occupied by local Vite dev servers) to DEFAULT_Q1_PROXY_PORT.
        if (config.proxyPort === 18473 && DEFAULT_Q1_PROXY_PORT !== 18473) {
          config = { ...config, proxyPort: DEFAULT_Q1_PROXY_PORT };
          migrated = true;
        }
        status = saved.status === 'blocked' ? 'blocked' : 'healthy';
        blockedAt = Number.isFinite(saved.blockedAt) && saved.blockedAt > 0 ? saved.blockedAt : null;
        nextCheckAt = Number.isFinite(saved.nextCheckAt) && saved.nextCheckAt > 0 ? saved.nextCheckAt : null;
        lastCheckedAt = Number.isFinite(saved.lastCheckedAt) && saved.lastCheckedAt > 0 ? saved.lastCheckedAt : null;
        lastSummary = saved.lastSummary && typeof saved.lastSummary === 'object' ? saved.lastSummary : null;
        lastError = typeof saved.lastError === 'string' ? saved.lastError : null;
      }
      if (!config.upstreamBaseUrl && !explicitlyCleared) {
        const resolvedProvidersPath = providersPath === undefined ? defaultCockpitProvidersPath({ env }) : providersPath;
        const localBaseUrl = proxy?.status?.().localBaseUrl || `http://127.0.0.1:${config.proxyPort}/v1`;
        const routing = readQ1ProviderRoutingStatus(resolvedProvidersPath, localBaseUrl);
        if (isNonLoopbackHttpUrl(routing?.currentBaseUrl)) {
          config = { ...config, upstreamBaseUrl: routing.currentBaseUrl.trim() };
        }
      }
      if (proxy?.setConfig) {
        proxy.setConfig({
          upstreamBaseUrl: config.upstreamBaseUrl,
          blockedModelPatterns: config.blockedModelPatterns,
        });
      }
      if (proxy?.setGptBlocked) {
        proxy.setGptBlocked(status === 'blocked');
      }
      loaded = true;
      if (migrated) await persist();
    });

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
        lastError,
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
      accountId: 'q1',
      message,
      at: now(),
      ...meta,
    });
  }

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
      return { ok: false, ran: false, skipped: 'missing_upstream', reason: 'missing_upstream', error: lastError };
    }
    const at = now();
    const apiKey = resolveApiKey ? resolveApiKey() : readQ1ApiKey({ env, providersPath });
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

      if (status === 'healthy') {
        if (totalValid === 0) {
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
          emitLog('inconclusive', `q1 ${manual ? '手动' : '常规'}测智无有效样本（错误 ${totalErrors}），维持正常状态不误封`);
          await persist();
          return { ran: true, outcome: 'inconclusive', status };
        }

        if (totalDegraded === 0) {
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
          emitLog('pass', `q1 测智全真（${rounds.length} 轮 ${totalPass}/${totalValid} 命中 ${config.model}）`);
          await persist();
          return { ran: true, outcome: 'pass', status };
        }

        // At least 1 degradation detected in the first 2 rounds -> immediately run confirmation round 3!
        const confirmRound = await runOneRound(config.normalRounds + 1, apiKey);
        rounds.push(confirmRound);
        const allValid = totalValid + confirmRound.validCount;
        const allPass = totalPass + confirmRound.passCount;
        const allDegraded = totalDegraded + confirmRound.degradedCount;
        const allErrors = totalErrors + confirmRound.errorCount;
        const allDegModels = Array.from(new Set([...degradedModels, ...confirmRound.degradedModels]));
        const confirmAt = now();
        lastCheckedAt = confirmAt;

        if (confirmRound.inconclusive) {
          lastSummary = {
            outcome: 'inconclusive',
            rounds: rounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate: allValid > 0 ? Math.round((allPass / allValid) * 1000) / 1000 : null,
            degradedModels: allDegModels,
            at: confirmAt,
          };
          nextCheckAt = confirmAt + Math.max(5, Math.min(config.intervalMinMinutes, 10)) * MINUTE;
          emitLog('inconclusive', `q1 前两轮出现 ${totalDegraded} 次降智，但第 3 轮补测全错无定论，暂不熔断并延后重试`);
          await persist();
          return { ran: true, outcome: 'inconclusive', status };
        }

        if (confirmRound.degradedCount >= 1) {
          status = 'blocked';
          blockedAt = confirmAt;
          proxy?.setGptBlocked?.(true);
          nextCheckAt = confirmAt + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
          lastSummary = {
            outcome: 'blocked',
            rounds: rounds.length,
            totalValid: allValid,
            totalPass: allPass,
            totalDegraded: allDegraded,
            totalErrors: allErrors,
            hitRate: allValid > 0 ? Math.round((allPass / allValid) * 1000) / 1000 : null,
            degradedModels: allDegModels,
            at: confirmAt,
          };
          emitLog('block', `q1 补测第 3 轮仍检出降智（${confirmRound.degradedCount}/${confirmRound.validCount}），已熔断 gpt-*（2~3h 后复测）`);
          notify('q1 已熔断 gpt-* 模型', `检测到持续降智（${allDegModels.join(' / ') || '异常'}），本地代理已拦截 gpt-* 并保留非 gpt 模型透传。`);
          await persist();
          return { ran: true, outcome: 'blocked', status };
        }

        // Round 3 was 0 degraded (all true) -> do NOT block!
        lastSummary = {
          outcome: 'near_miss',
          rounds: rounds.length,
          totalValid: allValid,
          totalPass: allPass,
          totalDegraded: allDegraded,
          totalErrors: allErrors,
          hitRate: allValid > 0 ? Math.round((allPass / allValid) * 1000) / 1000 : null,
          degradedModels: allDegModels,
          at: confirmAt,
        };
        nextCheckAt = confirmAt + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
        emitLog('near_miss', `q1 复测通过（惊险告警）：前 ${config.normalRounds} 轮降智 ${totalDegraded} 次，第 3 轮全真（${confirmRound.passCount}/${confirmRound.validCount}），未熔断`);
        await persist();
        return { ran: true, outcome: 'near_miss', status };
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
        emitLog('inconclusive', `q1 熔断复测无有效样本（错误 ${totalErrors}），继续保持熔断`);
        await persist();
        return { ran: true, outcome: 'blocked_inconclusive', status };
      }

      if (totalDegraded === 0) {
        status = 'healthy';
        blockedAt = null;
        proxy?.setGptBlocked?.(false);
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
        emitLog('recover', `q1 复测连续 ${rounds.length} 轮全真（${totalPass}/${totalValid}），已解除 gpt-* 熔断`);
        notify('q1 已恢复 gpt-* 模型', `连续 ${rounds.length} 轮检测均命中 ${config.model}，本地代理已恢复透传。`);
        await persist();
        return { ran: true, outcome: 'recover', status };
      }

      nextCheckAt = endAt + randomRangeMs(config.blockedRetryMinMinutes, config.blockedRetryMaxMinutes);
      lastSummary = {
        outcome: 'still_blocked',
        rounds: rounds.length,
        totalValid,
        totalPass,
        totalDegraded,
        totalErrors,
        hitRate: totalValid > 0 ? Math.round((totalPass / totalValid) * 1000) / 1000 : null,
        degradedModels,
        at: endAt,
      };
      emitLog('block', `q1 熔断复测仍检出降智（${totalDegraded}/${totalValid}），继续熔断 2~3h`);
      await persist();
      return { ran: true, outcome: 'still_blocked', status };
    } catch (err) {
      const safeErr = String(err?.message || 'ERROR').replaceAll(apiKey, '[redacted]');
      lastError = safeErr;
      nextCheckAt = now() + randomRangeMs(errorRetryMinMinutes, errorRetryMaxMinutes);
      emitLog('inconclusive', `q1 测智异常（不误封）：${safeErr}`);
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
    if (!config.upstreamBaseUrl) return { ran: false, skipped: 'missing_upstream', reason: 'missing_upstream' };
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

  async function setBlocked(blocked, reason = null) {
    await ready;
    const at = now();
    const nextBlocked = Boolean(blocked);
    status = nextBlocked ? 'blocked' : 'healthy';
    blockedAt = nextBlocked ? at : null;
    proxy?.setGptBlocked?.(nextBlocked);
    nextCheckAt = at + randomRangeMs(
      nextBlocked ? config.blockedRetryMinMinutes : config.intervalMinMinutes,
      nextBlocked ? config.blockedRetryMaxMinutes : config.intervalMaxMinutes,
    );
    await persist();
    emitLog(nextBlocked ? 'block' : 'recover', reason || (nextBlocked ? '手动熔断 q1 gpt-* 模型' : '手动恢复 q1 gpt-* 模型'));
    onChanged();
    return { success: true, status, gptBlocked: nextBlocked };
  }

  async function setConfig(patch) {
    await ready;
    const prevConfig = config;
    const nextConfig = sanitizeQ1Config(patch, config);
    const oldPort = proxy?.status?.().port ?? prevConfig.proxyPort;
    const portChanged = Boolean(patch?.proxyPort !== undefined && proxy?.status?.().running && oldPort !== nextConfig.proxyPort);

    config = nextConfig;
    if (!prevConfig.upstreamBaseUrl && config.upstreamBaseUrl) {
      if (lastError === '请先在面板 q1 卡片填写上游 Base URL') lastError = null;
      if (nextCheckAt === null) {
        nextCheckAt = now() + randomRangeMs(config.intervalMinMinutes, config.intervalMaxMinutes);
      }
      scheduleLoop();
    }
    if (proxy?.setConfig) {
      proxy.setConfig({
        upstreamBaseUrl: config.upstreamBaseUrl,
        blockedModelPatterns: config.blockedModelPatterns,
      });
    }

    if (portChanged && proxy?.stop && proxy?.start) {
      try {
        await proxy.stop();
        await proxy.start({ port: config.proxyPort, allowFallbackPort: false });
        emitLog('info', `q1 本地代理已热重启至端口 ${config.proxyPort}`);
      } catch (err) {
        const errMsg = err?.message || err?.code || 'PORT_BIND_FAILED';
        config = { ...config, proxyPort: oldPort };
        try {
          await proxy.start({ port: oldPort, allowFallbackPort: false });
        } catch (rollbackErr) {
          emitLog('warn', `q1 代理回退原端口 ${oldPort} 失败：${rollbackErr?.message || 'ERROR'}`);
        }
        lastError = `q1 代理切换端口 ${nextConfig.proxyPort} 失败，已尝试回退 ${oldPort}：${errMsg}`;
        emitLog('warn', lastError);
        await persist();
        onChanged();
        return { success: false, reason: lastError, config: { ...config } };
      }
    }

    await persist();
    onChanged();
    return { success: true, config: { ...config } };
  }

  function snapshot() {
    const proxyStatus = proxy?.status?.() ?? {
      running: false,
      port: config.proxyPort,
      localBaseUrl: `http://127.0.0.1:${config.proxyPort}/v1`,
      upstreamBaseUrl: config.upstreamBaseUrl,
      gptBlocked: status === 'blocked',
      blockedCount: 0,
      passedCount: 0,
      blockedModelPatterns: [...config.blockedModelPatterns],
    };
    const resolvedProvidersPath = providersPath === undefined ? defaultCockpitProvidersPath({ env }) : providersPath;
    const routingStatus = readQ1ProviderRoutingStatus(resolvedProvidersPath, proxyStatus.localBaseUrl);
    return {
      loaded,
      status,
      gptBlocked: status === 'blocked',
      running: inFlight,
      blockedAt,
      nextCheckAt,
      lastCheckedAt,
      lastSummary,
      validSampleCount: Number.isFinite(lastSummary?.totalValid) ? lastSummary.totalValid : 0,
      lastError,
      routingStatus,
      config: { ...config },
      proxy: proxyStatus,
    };
  }

  return {
    ready,
    start: scheduleLoop,
    runTick,
    runCheck: executeCheck,
    testNow,
    setBlocked,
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
