import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DAY_MS = 86_400_000;
const MIN_WEEKLY_TOKENS = 10_000_000;
const MAX_WEEKLY_TOKENS = 5_000_000_000;
const SCAN_CACHE_FILE_RE = /^scan-cache-v6-.*\.sqlite$/;

export const DEFAULT_QUOTA_CALIBRATION = Object.freeze({
  codexPlusWeeklyTokens: 140_000_000,   // 1.4 亿 Astra / 周（可调范围 10M ~ 5000M）
  codexFiveHourRatio: 0.16,             // 16%（Plus/Team/Business Standard 5h 占周比，实测 15.9%，范围 0.05 ~ 1.0）
  agyProWeeklyNeonTokens: 260_000_000,  // 2.6 亿 Neon / 周（可调范围 10M ~ 5000M）
  agyHeliumMultiplier: 2.0,             // 1 Neon = 2.0 Helium（官方 API $3/$15 vs $1.5/$7.5 = 2:1，范围 0.5 ~ 10）
  agyFiveHourRatio: 0.34,               // 34%（AGY Pro/Ultra 5h 占周比，实测 33.7%，范围 0.05 ~ 1.0）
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
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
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

    const maxRow = db.prepare('SELECT MAX(timestamp) AS max_ts FROM request_usage_v1_buckets').get();
    const isSeconds = Number.isFinite(Number(maxRow?.max_ts)) && Number(maxRow.max_ts) > 0 && Number(maxRow.max_ts) < 1e12;
    const todayThreshold = isSeconds ? Math.floor(startTodayMs / 1000) : startTodayMs;
    const weekThreshold = isSeconds ? Math.floor(start7dMs / 1000) : start7dMs;

    const query = db.prepare(`
      SELECT
        CASE WHEN account_id LIKE 'codex_apikey_%' THEN 'api_key' ELSE 'oauth' END AS kind,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(SUM(request_count), 0) AS request_count,
        COALESCE(SUM(failure_count), 0) AS failure_count
      FROM request_usage_v1_buckets
      WHERE timestamp >= ?
      GROUP BY kind
    `);

    const sumRows = (rows) => {
      let oauthTokens = 0;
      let apiKeyTokens = 0;
      let cachedTokens = 0;
      let requests = 0;
      let failures = 0;
      for (const row of rows) {
        const total = safeNonNeg(row?.total_tokens);
        if (row?.kind === 'api_key') apiKeyTokens += total;
        else oauthTokens += total;
        cachedTokens += safeNonNeg(row?.cached_tokens);
        requests += safeNonNeg(row?.request_count);
        failures += safeNonNeg(row?.failure_count);
      }
      return {
        totalTokens: Math.round(oauthTokens + apiKeyTokens),
        oauthTokens: Math.round(oauthTokens),
        apiKeyTokens: Math.round(apiKeyTokens),
        cachedTokens: Math.round(cachedTokens),
        requests: Math.round(requests),
        failures: Math.round(failures),
      };
    };

    const todayAgg = sumRows(query.all(todayThreshold));
    const weekAgg = sumRows(query.all(weekThreshold));

    return {
      available: true,
      source: 'cockpit_codex_logs',
      todayTotalTokens: todayAgg.totalTokens,
      todayOauthTokens: todayAgg.oauthTokens,
      todayApiKeyTokens: todayAgg.apiKeyTokens,
      todayCachedTokens: todayAgg.cachedTokens,
      todayRequests: todayAgg.requests,
      todayFailures: todayAgg.failures,
      weekTotalTokens: weekAgg.totalTokens,
      weekOauthTokens: weekAgg.oauthTokens,
      weekApiKeyTokens: weekAgg.apiKeyTokens,
      avgDailyTokens: Math.round(weekAgg.totalTokens / 7),
      updatedAt: at,
    };
  } catch {
    return { available: false };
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
        if (st.isFile() && st.mtimeMs >= start7dMs) files.push(fullPath);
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
function parseScanCachePayload(obj, dedupMap, convKey = '') {
  if (!obj || typeof obj !== 'object') return false;
  const strings = Array.isArray(obj.strings) ? obj.strings : [];
  const container = obj.entry && typeof obj.entry === 'object' ? obj.entry : obj;
  const tRows = Array.isArray(container.t) ? container.t : [];
  const gRows = Array.isArray(container.g) ? container.g : [];
  const useT = tRows.length > 0;
  const rows = useT ? tRows : gRows;
  if (!rows.length) return false;

  let parsedAny = false;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < (useT ? 12 : 14)) continue;
    const tsMs = normalizeEpochMs(row[0]);
    if (tsMs === null) continue;
    const modelName = resolveScanString(strings, row[3])
      || resolveScanString(strings, row[1])
      || resolveScanString(strings, row[2])
      || '';
    const tokens = safeNonNeg(row[7])
      + safeNonNeg(row[8])
      + safeNonNeg(row[9])
      + safeNonNeg(row[10])
      + safeNonNeg(row[11]);
    const key = useT ? `t:${row[5]}:${row[6]}` : `g:${convKey || 'row'}:${i}:${tsMs}`;
    const prev = dedupMap.get(key);
    if (!prev || tokens > prev.tokens) {
      dedupMap.set(key, { tsMs, bucket: classifyScanModel(modelName), tokens });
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

function readScanCacheSqlite(DatabaseSync, filePath, dedupMap) {
  let db = null;
  let sawAny = false;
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
            const convKey = `${filePath}:${rows[i]?.id ?? i}`;
            if (parseScanCachePayload(parsed, dedupMap, convKey)) sawAny = true;
          } catch { /* skip malformed JSON */ }
        }
        return sawAny;
      } catch { /* fall through to generic scan */ }
    }

    for (const tableName of tableNames) {
      if (tableName === 'auxiliary') continue;
      let cols = [];
      try { cols = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all(); } catch { continue; }
      const candidateCols = cols
        .map((c) => c?.name)
        .filter((name) => typeof name === 'string' && name.length > 0);
      if (!candidateCols.length) continue;

      let rows = [];
      try {
        rows = db.prepare(`SELECT ${candidateCols.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)}`).all();
      } catch { continue; }

      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const row = rows[rIdx];
        for (const col of candidateCols) {
          const raw = decodePayloadText(row?.[col]);
          if (!raw) continue;
          const trimmed = raw.trim();
          if (!trimmed.startsWith('{') || (!trimmed.includes('"t"') && !trimmed.includes('"g"'))) continue;
          try {
            const parsed = JSON.parse(trimmed);
            const convKey = `${filePath}:${tableName}:${row?.id ?? rIdx}`;
            if (parseScanCachePayload(parsed, dedupMap, convKey)) sawAny = true;
          } catch { /* skip non-JSON text */ }
        }
      }
    }
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return sawAny;
}

function readAgyLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at) {
  const usageDir = join(cockpitDir, 'antigravity_token_usage');
  const todayKey = localDateKey(at);

  const todayJson = readJsonFileSafe(join(usageDir, 'account-overview-v1-today.json'));
  const weekJson = readJsonFileSafe(join(usageDir, 'account-overview-v1-7d.json'));
  const overviewToday = todayJson?.day === todayKey && Number.isFinite(Number(todayJson?.kpi?.exact?.totalTokens))
    ? safeNonNeg(todayJson.kpi.exact.totalTokens)
    : null;
  const overviewWeek = Number.isFinite(Number(weekJson?.kpi?.exact?.totalTokens))
    ? safeNonNeg(weekJson.kpi.exact.totalTokens)
    : null;

  const scanFiles = DatabaseSync ? collectScanCacheFiles(cockpitDir, usageDir, start7dMs) : [];
  const dedupMap = new Map();
  let scanParsedAny = false;
  for (const file of scanFiles) {
    if (readScanCacheSqlite(DatabaseSync, file, dedupMap)) scanParsedAny = true;
  }

  if (overviewToday === null && overviewWeek === null && !scanParsedAny) {
    return { available: false };
  }

  let scanTodayTotal = 0;
  let todayNeonTokens = 0;
  let todayHeliumTokens = 0;
  let todayOtherTokens = 0;
  let scanWeekTotal = 0;
  let weekNeonTokens = 0;
  let weekHeliumTokens = 0;

  for (const entry of dedupMap.values()) {
    if (entry.tsMs < start7dMs) continue;
    scanWeekTotal += entry.tokens;
    if (entry.bucket === 'neon') weekNeonTokens += entry.tokens;
    else if (entry.bucket === 'helium') weekHeliumTokens += entry.tokens;

    if (entry.tsMs >= startTodayMs) {
      scanTodayTotal += entry.tokens;
      if (entry.bucket === 'neon') todayNeonTokens += entry.tokens;
      else if (entry.bucket === 'helium') todayHeliumTokens += entry.tokens;
      else todayOtherTokens += entry.tokens;
    }
  }

  const todayTotalTokens = Math.round(
    overviewToday !== null
      ? (scanTodayTotal > overviewToday ? scanTodayTotal : overviewToday)
      : scanTodayTotal,
  );
  const weekTotalTokens = Math.round(
    overviewWeek !== null
      ? (scanWeekTotal > overviewWeek ? scanWeekTotal : overviewWeek)
      : scanWeekTotal,
  );

  return {
    available: true,
    source: 'cockpit_agy_usage',
    todayTotalTokens,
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
  const startTodayMs = localStartOfDayMs(at);
  const start7dMs = startTodayMs - 6 * DAY_MS;

  return {
    codex: readCodexLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at),
    antigravity: readAgyLocalUsage(DatabaseSync, cockpitDir, startTodayMs, start7dMs, at),
  };
}

export function createLocalUsageReader({ cockpitDir = null, now = Date.now, cacheTtlMs = 60_000 } = {}) {
  let cachedAt = null;
  let cachedResult = null;
  let inFlight = null;

  async function read({ force = false } = {}) {
    const at = now();
    if (!force && cachedResult && cachedAt !== null && (at - cachedAt) < cacheTtlMs) {
      return cachedResult;
    }
    if (inFlight && !force) return inFlight;
    const task = readLocalTokenUsage({ cockpitDir, now: () => at })
      .then((res) => {
        cachedAt = at;
        cachedResult = res;
        return res;
      })
      .catch(() => ({ codex: { available: false }, antigravity: { available: false } }))
      .finally(() => {
        if (inFlight === task) inFlight = null;
      });
    inFlight = task;
    return task;
  }

  return { read };
}
