import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const DAY_MS = 86_400_000;
const MIN_WEEKLY_TOKENS = 10_000_000;
const MAX_WEEKLY_TOKENS = 5_000_000_000;
const SCAN_CACHE_FILE_RE = /^scan-cache-v6-.*\.sqlite$/;
const USAGE_WORKER_URL = new URL('./usage-worker.mjs', import.meta.url);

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

function classifyScanModel(modelName) {
  const lower = String(modelName ?? '').toLowerCase();
  if (lower.includes('neon')) return 'neon';
  if (lower.includes('helium')) return 'helium';
  return 'other';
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
    if (!existsSync(dir)) continue;
    let entries = [];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!SCAN_CACHE_FILE_RE.test(name)) continue;
      const fullPath = join(dir, name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        let effectiveMtime = st.mtimeMs;
        try {
          const walSt = statSync(`${fullPath}-wal`);
          if (walSt.isFile() && walSt.mtimeMs > effectiveMtime) effectiveMtime = walSt.mtimeMs;
        } catch { /* No WAL sidecar file. */ }
        if (effectiveMtime >= start7dMs) files.push(fullPath);
      } catch { /* ignore unreadable file */ }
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
function parseScanCachePayload(obj, dedupMap, convId = '', { start7dMs = -Infinity, at = Infinity } = {}) {
  if (!obj || typeof obj !== 'object') return false;
  const strings = Array.isArray(obj.strings) ? obj.strings : [];
  const container = obj.entry && typeof obj.entry === 'object' ? obj.entry : obj;
  const tRows = Array.isArray(container.t) ? container.t : [];
  const gRows = Array.isArray(container.g) ? container.g : [];
  const useT = tRows.length > 0;
  const rows = useT ? tRows : gRows;
  if (!rows.length) return false;

  const stableConvId = String(convId || obj.conversationId || obj.id || container.conversationId || container.id || '').trim();
  let parsedAny = false;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < (useT ? 12 : 14)) continue;
    const tsMs = normalizeEpochMs(row[0]);
    if (tsMs === null) continue;
    // Filter time window BEFORE inserting into dedupMap.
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
    const bucket = classifyScanModel(modelName);
    const key = useT
      ? `t:${row[5]}:${row[6]}`
      : (stableConvId
          ? `g:${stableConvId}:${tsMs}:${row[5]}:${row[6]}:${bucket}`
          : `g:${tsMs}:${row[5]}:${row[6]}:${bucket}`);
    const prev = dedupMap.get(key);
    if (!prev || tokens > prev.tokens) {
      dedupMap.set(key, { tsMs, bucket, tokens, inputTokens, cacheReadTokens, cacheWriteTokens });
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

function readScanCacheSqlite(DatabaseSync, filePath, dedupMap, windowBounds) {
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
            if (parseScanCachePayload(parsed, dedupMap, convId, windowBounds)) sawAny = true;
          } catch { failed = true; }
        }
        return { sawAny, failed };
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
            if (parseScanCachePayload(parsed, dedupMap, convId, windowBounds)) sawAny = true;
          } catch { failed = true; }
        }
      }
    }
  } catch {
    return { sawAny: false, failed: true };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return { sawAny, failed };
}

function readAgyLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at) {
  const usageDir = join(cockpitDir, 'antigravity_token_usage');
  const todayKey = localDateKey(at);

  const todayFile = readJsonFileSafe(join(usageDir, 'account-overview-v1-today.json'));
  const weekFile = readJsonFileSafe(join(usageDir, 'account-overview-v1-7d.json'));
  const todayJson = todayFile.data;
  const weekJson = weekFile.data;
  let partial = Boolean(todayFile.error || weekFile.error);

  const exactToday = todayJson?.day === todayKey ? todayJson?.kpi?.exact : null;
  const overviewToday = exactToday && Number.isFinite(Number(exactToday.totalTokens))
    ? safeNonNeg(exactToday.totalTokens)
    : null;
  const overviewTodayInput = exactToday && Number.isFinite(Number(exactToday.inputTokens))
    ? safeNonNeg(exactToday.inputTokens)
    : null;
  const overviewTodayCacheRead = exactToday && Number.isFinite(Number(exactToday.cacheReadTokens))
    ? safeNonNeg(exactToday.cacheReadTokens)
    : null;
  const overviewTodayCacheWrite = exactToday && Number.isFinite(Number(exactToday.cacheWriteTokens))
    ? safeNonNeg(exactToday.cacheWriteTokens)
    : null;
  // Require day === todayKey on 7d overview as well so stale overviews never inflate totals via Math.max.
  const overviewWeek = weekJson?.day === todayKey && Number.isFinite(Number(weekJson?.kpi?.exact?.totalTokens))
    ? safeNonNeg(weekJson.kpi.exact.totalTokens)
    : null;

  const scanFiles = DatabaseSync ? collectScanCacheFiles(cockpitDir, usageDir, start7dMs) : [];
  const dedupMap = new Map();
  let scanParsedAny = false;
  const windowBounds = { start7dMs, at };
  for (const file of scanFiles) {
    const res = readScanCacheSqlite(DatabaseSync, file, dedupMap, windowBounds);
    if (res.sawAny) scanParsedAny = true;
    if (res.failed) partial = true;
  }

  if (overviewToday === null && overviewWeek === null && !scanParsedAny) {
    return { available: false, ...(partial ? { partial: true } : {}) };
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

  for (const entry of dedupMap.values()) {
    if (entry.tsMs < start7dMs || entry.tsMs > at) continue;
    scanWeekTotal += entry.tokens;
    if (entry.bucket === 'neon') weekNeonTokens += entry.tokens;
    else if (entry.bucket === 'helium') weekHeliumTokens += entry.tokens;

    if (entry.tsMs >= startTodayMs) {
      scanTodayTotal += entry.tokens;
      scanTodayInput += entry.inputTokens || 0;
      scanTodayCacheRead += entry.cacheReadTokens || 0;
      scanTodayCacheWrite += entry.cacheWriteTokens || 0;
      if (entry.bucket === 'neon') todayNeonTokens += entry.tokens;
      else if (entry.bucket === 'helium') todayHeliumTokens += entry.tokens;
      else todayOtherTokens += entry.tokens;
    }
  }

  const useScanToday = overviewToday === null || scanTodayTotal > overviewToday;
  const todayTotalTokens = Math.round(useScanToday ? scanTodayTotal : overviewToday);
  let todayInputTokens = null;
  let todayCacheReadTokens = null;
  if (useScanToday) {
    todayInputTokens = Math.round(scanTodayInput + scanTodayCacheRead + scanTodayCacheWrite);
    todayCacheReadTokens = Math.round(scanTodayCacheRead);
  } else if (overviewTodayInput !== null || overviewTodayCacheRead !== null || overviewTodayCacheWrite !== null) {
    todayInputTokens = Math.round((overviewTodayInput ?? 0) + (overviewTodayCacheRead ?? 0) + (overviewTodayCacheWrite ?? 0));
    todayCacheReadTokens = Math.round(overviewTodayCacheRead ?? 0);
  }
  const todayCacheHitRate = todayInputTokens !== null && todayInputTokens > 0
    ? Math.max(0, Math.min(1, Math.round((todayCacheReadTokens / todayInputTokens) * 1000) / 1000))
    : null;

  const weekTotalTokens = Math.round(
    overviewWeek !== null
      ? (scanWeekTotal > overviewWeek ? scanWeekTotal : overviewWeek)
      : scanWeekTotal,
  );

  return {
    available: true,
    partial,
    source: 'cockpit_agy_usage',
    todayTotalTokens,
    todayInputTokens,
    todayCacheReadTokens,
    todayCacheHitRate,
    todayNeonTokens: Math.round(todayNeonTokens),
    todayHeliumTokens: Math.round(todayHeliumTokens),
    todayOtherTokens: Math.round(todayOtherTokens),
    weekTotalTokens,
    weekNeonTokens: Math.round(weekNeonTokens),
    weekHeliumTokens: Math.round(weekHeliumTokens),
    avgDailyTokens: Math.round(weekTotalTokens / 7),
    updatedAt: at,
  };
}

export async function readLocalTokenUsage({ cockpitDir = null, now = Date.now } = {}) {
  const empty = { codex: { available: false }, antigravity: { available: false } };
  if (!cockpitDir || typeof cockpitDir !== 'string') return empty;
  try {
    if (!existsSync(cockpitDir)) return empty;
  } catch {
    return empty;
  }

  const DatabaseSync = await loadSqliteDatabaseSync();
  const at = typeof now === 'function' ? now() : (Number.isFinite(now) ? now : Date.now());
  const dNow = new Date(at);
  const startTodayMs = localStartOfDayMs(at);
  // DST-safe calendar arithmetic: 6 local calendar days before today 00:00.
  const start7dMs = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate() - 6, 0, 0, 0, 0).getTime();

  return {
    codex: readCodexLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at),
    antigravity: readAgyLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at),
  };
}

export function createLocalUsageReader({
  cockpitDir = null,
  now = Date.now,
  cacheTtlMs = 60_000,
  useWorkerThread = true,
  workerTimeoutMs = 8_000,
  scanFn = null,
} = {}) {
  let cachedAt = null;
  let cachedDayKey = null;
  let cachedResult = null;
  let inFlight = null;
  let inFlightDayKey = null;
  let scanSeq = 0;
  let lastCommittedSeq = 0;
  const activeWorkers = new Set();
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

  function runScanInWorker(dir, at) {
    return new Promise((resolve, reject) => {
      if (disposed) {
        resolve(markStale(cachedResult, at));
        return;
      }
      let settled = false;
      let worker = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (worker) {
          activeWorkers.delete(worker);
          void worker.terminate().catch(() => {});
        }
        reject(new Error('USAGE_WORKER_TIMEOUT'));
      }, workerTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (worker) {
          activeWorkers.delete(worker);
          void worker.terminate().catch(() => {});
        }
        if (err) reject(err);
        else resolve(val);
      };

      try {
        worker = new Worker(USAGE_WORKER_URL, {
          workerData: { cockpitDir: dir, at },
        });
        activeWorkers.add(worker);
        worker.unref?.();
        worker.once('message', (msg) => {
          if (msg?.ok && msg.result) done(null, msg.result);
          else done(new Error(msg?.error || 'USAGE_WORKER_ERROR'));
        });
        worker.once('error', (err) => {
          activeWorkers.delete(worker);
          done(err);
        });
        worker.once('exit', (code) => {
          activeWorkers.delete(worker);
          if (!settled) done(new Error(`USAGE_WORKER_EXIT_${code}`));
        });
      } catch (err) {
        done(err);
      }
    });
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
    if (!cockpitDir || typeof cockpitDir !== 'string') return empty;
    try {
      if (!existsSync(cockpitDir)) return empty;
    } catch {
      return empty;
    }

    const mySeq = ++scanSeq;
    const runner = typeof scanFn === 'function'
      ? Promise.resolve().then(() => scanFn({ cockpitDir, at, seq: mySeq }))
      : (useWorkerThread
          ? runScanInWorker(cockpitDir, at)
          : readLocalTokenUsage({ cockpitDir, now: () => at }));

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

  function dispose() {
    disposed = true;
    const pending = [...activeWorkers];
    activeWorkers.clear();
    for (const worker of pending) {
      void worker.terminate().catch(() => {});
    }
  }

  return { read, dispose };
}
