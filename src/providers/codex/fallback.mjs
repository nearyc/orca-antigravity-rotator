import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { OrcaFailure } from '../../clients/orca-cli.mjs';
import { cleanText } from '../../core/switch-history.mjs';

export function defaultCodexConfigPath(home = homedir()) {
  return join(home, '.codex', 'config.toml');
}

export function codexAuthPaths(configPath = defaultCodexConfigPath()) {
  const dir = dirname(configPath);
  return {
    authPath: join(dir, 'auth.json'),
    fallbackAuthPath: join(dir, 'auth.api-fallback.json'),
    backupAuthPath: join(dir, 'auth.json.rotator-backup'),
  };
}

function unquoteTomlString(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const match = trimmed.match(/^"((?:[^"\\]|\\.)*)"/);
    if (!match) return null;
    try { return JSON.parse(`"${match[1]}"`); } catch { return match[1]; }
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return end >= 1 ? trimmed.slice(1, end) : null;
  }
  return null;
}

function parseBoolValue(raw) {
  const token = raw.split('#', 1)[0].trim();
  if (token === 'true') return true;
  if (token === 'false') return false;
  return null;
}

function parseProviderHeader(line) {
  const trimmed = line.trim();
  const match = trimmed.match(/^\[\s*model_providers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\](?:\s*#.*)?$/);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function isTableHeader(line) {
  const trimmed = line.trim();
  return /^\[(?:\[)?[^[\]]+\](?:\])?(?:\s*#.*)?$/.test(trimmed);
}

function stripTripleQuoteState(line, state) {
  let active = state;
  let i = 0;
  while (i < line.length) {
    if (active) {
      if (line.startsWith(active, i)) {
        active = null;
        i += 3;
        continue;
      }
      if (active === '"""' && line[i] === '\\') { i += 2; continue; }
      i += 1;
      continue;
    }
    if (line[i] === '#') break;
    if (line.startsWith('"""', i)) { active = '"""'; i += 3; continue; }
    if (line.startsWith("'''", i)) { active = "'''"; i += 3; continue; }
    if (line[i] === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === '"') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (line[i] === "'") {
      i += 1;
      while (i < line.length && line[i] !== "'") i += 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return active;
}

function parseAssignment(line) {
  const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
  if (!match) return null;
  return { key: match[1], value: match[2] };
}

export function parseCodexTomlSummary(rawText) {
  const lines = rawText.split(/\r?\n/);
  let inPreamble = true;
  let currentProvider = null;
  let multiline = null;
  let modelProvider = null;
  let openaiBaseUrl = null;
  let model = null;
  const customProviders = new Map();

  for (const line of lines) {
    const structural = multiline === null;
    multiline = stripTripleQuoteState(line, multiline);
    if (!structural) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (isTableHeader(line)) {
      inPreamble = false;
      currentProvider = parseProviderHeader(line);
      if (currentProvider && !customProviders.has(currentProvider)) {
        customProviders.set(currentProvider, {
          id: currentProvider,
          name: null,
          baseUrl: null,
          envKey: null,
          requiresOpenaiAuth: false,
        });
      }
      continue;
    }
    const assign = parseAssignment(line);
    if (!assign) continue;
    if (inPreamble) {
      if (assign.key === 'model_provider') modelProvider = unquoteTomlString(assign.value);
      else if (assign.key === 'openai_base_url') openaiBaseUrl = unquoteTomlString(assign.value);
      else if (assign.key === 'model') model = unquoteTomlString(assign.value);
    } else if (currentProvider) {
      const entry = customProviders.get(currentProvider);
      if (assign.key === 'name') entry.name = unquoteTomlString(assign.value);
      else if (assign.key === 'base_url') entry.baseUrl = unquoteTomlString(assign.value);
      else if (assign.key === 'env_key') entry.envKey = unquoteTomlString(assign.value);
      else if (assign.key === 'requires_openai_auth') {
        const parsed = parseBoolValue(assign.value);
        if (parsed !== null) entry.requiresOpenaiAuth = parsed;
      }
    }
  }
  return { modelProvider, openaiBaseUrl, model, customProviders: [...customProviders.values()] };
}

function inspectAuthFileMode(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { mode: 'missing', hasApiKey: false };
    return { mode: 'corrupt', hasApiKey: false };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { mode: 'corrupt', hasApiKey: false };
    }
    const rawMode = typeof parsed.auth_mode === 'string' ? parsed.auth_mode.trim().toLowerCase() : '';
    const hasApiKey = typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim().length > 0;
    if (rawMode === 'apikey' || rawMode === 'api_key' || rawMode === 'api-key' || (!rawMode && hasApiKey && !parsed.tokens)) {
      return { mode: 'apikey', hasApiKey };
    }
    if (rawMode === 'chatgpt' || parsed.tokens) {
      return { mode: 'chatgpt', hasApiKey };
    }
    return { mode: 'other', hasApiKey };
  } catch {
    return { mode: 'corrupt', hasApiKey: false };
  }
}

export function readCodexConfigState(configPath = defaultCodexConfigPath()) {
  const { authPath, fallbackAuthPath, backupAuthPath } = codexAuthPaths(configPath);
  const currentAuth = inspectAuthFileMode(authPath);
  const fallbackAuth = inspectAuthFileMode(fallbackAuthPath);
  const authMeta = {
    currentAuthMode: currentAuth.mode,
    fallbackAuthReady: fallbackAuth.mode === 'apikey' && fallbackAuth.hasApiKey,
    authBackupPresent: existsSync(backupAuthPath),
  };

  let rawText;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        exists: false,
        rawText: '',
        modelProvider: null,
        openaiBaseUrl: null,
        model: null,
        customProviders: [],
        ...authMeta,
        error: null,
      };
    }
    return {
      exists: false,
      rawText: '',
      modelProvider: null,
      openaiBaseUrl: null,
      model: null,
      customProviders: [],
      ...authMeta,
      error: '无法读取 ~/.codex/config.toml。',
    };
  }
  const summary = parseCodexTomlSummary(rawText);
  return { exists: true, rawText, ...summary, ...authMeta, error: null };
}

function tomlQuote(value) {
  return JSON.stringify(String(value));
}

const PATCHABLE_PREAMBLE_KEYS = new Set(['model_provider', 'openai_base_url', 'model']);

export function patchCodexConfigPreamble(rawText, patch) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = rawText.endsWith('\n');
  const lines = rawText ? rawText.split(/\r?\n/) : [];
  if (hadTrailingNewline && lines.at(-1) === '') lines.pop();

  let firstTableIdx = lines.length;
  let multiline = null;
  const keyIndices = new Map();
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const structural = multiline === null;
    multiline = stripTripleQuoteState(line, multiline);
    if (!structural) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (isTableHeader(line)) {
      firstTableIdx = idx;
      break;
    }
    const assign = parseAssignment(line);
    if (assign && PATCHABLE_PREAMBLE_KEYS.has(assign.key)) {
      keyIndices.set(assign.key, idx);
    }
  }

  const nextLines = [...lines];
  const toDelete = new Set();
  const toInsert = [];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existingIdx = keyIndices.get(key);
    if (value === null) {
      if (existingIdx !== undefined) toDelete.add(existingIdx);
    } else {
      const rendered = `${key} = ${tomlQuote(value)}`;
      if (existingIdx !== undefined) nextLines[existingIdx] = rendered;
      else toInsert.push(rendered);
    }
  }

  const result = [];
  for (let idx = 0; idx < nextLines.length; idx++) {
    if (idx === firstTableIdx && toInsert.length) {
      result.push(...toInsert);
      toInsert.length = 0;
    }
    if (!toDelete.has(idx)) result.push(nextLines[idx]);
  }
  if (toInsert.length) result.push(...toInsert);
  return result.length ? `${result.join(eol)}${eol}` : '';
}

function writeFileAtomically(filePath, content, label, mode = 0o600) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.rotator-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    renameSync(tmpPath, filePath);
  } catch {
    try { unlinkSync(tmpPath); } catch { /* Best-effort cleanup. */ }
    throw new OrcaFailure(`无法原子写入 ${label}。`);
  }
}

export function writeCodexConfigAtomically(configPath, content) {
  writeFileAtomically(configPath, content, '~/.codex/config.toml');
}

export function sanitizeFallbackOrigin(value) {
  if (!value || typeof value !== 'object') return null;
  const kind = value.kind === 'openai-relay' ? 'openai-relay' : 'custom-provider';
  const appliedProvider = cleanText(value.appliedProvider) || (kind === 'openai-relay' ? 'openai' : '');
  const appliedBaseUrl = cleanText(value.appliedBaseUrl) || null;
  const targetBaseUrl = cleanText(value.targetBaseUrl) || (kind === 'openai-relay' ? appliedBaseUrl : null);
  const localProxyPort = Number.isInteger(value.localProxyPort) && value.localProxyPort > 0 && value.localProxyPort <= 65535
    ? value.localProxyPort
    : null;
  if (kind === 'openai-relay' && !appliedBaseUrl) return null;
  if (kind === 'custom-provider' && !appliedProvider) return null;
  return {
    kind,
    originalProvider: cleanText(value.originalProvider) || null,
    originalBaseUrl: cleanText(value.originalBaseUrl) || null,
    originalModel: cleanText(value.originalModel) || null,
    appliedProvider,
    appliedBaseUrl,
    targetBaseUrl,
    localProxyPort,
    appliedModel: cleanText(value.appliedModel) || null,
    hadOriginalAuth: value.hadOriginalAuth !== false,
    appliedAt: Number.isFinite(value.appliedAt) ? value.appliedAt : null,
    previousAccountId: cleanText(value.previousAccountId) || null,
  };
}

export function validateRelayBaseUrl(rawUrl) {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return cleaned;
  } catch {
    return null;
  }
}

export function applyOpenAiRelayFallback(configPath, {
  fallbackBaseUrl,
  targetBaseUrl = null,
  localProxyPort = null,
  fallbackModel = null,
  savedOrigin = null,
  previousAccountId = null,
  now = Date.now,
}) {
  const baseUrl = validateRelayBaseUrl(fallbackBaseUrl);
  if (!baseUrl) {
    throw new OrcaFailure('请先配置有效的 API 网关地址（以 http:// 或 https:// 开头）。');
  }
  const resolvedTargetUrl = validateRelayBaseUrl(targetBaseUrl) || baseUrl;
  const normalizedPort = Number.isInteger(localProxyPort) && localProxyPort > 0 && localProxyPort <= 65535
    ? localProxyPort
    : null;
  const { authPath, fallbackAuthPath, backupAuthPath } = codexAuthPaths(configPath);
  let fallbackAuthPayload;
  try {
    const parsed = JSON.parse(readFileSync(fallbackAuthPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      typeof parsed.OPENAI_API_KEY !== 'string' || !parsed.OPENAI_API_KEY.trim()) {
      throw new Error('invalid');
    }
    fallbackAuthPayload = `${JSON.stringify({ ...parsed, auth_mode: 'apikey' }, null, 2)}\n`;
  } catch {
    throw new OrcaFailure('请先在 ~/.codex/auth.api-fallback.json 中配置 {"auth_mode":"apikey","OPENAI_API_KEY":"..."}。');
  }

  const state = readCodexConfigState(configPath);
  if (state.error) throw new OrcaFailure(state.error);

  // Back up the original OAuth auth.json once; never clobber an existing backup during crash recovery/retries.
  let hadOriginalAuth = savedOrigin?.hadOriginalAuth ?? true;
  let createdBackupNow = false;
  if (!existsSync(backupAuthPath)) {
    if (existsSync(authPath)) {
      let currentAuthRaw;
      try {
        currentAuthRaw = readFileSync(authPath, 'utf8');
      } catch {
        throw new OrcaFailure('无法读取现有 ~/.codex/auth.json 以创建备份。');
      }
      writeFileAtomically(backupAuthPath, currentAuthRaw, '~/.codex/auth.json.rotator-backup');
      hadOriginalAuth = true;
      createdBackupNow = true;
    } else {
      hadOriginalAuth = false;
    }
  }

  writeFileAtomically(authPath, fallbackAuthPayload, '~/.codex/auth.json');

  const modelName = cleanText(fallbackModel) || null;
  const existingOrigin = sanitizeFallbackOrigin(savedOrigin);
  const origin = existingOrigin?.kind === 'openai-relay'
    ? {
        ...existingOrigin,
        appliedProvider: 'openai',
        appliedBaseUrl: baseUrl,
        targetBaseUrl: resolvedTargetUrl,
        localProxyPort: normalizedPort,
        appliedModel: modelName,
      }
    : {
        kind: 'openai-relay',
        originalProvider: state.modelProvider,
        originalBaseUrl: state.openaiBaseUrl,
        originalModel: state.model,
        appliedProvider: 'openai',
        appliedBaseUrl: baseUrl,
        targetBaseUrl: resolvedTargetUrl,
        localProxyPort: normalizedPort,
        appliedModel: modelName,
        hadOriginalAuth,
        appliedAt: now(),
        previousAccountId: cleanText(previousAccountId) || null,
      };

  const patch = { model_provider: 'openai', openai_base_url: baseUrl };
  if (modelName) patch.model = modelName;
  const nextText = patchCodexConfigPreamble(state.rawText, patch);
  try {
    writeCodexConfigAtomically(configPath, nextText);
  } catch (err) {
    // Roll back auth.json immediately if config.toml write failed.
    try {
      if (createdBackupNow && existsSync(backupAuthPath)) {
        writeFileAtomically(authPath, readFileSync(backupAuthPath, 'utf8'), '~/.codex/auth.json');
        unlinkSync(backupAuthPath);
      } else if (!hadOriginalAuth) {
        unlinkSync(authPath);
      }
    } catch { /* Preserve primary config write error. */ }
    throw err;
  }

  return { state: readCodexConfigState(configPath), origin };
}

export function restoreOpenAiRelayFallback(configPath, origin) {
  const state = readCodexConfigState(configPath);
  if (state.error) throw new OrcaFailure(state.error);
  const cleanOrigin = sanitizeFallbackOrigin(origin);
  if (cleanOrigin?.kind === 'openai-relay' && state.openaiBaseUrl !== cleanOrigin.appliedBaseUrl) {
    return { restored: false, userModified: true, state };
  }
  const { authPath, backupAuthPath } = codexAuthPaths(configPath);
  const originalProvider = cleanOrigin?.originalProvider;
  const targetProvider = !originalProvider || originalProvider === 'openai' ? originalProvider ?? 'openai' : 'openai';
  const patch = {
    model_provider: targetProvider,
    openai_base_url: cleanOrigin ? cleanOrigin.originalBaseUrl : null,
  };
  if (cleanOrigin?.appliedModel && state.model === cleanOrigin.appliedModel) {
    patch.model = cleanOrigin.originalModel;
  }
  const nextText = patchCodexConfigPreamble(state.rawText, patch);
  writeCodexConfigAtomically(configPath, nextText);

  if (existsSync(backupAuthPath)) {
    const backupRaw = readFileSync(backupAuthPath, 'utf8');
    writeFileAtomically(authPath, backupRaw, '~/.codex/auth.json');
    try { unlinkSync(backupAuthPath); } catch { /* Best-effort cleanup after restore. */ }
  } else if (cleanOrigin?.hadOriginalAuth === false) {
    const authNow = inspectAuthFileMode(authPath);
    if (authNow.mode === 'apikey') {
      try { unlinkSync(authPath); } catch { /* Best-effort cleanup. */ }
    }
  }
  return { restored: true, userModified: false, state: readCodexConfigState(configPath) };
}

export function applyCustomProviderFallback(configPath, {
  fallbackProvider,
  fallbackModel = null,
  savedOrigin = null,
  previousAccountId = null,
  now = Date.now,
}) {
  const providerId = cleanText(fallbackProvider);
  if (!providerId || providerId === 'openai') {
    throw new OrcaFailure('请先配置有效的自定义保底 Provider ID（不能为 openai）。');
  }
  const state = readCodexConfigState(configPath);
  if (state.error) throw new OrcaFailure(state.error);
  const entry = state.customProviders.find((item) => item.id === providerId);
  if (!entry) {
    throw new OrcaFailure(`未在 ~/.codex/config.toml 中找到 [model_providers.${providerId}] 配置段。`);
  }
  const modelName = cleanText(fallbackModel) || null;
  const existingOrigin = sanitizeFallbackOrigin(savedOrigin);
  const origin = existingOrigin?.kind === 'custom-provider'
    ? existingOrigin
    : {
        kind: 'custom-provider',
        originalProvider: state.modelProvider,
        originalBaseUrl: state.openaiBaseUrl,
        originalModel: state.model,
        appliedProvider: providerId,
        appliedBaseUrl: null,
        appliedModel: modelName,
        hadOriginalAuth: true,
        appliedAt: now(),
        previousAccountId: cleanText(previousAccountId) || null,
      };
  const patch = { model_provider: providerId };
  if (modelName) patch.model = modelName;
  const nextText = patchCodexConfigPreamble(state.rawText, patch);
  writeCodexConfigAtomically(configPath, nextText);
  return { state: readCodexConfigState(configPath), origin, providerEntry: entry };
}

export function restoreCustomProviderFallback(configPath, origin) {
  const state = readCodexConfigState(configPath);
  if (state.error) throw new OrcaFailure(state.error);
  const cleanOrigin = sanitizeFallbackOrigin(origin);
  if (cleanOrigin && state.modelProvider !== cleanOrigin.appliedProvider) {
    return { restored: false, userModified: true, state };
  }
  const targetProvider = cleanOrigin ? cleanOrigin.originalProvider : 'openai';
  const patch = { model_provider: targetProvider };
  if (cleanOrigin?.appliedModel && state.model === cleanOrigin.appliedModel) {
    patch.model = cleanOrigin.originalModel;
  }
  const nextText = patchCodexConfigPreamble(state.rawText, patch);
  writeCodexConfigAtomically(configPath, nextText);
  return { restored: true, userModified: false, state: readCodexConfigState(configPath) };
}
