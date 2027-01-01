import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function resolveCockpitDataRoot({ home = homedir(), env = process.env, exists = existsSync } = {}) {
  const dev = env?.COCKPIT_TOOLS_PROFILE?.trim().toLowerCase() === 'dev';
  const suffix = dev ? '_dev' : '';
  const fromEnv = env?.COCKPIT_TOOLS_DATA_DIR?.trim();
  if (fromEnv && isAbsolute(fromEnv)) return fromEnv;

  const rootPtr = join(home, `.cockpit_tools${suffix}-data-root.json`);
  try {
    if (exists(rootPtr)) {
      const parsed = JSON.parse(readFileSync(rootPtr, 'utf8'));
      if (typeof parsed === 'string' && parsed.trim() && isAbsolute(parsed.trim())) {
        return parsed.trim();
      }
    }
  } catch { /* Fall back to default directories. */ }

  const legacy = join(home, `.antigravity_cockpit${suffix}`);
  try {
    if (exists(legacy) && (exists !== existsSync || statSync(legacy).isDirectory())) return legacy;
  } catch { /* Ignore non-dir or stat race. */ }
  return join(home, `.cockpit_tools${suffix}`);
}

export function resolveCockpitDataDir(homeDir = homedir(), env = process.env, exists = existsSync) {
  return resolveCockpitDataRoot({ home: homeDir, env, exists });
}

export function defaultCockpitLocalAccessPath(opts = {}) {
  return join(resolveCockpitDataRoot(opts), 'codex_local_access.json');
}

export function defaultCockpitProvidersPath(opts = {}) {
  return join(resolveCockpitDataRoot(opts), 'codex_model_providers.json');
}

export function defaultCockpitAccountGroupsPath(opts = {}) {
  return join(resolveCockpitDataRoot(opts), 'account_groups.sqlite');
}

const CODEX_ACCOUNT_GROUPS_SCOPE = 'codex_account_groups.json';

function isLoopbackHostname(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return host === 'localhost'
    || host.endsWith('.localhost')
    || /^127\./.test(host)
    || host === '0.0.0.0'
    || host === '::1'
    || host === '[::1]'
    || host === '::'
    || host === '[::]'
    || /^\[?::ffff:127\./i.test(host)
    || /^\[?::ffff:7f[0-9a-f]{2}:/i.test(host);
}

/**
 * Unified pure validator for q1 upstream Base URLs across migration, setConfig, and check execution.
 * Strictly allows only http(s) URLs with non-loopback hosts and NO userinfo, query string, or hash fragment.
 */
export function validateUpstreamBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, code: 'empty_upstream_url', reason: '未配置上游 Base URL' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: 'empty_upstream_url', reason: '未配置上游 Base URL' };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, code: 'invalid_upstream_url', reason: '上游 Base URL 含非法空白或控制字符' };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, code: 'invalid_upstream_url', reason: '上游 Base URL 必须以 http:// 或 https:// 开头' };
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, code: 'unsafe_upstream_url', reason: '上游 Base URL 不允许包含查询参数（?）或片段（#）' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_upstream_url', reason: '上游 Base URL 格式无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'invalid_upstream_url', reason: '上游 Base URL 仅支持 http/https 协议' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, code: 'unsafe_upstream_url', reason: '上游 Base URL 不允许包含凭据、查询参数或片段' };
  }
  // Reject bare empty auth delimiter like https://@host or https://user:@host.
  const authority = trimmed.replace(/^https?:\/\//i, '').split('/')[0] || '';
  if (authority.includes('@')) {
    return { ok: false, code: 'unsafe_upstream_url', reason: '上游 Base URL 不允许包含凭据信息' };
  }
  if (!parsed.hostname || isLoopbackHostname(parsed.hostname)) {
    return { ok: false, code: 'loopback_upstream_forbidden', reason: '禁止使用本地回环地址作为 q1 上游 Base URL' };
  }
  return {
    ok: true,
    code: null,
    normalizedUrl: parsed.toString().replace(/\/+$/, ''),
    origin: parsed.origin,
  };
}

export function isLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    return isLoopbackHostname(new URL(trimmed).hostname);
  } catch {
    return false;
  }
}

export function isNonLoopbackHttpUrl(rawUrl) {
  return validateUpstreamBaseUrl(rawUrl).ok;
}

function sanitizeBaseUrlSummary(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function extractProviderApiKey(entry) {
  if (!entry || !Array.isArray(entry.apiKeys)) return null;
  for (const item of entry.apiKeys) {
    const candidate = typeof item === 'string'
      ? item.trim()
      : typeof item?.apiKey === 'string'
        ? item.apiKey.trim()
        : '';
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Atomically reads the single active `q1` record from `codex_model_providers.json` in ONE read
 * so auto mode always pairs `(baseUrl, apiKey, fingerprint)` from the exact same provider snapshot.
 * `apiKey` is strictly in-memory; NEVER pass the returned object directly to storage/logs/snapshots.
 */
export function readQ1ProviderSnapshot(providersPath = defaultCockpitProvidersPath()) {
  if (!providersPath) {
    return {
      found: false,
      baseUrl: null,
      cockpitBaseUrl: null,
      legacyProxyUrlDetected: false,
      baseUrlValidation: { ok: false, code: 'missing_upstream_url', reason: '未找到 Cockpit q1 供应商配置' },
      apiKey: null,
      fingerprint: 'missing',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(providersPath, 'utf8'));
  } catch {
    return {
      found: false,
      baseUrl: null,
      cockpitBaseUrl: null,
      legacyProxyUrlDetected: false,
      baseUrlValidation: { ok: false, code: 'missing_upstream_url', reason: '未读取到 Cockpit q1 供应商配置' },
      apiKey: null,
      fingerprint: 'unreadable',
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      found: false,
      baseUrl: null,
      cockpitBaseUrl: null,
      legacyProxyUrlDetected: false,
      baseUrlValidation: { ok: false, code: 'missing_upstream_url', reason: 'Cockpit 供应商配置格式无效' },
      apiKey: null,
      fingerprint: 'invalid',
    };
  }
  const entry = parsed.find((item) =>
    item && typeof item === 'object' &&
    !item.deletedAt &&
    typeof item.name === 'string' &&
    item.name.trim().toLowerCase() === 'q1');
  if (!entry) {
    return {
      found: false,
      baseUrl: null,
      cockpitBaseUrl: null,
      legacyProxyUrlDetected: false,
      baseUrlValidation: { ok: false, code: 'missing_upstream_url', reason: '未在 Cockpit 中找到 q1 供应商' },
      apiKey: null,
      fingerprint: 'not_found',
    };
  }
  const rawBaseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
  const baseUrlValidation = validateUpstreamBaseUrl(rawBaseUrl);
  const cockpitBaseUrl = sanitizeBaseUrlSummary(rawBaseUrl);
  const legacyProxyUrlDetected = Boolean(rawBaseUrl && isLoopbackHttpUrl(rawBaseUrl));
  const apiKey = extractProviderApiKey(entry);
  const fingerprint = createHash('sha256')
    .update(`${rawBaseUrl}\0${apiKey || ''}`)
    .digest('hex')
    .slice(0, 16);
  return {
    found: true,
    baseUrl: baseUrlValidation.ok ? baseUrlValidation.normalizedUrl : null,
    cockpitBaseUrl,
    legacyProxyUrlDetected,
    baseUrlValidation,
    apiKey,
    fingerprint,
  };
}

/**
 * Strictly read-only inspection of the active `q1` provider in `codex_model_providers.json`.
 * Detects whether `q1.baseUrl` still points to a loopback address (legacy local proxy migration check).
 * NEVER reads, returns, or logs `apiKey`/`apiKeys` or URL query credentials.
 */
export function readQ1ProviderInfo(providersPath = defaultCockpitProvidersPath()) {
  const snap = readQ1ProviderSnapshot(providersPath);
  return {
    found: snap.found,
    currentBaseUrl: snap.cockpitBaseUrl,
    cockpitBaseUrl: snap.cockpitBaseUrl,
    legacyProxyUrlDetected: snap.legacyProxyUrlDetected,
    baseUrlErrorCode: snap.baseUrlValidation.ok ? null : snap.baseUrlValidation.code,
  };
}

/**
 * Ensures the Cockpit silent quarantine group exists inside `account_groups.sqlite`
 * with `quotaAutoRefreshMinutes: -1`. Strictly validates `user_version === 1`,
 * runs inside `BEGIN IMMEDIATE` with rollback safety, and never throws.
 */
export async function ensureCockpitSilentGroup({
  groupName = '降智隔离',
  dbPath = undefined,
  now = Date.now,
  env = process.env,
} = {}) {
  const cleanName = typeof groupName === 'string' ? groupName.trim() : '';
  if (!cleanName) return { ok: false, reason: 'empty_group' };
  const resolvedDbPath = dbPath ?? defaultCockpitAccountGroupsPath({ env });
  if (!resolvedDbPath || !existsSync(resolvedDbPath)) {
    return { ok: false, reason: 'unavailable' };
  }

  let DatabaseSync;
  try {
    const mod = await import('node:sqlite');
    DatabaseSync = mod?.DatabaseSync;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (typeof DatabaseSync !== 'function') {
    return { ok: false, reason: 'unavailable' };
  }

  let db = null;
  let inTx = false;
  try {
    db = new DatabaseSync(resolvedDbPath);
    const verRow = db.prepare('PRAGMA user_version').get();
    if (Number(verRow?.user_version) !== 1) {
      return { ok: false, reason: 'unsupported_schema' };
    }

    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE;');
    inTx = true;

    const colRow = db.prepare('SELECT state FROM collections WHERE scope = ?').get(CODEX_ACCOUNT_GROUPS_SCOPE);
    let state;
    if (colRow) {
      try {
        state = JSON.parse(colRow.state);
      } catch {
        db.exec('ROLLBACK;');
        inTx = false;
        return { ok: false, reason: 'invalid_collection_state' };
      }
      if (!state || typeof state !== 'object' || Array.isArray(state) || !Number.isInteger(state.source)) {
        db.exec('ROLLBACK;');
        inTx = false;
        return { ok: false, reason: 'invalid_collection_state' };
      }
    } else {
      state = { revision: 0, complete: true, present: true, source: 0, stamp: null, offset: 0, position: 0 };
    }

    const source = state.source;
    const existing = db.prepare(
      `SELECT group_id FROM account_groups
       WHERE scope = ? AND source = ? AND lower(trim(name_key)) = lower(trim(?))
       LIMIT 1`,
    ).get(CODEX_ACCOUNT_GROUPS_SCOPE, source, cleanName);

    if (existing) {
      db.exec('COMMIT;');
      inTx = false;
      return { ok: true, created: false, groupId: existing.group_id ?? null };
    }

    const bounds = db.prepare(
      `SELECT COALESCE(MAX(position), -1) + 1 AS nextPos, COALESCE(MAX(sort_order), 0) + 1 AS nextSort
       FROM account_groups WHERE scope = ? AND source = ?`,
    ).get(CODEX_ACCOUNT_GROUPS_SCOPE, source);
    const nextPosition = Number.isInteger(bounds?.nextPos) ? bounds.nextPos : 0;
    const nextSortOrder = Number.isInteger(bounds?.nextSort) ? bounds.nextSort : 1;
    const ts = now();
    const groupId = `grp_${ts}_iq`;
    const metadata = JSON.stringify({
      id: groupId,
      name: cleanName,
      sortOrder: nextSortOrder,
      createdAt: ts,
      quotaAutoRefreshMinutes: -1,
    });

    db.prepare(
      `INSERT INTO account_groups (scope, source, position, group_id, name_key, sort_order, metadata, has_members)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(CODEX_ACCOUNT_GROUPS_SCOPE, source, nextPosition, groupId, cleanName.toLowerCase(), nextSortOrder, metadata);

    const nextRevision = (Number.isInteger(state.revision) && state.revision >= 0 ? state.revision : 0) + 1;
    const nextState = {
      ...state,
      revision: nextRevision,
      complete: true,
      present: true,
      source,
    };
    db.prepare('INSERT OR REPLACE INTO collections (scope, state) VALUES (?, ?)').run(
      CODEX_ACCOUNT_GROUPS_SCOPE,
      JSON.stringify(nextState),
    );

    db.exec('COMMIT;');
    inTx = false;
    return { ok: true, created: true, groupId, revision: nextRevision };
  } catch (err) {
    if (inTx && db) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore rollback error */ }
      inTx = false;
    }
    return { ok: false, reason: err?.message || 'sqlite_error' };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore close error */ }
    }
  }
}

function sanitizeRoutingRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const accountId = typeof rule.accountId === 'string' ? rule.accountId.trim() : '';
  if (!accountId) return null;
  return {
    accountId,
    isBackup: Boolean(rule.isBackup),
    isPreferred: Boolean(rule.isPreferred),
    priority: Number.isFinite(rule.priority) ? rule.priority : 0,
    weight: Number.isFinite(rule.weight) ? rule.weight : 1,
  };
}

function sanitizeAccountModelRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const out = {};
  if (typeof rule.accountId === 'string') out.accountId = rule.accountId.trim();
  if (typeof rule.model === 'string') out.model = rule.model.trim();
  if (typeof rule.pattern === 'string') out.pattern = rule.pattern.trim();
  if (typeof rule.enabled === 'boolean') out.enabled = rule.enabled;
  if (Array.isArray(rule.models)) out.models = rule.models.filter((m) => typeof m === 'string');
  if (Array.isArray(rule.allowedModels)) out.allowedModels = rule.allowedModels.filter((m) => typeof m === 'string');
  if (Array.isArray(rule.excludedModels)) out.excludedModels = rule.excludedModels.filter((m) => typeof m === 'string');
  return Object.keys(out).length ? out : null;
}

/**
 * Reads `~/.cockpit_tools/codex_local_access.json` strictly read-only.
 * Only extracts safe routing metadata; NEVER reads, returns, or forwards `apiKey`/`apiKeys`.
 */
export function readCockpitLocalAccess(filePath = defaultCockpitLocalAccessPath()) {
  if (!filePath) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const port = Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535 ? parsed.port : null;
  const accountIds = Array.isArray(parsed.accountIds)
    ? Array.from(new Set(parsed.accountIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())))
    : [];
  const customRoutingRules = Array.isArray(parsed.customRoutingRules)
    ? parsed.customRoutingRules.map(sanitizeRoutingRule).filter(Boolean)
    : [];
  const accountModelRules = Array.isArray(parsed.accountModelRules)
    ? parsed.accountModelRules.map(sanitizeAccountModelRule).filter(Boolean)
    : [];
  return {
    enabled: parsed.enabled === true,
    port,
    accountIds,
    customRoutingRules,
    accountModelRules,
  };
}

function isLocalUrlMatchingPort(rawUrl, port) {
  if (!rawUrl || !port) return false;
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') return false;
    const urlPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (urlPort !== port) return false;
    const path = parsed.pathname.replace(/\/+$/, '');
    return path === '/v1' || path === '';
  } catch {
    return false;
  }
}

export function detectCockpitManagedMode(configState, localAccess) {
  if (!localAccess || localAccess.enabled !== true || !localAccess.port) return false;
  if (!configState || configState.error) return false;
  if (configState.modelProvider === 'codex_local_access') return true;
  if (configState.modelProvider && Array.isArray(configState.customProviders)) {
    const entry = configState.customProviders.find((p) => p?.id === configState.modelProvider);
    if (entry && isLocalUrlMatchingPort(entry.baseUrl, localAccess.port)) return true;
  }
  if ((!configState.modelProvider || configState.modelProvider === 'openai') &&
      isLocalUrlMatchingPort(configState.openaiBaseUrl, localAccess.port)) {
    return true;
  }
  return false;
}
