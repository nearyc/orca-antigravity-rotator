import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { OrcaFailure } from '../../clients/orca-cli.mjs';
import { cleanText } from '../../core/switch-history.mjs';

export function defaultCodexConfigPath(home = homedir()) {
  return join(home, '.codex', 'config.toml');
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
  return { modelProvider, model, customProviders: [...customProviders.values()] };
}

export function readCodexConfigState(configPath = defaultCodexConfigPath()) {
  let rawText;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, rawText: '', modelProvider: null, model: null, customProviders: [], error: null };
    }
    return { exists: false, rawText: '', modelProvider: null, model: null, customProviders: [], error: '无法读取 ~/.codex/config.toml。' };
  }
  const summary = parseCodexTomlSummary(rawText);
  return { exists: true, rawText, ...summary, error: null };
}

function tomlQuote(value) {
  return JSON.stringify(String(value));
}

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
    if (assign && (assign.key === 'model_provider' || assign.key === 'model')) {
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

export function writeCodexConfigAtomically(configPath, content) {
  const dir = dirname(configPath);
  const tmpPath = join(dir, `.config.toml.rotator-${process.pid}-${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, configPath);
  } catch {
    try { unlinkSync(tmpPath); } catch { /* Best-effort cleanup. */ }
    throw new OrcaFailure('无法原子写入 ~/.codex/config.toml。');
  }
}

export function sanitizeFallbackOrigin(value) {
  if (!value || typeof value !== 'object') return null;
  const appliedProvider = cleanText(value.appliedProvider);
  if (!appliedProvider) return null;
  return {
    originalProvider: cleanText(value.originalProvider) || null,
    originalModel: cleanText(value.originalModel) || null,
    appliedProvider,
    appliedModel: cleanText(value.appliedModel) || null,
    appliedAt: Number.isFinite(value.appliedAt) ? value.appliedAt : null,
    previousAccountId: cleanText(value.previousAccountId) || null,
  };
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
  const origin = sanitizeFallbackOrigin(savedOrigin) ?? {
    originalProvider: state.modelProvider,
    originalModel: state.model,
    appliedProvider: providerId,
    appliedModel: modelName,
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
