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

export function defaultDshProfilesDir(env = process.env, homeDir = os.homedir()) {
  if (env?.DSH_PROFILES_DIR) return path.resolve(env.DSH_PROFILES_DIR);
  return path.join(homeDir, '.dsh', 'profiles');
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
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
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

// --- Sync planning (sourceProfile -> other profiles) ---

export function mergeCordisPatchEntries(sourceEntries, targetEntries) {
  const targetIds = new Set(targetEntries.map((e) => e?.id).filter(Boolean));
  const sourceById = new Map();
  for (const entry of sourceEntries) {
    if (entry && typeof entry === 'object' && entry.id) {
      sourceById.set(entry.id, cloneJson(entry));
    }
  }
  const defaultEntry = sourceById.get('agent-default-model');
  const defaultProvider = defaultEntry?.config?.provider;
  const defaultModel = defaultEntry?.config?.model;

  const result = [];
  const seenIds = new Set();

  for (const entry of targetEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entry.id;
    if (id && sourceById.has(id)) {
      result.push(cloneJson(sourceById.get(id)));
      seenIds.add(id);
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
    if (entry && typeof entry === 'object' && entry.id && !seenIds.has(entry.id)) {
      // Do not propagate acp-only entry to non-acp profiles that didn't have it.
      if (entry.id === 'acp' && !targetIds.has('acp')) continue;
      result.push(cloneJson(entry));
      seenIds.add(entry.id);
    }
  }

  return result;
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
} = {}) {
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
  const extraFiles = await listExtraFiles(sourceDir);

  const targets = [];
  for (const name of allProfiles) {
    if (name === activeSource) continue;
    const dir = path.join(profilesDir, name);
    const targetPatchRaw = await readTextSafe(path.join(dir, 'cordis.patch.yml'));
    const targetParsed = parseCordisPatchYaml(targetPatchRaw ?? '[]');
    const mergedEntries = mergeCordisPatchEntries(sourceParsed.entries, targetParsed.entries);
    const patchChanged = !deepEqual(targetParsed.entries, mergedEntries);

    const targetPkg = await readJsonSafe(path.join(dir, 'package.json'));
    const mergedPkg = targetPkg ? mergeProfilePackageJson(sourcePkg, targetPkg) : null;
    const pkgChanged = Boolean(targetPkg && !deepEqual(targetPkg, mergedPkg));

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
    targets,
  };
}

export async function executeDshSync({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  installDeps = true,
  runCmd = execFileAsync,
} = {}) {
  const plan = await planDshSync({ profilesDir, sourceProfile });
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
    results,
  };
}

// --- Read & Model Switch / Default Model ---

export async function readDshProfileSnapshot({
  profilesDir = defaultDshProfilesDir(),
  sourceProfile = DEFAULT_SOURCE_PROFILE,
  disabledModels = {},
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
  const providers = [];
  let enabledCount = 0;
  let totalCount = 0;

  for (const [providerId, cfg] of Object.entries(rawProviders)) {
    const activeModels = Array.isArray(cfg?.models) ? cfg.models : [];
    const activeIds = new Set(activeModels.map((m) => m?.id).filter(Boolean));
    const disabledMap = disabledModels?.[providerId] ?? {};

    const mergedModels = [];
    for (const m of activeModels) {
      if (!m?.id) continue;
      enabledCount += 1;
      totalCount += 1;
      mergedModels.push({
        ...cloneJson(m),
        enabled: true,
        isDefault: providerId === defaultProvider && m.id === defaultModel,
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

    providers.push({
      id: providerId,
      api: cfg?.api ?? '',
      baseURL: cfg?.baseURL ?? '',
      apiKeyEnv: cfg?.apiKeyEnv ?? '',
      models: mergedModels,
    });
  }

  const pkg = await readJsonSafe(path.join(sourceDir, 'package.json'));
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
  const extensions = bundles.filter((b) => !HOST_BUNDLES.has(b));

  return {
    profilesDir,
    profiles: syncPlan.profiles,
    sourceProfile: activeSource,
    defaultModel: defaultProvider && defaultModel
      ? { provider: defaultProvider, model: defaultModel, reasoningEffort: defaultEffort }
      : null,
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
    })),
    allInSync: syncPlan.targets.every((t) => t.inSync),
  };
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
