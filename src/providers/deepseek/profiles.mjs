import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SOURCE_PROFILE = 'web';
export const SOURCE_PROFILE = DEFAULT_SOURCE_PROFILE;
export const HOST_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-harness-tui/dsh-tui',
]);
export const SYNC_SKIP_FILES = new Set([
  'cordis.yml',
  'cordis.patch.yml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'node_modules',
  '.plugin-manager',
]);
export const DEFAULT_SYNC_SCOPES = Object.freeze({
  models: true,
  defaultModel: true,
  otherPatches: true,
  plugins: true,
  extraFiles: true,
});
export const PERMISSION_PRESETS = Object.freeze({
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
});

export function defaultDshProfilesDir(env = process.env, homeDir = os.homedir()) {
  if (env?.DSH_PROFILES_DIR) return path.resolve(env.DSH_PROFILES_DIR);
  return path.join(homeDir, '.dsh', 'profiles');
}

const winEnvCache = new Map();

function splitTopLevelCommas(text) {
  const parts = [];
  let quote = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseFlowMapping(raw, refs) {
  const inner = raw.trim().replace(/^\{/, '').replace(/\}$/, '').trim();
  if (!inner) return;
  for (const part of splitTopLevelCommas(inner)) {
    const item = part.trim();
    if (!item) continue;
    const kv = splitKeyValue(item);
    if (kv && kv.hasValue) {
      const val = parseYamlScalar(kv.rest);
      if (typeof val === 'string' && val.trim()) refs[kv.key] = val.trim();
    }
  }
}

export async function readDshCredentialRefs(profilesDir) {
  const credPath = path.resolve(profilesDir, '..', '.credentials.yaml');
  const raw = await fs.readFile(credPath, 'utf8').catch(() => null);
  if (!raw) return {};
  const refs = {};
  let inRefs = false;
  let refsIndent = -1;
  let flowBuf = null;
  for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
    const cleaned = stripInlineComment(rawLine);
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    if (flowBuf !== null) {
      flowBuf += ` ${trimmed}`;
      if (trimmed.includes('}')) {
        parseFlowMapping(flowBuf, refs);
        flowBuf = null;
        break;
      }
      continue;
    }
    const indent = cleaned.length - cleaned.trimStart().length;
    if (!inRefs) {
      const match = trimmed.match(/^refs\s*:(.*)$/);
      if (match) {
        const rest = match[1].trim();
        if (!rest) {
          inRefs = true;
          refsIndent = indent;
        } else if (rest.startsWith('{')) {
          if (rest.includes('}')) {
            parseFlowMapping(rest, refs);
            break;
          }
          flowBuf = rest;
        }
      }
      continue;
    }
    if (indent <= refsIndent) break;
    const kv = splitKeyValue(trimmed);
    if (kv && kv.hasValue) {
      const val = parseYamlScalar(kv.rest);
      if (typeof val === 'string' && val.trim()) refs[kv.key] = val.trim();
    }
  }
  return refs;
}

export async function readDshDotEnv(profilesDir) {
  const envPath = path.resolve(profilesDir, '..', '.env');
  const raw = await fs.readFile(envPath, 'utf8').catch(() => null);
  if (!raw) return {};
  const out = {};
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const val = parseYamlScalar(stripInlineComment(match[2]));
    if (typeof val === 'string' && val.trim()) out[match[1]] = val.trim();
  }
  return out;
}

async function readWindowsRegistryEnv(keyName) {
  if (process.platform !== 'win32') return '';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) return '';
  if (winEnvCache.has(keyName)) return winEnvCache.get(keyName);
  const hives = [
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  ];
  for (const hive of hives) {
    try {
      const { stdout } = await execFileAsync('reg', ['query', hive, '/v', keyName], {
        timeout: 3000,
        windowsHide: true,
      });
      const match = String(stdout ?? '').match(/REG_(?:EXPAND_)?SZ\s+(.+)/i);
      if (match && match[1].trim()) {
        const val = match[1].trim();
        winEnvCache.set(keyName, val);
        return val;
      }
    } catch { /* Not in this hive. */ }
  }
  winEnvCache.set(keyName, '');
  return '';
}

export async function resolveDshApiKey({
  profilesDir = defaultDshProfilesDir(),
  apiKeyEnv,
  env = process.env,
  credRefs = null,
  dotEnv = null,
  allowRegistryLookup = env === process.env,
} = {}) {
  const keyName = String(apiKeyEnv ?? '').trim();
  if (!keyName) return { present: false, value: '', source: null };
  const fromEnv = String(env?.[keyName] ?? '').trim();
  if (fromEnv) return { present: true, value: fromEnv, source: 'env' };
  const refs = credRefs ?? (await readDshCredentialRefs(profilesDir));
  const fromCreds = String(refs?.[keyName] ?? '').trim();
  if (fromCreds) return { present: true, value: fromCreds, source: 'credentials.yaml' };
  const fileEnv = dotEnv ?? (await readDshDotEnv(profilesDir));
  const fromDotEnv = String(fileEnv?.[keyName] ?? '').trim();
  if (fromDotEnv) return { present: true, value: fromDotEnv, source: 'dotenv' };
  if (allowRegistryLookup) {
    const fromReg = await readWindowsRegistryEnv(keyName);
    if (fromReg) return { present: true, value: fromReg, source: 'windows-env' };
  }
  return { present: false, value: '', source: null };
}

export function normalizeSyncScopes(scopes) {
  return {
    models: scopes?.models !== false,
    defaultModel: scopes?.defaultModel !== false,
    otherPatches: scopes?.otherPatches !== false,
    plugins: scopes?.plugins !== false,
    extraFiles: scopes?.extraFiles !== false,
  };
}

// --- Lightweight YAML parser/serializer for cordis.patch.yml ---

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function parseYamlScalar(raw) {
  const val = raw.trim();
  if (val === '[]') return [];
  if (val === '{}') return {};
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val === 'null' || val === '~' || val === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(val) && !/^0\d+$/.test(val)) return Number(val);
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

function splitKeyValue(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const key = parseYamlScalar(text.slice(0, i));
      const rest = text.slice(i + 1).trim();
      return { key: String(key), rest, hasValue: rest.length > 0 };
    }
  }
  return null;
}

export function parseCordisPatchYaml(text) {
  const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const headerComments = [];
  const tokens = [];

  let seenContent = false;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!seenContent && (trimmed === '' || trimmed.startsWith('#'))) {
      if (trimmed.startsWith('#')) headerComments.push(rawLine);
      continue;
    }
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    seenContent = true;
    const cleaned = stripInlineComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    tokens.push({ indent, text: cleaned.trimStart() });
  }

  if (tokens.length === 0 || (tokens.length === 1 && tokens[0].text === '[]')) {
    return { headerComments, entries: [] };
  }

  let idx = 0;

  function parseNode(expectedIndent) {
    if (idx >= tokens.length) return null;
    const tok = tokens[idx];
    if (tok.indent < expectedIndent) return null;
    if (tok.text === '-' || tok.text.startsWith('- ')) {
      return parseSequence(tok.indent);
    }
    return parseMapping(tok.indent);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.indent !== seqIndent || (tok.text !== '-' && !tok.text.startsWith('- '))) break;
      const afterDash = tok.text === '-' ? '' : tok.text.slice(2).trim();
      idx += 1;
      if (!afterDash) {
        if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          arr.push(parseNode(tokens[idx].indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      const kv = splitKeyValue(afterDash);
      if (kv) {
        const obj = {};
        const itemIndent = seqIndent + 2;
        if (kv.hasValue) {
          obj[kv.key] = parseYamlScalar(kv.rest);
        } else if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          obj[kv.key] = parseNode(tokens[idx].indent);
        } else {
          obj[kv.key] = null;
        }
        while (idx < tokens.length && tokens[idx].indent >= itemIndent) {
          if (tokens[idx].text === '-' || tokens[idx].text.startsWith('- ')) break;
          const nextKv = splitKeyValue(tokens[idx].text);
          if (!nextKv) break;
          idx += 1;
          if (nextKv.hasValue) {
            obj[nextKv.key] = parseYamlScalar(nextKv.rest);
          } else if (idx < tokens.length && tokens[idx].indent > itemIndent) {
            obj[nextKv.key] = parseNode(tokens[idx].indent);
          } else {
            obj[nextKv.key] = null;
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(afterDash));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.indent !== mapIndent) break;
      if (tok.text === '-' || tok.text.startsWith('- ')) break;
      const kv = splitKeyValue(tok.text);
      if (!kv) {
        idx += 1;
        continue;
      }
      idx += 1;
      if (kv.hasValue) {
        obj[kv.key] = parseYamlScalar(kv.rest);
      } else if (idx < tokens.length && tokens[idx].indent > mapIndent) {
        obj[kv.key] = parseNode(tokens[idx].indent);
      } else {
        obj[kv.key] = null;
      }
    }
    return obj;
  }

  const parsed = parseNode(tokens[0].indent);
  return {
    headerComments,
    entries: Array.isArray(parsed) ? parsed : [],
  };
}

function formatYamlKey(key) {
  if (/^[A-Za-z0-9_.-]+$/.test(key) && !['true', 'false', 'null', 'yes', 'no'].includes(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function formatYamlScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const str = String(value);
  if (str.startsWith('!!js')) return str;
  if (str.startsWith('@') || str.includes(': ') || str.includes('#') || str === '' || /^\s|\s$/.test(str) || /^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function serializeYamlValue(value, indent, lines) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const keys = Object.keys(item);
        if (keys.length === 0) {
          lines.push(`${pad}- {}`);
          continue;
        }
        const [firstKey, ...restKeys] = keys;
        const firstVal = item[firstKey];
        if (Array.isArray(firstVal) && firstVal.length === 0) {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}: []`);
        } else if (firstVal !== null && typeof firstVal === 'object' && Object.keys(firstVal).length === 0) {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}: {}`);
        } else if (firstVal !== null && typeof firstVal === 'object') {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}:`);
          serializeYamlValue(firstVal, indent + 4, lines);
        } else {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}: ${formatYamlScalar(firstVal)}`);
        }
        for (const k of restKeys) {
          serializeMappingEntry(k, item[k], indent + 2, lines);
        }
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${pad}- []`);
        } else {
          lines.push(`${pad}-`);
          serializeYamlValue(item, indent + 2, lines);
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      serializeMappingEntry(k, v, indent, lines);
    }
    return;
  }

  lines.push(`${pad}${formatYamlScalar(value)}`);
}

function serializeMappingEntry(key, value, indent, lines) {
  const pad = ' '.repeat(indent);
  const k = formatYamlKey(key);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}${k}: []`);
    } else {
      lines.push(`${pad}${k}:`);
      serializeYamlValue(value, indent + 2, lines);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    if (Object.keys(value).length === 0) {
      lines.push(`${pad}${k}: {}`);
    } else {
      lines.push(`${pad}${k}:`);
      serializeYamlValue(value, indent + 2, lines);
    }
    return;
  }
  lines.push(`${pad}${k}: ${formatYamlScalar(value)}`);
}

export function serializeCordisPatchYaml({ headerComments = [], entries = [] }) {
  const lines = [...headerComments];
  if (entries.length === 0) {
    lines.push('[]');
  } else {
    serializeYamlValue(entries, 0, lines);
  }
  return `${lines.join('\n')}\n`;
}

// --- Atomic write & file helpers ---

async function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readTextSafe(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function listDshProfiles(profilesDir) {
  const entries = await fs.readdir(profilesDir, { withFileTypes: true }).catch(() => []);
  const names = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const dir = path.join(profilesDir, entry.name);
    const hasPatch = await fs.access(path.join(dir, 'cordis.patch.yml')).then(() => true, () => false);
    const hasPkg = await fs.access(path.join(dir, 'package.json')).then(() => true, () => false);
    if (hasPatch || hasPkg) names.push(entry.name);
  }
  names.sort((a, b) => (a === DEFAULT_SOURCE_PROFILE ? -1 : b === DEFAULT_SOURCE_PROFILE ? 1 : a.localeCompare(b)));
  return names;
}

// --- Sync planning & Diff (sourceProfile -> other profiles) ---

function isPatchInScope(id, scopes) {
  if (id === 'llm-pi-ai' || id === 'llm-deepseek') return scopes.models;
  if (id === 'agent-default-model') return scopes.defaultModel;
  return scopes.otherPatches;
}

function collectInsertItems(entries) {
  const map = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.insert)) continue;
    for (const item of entry.insert) {
      if (item && typeof item === 'object' && item.id) {
        map.set(item.id, cloneJson(item));
      }
    }
  }
  return map;
}

export function mergeCordisPatchEntries(sourceEntries, targetEntries, scopesInput = DEFAULT_SYNC_SCOPES) {
  const scopes = normalizeSyncScopes(scopesInput);
  const targetIds = new Set(targetEntries.map((e) => e?.id).filter(Boolean));
  const sourceById = new Map();
  for (const entry of sourceEntries) {
    if (entry && typeof entry === 'object' && entry.id && isPatchInScope(entry.id, scopes)) {
      sourceById.set(entry.id, cloneJson(entry));
    }
  }
  const sourceInsertsById = scopes.otherPatches ? collectInsertItems(sourceEntries) : new Map();
  const defaultEntry = scopes.defaultModel ? sourceById.get('agent-default-model') : null;
  const defaultProvider = defaultEntry?.config?.provider;
  const defaultModel = defaultEntry?.config?.model;

  const result = [];
  const seenIds = new Set();
  const seenInsertIds = new Set();

  for (const entry of targetEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entry.id;
    if (id && sourceById.has(id)) {
      result.push(cloneJson(sourceById.get(id)));
      seenIds.add(id);
    } else if (!id && Array.isArray(entry.insert) && scopes.otherPatches) {
      const mergedInsert = entry.insert.map((item) => {
        if (item && typeof item === 'object' && item.id && sourceInsertsById.has(item.id)) {
          seenInsertIds.add(item.id);
          return cloneJson(sourceInsertsById.get(item.id));
        }
        if (item && typeof item === 'object' && item.id) seenInsertIds.add(item.id);
        return cloneJson(item);
      });
      result.push({ ...cloneJson(entry), insert: mergedInsert });
    } else {
      const cloned = cloneJson(entry);
      if (id === 'acp' && cloned.config && defaultProvider && defaultModel) {
        if ('provider' in cloned.config) cloned.config.provider = defaultProvider;
        if ('model' in cloned.config) cloned.config.model = defaultModel;
      }
      result.push(cloned);
      if (id) seenIds.add(id);
    }
  }

  for (const entry of sourceEntries) {
    if (entry && typeof entry === 'object' && entry.id && sourceById.has(entry.id) && !seenIds.has(entry.id)) {
      if (entry.id === 'acp' && !targetIds.has('acp')) continue;
      result.push(cloneJson(entry));
      seenIds.add(entry.id);
    } else if (entry && typeof entry === 'object' && !entry.id && Array.isArray(entry.insert) && scopes.otherPatches) {
      const missing = entry.insert
        .filter((item) => item && typeof item === 'object' && item.id && !seenInsertIds.has(item.id))
        .map((item) => {
          seenInsertIds.add(item.id);
          return cloneJson(item);
        });
      if (missing.length > 0) {
        result.push({ ...cloneJson(entry), insert: missing });
      }
    }
  }

  return result;
}

function indexModels(entries) {
  const map = new Map();
  const piAi = entries.find((e) => e?.id === 'llm-pi-ai');
  const providers = piAi?.config?.providers ?? {};
  for (const [pid, cfg] of Object.entries(providers)) {
    const models = Array.isArray(cfg?.models) ? cfg.models : [];
    for (const m of models) {
      if (m?.id) map.set(`${pid}/${m.id}`, m);
    }
  }
  return map;
}

function computePatchDiff(targetEntries, mergedEntries) {
  const oldModels = indexModels(targetEntries);
  const newModels = indexModels(mergedEntries);
  const addedModels = [];
  const removedModels = [];
  const updatedModels = [];

  for (const [key, m] of newModels.entries()) {
    if (!oldModels.has(key)) addedModels.push(key);
    else if (!deepEqual(oldModels.get(key), m)) updatedModels.push(key);
  }
  for (const key of oldModels.keys()) {
    if (!newModels.has(key)) removedModels.push(key);
  }

  const oldDef = targetEntries.find((e) => e?.id === 'agent-default-model')?.config;
  const newDef = mergedEntries.find((e) => e?.id === 'agent-default-model')?.config;
  const oldDefStr = oldDef?.provider && oldDef?.model ? `${oldDef.provider}/${oldDef.model}` : null;
  const newDefStr = newDef?.provider && newDef?.model ? `${newDef.provider}/${newDef.model}` : null;
  const defaultModelChange = oldDefStr !== newDefStr || oldDef?.reasoningEffort !== newDef?.reasoningEffort
    ? { from: oldDefStr || '未设置', to: newDefStr || '未设置' }
    : null;

  const oldById = new Map(targetEntries.filter((e) => e?.id).map((e) => [e.id, e]));
  const changedPatchIds = [];
  for (const entry of mergedEntries) {
    if (!entry?.id || entry.id === 'llm-pi-ai' || entry.id === 'agent-default-model') continue;
    if (!deepEqual(oldById.get(entry.id), entry)) changedPatchIds.push(entry.id);
  }
  const oldInserts = collectInsertItems(targetEntries);
  const newInserts = collectInsertItems(mergedEntries);
  for (const [id, item] of newInserts.entries()) {
    if (!deepEqual(oldInserts.get(id), item)) changedPatchIds.push(id);
  }

  return {
    addedModels,
    removedModels,
    updatedModels,
    defaultModelChange,
    changedPatchIds,
  };
}

export function mergeProfilePackageJson(sourcePkg, targetPkg) {
  const next = cloneJson(targetPkg ?? { name: 'dsh-profile', private: true });
  const srcDeps = sourcePkg?.dependencies ?? {};
  const dstDeps = { ...(next.dependencies ?? {}) };
  for (const [pkg, ver] of Object.entries(srcDeps)) {
    if (HOST_BUNDLES.has(pkg) && !(pkg in dstDeps)) continue;
    dstDeps[pkg] = ver;
  }
  next.dependencies = dstDeps;

  const srcBundles = Array.isArray(sourcePkg?.dsh?.profile?.bundles) ? sourcePkg.dsh.profile.bundles : [];
  const dstBundles = Array.isArray(next?.dsh?.profile?.bundles) ? [...next.dsh.profile.bundles] : [];
  const extBundles = srcBundles.filter((b) => !HOST_BUNDLES.has(b));
  for (const bundle of extBundles) {
    if (!dstBundles.includes(bundle)) dstBundles.push(bundle);
  }
  next.dsh = {
    ...(next.dsh ?? {}),
    profile: {
      ...(next.dsh?.profile ?? {}),
      bundles: dstBundles,
    },
  };
  return next;
}

function computePkgDiff(targetPkg, mergedPkg) {
  if (!targetPkg || !mergedPkg) return { addedPlugins: [], updatedDeps: [] };
  const oldBundles = new Set(Array.isArray(targetPkg?.dsh?.profile?.bundles) ? targetPkg.dsh.profile.bundles : []);
  const newBundles = Array.isArray(mergedPkg?.dsh?.profile?.bundles) ? mergedPkg.dsh.profile.bundles : [];
  const addedPlugins = newBundles.filter((b) => !oldBundles.has(b));

  const oldDeps = targetPkg?.dependencies ?? {};
  const newDeps = mergedPkg?.dependencies ?? {};
  const updatedDeps = Object.keys(newDeps).filter((k) => oldDeps[k] !== newDeps[k]);
  return { addedPlugins, updatedDeps };
}

async function listExtraFiles(dir, prefix = '') {
  const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const item of items) {
    if (!prefix && SYNC_SKIP_FILES.has(item.name)) continue;
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      files.push(...(await listExtraFiles(full, rel)));
    } else if (item.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

export async function planDshSync({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  scopes: scopesInput = DEFAULT_SYNC_SCOPES,
} = {}) {
  const scopes = normalizeSyncScopes(scopesInput);
  const allProfiles = await listDshProfiles(profilesDir);
  const activeSource = allProfiles.includes(sourceProfile)
    ? sourceProfile
    : allProfiles.includes(DEFAULT_SOURCE_PROFILE)
      ? DEFAULT_SOURCE_PROFILE
      : allProfiles[0];
  if (!activeSource) {
    throw new Error(`未找到任何可用配置目录：${profilesDir}`);
  }

  const sourceDir = path.join(profilesDir, activeSource);
  const sourcePatchRaw = await readTextSafe(path.join(sourceDir, 'cordis.patch.yml'));
  const sourceParsed = parseCordisPatchYaml(sourcePatchRaw ?? '[]');
  const sourcePkg = await readJsonSafe(path.join(sourceDir, 'package.json'));
  const extraFiles = scopes.extraFiles ? await listExtraFiles(sourceDir) : [];

  const targets = [];
  for (const name of allProfiles) {
    if (name === activeSource) continue;
    const dir = path.join(profilesDir, name);
    const targetPatchRaw = await readTextSafe(path.join(dir, 'cordis.patch.yml'));
    const targetParsed = parseCordisPatchYaml(targetPatchRaw ?? '[]');
    const mergedEntries = mergeCordisPatchEntries(sourceParsed.entries, targetParsed.entries, scopes);
    const patchChanged = !deepEqual(targetParsed.entries, mergedEntries);
    const patchDiff = computePatchDiff(targetParsed.entries, mergedEntries);

    const targetPkg = await readJsonSafe(path.join(dir, 'package.json'));
    const mergedPkg = scopes.plugins && targetPkg ? mergeProfilePackageJson(sourcePkg, targetPkg) : targetPkg;
    const pkgChanged = Boolean(scopes.plugins && targetPkg && !deepEqual(targetPkg, mergedPkg));
    const pkgDiff = computePkgDiff(targetPkg, mergedPkg);

    const changedExtraFiles = [];
    for (const rel of extraFiles) {
      const srcBuf = await fs.readFile(path.join(sourceDir, rel));
      const dstBuf = await fs.readFile(path.join(dir, rel)).catch(() => null);
      if (!dstBuf || !srcBuf.equals(dstBuf)) changedExtraFiles.push(rel);
    }

    targets.push({
      name,
      dir,
      patchChanged,
      pkgChanged,
      extraChangedCount: changedExtraFiles.length,
      changedExtraFiles,
      diff: {
        ...patchDiff,
        ...pkgDiff,
        changedExtraFiles,
      },
      inSync: !patchChanged && !pkgChanged && changedExtraFiles.length === 0,
      headerComments: targetParsed.headerComments.length ? targetParsed.headerComments : sourceParsed.headerComments,
      mergedEntries,
      mergedPkg,
    });
  }

  return {
    profilesDir,
    profiles: allProfiles,
    sourceProfile: activeSource,
    scopes,
    targets,
  };
}

export async function executeDshSync({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  scopes = DEFAULT_SYNC_SCOPES,
  installDeps = true,
  runCmd = execFileAsync,
} = {}) {
  const plan = await planDshSync({ profilesDir, sourceProfile, scopes });
  const results = [];

  for (const target of plan.targets) {
    if (target.patchChanged) {
      const yaml = serializeCordisPatchYaml({
        headerComments: target.headerComments,
        entries: target.mergedEntries,
      });
      await writeFileAtomic(path.join(target.dir, 'cordis.patch.yml'), yaml);
    }

    if (target.pkgChanged && target.mergedPkg) {
      await writeFileAtomic(
        path.join(target.dir, 'package.json'),
        `${JSON.stringify(target.mergedPkg, null, 2)}\n`,
      );
    }

    for (const rel of target.changedExtraFiles) {
      const dstPath = path.join(target.dir, rel);
      await fs.mkdir(path.dirname(dstPath), { recursive: true });
      await fs.copyFile(path.join(profilesDir, plan.sourceProfile, rel), dstPath);
    }

    let installStatus = 'skipped';
    let installError = null;
    if (target.pkgChanged && installDeps) {
      try {
        const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
        await runCmd(cmd, ['install', '--ignore-scripts'], { cwd: target.dir, timeout: 60_000, windowsHide: true });
        installStatus = 'ok';
      } catch (err) {
        installStatus = 'failed';
        installError = err?.message || String(err);
      }
    }

    results.push({
      name: target.name,
      patchUpdated: target.patchChanged,
      pkgUpdated: target.pkgChanged,
      extraUpdated: target.changedExtraFiles.length,
      installStatus,
      installError,
    });
  }

  return {
    sourceProfile: plan.sourceProfile,
    scopes: plan.scopes,
    results,
  };
}

// --- Snapshots (Backup & Rollback) ---

export async function captureDshSnapshot({
  profilesDir = defaultDshProfilesDir(),
  reason = '配置变更前备份',
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  profileNames = null,
  now = Date.now,
} = {}) {
  const names = profileNames ?? (await listDshProfiles(profilesDir));
  const files = {};
  for (const name of names) {
    const dir = path.join(profilesDir, name);
    const patch = await readTextSafe(path.join(dir, 'cordis.patch.yml'));
    const pkg = await readTextSafe(path.join(dir, 'package.json'));
    if (patch !== null || pkg !== null) {
      files[name] = { patch, pkg };
    }
  }
  const at = now();
  return {
    id: `snap-${at}-${Math.random().toString(16).slice(2, 7)}`,
    createdAt: at,
    reason,
    sourceProfile,
    profiles: Object.keys(files),
    files,
  };
}

export async function restoreDshSnapshot({
  profilesDir = defaultDshProfilesDir(),
  snapshot,
} = {}) {
  if (!snapshot?.files || typeof snapshot.files !== 'object') {
    throw new Error('快照数据无效，无法恢复。');
  }
  const restored = [];
  for (const [name, content] of Object.entries(snapshot.files)) {
    const dir = path.join(profilesDir, name);
    await fs.mkdir(dir, { recursive: true });
    if (typeof content?.patch === 'string') {
      await writeFileAtomic(path.join(dir, 'cordis.patch.yml'), content.patch);
    }
    if (typeof content?.pkg === 'string') {
      await writeFileAtomic(path.join(dir, 'package.json'), content.pkg);
    }
    restored.push(name);
  }
  return { restored };
}

// --- Quick Settings (agent-team, permission, reasoningEffort) ---

function extractQuickSettings(entries, activeDefaultModelObj) {
  const teamEntry = entries.find((e) => e?.id === 'agent-team');
  const permEntry = entries.find((e) => e?.id === 'permission');
  const defEntry = entries.find((e) => e?.id === 'agent-default-model');
  const availableEfforts = activeDefaultModelObj?.reasoningEfforts && typeof activeDefaultModelObj.reasoningEfforts === 'object'
    ? Object.keys(activeDefaultModelObj.reasoningEfforts)
    : [];

  return {
    agentTeamEnabled: teamEntry?.config?.defaultEnabled === true,
    agentTeamMaxTasks: Number.isFinite(Number(teamEntry?.config?.maxTasks))
      ? Math.max(1, Math.round(Number(teamEntry.config.maxTasks)))
      : 256,
    permissionPreset: typeof permEntry?.config?.defaultPreset === 'string' ? permEntry.config.defaultPreset : '',
    reasoningEffort: typeof defEntry?.config?.reasoningEffort === 'string' ? defEntry.config.reasoningEffort : '',
    availableEfforts,
  };
}

export async function updateDshQuickSettings({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  agentTeamEnabled = undefined,
  agentTeamMaxTasks = undefined,
  permissionPreset = undefined,
  reasoningEffort = undefined,
} = {}) {
  const patchPath = path.join(profilesDir, sourceProfile, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);
  const parsed = parseCordisPatchYaml(patchRaw);

  if (typeof agentTeamEnabled === 'boolean' || agentTeamMaxTasks !== undefined) {
    let teamEntry = parsed.entries.find((e) => e?.id === 'agent-team');
    if (!teamEntry) {
      teamEntry = {
        id: 'agent-team',
        name: '@deepseek-ai/dsh-agent-team',
        config: {},
      };
      parsed.entries.push(teamEntry);
    }
    teamEntry.config = { ...(teamEntry.config ?? {}) };
    if (typeof agentTeamEnabled === 'boolean') {
      teamEntry.config.defaultEnabled = agentTeamEnabled;
    }
    if (agentTeamMaxTasks !== undefined) {
      const n = Math.max(1, Math.min(4096, Math.round(Number(agentTeamMaxTasks) || 256)));
      teamEntry.config.maxTasks = n;
    } else if (teamEntry.config.maxTasks === undefined && teamEntry.config.defaultEnabled) {
      teamEntry.config.maxTasks = 256;
    }
  }

  if (typeof permissionPreset === 'string' && permissionPreset in PERMISSION_PRESETS) {
    let permEntry = parsed.entries.find((e) => e?.id === 'permission');
    if (!permEntry) {
      permEntry = {
        id: 'permission',
        name: '@deepseek-ai/dsh-permission-presets',
        config: {
          presets: cloneJson(PERMISSION_PRESETS),
          defaultPreset: permissionPreset,
        },
      };
      parsed.entries.push(permEntry);
    } else {
      permEntry.config = {
        ...(permEntry.config ?? {}),
        presets: permEntry.config?.presets ?? cloneJson(PERMISSION_PRESETS),
        defaultPreset: permissionPreset,
      };
    }
  }

  if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
    const defEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
    if (defEntry?.config) {
      defEntry.config = { ...defEntry.config, reasoningEffort: reasoningEffort.trim() };
    }
  }

  await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
  return { ok: true };
}

// --- Read, Model CRUD & Probe ---

export async function readDshProfileSnapshot({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  disabledModels = {},
  env = process.env,
} = {}) {
  const syncPlan = await planDshSync({ profilesDir, sourceProfile });
  const activeSource = syncPlan.sourceProfile;
  const sourceDir = path.join(profilesDir, activeSource);
  const patchPath = path.join(sourceDir, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) {
    throw new Error(`未找到 ${patchPath}`);
  }
  const parsed = parseCordisPatchYaml(patchRaw);
  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const defaultEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
  const defaultProvider = defaultEntry?.config?.provider ?? null;
  const defaultModel = defaultEntry?.config?.model ?? null;
  const defaultEffort = defaultEntry?.config?.reasoningEffort ?? null;

  const rawProviders = piAiEntry?.config?.providers ?? {};
  const credRefs = await readDshCredentialRefs(profilesDir);
  const dotEnv = await readDshDotEnv(profilesDir);
  const providers = [];
  let enabledCount = 0;
  let totalCount = 0;
  let activeDefaultModelObj = null;

  for (const [providerId, cfg] of Object.entries(rawProviders)) {
    const activeModels = Array.isArray(cfg?.models) ? cfg.models : [];
    const activeIds = new Set(activeModels.map((m) => m?.id).filter(Boolean));
    const disabledMap = disabledModels?.[providerId] ?? {};

    const mergedModels = [];
    for (const m of activeModels) {
      if (!m?.id) continue;
      enabledCount += 1;
      totalCount += 1;
      const isDefault = providerId === defaultProvider && m.id === defaultModel;
      if (isDefault) activeDefaultModelObj = m;
      mergedModels.push({
        ...cloneJson(m),
        enabled: true,
        isDefault,
      });
    }
    for (const [disabledId, entry] of Object.entries(disabledMap)) {
      if (activeIds.has(disabledId)) continue;
      const modelObj = entry?.model ?? entry;
      if (!modelObj?.id) continue;
      totalCount += 1;
      mergedModels.push({
        ...cloneJson(modelObj),
        enabled: false,
        isDefault: false,
      });
    }

    const apiKeyEnv = cfg?.apiKeyEnv ?? '';
    const resolvedKey = apiKeyEnv
      ? await resolveDshApiKey({ profilesDir, apiKeyEnv, env, credRefs, dotEnv })
      : { present: false, source: null };
    providers.push({
      id: providerId,
      api: cfg?.api ?? '',
      baseURL: cfg?.baseURL ?? '',
      apiKeyEnv,
      apiKeyPresent: resolvedKey.present,
      apiKeySource: resolvedKey.source,
      models: mergedModels,
    });
  }

  const pkg = await readJsonSafe(path.join(sourceDir, 'package.json'));
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
  const extensions = bundles.filter((b) => !HOST_BUNDLES.has(b));
  const quickSettings = extractQuickSettings(parsed.entries, activeDefaultModelObj);

  return {
    profilesDir,
    profiles: syncPlan.profiles,
    sourceProfile: activeSource,
    defaultModel: defaultProvider && defaultModel
      ? { provider: defaultProvider, model: defaultModel, reasoningEffort: defaultEffort }
      : null,
    quickSettings,
    providers,
    enabledCount,
    totalCount,
    extensions,
    targets: syncPlan.targets.map((t) => ({
      name: t.name,
      inSync: t.inSync,
      patchChanged: t.patchChanged,
      pkgChanged: t.pkgChanged,
      extraChangedCount: t.extraChangedCount,
      diff: t.diff,
    })),
    allInSync: syncPlan.targets.every((t) => t.inSync),
  };
}

function sanitizeModelPayload(input, fallback = {}) {
  const id = String(input?.id ?? '').trim();
  if (!id) throw new Error('API Model ID 不能为空。');
  const name = String(input?.name ?? '').trim() || id;
  const next = { ...cloneJson(fallback), id, name };

  if (input?.contextWindow !== undefined && input.contextWindow !== '' && input.contextWindow !== null) {
    const cw = Math.round(Number(input.contextWindow));
    if (Number.isFinite(cw) && cw > 0) next.contextWindow = cw;
    else delete next.contextWindow;
  } else if (input?.contextWindow === '' || input?.contextWindow === null) {
    delete next.contextWindow;
  }

  if (Array.isArray(input?.input) && input.input.length > 0) {
    next.input = Array.from(new Set(input.input.map((x) => String(x).trim()).filter(Boolean)));
  } else if (!Array.isArray(next.input) || next.input.length === 0) {
    next.input = ['text', 'image'];
  }

  if (input?.reasoningEfforts !== undefined) {
    const rawEfforts = Array.isArray(input.reasoningEfforts)
      ? input.reasoningEfforts
      : typeof input.reasoningEfforts === 'string'
        ? input.reasoningEfforts.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
        : input.reasoningEfforts && typeof input.reasoningEfforts === 'object'
          ? Object.keys(input.reasoningEfforts)
          : [];
    if (rawEfforts.length > 0) {
      const map = {};
      for (const lvl of rawEfforts) map[lvl] = lvl;
      next.reasoningEfforts = map;
    } else {
      delete next.reasoningEfforts;
    }
  }

  return next;
}

export async function upsertDshModel({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  disabledModels = {},
  providerId,
  originalId = null,
  model,
} = {}) {
  const patchPath = path.join(profilesDir, sourceProfile, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);

  const parsed = parseCordisPatchYaml(patchRaw);
  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const providerCfg = piAiEntry?.config?.providers?.[providerId];
  if (!providerCfg) throw new Error(`未找到 Provider：${providerId}`);
  if (!Array.isArray(providerCfg.models)) providerCfg.models = [];

  const nextDisabled = cloneJson(disabledModels ?? {});
  const targetId = String(model?.id ?? '').trim();
  if (!targetId) throw new Error('API Model ID 不能为空。');

  const isEditing = Boolean(originalId);
  const activeIdx = isEditing ? providerCfg.models.findIndex((m) => m?.id === originalId) : -1;
  const disabledEntry = isEditing ? nextDisabled?.[providerId]?.[originalId] : null;

  const conflictActive = providerCfg.models.some((m, i) => m?.id === targetId && i !== activeIdx);
  const conflictDisabled = Boolean(nextDisabled?.[providerId]?.[targetId] && targetId !== originalId);
  if (conflictActive || conflictDisabled) {
    throw new Error(`Provider ${providerId} 下已存在模型 ID：${targetId}`);
  }

  if (isEditing && activeIdx !== -1) {
    const updated = sanitizeModelPayload(model, providerCfg.models[activeIdx]);
    providerCfg.models[activeIdx] = updated;
    const defEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
    if (defEntry?.config?.provider === providerId && defEntry?.config?.model === originalId) {
      defEntry.config.model = updated.id;
    }
    await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
    return { disabledModels: nextDisabled, model: updated };
  }

  if (isEditing && disabledEntry) {
    const base = disabledEntry?.model ?? disabledEntry;
    const updated = sanitizeModelPayload(model, base);
    delete nextDisabled[providerId][originalId];
    nextDisabled[providerId][updated.id] = {
      order: typeof disabledEntry?.order === 'number' ? disabledEntry.order : providerCfg.models.length,
      model: updated,
    };
    return { disabledModels: nextDisabled, model: updated };
  }

  const created = sanitizeModelPayload(model);
  providerCfg.models.push(created);
  await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
  return { disabledModels: nextDisabled, model: created };
}

export async function deleteDshModel({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  disabledModels = {},
  providerId,
  modelId,
} = {}) {
  const patchPath = path.join(profilesDir, sourceProfile, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);

  const parsed = parseCordisPatchYaml(patchRaw);
  const defEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
  if (defEntry?.config?.provider === providerId && defEntry?.config?.model === modelId) {
    throw new Error(`模型 ${modelId} 当前为默认模型，请先切换默认模型后再删除。`);
  }

  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const providerCfg = piAiEntry?.config?.providers?.[providerId];
  const nextDisabled = cloneJson(disabledModels ?? {});
  let touchedYaml = false;

  if (Array.isArray(providerCfg?.models)) {
    const idx = providerCfg.models.findIndex((m) => m?.id === modelId);
    if (idx !== -1) {
      providerCfg.models.splice(idx, 1);
      touchedYaml = true;
    }
  }
  if (nextDisabled?.[providerId]?.[modelId]) {
    delete nextDisabled[providerId][modelId];
    if (Object.keys(nextDisabled[providerId]).length === 0) delete nextDisabled[providerId];
  }

  if (touchedYaml) {
    await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
  }
  return { disabledModels: nextDisabled };
}

export async function probeDshModel({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  providerId,
  modelId,
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = 12_000,
} = {}) {
  const patchPath = path.join(profilesDir, sourceProfile, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);

  const parsed = parseCordisPatchYaml(patchRaw);
  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const providerCfg = piAiEntry?.config?.providers?.[providerId];
  if (!providerCfg) throw new Error(`未找到 Provider：${providerId}`);

  const apiKeyEnv = String(providerCfg.apiKeyEnv ?? '').trim();
  const resolvedKey = apiKeyEnv
    ? await resolveDshApiKey({ profilesDir, apiKeyEnv, env })
    : { present: false, value: '', source: null };
  const apiKey = resolvedKey.value;
  if (apiKeyEnv && !apiKey) {
    return {
      ok: false,
      keyPresent: false,
      apiKeyEnv,
      status: 0,
      latencyMs: 0,
      detail: `环境变量及 ~/.dsh/.credentials.yaml 中均未找到 ${apiKeyEnv}`,
    };
  }

  const baseURL = String(providerCfg.baseURL ?? '').replace(/\/+$/, '');
  const api = String(providerCfg.api ?? 'openai-completions');
  if (!baseURL) {
    return { ok: false, keyPresent: Boolean(apiKey), apiKeyEnv, status: 0, latencyMs: 0, detail: '未配置 baseURL' };
  }

  let url;
  const headers = { 'content-type': 'application/json' };
  let body;

  if (api === 'openai-responses') {
    url = `${baseURL}/responses`;
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    body = { model: modelId, input: 'ping', max_output_tokens: 16 };
  } else if (api === 'anthropic-messages') {
    url = `${baseURL}/messages`;
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  } else if (api === 'google-generative-ai') {
    url = `${baseURL}/models/${encodeURIComponent(modelId)}:generateContent`;
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    body = { contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } };
  } else {
    url = `${baseURL}/chat/completions`;
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    body = { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  }

  const startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (res.ok) {
      return { ok: true, keyPresent: true, apiKeyEnv, status: res.status, latencyMs, detail: `连通正常 (${latencyMs}ms)` };
    }
    const rawText = await res.text().catch(() => '');
    let errDetail = `HTTP ${res.status}`;
    try {
      const json = JSON.parse(rawText);
      const msg = json?.error?.message || json?.message || json?.detail;
      if (msg) errDetail = `HTTP ${res.status}: ${String(msg).slice(0, 120)}`;
    } catch {
      if (rawText) errDetail = `HTTP ${res.status}: ${rawText.slice(0, 120)}`;
    }
    return { ok: false, keyPresent: true, apiKeyEnv, status: res.status, latencyMs, detail: errDetail };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const detail = err?.name === 'AbortError' ? `请求超时 (>${timeoutMs}ms)` : (err?.message || String(err));
    return { ok: false, keyPresent: true, apiKeyEnv, status: 0, latencyMs, detail };
  } finally {
    clearTimeout(timer);
  }
}

export async function toggleDshModel({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  disabledModels = {},
  providerId,
  modelId,
  enabled,
} = {}) {
  const sourceDir = path.join(profilesDir, sourceProfile);
  const patchPath = path.join(sourceDir, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);

  const parsed = parseCordisPatchYaml(patchRaw);
  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const providerCfg = piAiEntry?.config?.providers?.[providerId];
  if (!providerCfg) throw new Error(`未找到 Provider：${providerId}`);
  if (!Array.isArray(providerCfg.models)) providerCfg.models = [];

  const defaultEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
  const nextDisabled = cloneJson(disabledModels ?? {});

  if (!enabled) {
    if (defaultEntry?.config?.provider === providerId && defaultEntry?.config?.model === modelId) {
      throw new Error(`模型 ${modelId} 当前为默认模型，请先切换默认模型后再关闭。`);
    }
    const idx = providerCfg.models.findIndex((m) => m?.id === modelId);
    if (idx !== -1) {
      const removed = providerCfg.models.splice(idx, 1)[0];
      nextDisabled[providerId] = {
        ...(nextDisabled[providerId] ?? {}),
        [modelId]: { order: idx, model: cloneJson(removed) },
      };
    }
  } else {
    const saved = nextDisabled?.[providerId]?.[modelId];
    const modelObj = saved?.model ?? saved;
    if (modelObj && !providerCfg.models.some((m) => m?.id === modelId)) {
      const order = typeof saved?.order === 'number' ? saved.order : providerCfg.models.length;
      const insertAt = Math.max(0, Math.min(order, providerCfg.models.length));
      providerCfg.models.splice(insertAt, 0, cloneJson(modelObj));
    }
    if (nextDisabled[providerId]) {
      delete nextDisabled[providerId][modelId];
      if (Object.keys(nextDisabled[providerId]).length === 0) delete nextDisabled[providerId];
    }
  }

  await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
  return { disabledModels: nextDisabled };
}

export async function setDshDefaultModel({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  providerId,
  modelId,
  reasoningEffort = undefined,
} = {}) {
  const sourceDir = path.join(profilesDir, sourceProfile);
  const patchPath = path.join(sourceDir, 'cordis.patch.yml');
  const patchRaw = await readTextSafe(patchPath);
  if (patchRaw === null) throw new Error(`未找到 ${patchPath}`);

  const parsed = parseCordisPatchYaml(patchRaw);
  const piAiEntry = parsed.entries.find((e) => e?.id === 'llm-pi-ai');
  const providerCfg = piAiEntry?.config?.providers?.[providerId];
  const modelObj = providerCfg?.models?.find((m) => m?.id === modelId);
  if (!modelObj) throw new Error(`模型 ${providerId}/${modelId} 未启用或不存在。`);

  let defaultEntry = parsed.entries.find((e) => e?.id === 'agent-default-model');
  if (!defaultEntry) {
    defaultEntry = {
      id: 'agent-default-model',
      name: '@deepseek-ai/dsh-agent-default-model',
      config: {},
    };
    parsed.entries.push(defaultEntry);
  }

  const efforts = modelObj.reasoningEfforts && typeof modelObj.reasoningEfforts === 'object'
    ? Object.keys(modelObj.reasoningEfforts)
    : [];
  const nextEffort = reasoningEffort && efforts.includes(reasoningEffort)
    ? reasoningEffort
    : efforts[0] ?? defaultEntry.config?.reasoningEffort;

  defaultEntry.config = {
    ...(defaultEntry.config ?? {}),
    provider: providerId,
    model: modelId,
    ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
  };

  await writeFileAtomic(patchPath, serializeCordisPatchYaml(parsed));
  return { provider: providerId, model: modelId, reasoningEffort: nextEffort ?? null };
}
