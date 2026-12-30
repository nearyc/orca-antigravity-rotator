import { existsSync, readFileSync } from 'node:fs';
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
  if (exists(legacy)) return legacy;
  return join(home, `.cockpit_tools${suffix}`);
}

export function defaultCockpitLocalAccessPath(opts = {}) {
  return join(resolveCockpitDataRoot(opts), 'codex_local_access.json');
}

export function defaultCockpitProvidersPath(opts = {}) {
  return join(resolveCockpitDataRoot(opts), 'codex_model_providers.json');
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
