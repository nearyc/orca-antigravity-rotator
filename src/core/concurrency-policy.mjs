import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanText } from './switch-history.mjs';
import {
  computeEstimatedDaysLeft,
  DEFAULT_QUOTA_CALIBRATION,
  estimatePoolCapacity,
  sanitizeQuotaCalibration,
} from './usage-estimator.mjs';

const MINUTE_MS = 60_000;
const LOGS_LIMIT = 50;
const RECOMMENDATION_HISTORY_LIMIT = 50;
const COMPACT_HISTORY_LIMIT = 5;
const REC_KEYS = ['astra', 'helium', 'neon', 'webNeon'];

export const RECOMMENDATION_SCOPE_NOTE = '囊括 Bot 与 worker（原生子代理不计入，按需自调）；仅为软推荐，非卡死上限';

export const DEFAULT_RECOMMENDATION = Object.freeze({
  astra: null,
  helium: null,
  neon: null,
  webNeon: null,
  source: 'unset',
  updatedBy: '',
  updatedAt: null,
  reason: '',
  scopeNote: RECOMMENDATION_SCOPE_NOTE,
});

export const HEALTH_LABELS = Object.freeze({
  healthy: '双池正常',
  attention: '有重置信号',
  degraded: '低水位/受限',
  critical: '严重告警',
});

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  enabled: true,
  intelPollMinutes: 15,
  staleMinutes: 10,
  pushEnabled: false,
  auxAutoWake: false,
  auxDailySweepCount: 1,
  pushCooldownMinutes: 45,
  maxDailyPushes: 3,
  mainBotName: '',
  mainChatId: '',
  auxBotName: '',
  auxChatId: 'new',
  quotaCalibration: DEFAULT_QUOTA_CALIBRATION,
});

export const DEFAULT_POLICY_SNAPSHOT_PATH = join(
  homedir(),
  '.config',
  'orca-agy-rotator',
  'policy-snapshot.json',
);

export const POLICY_CONFIG_STORAGE_KEY = 'rotator-policy-config';
export const POLICY_STATE_STORAGE_KEY = 'rotator-policy-state';
export const POLICY_LOGS_STORAGE_KEY = 'rotator-policy-logs';
export const POLICY_RECOMMENDATION_STORAGE_KEY = 'rotator-policy-recommendation-state';

const QUARANTINED_IQ_STATUSES = new Set(['degraded', 'retesting', 'quarantined', 'reviving']);
const DEFAULT_BAD_TAGS = ['隔离3天', '弱智'];
const PLATFORM_LABELS = Object.freeze({
  codex: 'Codex',
  antigravity: 'AGY',
});

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function formatYi(tokens) {
  if (!Number.isFinite(tokens)) return '—';
  const yi = tokens / 100_000_000;
  return yi >= 10 ? yi.toFixed(0) : yi.toFixed(1).replace(/\.0$/, '');
}

function formatRecVal(val) {
  return val === null || val === undefined ? '未设' : String(val);
}

function cloneRecommendationSlots(obj) {
  return {
    astra: Number.isInteger(obj?.astra) ? obj.astra : null,
    helium: Number.isInteger(obj?.helium) ? obj.helium : null,
    neon: Number.isInteger(obj?.neon) ? obj.neon : null,
    webNeon: Number.isInteger(obj?.webNeon) ? obj.webNeon : null,
  };
}

function cloneRecommendation(rec) {
  const src = rec && typeof rec === 'object' ? rec : DEFAULT_RECOMMENDATION;
  const slots = cloneRecommendationSlots(src);
  const source = src.source === 'main_session' || src.source === 'manual' ? src.source : 'unset';
  return {
    ...slots,
    source,
    updatedBy: cleanText(src.updatedBy || '').slice(0, 80),
    updatedAt: Number.isFinite(src.updatedAt) ? src.updatedAt : null,
    reason: cleanText(src.reason || '').slice(0, 240),
    scopeNote: RECOMMENDATION_SCOPE_NOTE,
  };
}

function cloneHistoryEntry(entry) {
  return {
    id: cleanText(String(entry?.id ?? '')),
    at: Number.isFinite(entry?.at) ? entry.at : null,
    source: entry?.source === 'manual' ? 'manual' : 'main_session',
    updatedBy: cleanText(entry?.updatedBy || '').slice(0, 80),
    prev: cloneRecommendationSlots(entry?.prev),
    next: cloneRecommendationSlots(entry?.next),
    reason: cleanText(entry?.reason || '').slice(0, 240),
    pushedToMain: Boolean(entry?.pushedToMain),
    pushError: entry?.pushError ? cleanText(String(entry.pushError)).slice(0, 160) : null,
  };
}

function parseSlotValue(raw, key) {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, value: null };
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 20) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    return { ok: true, value: parsed };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 20) {
      return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, reason: `${key} 必须为 0~20 的整数或 null` };
}

export function sanitizePolicyConfig(input, prev = DEFAULT_POLICY_CONFIG) {
  const base = {
    ...DEFAULT_POLICY_CONFIG,
    ...(prev && typeof prev === 'object' ? prev : {}),
    quotaCalibration: sanitizeQuotaCalibration(prev?.quotaCalibration, DEFAULT_QUOTA_CALIBRATION),
  };
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  const rawPoll = input.intelPollMinutes !== undefined ? input.intelPollMinutes : input.pollMinutes;
  if (rawPoll !== undefined) {
    next.intelPollMinutes = clampInt(rawPoll, 5, 240, next.intelPollMinutes);
  }
  if (input.staleMinutes !== undefined) next.staleMinutes = clampInt(input.staleMinutes, 2, 120, next.staleMinutes);
  if (typeof input.pushEnabled === 'boolean') next.pushEnabled = input.pushEnabled;
  if (typeof input.mainBotName === 'string') next.mainBotName = cleanText(input.mainBotName).slice(0, 120);
  if (typeof input.mainChatId === 'string') next.mainChatId = cleanText(input.mainChatId).slice(0, 120);
  if (typeof input.auxAutoWake === 'boolean') next.auxAutoWake = input.auxAutoWake;
  if (typeof input.auxBotName === 'string') next.auxBotName = cleanText(input.auxBotName).slice(0, 120);
  if (typeof input.auxChatId === 'string') next.auxChatId = cleanText(input.auxChatId).slice(0, 120);
  if (input.auxDailySweepCount !== undefined) {
    next.auxDailySweepCount = clampInt(input.auxDailySweepCount, 0, 2, next.auxDailySweepCount);
  }
  if (input.pushCooldownMinutes !== undefined) {
    next.pushCooldownMinutes = clampInt(input.pushCooldownMinutes, 5, 360, next.pushCooldownMinutes);
  }
  if (input.maxDailyPushes !== undefined) {
    next.maxDailyPushes = clampInt(input.maxDailyPushes, 1, 20, next.maxDailyPushes);
  }
  if (input.quotaCalibration && typeof input.quotaCalibration === 'object') {
    next.quotaCalibration = sanitizeQuotaCalibration(input.quotaCalibration, next.quotaCalibration);
  }
  return next;
}

function isApiKeyAccount(account) {
  if (!account || typeof account !== 'object') return false;
  const id = String(account.id || '');
  const plan = String(account.planType || '').toUpperCase();
  return Boolean(
    account.isApiKeyAccount ||
    account.usage?.isApiKeyAccount ||
    plan === 'API_KEY' ||
    id.startsWith('api-key-') ||
    id.startsWith('codex_apikey_'),
  );
}

function isQuarantinedAccount(account, state) {
  const degradedTag = cleanText(state?.iq?.config?.degradedTag) || '弱智';
  const quarantineTag = cleanText(state?.iq?.config?.quarantineTag) || '隔离3天';
  const tags = Array.isArray(account?.tags) ? account.tags : [];
  if (tags.some((t) => DEFAULT_BAD_TAGS.includes(t) || t === degradedTag || t === quarantineTag)) {
    return true;
  }
  const iqStatus = cleanText(
    account?.iq?.status ??
    account?.iqState?.status ??
    state?.iq?.accounts?.[account?.id]?.status ??
    '',
  ).toLowerCase();
  return QUARANTINED_IQ_STATUSES.has(iqStatus);
}

function resolveSnapshotAt(state) {
  const candidates = [state?.checkedAt, state?.syncedAt, state?.updatedAt];
  for (const ts of candidates) {
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return null;
}

function summarizeQ1(state) {
  const q1Snap = state?.q1;
  if (!q1Snap || typeof q1Snap !== 'object') {
    const fallbackBlocked = Boolean(state?.q1Blocked);
    return {
      status: fallbackBlocked ? 'blocked' : 'unknown',
      gptBlocked: fallbackBlocked,
      linked: false,
      lastCheckedAt: null,
      degradedRate: null,
      summary: fallbackBlocked ? '降智已熔断' : '未检测',
    };
  }
  const gptBlocked = Boolean(q1Snap.gptBlocked || q1Snap.status === 'blocked' || state?.q1Blocked);
  const linked = Boolean(q1Snap.routingStatus?.linked ?? q1Snap.linked);
  const lastCheckedAt = Number.isFinite(q1Snap.lastCheckedAt) ? q1Snap.lastCheckedAt : null;
  const lastSummary = q1Snap.lastSummary && typeof q1Snap.lastSummary === 'object' ? q1Snap.lastSummary : null;
  let degradedRate = null;
  if (lastSummary && Number.isFinite(lastSummary.totalValid) && lastSummary.totalValid > 0) {
    degradedRate = Math.round(((Number(lastSummary.totalDegraded) || 0) / lastSummary.totalValid) * 1000) / 1000;
  } else if (lastSummary && Number.isFinite(lastSummary.hitRate)) {
    degradedRate = Math.round((1 - lastSummary.hitRate) * 1000) / 1000;
  } else if (Number.isFinite(q1Snap.degradedRate)) {
    degradedRate = q1Snap.degradedRate;
  }

  let status = 'unknown';
  let summary = '未检测';
  if (gptBlocked) {
    status = 'blocked';
    summary = '降智已熔断';
  } else if (lastSummary?.outcome === 'near_miss' || q1Snap.status === 'near_miss') {
    status = 'near_miss';
    summary = '惊险告警（复测通过）';
  } else if (q1Snap.status === 'ok' || (q1Snap.status === 'healthy' && (lastCheckedAt !== null || lastSummary !== null))) {
    status = 'ok';
    summary = '正常';
  } else if (q1Snap.status === 'healthy') {
    status = 'unknown';
    summary = '未检测';
  }
  return { status, gptBlocked, linked, lastCheckedAt, degradedRate, summary };
}

function compactIntelEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    level: entry.level ?? null,
    signal: entry.signal ?? entry.mode ?? 'none',
    confidence: Number.isFinite(entry.confidence) ? entry.confidence : null,
    summary: cleanText(entry.summary || '').slice(0, 180),
    sourceUrl: entry.sourceUrl ?? entry.url ?? null,
    expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : null,
    judgedBy: entry.judgedBy ?? null,
    localJumpConfirmed: Boolean(entry.localJumpConfirmed || entry.judgedBy === 'local_jump' || entry.source === 'local_jump'),
  };
}

export function summarizePlatformPool(platform, state, at = Date.now(), staleMs = 10 * MINUTE_MS, options = {}) {
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  const calibration = sanitizeQuotaCalibration(options?.calibration);
  let eligibleCount = 0;
  let quarantinedCount = 0;
  let usableCount = 0;
  const eligibleAccounts = [];
  const fiveHourValues = [];
  const weeklyValues = [];

  const managedMode = platform === 'codex'
    ? Boolean(state?.cockpitManaged || state?.managedMode)
    : false;

  for (const acc of accounts) {
    if (!acc || typeof acc !== 'object') continue;
    if (acc.skipped === true || acc.excluded === true) continue;
    if (isApiKeyAccount(acc)) continue;

    if (isQuarantinedAccount(acc, state)) {
      quarantinedCount += 1;
      if (!managedMode || acc.inApiPool !== false) eligibleCount += 1;
      continue;
    }

    if (managedMode && acc.inApiPool === false) continue;
    if (acc.valid === false) continue;

    eligibleCount += 1;
    usableCount += 1;
    eligibleAccounts.push(acc);
    const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
    const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);
    if (fhValid) fiveHourValues.push(acc.fiveHour.remaining);
    if (wkValid) weeklyValues.push(acc.weekly.remaining);
  }

  const avg = (arr) => (arr.length ? Math.round(arr.reduce((s, v) => s + v, 0) / arr.length) : null);
  const avgFiveHour = avg(fiveHourValues);
  const avgWeekly = avg(weeklyValues);

  let nextRecoveryAt = Number.isFinite(state?.poolSummary?.nextRecoveryAt) && state.poolSummary.nextRecoveryAt > at
    ? state.poolSummary.nextRecoveryAt
    : null;
  if (nextRecoveryAt === null) {
    let earliest = null;
    for (const acc of eligibleAccounts) {
      const resetAt = Number(acc?.fiveHour?.resetsAt);
      if (Number.isFinite(resetAt) && resetAt > at && (earliest === null || resetAt < earliest)) {
        earliest = resetAt;
      }
    }
    nextRecoveryAt = earliest;
  }

  const snapshotAt = resolveSnapshotAt(state);
  const stale = snapshotAt === null || (at - snapshotAt) > staleMs;
  const capacity = estimatePoolCapacity(platform, eligibleAccounts, calibration);
  const rawUsage = options?.usage && typeof options.usage === 'object' ? options.usage : { available: false };
  const estimatedDaysLeft = computeEstimatedDaysLeft(platform, capacity, rawUsage, calibration);
  let usage = { ...rawUsage, estimatedDaysLeft };
  if (platform === 'antigravity' && rawUsage.available) {
    const mult = sanitizeQuotaCalibration(calibration).agyHeliumMultiplier;
    const todayNeonEquivalentTokens = Math.round(
      (Number(rawUsage.todayNeonTokens) || 0) + (Number(rawUsage.todayHeliumTokens) || 0) / mult,
    );
    const weekNeonEquivalentTokens = Math.round(
      (Number(rawUsage.weekNeonTokens) || 0) + (Number(rawUsage.weekHeliumTokens) || 0) / mult,
    );
    usage = { ...usage, todayNeonEquivalentTokens, weekNeonEquivalentTokens };
  }

  const base = {
    platform,
    ...(platform === 'codex' ? { managedMode } : {}),
    usableCount,
    eligibleCount,
    quarantinedCount,
    avgFiveHour,
    avgWeekly,
    nextRecoveryAt,
    stale,
    snapshotAt,
    capacity,
    usage,
    ...(platform === 'codex' ? { q1: summarizeQ1(state) } : {}),
    resetIntel: compactIntelEntry(options?.resetIntel ?? null),
  };
  return base;
}

function buildHighlights(codex, agy) {
  const lines = [];
  if (codex.usableCount > 0) {
    lines.push(
      `Codex 5h 均余 ${codex.avgFiveHour ?? '—'}%（周剩余约 ${formatYi(codex.capacity.remainingWeeklyTokens)} 亿 Astra）`,
    );
  } else {
    lines.push('Codex 当前无可用账号');
  }

  if (agy.usableCount > 0) {
    lines.push(
      `AGY 5h 均余 ${agy.avgFiveHour ?? '—'}%（周剩余约 ${formatYi(agy.capacity.remainingWeeklyNeonTokens)} 亿 Neon / ${formatYi(agy.capacity.remainingWeeklyHeliumTokens)} 亿 Helium）`,
    );
  } else {
    lines.push('AGY 当前无可用账号');
  }

  if (codex.q1?.gptBlocked) {
    lines.push('公司 q1 降智已熔断');
  } else if (codex.q1?.status === 'near_miss') {
    lines.push('公司 q1 近期触发惊险告警（复测通过）');
  }

  for (const pool of [codex, agy]) {
    const ri = pool.resetIntel;
    if (!ri) continue;
    const label = PLATFORM_LABELS[pool.platform];
    const conf = Number.isFinite(ri.confidence) ? ` ${ri.confidence}分` : '';
    if (ri.localJumpConfirmed) {
      lines.push(`${label} 本机回血实锤（${ri.level || 'L3'}${conf}）`);
    } else if (ri.level === 'L0' || ri.signal === 'cooldown') {
      lines.push(`${label} 近期官方收口（${ri.level || 'L0'}${conf}）`);
    } else if (ri.level === 'L3' || ri.level === 'L2') {
      lines.push(`${label} 命中重置信号（${ri.level}${conf}）`);
    }
  }
  return lines;
}

function resolveHealth(codex, agy) {
  const codexExhausted = codex.usableCount === 0 || (codex.avgFiveHour !== null && codex.avgFiveHour < 10);
  const agyExhausted = agy.usableCount === 0 || (agy.avgFiveHour !== null && agy.avgFiveHour < 10);
  const q1Blocked = Boolean(codex.q1?.gptBlocked);

  if ((codex.usableCount === 0 && agy.usableCount === 0) || (q1Blocked && codexExhausted) || (codexExhausted && agyExhausted)) {
    return 'critical';
  }
  if (
    q1Blocked ||
    codexExhausted ||
    agyExhausted ||
    (codex.avgFiveHour !== null && codex.avgFiveHour < 20) ||
    (agy.avgFiveHour !== null && agy.avgFiveHour < 20) ||
    (codex.avgWeekly !== null && codex.avgWeekly < 20) ||
    (agy.avgWeekly !== null && agy.avgWeekly < 20)
  ) {
    return 'degraded';
  }
  const hasResetSignal = [codex.resetIntel, agy.resetIntel].some(
    (ri) => ri && (ri.level === 'L2' || ri.level === 'L3' || ri.localJumpConfirmed),
  );
  if (hasResetSignal || codex.q1?.status === 'near_miss') {
    return 'attention';
  }
  return 'healthy';
}

function buildFactsLine(codex, agy) {
  return `Codex 剩 ${formatYi(codex.capacity.remainingWeeklyTokens)}亿 Astra（5h ${formatYi(codex.capacity.remainingFiveHourTokens)}亿）｜AGY 剩 ${formatYi(agy.capacity.remainingWeeklyNeonTokens)}亿 Neon / ${formatYi(agy.capacity.remainingWeeklyHeliumTokens)}亿 Helium（5h ${formatYi(agy.capacity.remainingFiveHourNeonTokens)}亿）`;
}

export function evaluatePoolMonitor({
  codexState = null,
  antigravityState = null,
  intel = null,
  usage = null,
  config = DEFAULT_POLICY_CONFIG,
  now = Date.now(),
} = {}) {
  const cfg = sanitizePolicyConfig(config);
  const staleMs = cfg.staleMinutes * MINUTE_MS;

  const getIntelFor = (platform) => {
    if (!intel) return null;
    if (typeof intel.getEffectiveIntelForPlatform === 'function') {
      return intel.getEffectiveIntelForPlatform(platform, now);
    }
    return intel[platform] ?? null;
  };

  const codexIntelRaw = getIntelFor('codex');
  const agyIntelRaw = getIntelFor('antigravity');

  const codex = summarizePlatformPool('codex', codexState, now, staleMs, {
    calibration: cfg.quotaCalibration,
    usage: usage?.codex,
    resetIntel: codexIntelRaw,
  });
  const antigravity = summarizePlatformPool('antigravity', antigravityState, now, staleMs, {
    calibration: cfg.quotaCalibration,
    usage: usage?.antigravity,
    resetIntel: agyIntelRaw,
  });

  const stale = codex.stale && antigravity.stale;
  const health = resolveHealth(codex, antigravity);
  const healthLabel = HEALTH_LABELS[health];
  const highlights = buildHighlights(codex, antigravity);

  return {
    updatedAt: now,
    stale,
    health,
    healthLabel,
    highlights,
    platforms: { codex, antigravity },
    _intelEventIds: {
      codex: codexIntelRaw?.eventId ?? null,
      antigravity: agyIntelRaw?.eventId ?? null,
    },
  };
}

function detectAlertEvents(prevFlags, evalResult) {
  const codex = evalResult.platforms.codex;
  const agy = evalResult.platforms.antigravity;
  const q1Summary = codex.q1?.summary || '未检测';
  const codexExhausted = codex.usableCount === 0 || (codex.avgFiveHour !== null && codex.avgFiveHour < 10);
  const agyExhausted = agy.usableCount === 0 || (agy.avgFiveHour !== null && agy.avgFiveHour < 10);
  const q1Blocked = Boolean(codex.q1?.gptBlocked);
  const codexEventId = evalResult._intelEventIds?.codex ?? null;
  const agyEventId = evalResult._intelEventIds?.antigravity ?? null;
  const codexHasSignal = Boolean(codex.resetIntel && (codex.resetIntel.level === 'L2' || codex.resetIntel.level === 'L3' || codex.resetIntel.localJumpConfirmed));
  const agyHasSignal = Boolean(agy.resetIntel && (agy.resetIntel.level === 'L2' || agy.resetIntel.level === 'L3' || agy.resetIntel.localJumpConfirmed));

  const nextAlertedIntelIds = Array.isArray(prevFlags?.alertedIntelIds) ? [...prevFlags.alertedIntelIds] : [];
  const nextFlags = {
    codexExhausted,
    agyExhausted,
    q1Blocked,
    alertedIntelIds: nextAlertedIntelIds,
  };

  const alerts = [];
  if (prevFlags) {
    if (codexExhausted && !prevFlags.codexExhausted) {
      alerts.push({
        eventKey: 'codex_exhausted',
        severity: 'critical',
        headline: `Codex 5h 均余降至 ${codex.usableCount === 0 ? '0（无可用号）' : `${codex.avgFiveHour}%`} · q1 ${q1Summary}`,
      });
    } else if (prevFlags.codexExhausted && codex.usableCount > 0 && codex.avgFiveHour !== null && codex.avgFiveHour >= 25) {
      alerts.push({
        eventKey: 'codex_recovered',
        severity: 'info',
        headline: `Codex 5h 均余恢复至 ${codex.avgFiveHour}% · q1 ${q1Summary}`,
      });
    }

    if (agyExhausted && !prevFlags.agyExhausted) {
      alerts.push({
        eventKey: 'agy_exhausted',
        severity: 'critical',
        headline: `AGY 5h 均余降至 ${agy.usableCount === 0 ? '0（无可用号）' : `${agy.avgFiveHour}%`} · q1 ${q1Summary}`,
      });
    } else if (prevFlags.agyExhausted && agy.usableCount > 0 && agy.avgFiveHour !== null && agy.avgFiveHour >= 25) {
      alerts.push({
        eventKey: 'agy_recovered',
        severity: 'info',
        headline: `AGY 5h 均余恢复至 ${agy.avgFiveHour}% · q1 ${q1Summary}`,
      });
    }

    if (q1Blocked && !prevFlags.q1Blocked) {
      alerts.push({
        eventKey: 'q1_blocked',
        severity: 'critical',
        headline: `公司 q1 降智已熔断 · Codex 5h ${codex.avgFiveHour ?? '—'}%`,
      });
    } else if (prevFlags.q1Blocked && !q1Blocked && codex.q1?.status === 'ok') {
      alerts.push({
        eventKey: 'q1_recovered',
        severity: 'info',
        headline: `公司 q1 恢复正常 · Codex 5h ${codex.avgFiveHour ?? '—'}%`,
      });
    }

    if (codexHasSignal && codexEventId && !nextAlertedIntelIds.includes(codexEventId)) {
      nextAlertedIntelIds.push(codexEventId);
      alerts.push({
        eventKey: 'reset_signal_codex',
        severity: 'info',
        headline: codex.resetIntel.localJumpConfirmed
          ? `Codex 本机回血实锤（${codex.resetIntel.level || 'L3'}）`
          : `Codex 命中重置信号（${codex.resetIntel.level}）`,
      });
    }

    if (agyHasSignal && agyEventId && !nextAlertedIntelIds.includes(agyEventId)) {
      nextAlertedIntelIds.push(agyEventId);
      alerts.push({
        eventKey: 'reset_signal_antigravity',
        severity: 'info',
        headline: agy.resetIntel.localJumpConfirmed
          ? `AGY 本机回血实锤（${agy.resetIntel.level || 'L3'}）`
          : `AGY 命中重置信号（${agy.resetIntel.level}）`,
      });
    }
  } else {
    if (codexHasSignal && codexEventId) nextAlertedIntelIds.push(codexEventId);
    if (agyHasSignal && agyEventId) nextAlertedIntelIds.push(agyEventId);
  }

  if (nextFlags.alertedIntelIds.length > 80) {
    nextFlags.alertedIntelIds = nextFlags.alertedIntelIds.slice(-80);
  }

  return { alerts, nextFlags };
}

export function writePolicySnapshotAtomic(snapshotPath, payload) {
  if (!snapshotPath) return false;
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const tmpPath = `${snapshotPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmpPath, snapshotPath);
  return true;
}

function buildDiskFingerprint(result, recommendation) {
  return JSON.stringify({
    health: result.health,
    stale: result.stale,
    highlights: result.highlights,
    codexUsable: result.platforms.codex.usableCount,
    codex5h: result.platforms.codex.avgFiveHour,
    codexRemW: result.platforms.codex.capacity?.remainingWeeklyTokens,
    agyUsable: result.platforms.antigravity.usableCount,
    agy5h: result.platforms.antigravity.avgFiveHour,
    agyRemNeon: result.platforms.antigravity.capacity?.remainingWeeklyNeonTokens,
    q1Status: result.platforms.codex.q1?.status,
    codexIntel: result.platforms.codex.resetIntel,
    agyIntel: result.platforms.antigravity.resetIntel,
    recommendation,
  });
}

function toCompactMonitor(result, recommendation, recommendationHistory, platformFilter = null) {
  const platforms = platformFilter
    ? { [platformFilter]: result.platforms[platformFilter] }
    : result.platforms;
  return {
    updatedAt: result.updatedAt,
    stale: result.stale,
    health: result.health,
    healthLabel: result.healthLabel,
    highlights: [...result.highlights],
    platforms,
    recommendation: cloneRecommendation(recommendation),
    recommendationHistory: recommendationHistory.slice(0, COMPACT_HISTORY_LIMIT).map(cloneHistoryEntry),
  };
}

export function createPoolMonitor({
  storage,
  antigravity,
  codex,
  intel,
  dispatcher,
  usageReader = null,
  snapshotPath = DEFAULT_POLICY_SNAPSHOT_PATH,
  getControlPort = () => null,
  now = Date.now,
  onChanged = () => {},
} = {}) {
  let config = sanitizePolicyConfig(DEFAULT_POLICY_CONFIG);
  let logs = [];
  let recommendation = cloneRecommendation(DEFAULT_RECOMMENDATION);
  let recommendationHistory = [];
  let alertFlags = null;
  let lastDiskFingerprint = null;
  let nextCheckAt = null;
  let recSeq = 0;
  let lastEval = evaluatePoolMonitor({
    codexState: null,
    antigravityState: null,
    intel: null,
    usage: null,
    config,
    now: now(),
  });

  function appendLog(kind, message) {
    const text = cleanText(message).slice(0, 240);
    const entry = {
      id: `${now()}-${Math.random().toString(16).slice(2, 8)}`,
      at: now(),
      kind,
      text,
      message: text,
    };
    logs = [entry, ...logs].slice(0, LOGS_LIMIT);
    void Promise.resolve()
      .then(() => storage?.set?.(POLICY_LOGS_STORAGE_KEY, logs))
      .catch(() => {});
  }

  function persistState() {
    return Promise.resolve()
      .then(() => storage?.set?.(POLICY_STATE_STORAGE_KEY, {
        health: lastEval.health,
        updatedAt: lastEval.updatedAt,
        alertFlags,
      }))
      .catch(() => {});
  }

  function persistConfig() {
    return Promise.resolve()
      .then(() => storage?.set?.(POLICY_CONFIG_STORAGE_KEY, config))
      .catch(() => {});
  }

  function persistRecommendation() {
    return Promise.resolve()
      .then(() => storage?.set?.(POLICY_RECOMMENDATION_STORAGE_KEY, {
        recommendation,
        recommendationHistory: recommendationHistory.slice(0, RECOMMENDATION_HISTORY_LIMIT),
      }))
      .catch(() => {});
  }

  const ready = Promise.all([
    Promise.resolve().then(() => storage?.get?.(POLICY_CONFIG_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_STATE_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_LOGS_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_RECOMMENDATION_STORAGE_KEY)).catch(() => null),
    intel?.ready,
    dispatcher?.ready,
  ]).then(([savedConfig, savedState, savedLogs, savedRec]) => {
    if (savedConfig && typeof savedConfig === 'object') {
      config = sanitizePolicyConfig(savedConfig, DEFAULT_POLICY_CONFIG);
    }
    if (savedState && typeof savedState === 'object' && savedState.alertFlags && typeof savedState.alertFlags === 'object') {
      alertFlags = {
        codexExhausted: Boolean(savedState.alertFlags.codexExhausted),
        agyExhausted: Boolean(savedState.alertFlags.agyExhausted),
        q1Blocked: Boolean(savedState.alertFlags.q1Blocked),
        alertedIntelIds: Array.isArray(savedState.alertFlags.alertedIntelIds)
          ? savedState.alertFlags.alertedIntelIds.filter((x) => typeof x === 'string' && x).slice(-80)
          : [],
      };
    }
    if (Array.isArray(savedLogs)) {
      logs = savedLogs.slice(0, LOGS_LIMIT).map((entry) => {
        const text = cleanText(entry?.text || entry?.message || '').slice(0, 240);
        return { ...entry, text, message: text };
      });
    }
    if (savedRec && typeof savedRec === 'object') {
      if (savedRec.recommendation && typeof savedRec.recommendation === 'object') {
        recommendation = cloneRecommendation(savedRec.recommendation);
      }
      if (Array.isArray(savedRec.recommendationHistory)) {
        recommendationHistory = savedRec.recommendationHistory
          .slice(0, RECOMMENDATION_HISTORY_LIMIT)
          .map(cloneHistoryEntry);
      }
    }
  });

  function maybePersistSnapshot(result) {
    if (!snapshotPath) return;
    const fp = buildDiskFingerprint(result, recommendation);
    if (fp === lastDiskFingerprint) return;
    try {
      writePolicySnapshotAtomic(snapshotPath, toCompactMonitor(result, recommendation, recommendationHistory));
      lastDiskFingerprint = fp;
    } catch (err) {
      appendLog('error', `无法写入监控快照：${err?.message || 'IO_ERR'}`);
    }
  }

  async function evaluate({ allowDispatch = true, forceUsage = false } = {}) {
    await ready;
    const at = now();
    const [codexState, antigravityState, usageSnap] = await Promise.all([
      codex?.read ? codex.read().catch(() => null) : null,
      antigravity?.read ? antigravity.read().catch(() => null) : null,
      usageReader?.read ? usageReader.read({ force: forceUsage }).catch(() => null) : null,
    ]);

    if (intel && config.enabled) {
      if (Array.isArray(codexState?.accounts)) {
        intel.detectLocalPoolJump('codex', codexState.accounts, at);
      }
      if (Array.isArray(antigravityState?.accounts)) {
        intel.detectLocalPoolJump('antigravity', antigravityState.accounts, at);
      }
    }

    const nextEval = evaluatePoolMonitor({
      codexState,
      antigravityState,
      intel,
      usage: usageSnap,
      config,
      now: at,
    });
    lastEval = nextEval;
    maybePersistSnapshot(nextEval);

    const { alerts, nextFlags } = detectAlertEvents(alertFlags, nextEval);
    const flagsChanged = JSON.stringify(alertFlags) !== JSON.stringify(nextFlags);
    alertFlags = nextFlags;
    if (flagsChanged) {
      await persistState();
    }

    if (allowDispatch && dispatcher && config.enabled && alerts.length > 0) {
      const factsLine = buildFactsLine(nextEval.platforms.codex, nextEval.platforms.antigravity);
      for (const alert of alerts) {
        appendLog('alert', `${alert.eventKey}｜${alert.headline}`);
        const pushRes = await dispatcher.pushAlertToMainSession({
          eventKey: alert.eventKey,
          severity: alert.severity,
          headline: alert.headline,
          factsLine,
          manual: false,
        });
        if (pushRes?.sent) appendLog('push', `已推送主会话：${alert.eventKey}`);
      }
    }

    if (allowDispatch && dispatcher && intel && config.enabled) {
      const baselineEvents = typeof intel.getRecentBaselineEvents === 'function'
        ? intel.getRecentBaselineEvents(3)
        : [];
      const pendingAux = intel.getUnreviewedAuxEvents(at);
      if (pendingAux.length > 0 && config.auxAutoWake) {
        const wakeRes = await dispatcher.wakeAuxSession({
          events: pendingAux,
          baselineEvents,
          reason: `发现 ${pendingAux.length} 条待复核重置线索`,
          controlPort: getControlPort(),
          manual: false,
        });
        if (wakeRes?.sent && wakeRes.eventIds?.length) {
          await intel.markAuxDispatched(wakeRes.eventIds);
          appendLog('aux', `已唤醒辅会话复核 ${wakeRes.eventIds.length} 条线索`);
        }
      }
      await dispatcher.maybeRunScheduledAuxSweep({ controlPort: getControlPort(), baselineEvents, at });
    }

    onChanged();
    return nextEval;
  }

  function snapshot() {
    const intelSnap = intel?.snapshot ? intel.snapshot() : {
      lastFetchedAt: null,
      fetching: false,
      sources: [],
      events: [],
      localJumps: [],
    };
    return {
      updatedAt: lastEval.updatedAt,
      nextCheckAt,
      stale: lastEval.stale,
      health: lastEval.health,
      healthLabel: lastEval.healthLabel,
      highlights: [...lastEval.highlights],
      platforms: {
        codex: { ...lastEval.platforms.codex },
        antigravity: { ...lastEval.platforms.antigravity },
      },
      recommendation: cloneRecommendation(recommendation),
      recommendationHistory: recommendationHistory.map(cloneHistoryEntry),
      intel: {
        lastFetchedAt: intelSnap.lastFetchedAt ?? null,
        fetching: Boolean(intelSnap.fetching),
        sources: Array.isArray(intelSnap.sources) ? intelSnap.sources : [],
        events: Array.isArray(intelSnap.events) ? intelSnap.events : [],
        localJumps: Array.isArray(intelSnap.localJumps) ? intelSnap.localJumps : [],
      },
      config: {
        ...config,
        quotaCalibration: sanitizeQuotaCalibration(config.quotaCalibration),
      },
      dispatchStats: dispatcher?.stats ? dispatcher.stats() : null,
      logs: [...logs],
      controlPort: getControlPort(),
    };
  }

  async function read() {
    await ready;
    if (lastEval.updatedAt === null || lastEval.stale) {
      await evaluate({ allowDispatch: false });
    }
    return snapshot();
  }

  async function getCompactMonitor(platform = null) {
    await ready;
    if (lastEval.updatedAt === null || lastEval.stale) {
      await evaluate({ allowDispatch: false });
    }
    return toCompactMonitor(lastEval, recommendation, recommendationHistory, platform);
  }

  async function refreshIntel() {
    await ready;
    if (!intel) return { success: false, snapshot: snapshot(), errors: ['情报模块未启用'] };
    const res = await intel.refresh();
    await evaluate({ allowDispatch: true });
    return {
      success: res.success,
      errors: res.errors ?? [],
      snapshot: snapshot(),
    };
  }

  async function refreshAll() {
    await ready;
    await Promise.allSettled([
      codex?.refresh ? codex.refresh(false, true) : null,
      antigravity?.refresh ? antigravity.refresh(false, true) : null,
      intel?.refresh ? intel.refresh() : null,
    ]);
    await evaluate({ allowDispatch: true, forceUsage: true });
    return { success: true, snapshot: snapshot() };
  }

  async function setConfig(patch) {
    await ready;
    if (!patch || typeof patch !== 'object') {
      return { success: false, reason: '无效的配置参数', snapshot: snapshot() };
    }
    config = sanitizePolicyConfig(patch, config);
    await persistConfig();
    appendLog('config', '已更新监控台与配额校准配置');
    await evaluate({ allowDispatch: false });
    return { success: true, snapshot: snapshot() };
  }

  async function setRecommendation(input) {
    await ready;
    if (!input || typeof input !== 'object') {
      return { success: false, pushedToMain: false, pushError: null, reason: '无效的推荐参数', recommendation: cloneRecommendation(recommendation), snapshot: snapshot() };
    }

    const prevSlots = cloneRecommendationSlots(recommendation);
    const nextSlots = { ...prevSlots };
    let providedCount = 0;
    for (const key of REC_KEYS) {
      if (input[key] === undefined) continue;
      providedCount += 1;
      const parsed = parseSlotValue(input[key], key);
      if (!parsed.ok) {
        return {
          success: false,
          pushedToMain: false,
          pushError: null,
          reason: parsed.reason,
          recommendation: cloneRecommendation(recommendation),
          snapshot: snapshot(),
        };
      }
      nextSlots[key] = parsed.value;
    }

    if (providedCount === 0) {
      return {
        success: false,
        pushedToMain: false,
        pushError: null,
        reason: '请至少提供 1 项并发推荐（0~20 整数或 null 清除）',
        recommendation: cloneRecommendation(recommendation),
        snapshot: snapshot(),
      };
    }

    const at = now();
    const source = input.source === 'manual' ? 'manual' : 'main_session';
    const updatedBy = cleanText(input.updatedBy || '') || (source === 'manual' ? '手动覆盖' : '主会话');
    const reason = cleanText(input.reason || '').slice(0, 240);
    const shouldPush = source === 'manual' || input.notifyMain === true;

    recommendation = cloneRecommendation({
      ...nextSlots,
      source,
      updatedBy,
      updatedAt: at,
      reason,
    });

    let pushedToMain = false;
    let pushError = null;
    if (shouldPush) {
      if (!dispatcher?.pushManualOverrideToMainSession) {
        pushError = '调度模块未启用';
      } else {
        const pushRes = await dispatcher.pushManualOverrideToMainSession({
          prev: prevSlots,
          next: nextSlots,
          reason,
          updatedBy,
        });
        if (pushRes?.sent) {
          pushedToMain = true;
        } else {
          pushError = pushRes?.error || (pushRes?.skipped === 'no_main_bot' ? '未绑定主会话 Bot，请先在设置中绑定' : '推送主会话失败');
        }
      }
    }

    const historyEntry = cloneHistoryEntry({
      id: `rec_${at}_${++recSeq}`,
      at,
      source,
      updatedBy,
      prev: prevSlots,
      next: nextSlots,
      reason,
      pushedToMain,
      pushError,
    });
    recommendationHistory = [historyEntry, ...recommendationHistory].slice(0, RECOMMENDATION_HISTORY_LIMIT);

    await persistRecommendation();
    appendLog(
      source === 'manual' ? 'recommend_manual' : 'recommend',
      `${updatedBy}｜Astra ${formatRecVal(nextSlots.astra)} / Helium ${formatRecVal(nextSlots.helium)} / Neon ${formatRecVal(nextSlots.neon)} / Web ${formatRecVal(nextSlots.webNeon)}${reason ? `｜${reason}` : ''}`,
    );
    maybePersistSnapshot(lastEval);
    onChanged();

    return {
      success: true,
      pushedToMain,
      pushError,
      recommendation: cloneRecommendation(recommendation),
      snapshot: snapshot(),
    };
  }

  async function reportIntel(input) {
    await ready;
    if (!intel) return { success: false, reason: '情报模块未启用', snapshot: snapshot() };
    const res = await intel.reportIntel(input);
    if (!res.success) return { success: false, reason: res.reason, snapshot: snapshot() };
    await evaluate({ allowDispatch: true });
    return {
      success: true,
      policy: toCompactMonitor(lastEval, recommendation, recommendationHistory),
      monitor: toCompactMonitor(lastEval, recommendation, recommendationHistory),
      snapshot: snapshot(),
    };
  }

  async function clearAuxIntel(platform = 'all') {
    await ready;
    if (!intel || typeof intel.clearAuxReport !== 'function') {
      return { success: false, reason: '情报模块未启用', snapshot: snapshot() };
    }
    const res = await intel.clearAuxReport(platform);
    if (!res?.success) return { success: false, reason: res?.reason || '清除失败', snapshot: snapshot() };
    await evaluate({ allowDispatch: false });
    return {
      success: true,
      cleared: res.cleared,
      monitor: toCompactMonitor(lastEval, recommendation, recommendationHistory),
      snapshot: snapshot(),
    };
  }

  async function listOrcaSessions(options = {}) {
    await ready;
    if (!dispatcher) return { ok: false, checkedAt: now(), bots: [], error: '调度模块未启用' };
    return dispatcher.listOrcaBotsAndChats({ force: Boolean(options?.force) });
  }

  async function wakeAuxNow() {
    await ready;
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const pending = intel ? intel.getUnreviewedAuxEvents(now()) : [];
    const baselineEvents = intel && typeof intel.getRecentBaselineEvents === 'function'
      ? intel.getRecentBaselineEvents(3)
      : [];
    const res = await dispatcher.wakeAuxSession({
      events: pending,
      baselineEvents,
      reason: '手动派发辅会话情报研判',
      controlPort: getControlPort(),
      manual: true,
    });
    if (res.sent && res.eventIds?.length && intel) {
      await intel.markAuxDispatched(res.eventIds);
    }
    return {
      success: Boolean(res.sent),
      ...(res.sent ? { message: `已派发辅会话研判（${res.subject}）` } : { error: res.error || (res.skipped === 'no_aux_bot' ? '未配置辅会话 Bot' : '未发送') }),
      snapshot: snapshot(),
    };
  }

  async function testMainPush() {
    await ready;
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const factsLine = buildFactsLine(lastEval.platforms.codex, lastEval.platforms.antigravity);
    const res = await dispatcher.pushAlertToMainSession({
      eventKey: 'manual_test',
      severity: 'info',
      headline: `连通性测试 · ${lastEval.healthLabel}`,
      factsLine,
      manual: true,
    });
    return {
      success: Boolean(res.sent),
      ...(res.sent ? { message: `已推送测试提醒至主会话（${res.subject}）` } : { error: res.error || (res.skipped === 'no_main_bot' ? '未配置主会话 Bot' : '未发送') }),
      snapshot: snapshot(),
    };
  }

  async function clearLogs() {
    await ready;
    logs = [];
    try { await storage?.set?.(POLICY_LOGS_STORAGE_KEY, []); } catch { /* ignore */ }
    onChanged();
    return { success: true, snapshot: snapshot() };
  }

  return {
    ready,
    evaluate,
    read,
    snapshot,
    getCompactMonitor,
    getCompactPolicy: getCompactMonitor,
    refreshIntel,
    refreshAll,
    setConfig,
    setRecommendation,
    reportIntel,
    clearAuxIntel,
    listOrcaSessions,
    wakeAuxNow,
    testMainPush,
    clearLogs,
    getConfig: () => ({ ...config, quotaCalibration: sanitizeQuotaCalibration(config.quotaCalibration) }),
    setNextCheckAt: (ts) => { nextCheckAt = ts; },
    appendLog,
  };
}

export const createConcurrencyPolicy = createPoolMonitor;
export const evaluateConcurrencyPolicy = evaluatePoolMonitor;
