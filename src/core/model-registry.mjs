import { runOrca } from '../clients/orca-cli.mjs';
import { cleanRedactedText } from './redact.mjs';
import { cleanText } from './switch-history.mjs';

export const MODEL_REGISTRY_STORAGE_KEY = 'policy.modelRegistryOverrides';

const DISCOVER_CACHE_TTL_MS = 60_000;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
const MAX_MODELS = 32;
const MAX_PATTERNS_PER_MODEL = 16;
const MAX_AGENTS_PER_MODEL = 16;
const MAX_PATTERN_LEN = 80;
const REGEX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/;
const NESTED_QUANTIFIER_RE = /(\([^)]*[+*][^)]*\)[+*]|\{[0-9]+,[0-9]*\}[+*]|[+*]\{[0-9]+)/;

const ALLOWED_OVERRIDE_KEYS = new Set(['platforms', 'models', 'hiddenModelIds']);
const ALLOWED_PLATFORM_OVERRIDE_KEYS = new Set(['displayName', 'subtitle', 'baseModelId', 'unitLabel']);
const ALLOWED_MODEL_KEYS = new Set([
  'id',
  'pool',
  'label',
  'displayName',
  'recLabel',
  'agentIds',
  'matchPatterns',
  'costWeight',
  'multiplierLabel',
  'slotWeight',
  'isDefaultForAgent',
  'legacyKey',
]);

export const DEFAULT_MODEL_REGISTRY = Object.freeze({
  version: 1,
  platforms: Object.freeze({
    codex: Object.freeze({
      id: 'codex',
      displayName: 'Codex',
      subtitle: 'GPT-6.3 Astra',
      baseModelId: 'gpt-6.3-astra',
      unitLabel: 'Astra',
    }),
    antigravity: Object.freeze({
      id: 'antigravity',
      displayName: 'Antigravity',
      subtitle: 'Gemini 4 Neon / Helium',
      baseModelId: 'gemini-4-neon',
      unitLabel: 'Neon',
    }),
    web: Object.freeze({
      id: 'web',
      displayName: 'Web',
      subtitle: 'Web Neon',
      baseModelId: 'web-neon',
      unitLabel: 'Web',
    }),
    external: Object.freeze({
      id: 'external',
      displayName: '外部 API',
      subtitle: '外部模型（不占双池）',
      baseModelId: '',
      unitLabel: '外部',
    }),
  }),
  models: Object.freeze([
    Object.freeze({
      id: 'astra',
      pool: 'codex',
      label: 'Astra',
      displayName: 'GPT-6.3 Astra',
      recLabel: 'Astra 外派',
      agentIds: Object.freeze(['codex']),
      matchPatterns: Object.freeze(['gpt-*', 'codex*', '*astra*']),
      costWeight: 1,
      multiplierLabel: '1×',
      slotWeight: 2,
      isDefaultForAgent: true,
      legacyKey: 'astra',
    }),
    Object.freeze({
      id: 'helium',
      pool: 'antigravity',
      label: 'Helium',
      displayName: 'Gemini Helium',
      recLabel: 'Helium 外派',
      agentIds: Object.freeze(['antigravity']),
      matchPatterns: Object.freeze(['*helium*']),
      costWeight: 0.5,
      multiplierLabel: '2×',
      slotWeight: 2,
      isDefaultForAgent: false,
      legacyKey: 'helium',
    }),
    Object.freeze({
      id: 'neon',
      pool: 'antigravity',
      label: 'Neon',
      displayName: 'Gemini 4 Neon',
      recLabel: 'Neon 外派',
      agentIds: Object.freeze(['antigravity']),
      matchPatterns: Object.freeze(['*neon*']),
      costWeight: 1,
      multiplierLabel: '1×',
      slotWeight: 2,
      isDefaultForAgent: true,
      legacyKey: 'neon',
    }),
    Object.freeze({
      id: 'webNeon',
      pool: 'web',
      label: 'Web Neon',
      displayName: 'Web Neon',
      recLabel: 'Web Neon 外派',
      agentIds: Object.freeze(['dsh']),
      matchPatterns: Object.freeze(['*web*neon*', '*dsh*']),
      costWeight: 1,
      multiplierLabel: '1×',
      slotWeight: 2,
      isDefaultForAgent: true,
      legacyKey: 'webNeon',
    }),
    Object.freeze({
      id: 'external',
      pool: 'external',
      label: '外部 API',
      displayName: '外部 API',
      recLabel: '外部',
      agentIds: Object.freeze(['claude']),
      matchPatterns: Object.freeze([]),
      costWeight: 0,
      multiplierLabel: '0×',
      slotWeight: 0,
      isDefaultForAgent: true,
      legacyKey: null,
    }),
  ]),
});

function cloneModel(model) {
  return {
    id: model.id,
    pool: model.pool,
    label: model.label,
    displayName: model.displayName,
    recLabel: model.recLabel,
    agentIds: [...(model.agentIds || [])],
    matchPatterns: [...(model.matchPatterns || [])],
    costWeight: model.costWeight,
    multiplierLabel: model.multiplierLabel,
    slotWeight: model.slotWeight,
    isDefaultForAgent: Boolean(model.isDefaultForAgent),
    legacyKey: model.legacyKey ?? null,
  };
}

function cloneRegistry(reg) {
  const platforms = {};
  for (const [k, v] of Object.entries(reg.platforms || {})) {
    platforms[k] = { ...v };
  }
  return {
    version: reg.version || 1,
    hasOverrides: Boolean(reg.hasOverrides),
    platforms,
    models: (reg.models || []).map(cloneModel),
  };
}

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatMultiplierLabel(costWeight) {
  if (!Number.isFinite(costWeight) || costWeight <= 0) return '0×';
  const ratio = 1 / costWeight;
  const rounded = Math.round(ratio * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}×`;
}

function humanizeDynamicLabel(raw) {
  const cleaned = cleanRedactedText(String(raw ?? '').trim(), 48);
  if (!cleaned) return '未知模型';
  return cleaned;
}

/**
 * Compile a registry pattern (glob with `*`/`?` or `/regex/flags`).
 * Fail-Closed: returns null on invalid regex, overly long pattern, or nested quantifiers.
 */
export function compileRegistryPattern(rawPattern) {
  if (typeof rawPattern !== 'string') return null;
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LEN) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  const regexMatch = trimmed.match(REGEX_LITERAL_RE);
  if (regexMatch) {
    const [, body, rawFlags] = regexMatch;
    if (!body || body.length > MAX_PATTERN_LEN) return null;
    if (NESTED_QUANTIFIER_RE.test(body)) return null;
    const safeFlags = rawFlags.includes('i') ? 'i' : '';
    try {
      return new RegExp(body, safeFlags);
    } catch {
      return null;
    }
  }

  let expr = '^';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '*') expr += '.*';
    else if (ch === '?') expr += '.';
    else expr += escapeRegexChar(ch);
  }
  expr += '$';
  try {
    return new RegExp(expr, 'i');
  } catch {
    return null;
  }
}

function sanitizeShortText(value, maxLen, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') return null;
  return cleanRedactedText(value.trim(), maxLen);
}

/**
 * Strictly validate user overrides before persisting or applying (Fail-Closed).
 * Rejects unknown keys, invalid regex patterns, unsafe IDs, and out-of-range weights.
 */
export function sanitizeModelRegistryOverrides(input) {
  if (input === null || input === undefined) {
    return { ok: true, value: { platforms: {}, models: [], hiddenModelIds: [] } };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '注册表覆写必须为 JSON 对象' };
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_OVERRIDE_KEYS.has(key)) {
      return { ok: false, error: `注册表包含未允许字段：${cleanRedactedText(key, 40)}` };
    }
  }

  const platforms = {};
  if (input.platforms !== undefined) {
    if (!input.platforms || typeof input.platforms !== 'object' || Array.isArray(input.platforms)) {
      return { ok: false, error: 'platforms 必须为对象' };
    }
    for (const [rawPid, rawSpec] of Object.entries(input.platforms)) {
      const pid = cleanText(rawPid).toLowerCase();
      if (!SAFE_ID_RE.test(pid)) {
        return { ok: false, error: `平台 ID 不合法：${cleanRedactedText(rawPid, 40)}` };
      }
      if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
        return { ok: false, error: `平台 ${pid} 配置必须为对象` };
      }
      for (const k of Object.keys(rawSpec)) {
        if (!ALLOWED_PLATFORM_OVERRIDE_KEYS.has(k)) {
          return { ok: false, error: `平台 ${pid} 包含未允许字段：${cleanRedactedText(k, 40)}` };
        }
      }
      const patch = {};
      for (const [field, maxLen] of [
        ['displayName', 40],
        ['subtitle', 80],
        ['baseModelId', 80],
        ['unitLabel', 24],
      ]) {
        if (rawSpec[field] !== undefined) {
          const cleaned = sanitizeShortText(rawSpec[field], maxLen);
          if (cleaned === null) return { ok: false, error: `平台 ${pid}.${field} 必须为字符串` };
          patch[field] = cleaned;
        }
      }
      if (Object.keys(patch).length > 0) platforms[pid] = patch;
    }
  }

  const models = [];
  const seenModelIds = new Set();
  if (input.models !== undefined) {
    if (!Array.isArray(input.models)) {
      return { ok: false, error: 'models 必须为数组' };
    }
    if (input.models.length > MAX_MODELS) {
      return { ok: false, error: `models 条目数超过上限（最多 ${MAX_MODELS} 条）` };
    }
    for (const rawModel of input.models) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) {
        return { ok: false, error: 'models 每项必须为对象' };
      }
      for (const k of Object.keys(rawModel)) {
        if (!ALLOWED_MODEL_KEYS.has(k)) {
          return { ok: false, error: `模型配置包含未允许字段：${cleanRedactedText(k, 40)}` };
        }
      }
      const id = cleanText(rawModel.id);
      if (!SAFE_ID_RE.test(id)) {
        return { ok: false, error: `模型 ID 不合法：${cleanRedactedText(String(rawModel.id ?? ''), 40)}` };
      }
      if (seenModelIds.has(id)) {
        return { ok: false, error: `模型 ID 重复：${id}` };
      }
      seenModelIds.add(id);

      const base = DEFAULT_MODEL_REGISTRY.models.find((m) => m.id === id) || null;
      const pool = rawModel.pool !== undefined ? cleanText(rawModel.pool).toLowerCase() : (base?.pool || 'external');
      if (!SAFE_ID_RE.test(pool)) {
        return { ok: false, error: `模型 ${id} pool 不合法` };
      }
      const label = sanitizeShortText(rawModel.label, 40, base?.label || id);
      if (label === null || !label) return { ok: false, error: `模型 ${id} label 必须为非空字符串` };
      const displayName = sanitizeShortText(rawModel.displayName, 64, base?.displayName || label);
      if (displayName === null) return { ok: false, error: `模型 ${id} displayName 必须为字符串` };
      const recLabel = sanitizeShortText(rawModel.recLabel, 40, base?.recLabel || `${label} 外派`);
      if (recLabel === null) return { ok: false, error: `模型 ${id} recLabel 必须为字符串` };

      let agentIds = base ? [...base.agentIds] : [];
      if (rawModel.agentIds !== undefined) {
        if (!Array.isArray(rawModel.agentIds) || rawModel.agentIds.length > MAX_AGENTS_PER_MODEL) {
          return { ok: false, error: `模型 ${id} agentIds 必须为数组（最多 ${MAX_AGENTS_PER_MODEL} 项）` };
        }
        const nextAgents = [];
        for (const a of rawModel.agentIds) {
          if (typeof a !== 'string') return { ok: false, error: `模型 ${id} agentIds 元素必须为字符串` };
          const norm = cleanText(a).toLowerCase();
          if (!norm) continue;
          if (!SAFE_ID_RE.test(norm)) return { ok: false, error: `模型 ${id} 包含非法 agent ID` };
          if (!nextAgents.includes(norm)) nextAgents.push(norm);
        }
        agentIds = nextAgents;
      }

      let matchPatterns = base ? [...base.matchPatterns] : [];
      if (rawModel.matchPatterns !== undefined) {
        if (!Array.isArray(rawModel.matchPatterns) || rawModel.matchPatterns.length > MAX_PATTERNS_PER_MODEL) {
          return { ok: false, error: `模型 ${id} matchPatterns 必须为数组（最多 ${MAX_PATTERNS_PER_MODEL} 项）` };
        }
        const nextPatterns = [];
        for (const p of rawModel.matchPatterns) {
          if (typeof p !== 'string') return { ok: false, error: `模型 ${id} matchPatterns 元素必须为字符串` };
          const trimmed = p.trim();
          if (!trimmed) continue;
          if (!compileRegistryPattern(trimmed)) {
            return { ok: false, error: `模型 ${id} 存在非法匹配规则：${cleanRedactedText(trimmed, 40)}` };
          }
          if (!nextPatterns.includes(trimmed)) nextPatterns.push(trimmed);
        }
        matchPatterns = nextPatterns;
      }

      let costWeight = base ? base.costWeight : 1;
      if (rawModel.costWeight !== undefined) {
        const w = Number(rawModel.costWeight);
        if (!Number.isFinite(w) || w < 0 || w > 100) {
          return { ok: false, error: `模型 ${id} costWeight 必须为 0..100 的数值` };
        }
        costWeight = Math.round(w * 1000) / 1000;
      }

      let slotWeight = base ? base.slotWeight : (pool === 'external' ? 0 : 2);
      if (rawModel.slotWeight !== undefined) {
        const sw = Number(rawModel.slotWeight);
        if (!Number.isFinite(sw) || sw < 0 || sw > 20) {
          return { ok: false, error: `模型 ${id} slotWeight 必须为 0..20 的数值` };
        }
        slotWeight = Math.round(sw);
      }

      const multiplierLabel = rawModel.multiplierLabel !== undefined
        ? sanitizeShortText(rawModel.multiplierLabel, 16, formatMultiplierLabel(costWeight))
        : (base && rawModel.costWeight === undefined ? base.multiplierLabel : formatMultiplierLabel(costWeight));
      if (multiplierLabel === null) return { ok: false, error: `模型 ${id} multiplierLabel 必须为字符串` };

      const isDefaultForAgent = rawModel.isDefaultForAgent !== undefined
        ? Boolean(rawModel.isDefaultForAgent)
        : Boolean(base?.isDefaultForAgent);

      let legacyKey = base?.legacyKey ?? null;
      if (rawModel.legacyKey !== undefined) {
        if (rawModel.legacyKey === null || rawModel.legacyKey === '') legacyKey = null;
        else if (typeof rawModel.legacyKey === 'string' && SAFE_ID_RE.test(rawModel.legacyKey.trim())) {
          legacyKey = rawModel.legacyKey.trim();
        } else {
          return { ok: false, error: `模型 ${id} legacyKey 不合法` };
        }
      }

      models.push({
        id,
        pool,
        label,
        displayName: displayName || label,
        recLabel: recLabel || `${label} 外派`,
        agentIds,
        matchPatterns,
        costWeight,
        multiplierLabel: multiplierLabel || formatMultiplierLabel(costWeight),
        slotWeight,
        isDefaultForAgent,
        legacyKey,
      });
    }
  }

  const hiddenModelIds = [];
  if (input.hiddenModelIds !== undefined) {
    if (!Array.isArray(input.hiddenModelIds) || input.hiddenModelIds.length > MAX_MODELS) {
      return { ok: false, error: 'hiddenModelIds 必须为数组' };
    }
    for (const rawId of input.hiddenModelIds) {
      if (typeof rawId !== 'string' || !SAFE_ID_RE.test(rawId.trim())) {
        return { ok: false, error: 'hiddenModelIds 包含非法模型 ID' };
      }
      const trimmed = rawId.trim();
      if (!hiddenModelIds.includes(trimmed)) hiddenModelIds.push(trimmed);
    }
  }

  return { ok: true, value: { platforms, models, hiddenModelIds } };
}

export function mergeModelRegistry(overrides = null) {
  const checked = sanitizeModelRegistryOverrides(overrides);
  const effectiveOverrides = checked.ok ? checked.value : { platforms: {}, models: [], hiddenModelIds: [] };
  const hasOverrides = Boolean(
    Object.keys(effectiveOverrides.platforms).length > 0
    || effectiveOverrides.models.length > 0
    || effectiveOverrides.hiddenModelIds.length > 0,
  );

  const platforms = {};
  for (const [id, spec] of Object.entries(DEFAULT_MODEL_REGISTRY.platforms)) {
    const patch = effectiveOverrides.platforms[id];
    platforms[id] = patch ? { ...spec, ...patch, id } : { ...spec };
  }
  for (const [id, patch] of Object.entries(effectiveOverrides.platforms)) {
    if (!platforms[id]) {
      platforms[id] = {
        id,
        displayName: patch.displayName || id,
        subtitle: patch.subtitle || '',
        baseModelId: patch.baseModelId || '',
        unitLabel: patch.unitLabel || id,
      };
    }
  }

  const hidden = new Set(effectiveOverrides.hiddenModelIds);
  const modelMap = new Map();
  const order = [];
  for (const baseModel of DEFAULT_MODEL_REGISTRY.models) {
    if (hidden.has(baseModel.id)) continue;
    modelMap.set(baseModel.id, cloneModel(baseModel));
    order.push(baseModel.id);
  }
  for (const overrideModel of effectiveOverrides.models) {
    if (hidden.has(overrideModel.id)) continue;
    if (!modelMap.has(overrideModel.id)) order.push(overrideModel.id);
    modelMap.set(overrideModel.id, cloneModel(overrideModel));
  }

  return {
    version: DEFAULT_MODEL_REGISTRY.version,
    hasOverrides,
    platforms,
    models: order.map((id) => modelMap.get(id)),
  };
}

function matchesAnyPattern(value, patterns) {
  if (!value || !Array.isArray(patterns) || patterns.length === 0) return false;
  for (const rawPattern of patterns) {
    const re = compileRegistryPattern(rawPattern);
    if (re && re.test(value)) return true;
  }
  return false;
}

/**
 * Resolve agent / modelId / subModel against a registry snapshot.
 * Unrecognized agents or model IDs return a dynamic entry preserving the raw id/label (never dropped or mis-mapped).
 */
export function resolveModelFromRegistry(registry, { agent = '', modelId = '', subModel = '' } = {}) {
  const reg = registry && Array.isArray(registry.models) ? registry : DEFAULT_MODEL_REGISTRY;
  const normAgent = cleanText(agent).toLowerCase();
  const rawModelToken = cleanText(subModel) || cleanText(modelId);
  const normModel = rawModelToken.toLowerCase();

  if (!normAgent && !normModel) return null;
  if (normAgent === 'unknown' && !normModel) return null;

  const models = reg.models;
  const agentCandidates = normAgent
    ? models.filter((m) => Array.isArray(m.agentIds) && m.agentIds.some((a) => a.toLowerCase() === normAgent))
    : [];

  // 1. Exact id / legacyKey match on modelId or subModel.
  if (normModel) {
    const exact = models.find((m) => m.id.toLowerCase() === normModel || (m.legacyKey && m.legacyKey.toLowerCase() === normModel));
    if (exact) {
      return {
        modelFamily: exact.id,
        id: exact.id,
        pool: exact.pool,
        label: exact.label,
        displayName: exact.displayName || exact.label,
        equivalentSlots: Number.isFinite(exact.slotWeight) ? exact.slotWeight : 0,
        costWeight: Number.isFinite(exact.costWeight) ? exact.costWeight : 1,
        legacyKey: exact.legacyKey ?? null,
        matched: true,
      };
    }

    // 2. Pattern match (preferring agent-scoped and non-default specific rules first, e.g. *helium* before default *neon*).
    const ordered = [
      ...agentCandidates.filter((m) => !m.isDefaultForAgent),
      ...agentCandidates.filter((m) => m.isDefaultForAgent),
      ...models.filter((m) => !agentCandidates.includes(m)),
    ];
    for (const m of ordered) {
      if (matchesAnyPattern(rawModelToken, m.matchPatterns)) {
        return {
          modelFamily: m.id,
          id: m.id,
          pool: m.pool,
          label: m.label,
          displayName: m.displayName || m.label,
          equivalentSlots: Number.isFinite(m.slotWeight) ? m.slotWeight : 0,
          costWeight: Number.isFinite(m.costWeight) ? m.costWeight : 1,
          legacyKey: m.legacyKey ?? null,
          matched: true,
        };
      }
    }

    // If caller passed a specific unregistered modelId (not just a hint equal to agent), preserve it dynamically.
    const fallbackPool = agentCandidates[0]?.pool || 'external';
    const fallbackSlots = fallbackPool === 'external' ? 0 : (agentCandidates[0]?.slotWeight ?? 2);
    const dynamicId = cleanRedactedText(rawModelToken, 48).replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '') || normModel;
    return {
      modelFamily: dynamicId,
      id: dynamicId,
      pool: fallbackPool,
      label: humanizeDynamicLabel(rawModelToken),
      displayName: humanizeDynamicLabel(rawModelToken),
      equivalentSlots: fallbackSlots,
      costWeight: 1,
      legacyKey: null,
      matched: false,
    };
  }

  // 3. Agent default match.
  if (agentCandidates.length > 0) {
    const picked = agentCandidates.find((m) => m.isDefaultForAgent) || agentCandidates[0];
    return {
      modelFamily: picked.id,
      id: picked.id,
      pool: picked.pool,
      label: picked.label,
      displayName: picked.displayName || picked.label,
      equivalentSlots: Number.isFinite(picked.slotWeight) ? picked.slotWeight : 0,
      costWeight: Number.isFinite(picked.costWeight) ? picked.costWeight : 1,
      legacyKey: picked.legacyKey ?? null,
      matched: true,
    };
  }

  // 4. Unregistered agent -> dynamic bucket preserving raw agent ID (never silently swallowed).
  const dynamicId = cleanRedactedText(normAgent, 40).replace(/[^a-zA-Z0-9_.:-]+/g, '-') || 'custom';
  return {
    modelFamily: dynamicId,
    id: dynamicId,
    pool: 'external',
    label: humanizeDynamicLabel(agent),
    displayName: humanizeDynamicLabel(agent),
    equivalentSlots: 0,
    costWeight: 0,
    legacyKey: null,
    matched: false,
  };
}

/**
 * Resolve a raw usage-log model string into a bucket ID + metadata from the registry.
 */
export function resolveUsageModelEntry(registry, rawModelName) {
  const raw = cleanText(rawModelName);
  if (!raw) return null;
  const reg = registry && Array.isArray(registry.models) ? registry : DEFAULT_MODEL_REGISTRY;
  const lower = raw.toLowerCase();

  const exact = reg.models.find((m) => m.id.toLowerCase() === lower || (m.legacyKey && m.legacyKey.toLowerCase() === lower));
  if (exact) {
    return {
      id: exact.id,
      label: exact.label,
      weight: Number.isFinite(exact.costWeight) ? exact.costWeight : 1,
      matched: true,
    };
  }
  const ordered = [
    ...reg.models.filter((m) => !m.isDefaultForAgent),
    ...reg.models.filter((m) => m.isDefaultForAgent),
  ];
  for (const m of ordered) {
    if (matchesAnyPattern(raw, m.matchPatterns)) {
      return {
        id: m.id,
        label: m.label,
        weight: Number.isFinite(m.costWeight) ? m.costWeight : 1,
        matched: true,
      };
    }
  }
  return {
    id: lower.replace(/[^a-z0-9_.:-]+/g, '-').slice(0, 48) || 'other',
    label: humanizeDynamicLabel(raw),
    weight: 1,
    matched: false,
  };
}

export function getRecModelsFromRegistry(registry) {
  const reg = registry && Array.isArray(registry.models) ? registry : DEFAULT_MODEL_REGISTRY;
  return reg.models.filter((m) => m.pool !== 'external');
}

export function buildModelRegistrySummary(registry) {
  const reg = cloneRegistry(registry && Array.isArray(registry.models) ? registry : DEFAULT_MODEL_REGISTRY);
  return {
    version: reg.version,
    hasOverrides: reg.hasOverrides,
    platforms: reg.platforms,
    models: reg.models,
  };
}

function unwrapOrcaResult(raw) {
  if (raw && typeof raw === 'object' && 'ok' in raw && 'result' in raw) {
    if (raw.ok !== true) throw new Error(raw?.error?.message || raw?.error || 'orca_cli_error');
    return raw.result;
  }
  return raw;
}

export function createModelRegistryStore({
  storage = null,
  execOrca = runOrca,
  now = Date.now,
  onChanged = () => {},
} = {}) {
  let overrides = { platforms: {}, models: [], hiddenModelIds: [] };
  let registry = mergeModelRegistry(overrides);
  let discoverCache = null; // { at, key, result }
  let disposed = false;

  const ready = Promise.resolve()
    .then(() => storage?.get?.(MODEL_REGISTRY_STORAGE_KEY))
    .catch(() => null)
    .then((saved) => {
      if (disposed || !saved || typeof saved !== 'object') return;
      const checked = sanitizeModelRegistryOverrides(saved);
      if (!checked.ok) return;
      overrides = checked.value;
      registry = mergeModelRegistry(overrides);
    });

  function getRegistry() {
    return cloneRegistry(registry);
  }

  function getSummary() {
    return buildModelRegistrySummary(registry);
  }

  function getOverrides() {
    return structuredClone(overrides);
  }

  async function saveOverrides(input) {
    await ready;
    if (disposed) return { ok: false, error: '插件已停止' };
    if (input && typeof input === 'object' && input.reset === true) {
      return resetOverrides();
    }
    const checked = sanitizeModelRegistryOverrides(input);
    if (!checked.ok) return { ok: false, error: checked.error };
    try {
      await storage?.set?.(MODEL_REGISTRY_STORAGE_KEY, checked.value);
    } catch {
      return { ok: false, error: '保存模型注册表失败' };
    }
    if (disposed) return { ok: false, error: '插件已停止' };
    overrides = checked.value;
    registry = mergeModelRegistry(overrides);
    onChanged(getSummary());
    return { ok: true, registry: getSummary(), overrides: getOverrides() };
  }

  async function resetOverrides() {
    await ready;
    if (disposed) return { ok: false, error: '插件已停止' };
    const empty = { platforms: {}, models: [], hiddenModelIds: [] };
    try {
      await storage?.set?.(MODEL_REGISTRY_STORAGE_KEY, empty);
    } catch {
      return { ok: false, error: '重置模型注册表失败' };
    }
    if (disposed) return { ok: false, error: '插件已停止' };
    overrides = empty;
    registry = mergeModelRegistry(overrides);
    onChanged(getSummary());
    return { ok: true, registry: getSummary(), overrides: getOverrides() };
  }

  async function discoverAgentModels({ agents = ['codex', 'antigravity'], force = false } = {}) {
    await ready;
    if (disposed) return { ok: false, discoveredAt: now(), models: [], errors: ['插件已停止'] };
    const list = Array.isArray(agents)
      ? [...new Set(agents.map((a) => cleanText(a).toLowerCase()).filter((a) => SAFE_ID_RE.test(a)))].slice(0, 8)
      : ['codex', 'antigravity'];
    const cacheKey = list.join(',');
    const at = now();
    if (!force && discoverCache && discoverCache.key === cacheKey && (at - discoverCache.at) < DISCOVER_CACHE_TTL_MS) {
      return discoverCache.result;
    }

    const found = [];
    const errors = [];
    for (const agent of list) {
      try {
        const res = unwrapOrcaResult(await execOrca(['agent', 'models', '--agent', agent, '--json'], { timeoutMs: 8_000 }));
        const rawModels = Array.isArray(res?.models) ? res.models : (Array.isArray(res) ? res : []);
        for (const item of rawModels) {
          const id = typeof item === 'string' ? cleanText(item) : cleanText(item?.id || item?.slug || item?.value || '');
          if (!id) continue;
          const label = typeof item === 'string' ? id : (cleanRedactedText(item?.label || item?.name || id, 64) || id);
          const isDefault = Boolean(item && typeof item === 'object' && item.isDefault === true);
          const match = resolveModelFromRegistry(registry, { agent, modelId: id });
          found.push({
            agent,
            id: cleanRedactedText(id, 80),
            label,
            isDefault,
            alreadyRegistered: Boolean(match?.matched),
            mappedModelId: match?.id || null,
            mappedLabel: match?.label || null,
          });
        }
      } catch (err) {
        errors.push(`${agent}: ${cleanRedactedText(err?.message || 'probe_failed', 100)}`);
      }
    }

    const result = {
      ok: found.length > 0 || errors.length === 0,
      discoveredAt: at,
      agents: list,
      models: found,
      errors,
    };
    if (found.length > 0) {
      discoverCache = { at, key: cacheKey, result };
    }
    return result;
  }

  function dispose() {
    disposed = true;
    discoverCache = null;
  }

  return {
    ready,
    getRegistry,
    getSummary,
    getOverrides,
    saveOverrides,
    resetOverrides,
    discoverAgentModels,
    dispose,
  };
}
