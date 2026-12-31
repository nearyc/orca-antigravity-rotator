import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DEFAULT_MODEL_REGISTRY, resolveUsageModelEntry } from './model-registry.mjs';

const DAY_MS = 86_400_000;
const MIN_WEEKLY_TOKENS = 10_000_000;
const MAX_WEEKLY_TOKENS = 5_000_000_000;
const SCAN_CACHE_FILE_RE = /^scan-cache-v6-.*\.sqlite$/;
const DB_FILE_RE = /\.db$/;
const USAGE_WORKER_URL = new URL('./usage-worker.mjs', import.meta.url);
const PROTO_TOP_WANT = new Set([1, 2]);
const PROTO_F1_WANT = new Set([4, 17, 19, 20, 21]);
const PROTO_KV_WANT = new Set([1, 2]);
const PROTO_F17_WANT = new Set([2]);
const PROTO_TS_WANT = new Set([1]);
const PROTO_TSN_WANT = new Set([1, 2]);
const MIN_VALID_EPOCH_SEC = 1_500_000_000;
const MAX_VALID_EPOCH_SEC = 2_500_000_000;
const CACHE_MTIME_TOLERANCE_MS = 5_000;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

export const AGY_USAGE_REFRESH_MS = 10 * 60 * 1000;
export const AGY_USAGE_MANUAL_THROTTLE_MS = 30 * 1000;

export function resolveAgySessionDirs({
  home = homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const dirs = [];
  if (platform === 'win32') {
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    dirs.push(join(appData, 'orca', 'agy-sessions'));
  } else if (platform === 'darwin') {
    dirs.push(join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'));
  } else {
    const xdgConfig = env?.XDG_CONFIG_HOME || join(home, '.config');
    dirs.push(join(xdgConfig, 'orca', 'agy-sessions'));
  }
  dirs.push(join(home, '.gemini', 'antigravity', 'conversations'));
  return dirs;
}

export function createAgyLiveScannerState() {
  return {
    dayKey: null,
    files: new Map(),
    scanCaches: new Map(),
  };
}

export const DEFAULT_QUOTA_CALIBRATION = Object.freeze({
  codexPlusWeeklyTokens: 140_000_000,   // 1.4 亿 Astra / 周（可调范围 10M ~ 5000M）
  codexFiveHourRatio: 0.16,             // 16%（Plus/Team/Business Standard 5h 占周比，实测 15.9%，范围 0.05 ~ 1.0）
  agyProWeeklyNeonTokens: 260_000_000,  // 2.6 亿 Neon / 周（可调范围 10M ~ 5000M）
  agyHeliumMultiplier: 2.0,             // 1 Neon = 2.0 Helium（官方 API $3/$15 vs $1.5/$7.5 = 2:1，范围 0.5 ~ 10）
  agyFiveHourRatio: 0.25,               // 25%（AGY Pro/Ultra 5h 占周比，范围 0.05 ~ 1.0）
});

function clampNumber(value, min, max, fallback, decimals = null) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  if (decimals === 0) return Math.round(clamped);
  if (typeof decimals === 'number' && decimals > 0) {
    const factor = 10 ** decimals;
    return Math.round(clamped * factor) / factor;
  }
  return clamped;
}

export function sanitizeQuotaCalibration(input, prev = DEFAULT_QUOTA_CALIBRATION) {
  const base = {
    ...DEFAULT_QUOTA_CALIBRATION,
    ...(prev && typeof prev === 'object' ? prev : {}),
  };
  if (!input || typeof input !== 'object') {
    return {
      codexPlusWeeklyTokens: clampNumber(base.codexPlusWeeklyTokens, MIN_WEEKLY_TOKENS, MAX_WEEKLY_TOKENS, DEFAULT_QUOTA_CALIBRATION.codexPlusWeeklyTokens, 0),
      codexFiveHourRatio: clampNumber(base.codexFiveHourRatio, 0.05, 1.0, DEFAULT_QUOTA_CALIBRATION.codexFiveHourRatio, 4),
      agyProWeeklyNeonTokens: clampNumber(base.agyProWeeklyNeonTokens, MIN_WEEKLY_TOKENS, MAX_WEEKLY_TOKENS, DEFAULT_QUOTA_CALIBRATION.agyProWeeklyNeonTokens, 0),
      agyHeliumMultiplier: clampNumber(base.agyHeliumMultiplier, 0.5, 10, DEFAULT_QUOTA_CALIBRATION.agyHeliumMultiplier, 2),
      agyFiveHourRatio: clampNumber(base.agyFiveHourRatio, 0.05, 1.0, DEFAULT_QUOTA_CALIBRATION.agyFiveHourRatio, 4),
    };
  }
  return {
    codexPlusWeeklyTokens: clampNumber(input.codexPlusWeeklyTokens ?? base.codexPlusWeeklyTokens, MIN_WEEKLY_TOKENS, MAX_WEEKLY_TOKENS, base.codexPlusWeeklyTokens, 0),
    codexFiveHourRatio: clampNumber(input.codexFiveHourRatio ?? base.codexFiveHourRatio, 0.05, 1.0, base.codexFiveHourRatio, 4),
    agyProWeeklyNeonTokens: clampNumber(input.agyProWeeklyNeonTokens ?? base.agyProWeeklyNeonTokens, MIN_WEEKLY_TOKENS, MAX_WEEKLY_TOKENS, base.agyProWeeklyNeonTokens, 0),
    agyHeliumMultiplier: clampNumber(input.agyHeliumMultiplier ?? base.agyHeliumMultiplier, 0.5, 10, base.agyHeliumMultiplier, 2),
    agyFiveHourRatio: clampNumber(input.agyFiveHourRatio ?? base.agyFiveHourRatio, 0.05, 1.0, base.agyFiveHourRatio, 4),
  };
}

export function resolveCodexPlanSpec(planType) {
  const raw = typeof planType === 'string' ? planType.trim() : '';
  if (/pro[_\s-]*500/i.test(raw)) {
    return { tierKey: 'pro500', label: 'Pro 500', multiplier: 25, hasFiveHourLimit: false };
  }
  if (/pro[_\s-]*200/i.test(raw)) {
    return { tierKey: 'pro200', label: 'Pro 200', multiplier: 10, hasFiveHourLimit: false };
  }
  if (/pro[_\s-]*100|\bpro\b/i.test(raw)) {
    return { tierKey: 'pro100', label: 'Pro 100', multiplier: 5, hasFiveHourLimit: false };
  }
  if (/business[_\s-]*premium/i.test(raw)) {
    return { tierKey: 'business_premium', label: 'Business Premium', multiplier: 2, hasFiveHourLimit: false };
  }
  if (/free/i.test(raw)) {
    return { tierKey: 'free', label: 'Free', multiplier: 0.2, hasFiveHourLimit: true };
  }
  return { tierKey: 'plus', label: 'Plus', multiplier: 1, hasFiveHourLimit: true };
}

export function resolveAgyPlanSpec(planType) {
  const raw = typeof planType === 'string' ? planType.trim() : '';
  if (/ultra.*20|20x/i.test(raw)) {
    return { tierKey: 'ultra20x', label: 'Ultra 20×', multiplier: 20 };
  }
  if (/ultra.*5|5x|\bultra\b/i.test(raw)) {
    return { tierKey: 'ultra5x', label: 'Ultra 5×', multiplier: 5 };
  }
  if (/free/i.test(raw)) {
    return { tierKey: 'free', label: 'Free', multiplier: 0.2 };
  }
  return { tierKey: 'pro', label: 'AI Pro', multiplier: 1 };
}

function readWindowRemaining(win) {
  if (!win || win.valid === false || !Number.isFinite(win.remaining)) return null;
  return Math.max(0, Math.min(100, win.remaining));
}

export function estimatePoolCapacity(platform, eligibleAccounts, calibration = DEFAULT_QUOTA_CALIBRATION) {
  const cal = sanitizeQuotaCalibration(calibration);
  const accounts = Array.isArray(eligibleAccounts) ? eligibleAccounts : [];
  const planBreakdown = {};

  if (platform === 'codex') {
    let totalWeeklyCapTokens = 0;
    let remainingWeeklyTokens = 0;
    let remainingFiveHourTokens = 0;
    let totalFiveHourCapTokens = 0;

    for (const acc of accounts) {
      const spec = resolveCodexPlanSpec(acc?.planType);
      planBreakdown[spec.tierKey] = (planBreakdown[spec.tierKey] ?? 0) + 1;
      const weeklyCap = cal.codexPlusWeeklyTokens * spec.multiplier;
      const fiveHourCap = spec.hasFiveHourLimit ? weeklyCap * cal.codexFiveHourRatio : weeklyCap;
      totalWeeklyCapTokens += weeklyCap;
      totalFiveHourCapTokens += fiveHourCap;

      const weeklyRemaining = readWindowRemaining(acc?.weekly);
      const fiveHourRemaining = readWindowRemaining(acc?.fiveHour);
      const remWeekly = weeklyRemaining !== null ? weeklyCap * (weeklyRemaining / 100) : 0;
      let remFiveHour;
      if (!spec.hasFiveHourLimit) {
        remFiveHour = remWeekly;
      } else if (fiveHourRemaining !== null) {
        remFiveHour = weeklyRemaining !== null
          ? Math.min(fiveHourCap * (fiveHourRemaining / 100), remWeekly)
          : fiveHourCap * (fiveHourRemaining / 100);
      } else {
        remFiveHour = 0;
      }
      remainingWeeklyTokens += remWeekly;
      remainingFiveHourTokens += remFiveHour;
    }

    return {
      model: 'gpt-6.3-astra',
      accountCount: accounts.length,
      planBreakdown,
      totalWeeklyCapTokens: Math.round(totalWeeklyCapTokens),
      remainingWeeklyTokens: Math.round(remainingWeeklyTokens),
      remainingFiveHourTokens: Math.round(remainingFiveHourTokens),
      totalFiveHourCapTokens: Math.round(totalFiveHourCapTokens),
    };
  }

  let totalWeeklyNeonCapTokens = 0;
  let remainingWeeklyNeonTokens = 0;
  let remainingFiveHourNeonTokens = 0;
  let totalFiveHourNeonCapTokens = 0;

  for (const acc of accounts) {
    const spec = resolveAgyPlanSpec(acc?.planType);
    planBreakdown[spec.tierKey] = (planBreakdown[spec.tierKey] ?? 0) + 1;
    const weeklyNeonCap = cal.agyProWeeklyNeonTokens * spec.multiplier;
    const fiveHourNeonCap = weeklyNeonCap * cal.agyFiveHourRatio;
    totalWeeklyNeonCapTokens += weeklyNeonCap;
    totalFiveHourNeonCapTokens += fiveHourNeonCap;

    const weeklyRemaining = readWindowRemaining(acc?.weekly);
    const fiveHourRemaining = readWindowRemaining(acc?.fiveHour);
    const remWeeklyNeon = weeklyRemaining !== null ? weeklyNeonCap * (weeklyRemaining / 100) : 0;
    const remFiveHourNeon = fiveHourRemaining !== null
      ? (weeklyRemaining !== null
          ? Math.min(fiveHourNeonCap * (fiveHourRemaining / 100), remWeeklyNeon)
          : fiveHourNeonCap * (fiveHourRemaining / 100))
      : 0;
    remainingWeeklyNeonTokens += remWeeklyNeon;
    remainingFiveHourNeonTokens += remFiveHourNeon;
  }

  const remWeeklyNeonRounded = Math.round(remainingWeeklyNeonTokens);
  const remFiveHourNeonRounded = Math.round(remainingFiveHourNeonTokens);
  return {
    models: ['gemini-4-neon', 'gemini-helium'],
    heliumMultiplier: cal.agyHeliumMultiplier,
    accountCount: accounts.length,
    planBreakdown,
    totalWeeklyNeonCapTokens: Math.round(totalWeeklyNeonCapTokens),
    remainingWeeklyNeonTokens: remWeeklyNeonRounded,
    remainingWeeklyHeliumTokens: Math.round(remWeeklyNeonRounded * cal.agyHeliumMultiplier),
    remainingFiveHourNeonTokens: remFiveHourNeonRounded,
    remainingFiveHourHeliumTokens: Math.round(remFiveHourNeonRounded * cal.agyHeliumMultiplier),
    totalFiveHourNeonCapTokens: Math.round(totalFiveHourNeonCapTokens),
  };
}

export function computeEstimatedDaysLeft(platform, capacity, usage, calibration = DEFAULT_QUOTA_CALIBRATION) {
  if (!capacity || !usage || !usage.available) return null;
  if (platform === 'codex') {
    const weekAvg = (Number(usage.weekOauthTokens) || 0) / 7;
    const today = Number(usage.todayOauthTokens) || 0;
    const dailyRate = Math.max(weekAvg, today);
    if (!(dailyRate > 0)) return null;
    const rem = Math.max(0, Number(capacity.remainingWeeklyTokens) || 0);
    return Math.round((rem / dailyRate) * 10) / 10;
  }
  const cal = sanitizeQuotaCalibration(calibration);
  const mult = cal.agyHeliumMultiplier;
  const todayEquiv = (Number(usage.todayNeonTokens) || 0) + (Number(usage.todayHeliumTokens) || 0) / mult;
  const weekEquivDaily = ((Number(usage.weekNeonTokens) || 0) + (Number(usage.weekHeliumTokens) || 0) / mult) / 7;
  const dailyRate = Math.max(weekEquivDaily, todayEquiv);
  if (!(dailyRate > 0)) return null;
  const rem = Math.max(0, Number(capacity.remainingWeeklyNeonTokens) || 0);
  return Math.round((rem / dailyRate) * 10) / 10;
}

function localStartOfDayMs(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readFiniteNonNeg(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function safeNonNeg(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function normalizeEpochMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function readJsonFileSafe(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: null, error: false };
  try {
    return { exists: true, data: JSON.parse(readFileSync(filePath, 'utf8')), error: false };
  } catch {
    return { exists: true, data: null, error: true };
  }
}

let sqliteModulePromise = null;
async function loadSqliteDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import('node:sqlite')
      .then((mod) => mod?.DatabaseSync ?? null)
      .catch(() => null);
  }
  return sqliteModulePromise;
}

function readCodexLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at) {
  const dbPath = join(cockpitDir, 'codex_local_access_logs.sqlite');
  if (!DatabaseSync || !existsSync(dbPath)) return { available: false };

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_usage_v1_buckets' LIMIT 1",
    ).get();
    if (!hasTable) return { available: false };

    const maxRow = db.prepare('SELECT MAX(timestamp) AS max_ts FROM request_usage_v1_buckets WHERE timestamp <= ?').get(Math.max(at, Math.floor(at / 1000) * 1000));
    const fallbackMax = Number.isFinite(Number(maxRow?.max_ts)) && Number(maxRow.max_ts) > 0
      ? Number(maxRow.max_ts)
      : Number(db.prepare('SELECT MAX(timestamp) AS max_ts FROM request_usage_v1_buckets').get()?.max_ts);
    const isSeconds = Number.isFinite(fallbackMax) && fallbackMax > 0 && fallbackMax < 1e12;
    const todayThreshold = isSeconds ? Math.floor(startTodayMs / 1000) : startTodayMs;
    const weekThreshold = isSeconds ? Math.floor(start7dMs / 1000) : start7dMs;
    const maxThreshold = isSeconds ? Math.floor(at / 1000) : at;

    const bucketCols = db.prepare('PRAGMA table_info(request_usage_v1_buckets)').all();
    const hasInputTokens = bucketCols.some((c) => c?.name === 'input_tokens');
    const inputExpr = hasInputTokens
      ? 'COALESCE(SUM(CASE WHEN timestamp >= ? THEN input_tokens ELSE 0 END), 0) AS today_input_tokens,'
      : '0 AS today_input_tokens,';
    const sqlParams = hasInputTokens
      ? [todayThreshold, todayThreshold, todayThreshold, todayThreshold, todayThreshold, weekThreshold, maxThreshold]
      : [todayThreshold, todayThreshold, todayThreshold, todayThreshold, weekThreshold, maxThreshold];

    const rows = db.prepare(`
      SELECT
        CASE WHEN account_id LIKE 'codex\\_apikey\\_%' ESCAPE '\\' OR account_id LIKE 'api-key-%' THEN 'api_key' ELSE 'oauth' END AS kind,
        COALESCE(SUM(CASE WHEN timestamp >= ? THEN total_tokens ELSE 0 END), 0) AS today_total_tokens,
        ${inputExpr}
        COALESCE(SUM(CASE WHEN timestamp >= ? THEN cached_tokens ELSE 0 END), 0) AS today_cached_tokens,
        COALESCE(SUM(CASE WHEN timestamp >= ? THEN request_count ELSE 0 END), 0) AS today_request_count,
        COALESCE(SUM(CASE WHEN timestamp >= ? THEN failure_count ELSE 0 END), 0) AS today_failure_count,
        COALESCE(SUM(total_tokens), 0) AS week_total_tokens
      FROM request_usage_v1_buckets
      WHERE timestamp >= ? AND timestamp <= ?
      GROUP BY kind
    `).all(...sqlParams);

    let todayOauthTokens = 0;
    let todayApiKeyTokens = 0;
    let todayInputTokens = 0;
    let todayCachedTokens = 0;
    let todayRequests = 0;
    let todayFailures = 0;
    let weekOauthTokens = 0;
    let weekApiKeyTokens = 0;

    for (const row of rows) {
      const todayTotal = safeNonNeg(row?.today_total_tokens);
      const weekTotal = safeNonNeg(row?.week_total_tokens);
      if (row?.kind === 'api_key') {
        todayApiKeyTokens += todayTotal;
        weekApiKeyTokens += weekTotal;
      } else {
        todayOauthTokens += todayTotal;
        weekOauthTokens += weekTotal;
      }
      if (hasInputTokens) todayInputTokens += safeNonNeg(row?.today_input_tokens);
      todayCachedTokens += safeNonNeg(row?.today_cached_tokens);
      todayRequests += safeNonNeg(row?.today_request_count);
      todayFailures += safeNonNeg(row?.today_failure_count);
    }

    const todayTotalTokens = Math.round(todayOauthTokens + todayApiKeyTokens);
    const weekTotalTokens = Math.round(weekOauthTokens + weekApiKeyTokens);
    const todayInputTokensRounded = hasInputTokens ? Math.round(todayInputTokens) : null;
    const todayCachedTokensRounded = Math.round(todayCachedTokens);
    const todayCacheHitRate = todayInputTokensRounded !== null && todayInputTokensRounded > 0
      ? Math.max(0, Math.min(1, Math.round((todayCachedTokensRounded / todayInputTokensRounded) * 1000) / 1000))
      : null;

    return {
      available: true,
      partial: false,
      source: 'cockpit_codex_logs',
      todayTotalTokens,
      todayOauthTokens: Math.round(todayOauthTokens),
      todayApiKeyTokens: Math.round(todayApiKeyTokens),
      todayInputTokens: todayInputTokensRounded,
      todayCachedTokens: todayCachedTokensRounded,
      todayCacheHitRate,
      todayRequests: Math.round(todayRequests),
      todayFailures: Math.round(todayFailures),
      weekTotalTokens,
      weekOauthTokens: Math.round(weekOauthTokens),
      weekApiKeyTokens: Math.round(weekApiKeyTokens),
      avgDailyTokens: Math.round(weekTotalTokens / 7),
      updatedAt: at,
    };
  } catch {
    return { available: false, partial: true };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function resolveScanString(strings, idx) {
  if (!Array.isArray(strings) || !Number.isInteger(idx) || idx <= 0 || idx > strings.length) return '';
  const value = strings[idx - 1];
  return typeof value === 'string' ? value.trim() : '';
}

const NUMERIC_MODEL_ENUM_RE = /^\d+$/;

function classifyScanModel(modelName, modelRegistry = null, memo = null) {
  const raw = String(modelName ?? '').trim();
  if (!raw || NUMERIC_MODEL_ENUM_RE.test(raw)) return 'other';
  if (memo && memo.has(raw)) return memo.get(raw);
  const entry = resolveUsageModelEntry(modelRegistry || DEFAULT_MODEL_REGISTRY, raw);
  let bucket = 'other';
  if (entry) {
    if (entry.matched && entry.id) {
      bucket = entry.id;
    } else {
      const lower = raw.toLowerCase();
      if (lower.includes('neon')) bucket = 'neon';
      else if (lower.includes('helium')) bucket = 'helium';
      else bucket = entry.id || 'other';
    }
  }
  if (memo) memo.set(raw, bucket);
  return bucket;
}

function buildUsageModelMeta(bucket, modelRegistry = null, heliumMultiplier = DEFAULT_QUOTA_CALIBRATION.agyHeliumMultiplier) {
  const reg = modelRegistry && Array.isArray(modelRegistry.models) ? modelRegistry : DEFAULT_MODEL_REGISTRY;
  const matched = reg.models.find((m) => m.id === bucket || m.legacyKey === bucket);
  if (matched) {
    let weight = Number.isFinite(matched.costWeight) ? matched.costWeight : 1;
    if (matched.id === 'helium' && Number.isFinite(heliumMultiplier) && heliumMultiplier > 0) {
      weight = Math.round((1 / heliumMultiplier) * 10000) / 10000;
    }
    return { label: matched.label || bucket, weight };
  }
  if (bucket === 'other') return { label: '其他', weight: 1 };
  return { label: bucket, weight: 1 };
}

function statDbWithWal(filePath, hasWal = true) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    let walMtimeMs = 0;
    let walSize = 0;
    if (hasWal) {
      try {
        const walSt = statSync(`${filePath}-wal`);
        if (walSt.isFile()) {
          walMtimeMs = walSt.mtimeMs;
          walSize = walSt.size;
        }
      } catch { /* No WAL sidecar file. */ }
    }
    return {
      dbMtimeMs: st.mtimeMs,
      dbSize: st.size,
      walMtimeMs,
      walSize,
      effectiveMtimeMs: Math.max(st.mtimeMs, walMtimeMs),
    };
  } catch {
    return null;
  }
}

function sameDbSig(a, b) {
  return Boolean(
    a && b
    && a.dbMtimeMs === b.dbMtimeMs
    && a.dbSize === b.dbSize
    && a.walMtimeMs === b.walMtimeMs
    && a.walSize === b.walSize,
  );
}

function readProtoVarint(buf, offset, end = buf.length) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < end) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { val: result, pos };
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function bigToSafeNonNeg(big) {
  if (big < 0n || big > MAX_SAFE_BIG) return null;
  return Number(big);
}

function skipAndCollectProtoFields(buf, start, end, wantSet = null) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const tag = readProtoVarint(buf, pos, end);
    if (!tag) return null;
    pos = tag.pos;
    const fieldNumBig = tag.val >> 3n;
    const wireType = Number(tag.val & 0x7n);
    if (fieldNumBig <= 0n || fieldNumBig > MAX_SAFE_BIG) return null;
    const f = Number(fieldNumBig);
    if (wireType === 0) {
      const v = readProtoVarint(buf, pos, end);
      if (!v) return null;
      pos = v.pos;
      if (!wantSet || wantSet.has(f)) {
        const num = bigToSafeNonNeg(v.val);
        out.push({ f, w: 0, v: num });
      }
    } else if (wireType === 1) {
      if (pos + 8 > end) return null;
      pos += 8;
    } else if (wireType === 2) {
      const len = readProtoVarint(buf, pos, end);
      if (!len) return null;
      pos = len.pos;
      const n = bigToSafeNonNeg(len.val);
      if (n === null || pos + n > end) return null;
      if (!wantSet || wantSet.has(f)) {
        out.push({ f, w: 2, start: pos, end: pos + n });
      }
      pos += n;
    } else if (wireType === 5) {
      if (pos + 4 > end) return null;
      pos += 4;
    } else {
      return null;
    }
  }
  return out;
}

function toProtoBuffer(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function parseUsageSubmessage(buf, start, end) {
  const items = skipAndCollectProtoFields(buf, start, end, null);
  if (!items) return null;
  let inputTokens = 0;
  let totalOutFallback = 0;
  let cacheReadTokens = 0;
  let thinkingTokens = 0;
  let outputTokens = 0;
  const cacheWriteTokens = 0;
  let hasAny = false;
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it.w !== 0) continue;
    const val = it.v ?? 0;
    if (it.f === 2) { inputTokens = val; hasAny = true; }
    else if (it.f === 3) { totalOutFallback = val; hasAny = true; }
    else if (it.f === 5) { cacheReadTokens = val; hasAny = true; }
    else if (it.f === 9) { thinkingTokens = val; hasAny = true; }
    else if (it.f === 10) { outputTokens = val; hasAny = true; }
  }
  if (!hasAny) return null;
  if (outputTokens === 0 && thinkingTokens === 0 && totalOutFallback > 0) {
    outputTokens = totalOutFallback;
  }
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens };
}

function parseStepTimestampMs(raw) {
  const buf = toProtoBuffer(raw);
  if (!buf || buf.length === 0) return null;
  const items = skipAndCollectProtoFields(buf, 0, buf.length, PROTO_TS_WANT);
  if (!items) return null;
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it.w !== 2) continue;
    const sub = skipAndCollectProtoFields(buf, it.start, it.end, PROTO_TSN_WANT);
    if (!sub) continue;
    let sec = null;
    let nanos = 0;
    for (let j = 0; j < sub.length; j += 1) {
      const s = sub[j];
      if (s.w !== 0) continue;
      if (s.f === 1) sec = s.v;
      else if (s.f === 2) nanos = s.v ?? 0;
    }
    if (sec !== null && sec >= MIN_VALID_EPOCH_SEC && sec <= MAX_VALID_EPOCH_SEC) {
      return sec * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return null;
}

function parseGenMetadataRecord(raw, fallbackConvId = '') {
  const buf = toProtoBuffer(raw);
  if (!buf || buf.length === 0) return { ok: false };
  const top = skipAndCollectProtoFields(buf, 0, buf.length, PROTO_TOP_WANT);
  if (!top) return { ok: false };

  let stepIdx = null;
  let f1 = null;
  for (let i = 0; i < top.length; i += 1) {
    const it = top[i];
    if (it.f === 2 && stepIdx === null) {
      if (it.w === 2) {
        const first = readProtoVarint(buf, it.start, it.end);
        if (first) stepIdx = bigToSafeNonNeg(first.val);
      } else if (it.w === 0) {
        stepIdx = it.v;
      }
    } else if (it.f === 1 && it.w === 2) {
      f1 = it;
    }
  }
  if (!f1) return { ok: false };

  const f1Items = skipAndCollectProtoFields(buf, f1.start, f1.end, PROTO_F1_WANT);
  if (!f1Items) return { ok: false };

  let usage = null;
  let usageMalformed = false;
  let f17 = null;
  let model = '';
  let label = '';
  let modelEnum = '';
  let requestId = '';
  let cascadeId = fallbackConvId;

  for (let i = 0; i < f1Items.length; i += 1) {
    const it = f1Items[i];
    if (it.f === 4 && it.w === 2 && !usage) {
      const parsedUsage = parseUsageSubmessage(buf, it.start, it.end);
      if (parsedUsage) usage = parsedUsage;
      else usageMalformed = true;
    } else if (it.f === 17 && it.w === 2) {
      f17 = it;
    } else if (it.f === 19 && it.w === 2) {
      model = buf.subarray(it.start, it.end).toString('utf8').trim();
    } else if (it.f === 21 && it.w === 2) {
      label = buf.subarray(it.start, it.end).toString('utf8').trim();
    } else if (it.f === 20 && it.w === 2) {
      const kv = skipAndCollectProtoFields(buf, it.start, it.end, PROTO_KV_WANT);
      if (!kv) continue;
      let k = '';
      let v = '';
      for (let j = 0; j < kv.length; j += 1) {
        const pair = kv[j];
        if (pair.w !== 2) continue;
        if (pair.f === 1) k = buf.subarray(pair.start, pair.end).toString('utf8');
        else if (pair.f === 2) v = buf.subarray(pair.start, pair.end).toString('utf8').trim();
      }
      if (k === 'request_id' && v) requestId = v;
      else if (k === 'cascade_id' && v) cascadeId = v;
      else if (k === 'model_enum' && v) modelEnum = v;
    }
  }

  if (!usage && f17) {
    const s17 = skipAndCollectProtoFields(buf, f17.start, f17.end, PROTO_F17_WANT);
    if (s17) {
      for (let i = 0; i < s17.length; i += 1) {
        const u2 = s17[i];
        if (u2.w === 2) {
          usage = parseUsageSubmessage(buf, u2.start, u2.end);
          if (usage) break;
        }
      }
    }
  }

  if (!usage) return usageMalformed ? { ok: false } : { ok: true, skip: true };

  return {
    ok: true,
    skip: false,
    stepIdx,
    usage,
    modelName: model || label || modelEnum || '',
    requestId,
    cascadeId,
  };
}

function collectAgyLiveDbFiles(roots, start7dMs) {
  if (!Array.isArray(roots) || roots.length === 0) return { anyRootExists: false, files: [] };
  const seen = new Set();
  const files = [];
  let anyRootExists = false;

  const pushIfRecent = (dbPath, fileName, entryNames) => {
    const absPath = resolve(dbPath);
    if (seen.has(absPath)) return;
    seen.add(absPath);
    const hasWal = entryNames.has(`${fileName}-wal`);
    const sig = statDbWithWal(absPath, hasWal);
    if (!sig || sig.effectiveMtimeMs < start7dMs) return;
    files.push({
      path: absPath,
      uuid: fileName.slice(0, -3),
      sig,
    });
  };

  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    let entries = [];
    try { entries = readdirSync(rawRoot, { withFileTypes: true }); } catch { continue; }
    anyRootExists = true;
    const rootNames = new Set(entries.map((entry) => entry.name));
    for (const entry of entries) {
      if (entry.isFile() && DB_FILE_RE.test(entry.name)) {
        pushIfRecent(join(rawRoot, entry.name), entry.name, rootNames);
      } else if (entry.isDirectory()) {
        const convDir = join(rawRoot, entry.name, 'conversations');
        let convFiles = [];
        try { convFiles = readdirSync(convDir); } catch { continue; }
        const convNames = new Set(convFiles);
        for (const name of convFiles) {
          if (!DB_FILE_RE.test(name)) continue;
          pushIfRecent(join(convDir, name), name, convNames);
        }
      }
    }
  }
  return { anyRootExists, files };
}

function pruneRecordsBefore(records, start7dMs) {
  for (const [k, rec] of records) {
    if (rec.tsMs < start7dMs) records.delete(k);
  }
}

function scanAgyLiveDbs(DatabaseSync, agySessionDirs, {
  startTodayMs,
  start7dMs,
  at,
  state = null,
  cacheMaxTsByConv = null,
  modelRegistry = null,
  modelMemo = null,
} = {}) {
  const empty = { anyRootExists: false, usedAny: false, partial: false, liveByConv: new Map(), aliasToConv: new Map() };
  if (!DatabaseSync || !Array.isArray(agySessionDirs) || agySessionDirs.length === 0) return empty;

  const { anyRootExists, files } = collectAgyLiveDbFiles(agySessionDirs, start7dMs);
  if (!anyRootExists) return empty;

  const activeState = state ?? createAgyLiveScannerState();
  const seenPaths = new Set();
  let partial = false;
  let usedAny = false;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    seenPaths.add(file.path);
    const prev = activeState.files.get(file.path);

    // Cold-start fast path: skip historical DBs already covered by Cockpit scan-cache-v6.
    if (
      !prev
      && cacheMaxTsByConv
      && cacheMaxTsByConv.has(file.uuid)
      && file.sig.effectiveMtimeMs < startTodayMs
      && file.sig.effectiveMtimeMs <= cacheMaxTsByConv.get(file.uuid) + CACHE_MTIME_TOLERANCE_MS
    ) {
      continue;
    }

    if (prev && sameDbSig(prev, file.sig)) {
      pruneRecordsBefore(prev.records, start7dMs);
      if (prev.hadError) partial = true;
      continue;
    }

    let db = null;
    try {
      db = new DatabaseSync(file.path, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 500');

      const hasGm = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata' LIMIT 1",
      ).get();
      if (!hasGm) {
        activeState.files.set(file.path, {
          ...file.sig,
          lastIdx: -1,
          maxIdx: -1,
          convId: file.uuid,
          aliases: new Set(),
          records: new Map(),
          hadError: false,
        });
        continue;
      }

      const maxRow = db.prepare('SELECT MAX(idx) AS max_idx FROM gen_metadata').get();
      const rawMax = maxRow?.max_idx;
      const maxIdx = rawMax === null || rawMax === undefined ? null : Number(rawMax);
      const isValidMax = maxIdx !== null && Number.isFinite(maxIdx);

      const shouldReset = Boolean(
        prev && (
          !isValidMax
          || maxIdx < prev.lastIdx
          || file.sig.dbSize < prev.dbSize
        ),
      );

      let nextLastIdx = (!prev || shouldReset) ? -1 : prev.lastIdx;
      const nextRecords = (!prev || shouldReset) ? new Map() : new Map(prev.records);
      let convId = (!prev || shouldReset) ? file.uuid : (prev.convId || file.uuid);
      const aliases = (!prev || shouldReset) ? new Set() : new Set(prev.aliases);
      let fileHadError = (!prev || shouldReset) ? false : Boolean(prev.hadError);

      const hasSteps = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get(),
      );
      const stepStmt = hasSteps ? db.prepare('SELECT metadata FROM steps WHERE idx = ?') : null;

      const rows = isValidMax
        ? db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').all(nextLastIdx)
        : [];

      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const row = rows[rIdx];
        const rowIdxNum = Number(row?.idx);
        if (Number.isFinite(rowIdxNum) && rowIdxNum > nextLastIdx) {
          nextLastIdx = rowIdxNum;
        }
        const parsed = parseGenMetadataRecord(row?.data, convId);
        if (!parsed.ok) {
          fileHadError = true;
          partial = true;
          continue;
        }
        if (parsed.skip) continue;

        let tsMs = null;
        if (stepStmt && parsed.stepIdx !== null) {
          const stepRow = stepStmt.get(parsed.stepIdx);
          if (stepRow?.metadata) tsMs = parseStepTimestampMs(stepRow.metadata);
        }
        if (tsMs === null) {
          fileHadError = true;
          partial = true;
          continue;
        }

        if (parsed.cascadeId) {
          convId = parsed.cascadeId;
          if (file.uuid && file.uuid !== convId) aliases.add(file.uuid);
        }

        if (tsMs < start7dMs) continue;

        const { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens } = parsed.usage;
        const tokens = inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens;
        const bucket = classifyScanModel(parsed.modelName, modelRegistry, modelMemo);
        const recKey = parsed.requestId
          ? `req:${parsed.requestId}`
          : `ci:${convId}:${rowIdxNum}`;
        const existing = nextRecords.get(recKey);
        if (!existing || tokens >= existing.tokens) {
          nextRecords.set(recKey, { tsMs, bucket, modelName: parsed.modelName || '', tokens, inputTokens, cacheReadTokens, cacheWriteTokens });
        }
      }

      pruneRecordsBefore(nextRecords, start7dMs);
      activeState.files.set(file.path, {
        ...file.sig,
        lastIdx: nextLastIdx,
        maxIdx: isValidMax ? maxIdx : -1,
        convId,
        aliases,
        records: nextRecords,
        hadError: fileHadError,
      });
    } catch {
      // Lock/busy/permission/corrupt DB: preserve previous cursor & records and retry next round.
      partial = true;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  // Prune files deleted or aged past 7 days.
  for (const cachedPath of activeState.files.keys()) {
    if (!seenPaths.has(cachedPath)) {
      activeState.files.delete(cachedPath);
    }
  }

  const liveByConv = new Map();
  const aliasToConv = new Map();
  for (const entry of activeState.files.values()) {
    if (entry.records.size === 0 && !entry.hadError) continue;
    const convId = entry.convId || '__unknown__';
    let target = liveByConv.get(convId);
    if (!target) {
      target = { records: new Map(), totalTokens: 0, hadError: false };
      liveByConv.set(convId, target);
    }
    if (entry.hadError) target.hadError = true;
    for (const [alias] of entry.aliases.entries()) {
      aliasToConv.set(alias, convId);
    }
    for (const [recKey, rec] of entry.records) {
      if (rec.tsMs < start7dMs || rec.tsMs > at) continue;
      const prevRec = target.records.get(recKey);
      if (!prevRec || rec.tokens > prevRec.tokens) {
        if (prevRec) target.totalTokens -= prevRec.tokens;
        target.records.set(recKey, rec);
        target.totalTokens += rec.tokens;
      }
      usedAny = true;
    }
  }

  return { anyRootExists, usedAny, partial, liveByConv, aliasToConv };
}

function collectScanCacheFiles(cockpitDir, usageDir, start7dMs) {
  const dirs = [
    usageDir,
    join(usageDir, 'cli_cache'),
    join(usageDir, 'orca_cache'),
    join(cockpitDir, 'cli_cache'),
    join(cockpitDir, 'orca_cache'),
  ];
  const seen = new Set();
  const files = [];
  for (const dir of dirs) {
    let entries = [];
    try { entries = readdirSync(dir); } catch { continue; }
    const entryNames = new Set(entries);
    for (const name of entries) {
      if (!SCAN_CACHE_FILE_RE.test(name)) continue;
      const fullPath = join(dir, name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      const sig = statDbWithWal(fullPath, entryNames.has(`${name}-wal`));
      if (sig && sig.effectiveMtimeMs >= start7dMs) {
        files.push({ path: fullPath, sig });
      }
    }
  }
  return files;
}

/**
 * Extract Antigravity token records from a scan-cache-v6 SQLite payload.
 * Cockpit schema nests `t`/`g` inside `obj.entry`; flat `{ strings, t, g }` is also accepted.
 * Tuple layout (12-tuple `t` preferred over 14-tuple `g`):
 * [0]=ts, [1]=friendly_idx, [2]=enum_idx, [3]=resp_idx, [4]=prov_idx,
 * [5]=msg_hash_hi/exact_turns, [6]=msg_hash_lo/est_turns,
 * [7]=input, [8]=output, [9]=thinking, [10]=cache_read, [11]=cache_write.
 */
function parseScanCachePayloadByConv(obj, convMap, maxTsByConv, convId = '', { start7dMs = -Infinity, at = Infinity, modelRegistry = null, modelMemo = null } = {}) {
  if (!obj || typeof obj !== 'object') return false;
  const strings = Array.isArray(obj.strings) ? obj.strings : [];
  const container = obj.entry && typeof obj.entry === 'object' ? obj.entry : obj;
  const tRows = Array.isArray(container.t) ? container.t : [];
  const gRows = Array.isArray(container.g) ? container.g : [];
  const useT = tRows.length > 0;
  const rows = useT ? tRows : gRows;
  if (!rows.length) return false;

  const stableConvId = String(convId || obj.conversationId || obj.id || container.conversationId || container.id || '').trim();
  const groupKey = stableConvId || '__anon__';
  let parsedAny = false;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < (useT ? 12 : 14)) continue;
    const tsMs = normalizeEpochMs(row[0]);
    if (tsMs === null) continue;
    if (tsMs < start7dMs || tsMs > at) continue;
    const modelName = resolveScanString(strings, row[3])
      || resolveScanString(strings, row[1])
      || resolveScanString(strings, row[2])
      || '';
    const inputTokens = safeNonNeg(row[7]);
    const cacheReadTokens = safeNonNeg(row[10]);
    const cacheWriteTokens = safeNonNeg(row[11]);
    const tokens = inputTokens
      + safeNonNeg(row[8])
      + safeNonNeg(row[9])
      + cacheReadTokens
      + cacheWriteTokens;
    // Cross-replica stable key: no filePath and no volatile row index i.
    const bucket = classifyScanModel(modelName, modelRegistry, modelMemo);
    const key = useT
      ? `t:${row[5]}:${row[6]}`
      : (stableConvId
          ? `g:${stableConvId}:${tsMs}:${row[5]}:${row[6]}:${bucket}`
          : `g:${tsMs}:${row[5]}:${row[6]}:${bucket}`);
    let bucketMap = convMap.get(groupKey);
    if (!bucketMap) {
      bucketMap = new Map();
      convMap.set(groupKey, bucketMap);
    }
    const prev = bucketMap.get(key);
    if (!prev || tokens > prev.tokens) {
      bucketMap.set(key, { tsMs, bucket, modelName, tokens, inputTokens, cacheReadTokens, cacheWriteTokens, isTKey: useT });
    }
    if (stableConvId) {
      const prevMax = maxTsByConv.get(stableConvId) ?? -Infinity;
      if (tsMs > prevMax) maxTsByConv.set(stableConvId, tsMs);
    }
    parsedAny = true;
  }
  return parsedAny;
}

function decodePayloadText(val) {
  if (typeof val === 'string') return val;
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
  }
  return null;
}

function readScanCacheSqlite(DatabaseSync, filePath, windowBounds) {
  const convMap = new Map();
  const maxTsByConv = new Map();
  let db = null;
  let sawAny = false;
  let failed = false;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all();
    const tableNames = tables.map((t) => t?.name).filter(Boolean);
    const hasConvTable = tableNames.includes('conversation');

    if (hasConvTable) {
      try {
        const rows = db.prepare('SELECT id, payload FROM conversation').all();
        for (let i = 0; i < rows.length; i += 1) {
          const text = decodePayloadText(rows[i]?.payload);
          if (!text || text[0] !== '{') continue;
          try {
            const parsed = JSON.parse(text);
            const convId = rows[i]?.id !== undefined && rows[i]?.id !== null ? String(rows[i].id) : '';
            if (parseScanCachePayloadByConv(parsed, convMap, maxTsByConv, convId, windowBounds)) sawAny = true;
          } catch { failed = true; }
        }
        return { sawAny, failed, convMap, maxTsByConv };
      } catch { /* fall through to generic scan */ }
    }

    for (const tableName of tableNames) {
      if (tableName === 'auxiliary') continue;
      let cols = [];
      try { cols = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all(); } catch { failed = true; continue; }
      const candidateCols = cols
        .map((c) => c?.name)
        .filter((name) => typeof name === 'string' && name.length > 0);
      if (!candidateCols.length) continue;

      let rows = [];
      try {
        rows = db.prepare(`SELECT ${candidateCols.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)}`).all();
      } catch { failed = true; continue; }

      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const row = rows[rIdx];
        for (const col of candidateCols) {
          const raw = decodePayloadText(row?.[col]);
          if (!raw) continue;
          const trimmed = raw.trim();
          if (!trimmed.startsWith('{') || (!trimmed.includes('"t"') && !trimmed.includes('"g"'))) continue;
          try {
            const parsed = JSON.parse(trimmed);
            const convId = row?.id !== undefined && row?.id !== null ? String(row.id) : '';
            if (parseScanCachePayloadByConv(parsed, convMap, maxTsByConv, convId, windowBounds)) sawAny = true;
          } catch { failed = true; }
        }
      }
    }
  } catch {
    return { sawAny: false, failed: true, convMap, maxTsByConv };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return { sawAny, failed, convMap, maxTsByConv };
}

function mergeCachedConvMaps(targetConvMap, targetMaxTs, fileEntry) {
  for (const [convId, maxTs] of fileEntry.maxTsByConv) {
    const prev = targetMaxTs.get(convId) ?? -Infinity;
    if (maxTs > prev) targetMaxTs.set(convId, maxTs);
  }
  for (const [convId, entries] of fileEntry.convMap) {
    let dest = targetConvMap.get(convId);
    if (!dest) {
      dest = new Map();
      targetConvMap.set(convId, dest);
    }
    for (const [key, rec] of entries) {
      const prev = dest.get(key);
      if (!prev || rec.tokens > prev.tokens) dest.set(key, rec);
    }
  }
}

function readAgyLocalUsage(DatabaseSync, cockpitDir, agySessionDirs, startTodayMs, start7dMs, at, state = null, modelRegistry = null, calibration = DEFAULT_QUOTA_CALIBRATION) {
  const hasCockpitDir = Boolean(cockpitDir && typeof cockpitDir === 'string' && existsSync(cockpitDir));
  const usageDir = hasCockpitDir ? join(cockpitDir, 'antigravity_token_usage') : null;
  const todayKey = localDateKey(at);

  const todayFile = usageDir ? readJsonFileSafe(join(usageDir, 'account-overview-v1-today.json')) : { exists: false, data: null, error: false };
  const weekFile = usageDir ? readJsonFileSafe(join(usageDir, 'account-overview-v1-7d.json')) : { exists: false, data: null, error: false };
  const todayJson = todayFile.data;
  const weekJson = weekFile.data;
  let partial = Boolean(todayFile.error || weekFile.error);

  const exactToday = todayJson?.day === todayKey ? todayJson?.kpi?.exact : null;
  const overviewToday = exactToday ? readFiniteNonNeg(exactToday.totalTokens) : null;
  const overviewTodayInput = exactToday ? readFiniteNonNeg(exactToday.inputTokens) : null;
  const overviewTodayCacheRead = exactToday ? readFiniteNonNeg(exactToday.cacheReadTokens) : null;
  const overviewTodayCacheWrite = exactToday ? readFiniteNonNeg(exactToday.cacheWriteTokens) : null;
  // Require day === todayKey on 7d overview as well so stale overviews never inflate totals via Math.max.
  const overviewWeek = weekJson?.day === todayKey ? readFiniteNonNeg(weekJson?.kpi?.exact?.totalTokens) : null;

  const scanCacheByConv = new Map();
  const cacheMaxTsByConv = new Map();
  const modelMemo = new Map();
  const labelMemo = new Map();
  let scanParsedAny = false;
  if (DatabaseSync && hasCockpitDir && usageDir) {
    const scanFiles = collectScanCacheFiles(cockpitDir, usageDir, start7dMs);
    const seenScanPaths = new Set();
    const scanCacheState = state?.scanCaches ?? null;
    for (let i = 0; i < scanFiles.length; i += 1) {
      const file = scanFiles[i];
      seenScanPaths.add(file.path);
      const cached = scanCacheState?.get(file.path);
      if (
        cached
        && sameDbSig(cached, file.sig)
        && cached.minWindowStartMs <= start7dMs
        && cached.maxWindowAt >= at
      ) {
        if (cached.sawAny) scanParsedAny = true;
        if (cached.failed) partial = true;
        mergeCachedConvMaps(scanCacheByConv, cacheMaxTsByConv, cached);
        continue;
      }
      const res = readScanCacheSqlite(DatabaseSync, file.path, { start7dMs, at: Infinity, modelRegistry, modelMemo });
      if (res.sawAny) scanParsedAny = true;
      if (res.failed) partial = true;
      const entry = {
        ...file.sig,
        minWindowStartMs: start7dMs,
        maxWindowAt: Infinity,
        sawAny: res.sawAny,
        failed: res.failed,
        convMap: res.convMap,
        maxTsByConv: res.maxTsByConv,
      };
      if (scanCacheState) scanCacheState.set(file.path, entry);
      mergeCachedConvMaps(scanCacheByConv, cacheMaxTsByConv, entry);
    }
    if (scanCacheState) {
      for (const cachedPath of scanCacheState.keys()) {
        if (!seenScanPaths.has(cachedPath)) scanCacheState.delete(cachedPath);
      }
    }
  }

  const liveRes = scanAgyLiveDbs(DatabaseSync, agySessionDirs, {
    startTodayMs,
    start7dMs,
    at,
    state,
    cacheMaxTsByConv,
    modelRegistry,
    modelMemo,
  });
  if (liveRes.partial) partial = true;
  if (state) state.dayKey = todayKey;

  if (overviewToday === null && overviewWeek === null && !scanParsedAny && !liveRes.usedAny) {
    return { available: false, ...(partial ? { partial: true } : {}) };
  }

  // Fuse per cascade_id so conversations present in both live DB and scan-cache-v6 are never double-counted.
  const overriddenConvs = new Set();
  const winningLiveConvs = new Set();
  for (const [convId, live] of liveRes.liveByConv) {
    let cachedConvTokens = 0;
    const cachedEntries = scanCacheByConv.get(convId);
    if (cachedEntries) {
      for (const entry of cachedEntries.values()) {
        if (entry.tsMs >= start7dMs && entry.tsMs <= at) cachedConvTokens += entry.tokens;
      }
    }
    if (!live.hadError || live.totalTokens >= cachedConvTokens) {
      winningLiveConvs.add(convId);
      overriddenConvs.add(convId);
    }
  }
  for (const [alias, convId] of liveRes.aliasToConv) {
    if (winningLiveConvs.has(convId)) overriddenConvs.add(alias);
  }

  let scanTodayTotal = 0;
  let scanTodayInput = 0;
  let scanTodayCacheRead = 0;
  let scanTodayCacheWrite = 0;
  let todayNeonTokens = 0;
  let todayHeliumTokens = 0;
  let todayOtherTokens = 0;
  let scanWeekTotal = 0;
  let weekNeonTokens = 0;
  let weekHeliumTokens = 0;
  const todayBucketTokens = new Map();
  const weekBucketTokens = new Map();
  const bucketLabels = new Map();
  let liveContributed = false;

  const accumulate = (entry) => {
    if (entry.tsMs < start7dMs || entry.tsMs > at) return;
    scanWeekTotal += entry.tokens;
    const effBucket = entry.bucket || (entry.modelName ? classifyScanModel(entry.modelName, modelRegistry, modelMemo) : 'other');
    if (effBucket === 'neon') weekNeonTokens += entry.tokens;
    else if (effBucket === 'helium') weekHeliumTokens += entry.tokens;
    weekBucketTokens.set(effBucket, (weekBucketTokens.get(effBucket) || 0) + entry.tokens);

    if (entry.tsMs >= startTodayMs) {
      scanTodayTotal += entry.tokens;
      scanTodayInput += entry.inputTokens || 0;
      scanTodayCacheRead += entry.cacheReadTokens || 0;
      scanTodayCacheWrite += entry.cacheWriteTokens || 0;
      if (effBucket === 'neon') todayNeonTokens += entry.tokens;
      else if (effBucket === 'helium') todayHeliumTokens += entry.tokens;
      else todayOtherTokens += entry.tokens;
      todayBucketTokens.set(effBucket, (todayBucketTokens.get(effBucket) || 0) + entry.tokens);
      if (!bucketLabels.has(effBucket) && effBucket !== 'other' && entry.modelName && !NUMERIC_MODEL_ENUM_RE.test(entry.modelName)) {
        if (!labelMemo.has(entry.modelName)) {
          const meta = resolveUsageModelEntry(modelRegistry || DEFAULT_MODEL_REGISTRY, entry.modelName);
          labelMemo.set(entry.modelName, meta?.label || '');
        }
        const lbl = labelMemo.get(entry.modelName);
        if (lbl) bucketLabels.set(effBucket, lbl);
      }
    }
  };

  const liveDedup = new Map();
  for (const convId of winningLiveConvs) {
    const live = liveRes.liveByConv.get(convId);
    for (const [recKey, entry] of live.records) {
      if (entry.tsMs < start7dMs || entry.tsMs > at) continue;
      const prev = liveDedup.get(recKey);
      if (!prev || entry.tokens > prev.tokens) liveDedup.set(recKey, entry);
    }
  }
  for (const entry of liveDedup.values()) {
    liveContributed = true;
    accumulate(entry);
  }

  const seenGlobalTKeys = new Map();
  const cacheNonTEntries = [];
  for (const [convId, bucketMap] of scanCacheByConv) {
    if (overriddenConvs.has(convId)) continue;
    for (const [key, entry] of bucketMap) {
      if (entry.tsMs < start7dMs || entry.tsMs > at) continue;
      if (entry.isTKey) {
        const prev = seenGlobalTKeys.get(key);
        if (!prev || entry.tokens > prev.tokens) seenGlobalTKeys.set(key, entry);
      } else {
        cacheNonTEntries.push(entry);
      }
    }
  }
  for (const entry of seenGlobalTKeys.values()) accumulate(entry);
  for (let i = 0; i < cacheNonTEntries.length; i += 1) accumulate(cacheNonTEntries[i]);

  const useScanToday = overviewToday === null || scanTodayTotal > overviewToday;
  const todayTotalTokens = Math.round(useScanToday ? scanTodayTotal : overviewToday);
  let todayInputTokens = null;
  let todayCacheReadTokens = null;
  if (useScanToday) {
    todayInputTokens = Math.round(scanTodayInput + scanTodayCacheRead + scanTodayCacheWrite);
    todayCacheReadTokens = Math.round(scanTodayCacheRead);
  } else if (overviewTodayInput !== null && overviewTodayCacheRead !== null) {
    todayInputTokens = Math.round(overviewTodayInput + overviewTodayCacheRead + (overviewTodayCacheWrite ?? 0));
    todayCacheReadTokens = Math.round(overviewTodayCacheRead);
  }
  const todayCacheHitRate = todayInputTokens !== null && todayInputTokens > 0
    ? Math.max(0, Math.min(1, Math.round((todayCacheReadTokens / todayInputTokens) * 1000) / 1000))
    : null;

  const weekTotalTokens = Math.round(
    overviewWeek !== null
      ? (scanWeekTotal > overviewWeek ? scanWeekTotal : overviewWeek)
      : scanWeekTotal,
  );

  const cal = sanitizeQuotaCalibration(calibration);
  const mult = cal.agyHeliumMultiplier;
  const byModel = {};
  for (const [bucket, rawTok] of todayBucketTokens.entries()) {
    const tokens = Math.round(rawTok);
    const meta = buildUsageModelMeta(bucket, modelRegistry, mult);
    const label = bucketLabels.get(bucket) || meta.label;
    byModel[bucket] = {
      label,
      tokens,
      weight: meta.weight,
      equivalentTokens: Math.round(tokens * meta.weight),
    };
  }
  const todayNeonEquivalentTokens = Math.round(todayNeonTokens + todayHeliumTokens / mult);
  const weekNeonEquivalentTokens = Math.round(weekNeonTokens + weekHeliumTokens / mult);

  return {
    available: true,
    partial,
    source: liveContributed ? 'cockpit_agy_live_db' : 'cockpit_agy_usage',
    todayTotalTokens,
    todayInputTokens,
    todayCacheReadTokens,
    todayCacheHitRate,
    todayNeonTokens: Math.round(todayNeonTokens),
    todayHeliumTokens: Math.round(todayHeliumTokens),
    todayNeonEquivalentTokens,
    todayOtherTokens: Math.round(todayOtherTokens),
    byModel,
    weekTotalTokens,
    weekNeonTokens: Math.round(weekNeonTokens),
    weekHeliumTokens: Math.round(weekHeliumTokens),
    weekNeonEquivalentTokens,
    avgDailyTokens: Math.round(weekTotalTokens / 7),
    updatedAt: at,
  };
}

export async function readLocalTokenUsage({
  cockpitDir = null,
  agySessionDirs = null,
  now = Date.now,
  state = null,
  modelRegistry = null,
  calibration = DEFAULT_QUOTA_CALIBRATION,
} = {}) {
  const empty = { codex: { available: false }, antigravity: { available: false } };
  let hasCockpitDir = false;
  if (cockpitDir && typeof cockpitDir === 'string') {
    try { hasCockpitDir = existsSync(cockpitDir); } catch { hasCockpitDir = false; }
  }
  let hasAnyAgyDir = false;
  if (Array.isArray(agySessionDirs) && agySessionDirs.length > 0) {
    for (const dir of agySessionDirs) {
      if (typeof dir !== 'string' || !dir.trim()) continue;
      try { if (existsSync(dir)) { hasAnyAgyDir = true; break; } } catch { /* ignore */ }
    }
  }
  if (!hasCockpitDir && !hasAnyAgyDir) return empty;

  const DatabaseSync = await loadSqliteDatabaseSync();
  const at = typeof now === 'function' ? now() : (Number.isFinite(now) ? now : Date.now());
  const dNow = new Date(at);
  const startTodayMs = localStartOfDayMs(at);
  // DST-safe calendar arithmetic: 6 local calendar days before today 00:00.
  const start7dMs = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - 6, 0, 0, 0, 0).getTime();

  return {
    codex: hasCockpitDir
      ? readCodexLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at)
      : { available: false },
    antigravity: readAgyLocalUsage(DatabaseSync, hasCockpitDir ? cockpitDir : null, agySessionDirs, startTodayMs, start7dMs, at, state, modelRegistry, calibration),
  };
}

export function createLocalUsageReader({
  cockpitDir = null,
  agySessionDirs = null,
  now = Date.now,
  cacheTtlMs = 60_000,
  useWorkerThread = true,
  workerTimeoutMs = 25_000,
  scanFn = null,
} = {}) {
  let cachedAt = null;
  let cachedDayKey = null;
  let cachedResult = null;
  let lastScanStartedAt = null;
  let inFlight = null;
  let inFlightDayKey = null;
  let scanSeq = 0;
  let lastCommittedSeq = 0;
  let persistentWorker = null;
  let workerReqSeq = 0;
  const pendingWorkerReqs = new Map();
  const localScannerState = createAgyLiveScannerState();
  let disposed = false;

  function makeDayRolloverUsage() {
    return {
      codex: {
        available: false,
        stale: true,
        staleReason: 'day_rollover',
        todayTotalTokens: null,
        todayOauthTokens: null,
        todayApiKeyTokens: null,
        todayInputTokens: null,
        todayCachedTokens: null,
        todayCacheHitRate: null,
        todayRequests: null,
        todayFailures: null,
      },
      antigravity: {
        available: false,
        stale: true,
        staleReason: 'day_rollover',
        todayTotalTokens: null,
        todayNeonTokens: null,
        todayHeliumTokens: null,
        todayOtherTokens: null,
        todayInputTokens: null,
        todayCacheReadTokens: null,
        todayCacheHitRate: null,
      },
    };
  }

  function makeScanTimeoutUsage() {
    return {
      codex: { available: false, stale: true, staleReason: 'scan_timeout', partial: true },
      antigravity: { available: false, stale: true, staleReason: 'scan_timeout', partial: true },
    };
  }

  function markStale(base, at = now()) {
    const currentDayKey = localDateKey(at);
    // Cross-day rollover: NEVER report yesterday's cached usage as today's data.
    if (base && cachedDayKey && cachedDayKey !== currentDayKey) {
      return makeDayRolloverUsage();
    }
    if (!base) {
      return makeScanTimeoutUsage();
    }
    return {
      codex: { ...base.codex, stale: true, staleReason: 'scan_timeout' },
      antigravity: { ...base.antigravity, stale: true, staleReason: 'scan_timeout' },
    };
  }

  function resetPersistentWorker(err) {
    const worker = persistentWorker;
    persistentWorker = null;
    if (worker) {
      void worker.terminate().catch(() => {});
    }
    const pending = [...pendingWorkerReqs.values()];
    pendingWorkerReqs.clear();
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(err ?? new Error('USAGE_WORKER_RESET'));
    }
  }

  function ensurePersistentWorker() {
    if (persistentWorker) return persistentWorker;
    const worker = new Worker(USAGE_WORKER_URL, {
      workerData: { persistent: true },
    });
    worker.unref?.();
    worker.on('message', (msg) => {
      const reqId = msg?.id;
      const pending = pendingWorkerReqs.get(reqId);
      if (!pending) return;
      pendingWorkerReqs.delete(reqId);
      clearTimeout(pending.timer);
      if (msg?.ok && msg.result) pending.resolve(msg.result);
      else pending.reject(new Error(msg?.error || 'USAGE_WORKER_ERROR'));
    });
    worker.on('error', (err) => {
      if (persistentWorker === worker) resetPersistentWorker(err);
    });
    worker.on('exit', (code) => {
      if (persistentWorker === worker) resetPersistentWorker(new Error(`USAGE_WORKER_EXIT_${code}`));
    });
    persistentWorker = worker;
    return worker;
  }

  function runScanInWorker(dir, sessionDirs, at) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (disposed) {
        resolvePromise(markStale(cachedResult, at));
        return;
      }
      let worker = null;
      try {
        worker = ensurePersistentWorker();
      } catch (err) {
        rejectPromise(err);
        return;
      }
      const reqId = ++workerReqSeq;
      const effectiveTimeoutMs = cachedResult ? workerTimeoutMs : Math.max(workerTimeoutMs, 25_000);
      const timer = setTimeout(() => {
        if (!pendingWorkerReqs.has(reqId)) return;
        resetPersistentWorker(new Error('USAGE_WORKER_TIMEOUT'));
      }, effectiveTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pendingWorkerReqs.set(reqId, {
        timer,
        resolve: resolvePromise,
        reject: rejectPromise,
      });
      try {
        worker.postMessage({
          id: reqId,
          type: 'scan',
          cockpitDir: dir,
          agySessionDirs: Array.isArray(sessionDirs) ? sessionDirs : null,
          at,
        });
      } catch (err) {
        pendingWorkerReqs.delete(reqId);
        clearTimeout(timer);
        resetPersistentWorker(err);
      }
    });
  }

  function hasAnyReadableSource() {
    if (cockpitDir && typeof cockpitDir === 'string') {
      try { if (existsSync(cockpitDir)) return true; } catch { /* ignore */ }
    }
    if (Array.isArray(agySessionDirs) && agySessionDirs.length > 0) {
      for (const dir of agySessionDirs) {
        if (typeof dir !== 'string' || !dir.trim()) continue;
        try { if (existsSync(dir)) return true; } catch { /* ignore */ }
      }
    }
    return false;
  }

  async function read({ force = false } = {}) {
    const at = now();
    if (disposed) return markStale(cachedResult, at);
    const currentDayKey = localDateKey(at);
    const cacheValidSameDay = cachedResult && cachedAt !== null && cachedDayKey === currentDayKey;
    if (!force && cacheValidSameDay && (at - cachedAt) < cacheTtlMs) {
      return cachedResult;
    }
    if (inFlight && !force && inFlightDayKey === currentDayKey) return inFlight;

    const empty = { codex: { available: false }, antigravity: { available: false } };
    if (typeof scanFn !== 'function' && !hasAnyReadableSource()) return empty;

    lastScanStartedAt = at;
    const mySeq = ++scanSeq;
    const runner = typeof scanFn === 'function'
      ? Promise.resolve().then(() => scanFn({ cockpitDir, agySessionDirs, at, seq: mySeq }))
      : (useWorkerThread
          ? runScanInWorker(cockpitDir, agySessionDirs, at)
          : readLocalTokenUsage({ cockpitDir, agySessionDirs, now: () => at, state: localScannerState }));

    const task = runner
      .then((res) => {
        const finishAt = now();
        const finishDayKey = localDateKey(finishAt);
        if (disposed) return markStale(cachedResult, finishAt);
        if (finishDayKey !== currentDayKey) {
          // Cross-midnight completion: never commit yesterday's scan as today's valid cache.
          return makeDayRolloverUsage();
        }
        if (mySeq > lastCommittedSeq) {
          lastCommittedSeq = mySeq;
          cachedAt = finishAt;
          cachedDayKey = finishDayKey;
          cachedResult = res;
          return res;
        }
        if (cachedResult && cachedDayKey && cachedDayKey !== finishDayKey) {
          return makeDayRolloverUsage();
        }
        return cachedResult ?? res;
      })
      .catch(() => {
        const errAt = now();
        if (mySeq >= lastCommittedSeq) return markStale(cachedResult, errAt);
        const errDayKey = localDateKey(errAt);
        if (cachedResult && cachedDayKey && cachedDayKey !== errDayKey) return makeDayRolloverUsage();
        return cachedResult ?? makeScanTimeoutUsage();
      })
      .finally(() => {
        if (inFlight === task) {
          inFlight = null;
          inFlightDayKey = null;
        }
      });
    inFlight = task;
    inFlightDayKey = currentDayKey;
    return task;
  }

  function requestBackgroundRefresh({ minIntervalMs = AGY_USAGE_MANUAL_THROTTLE_MS, onComplete = null } = {}) {
    if (disposed || inFlight) return false;
    const at = now();
    if (lastScanStartedAt !== null && (at - lastScanStartedAt) < minIntervalMs) return false;
    void read({ force: true })
      .then((res) => {
        if (!disposed && typeof onComplete === 'function') onComplete(res);
      })
      .catch(() => {});
    return true;
  }

  function dispose() {
    disposed = true;
    resetPersistentWorker(new Error('USAGE_READER_DISPOSED'));
  }

  return { read, requestBackgroundRefresh, dispose };
}
