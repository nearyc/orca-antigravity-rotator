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

export function isLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isNonLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return Boolean(host) && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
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

/**
 * Strictly read-only inspection of the active `q1` provider in `codex_model_providers.json`.
 * Detects whether `q1.baseUrl` still points to a loopback address (legacy local proxy migration check).
 * NEVER reads, returns, or logs `apiKey`/`apiKeys` or URL query credentials.
 */
export function readQ1ProviderInfo(providersPath = defaultCockpitProvidersPath()) {
  if (!providersPath) {
    return { found: false, currentBaseUrl: null, cockpitBaseUrl: null, legacyProxyUrlDetected: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(providersPath, 'utf8'));
  } catch {
    return { found: false, currentBaseUrl: null, cockpitBaseUrl: null, legacyProxyUrlDetected: false };
  }
  if (!Array.isArray(parsed)) {
    return { found: false, currentBaseUrl: null, cockpitBaseUrl: null, legacyProxyUrlDetected: false };
  }
  const entry = parsed.find((item) =>
    item && typeof item === 'object' &&
    !item.deletedAt &&
    typeof item.name === 'string' &&
    item.name.trim().toLowerCase() === 'q1');
  if (!entry) {
    return { found: false, currentBaseUrl: null, cockpitBaseUrl: null, legacyProxyUrlDetected: false };
  }
  const currentBaseUrl = sanitizeBaseUrlSummary(entry.baseUrl);
  const legacyProxyUrlDetected = Boolean(entry.baseUrl && isLoopbackHttpUrl(entry.baseUrl));
  return {
    found: true,
    currentBaseUrl,
    cockpitBaseUrl: currentBaseUrl,
    legacyProxyUrlDetected,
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
