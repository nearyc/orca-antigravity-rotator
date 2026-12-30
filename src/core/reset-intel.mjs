import { cleanText } from './switch-history.mjs';

const HOUR_MS = 3_600_000;
const FETCH_TIMEOUT_MS = 8_000;
const INTEL_EVENTS_LIMIT = 25;
const LOCAL_JUMPS_LIMIT = 10;
const REVIEWED_IDS_LIMIT = 120;
const SUMMARY_MAX_LEN = 280;

export const INTEL_STORAGE_KEY = 'rotator-policy-intel-state';

export const INTEL_SOURCES = Object.freeze([
  Object.freeze({
    id: 'codex-reset-cn',
    label: 'codex-reset.com.cn',
    provider: 'codex',
    url: 'https://codex-reset.com.cn/api/records',
  }),
  Object.freeze({
    id: 'geminireset',
    label: 'geminireset.net',
    provider: 'antigravity',
    url: 'https://www.geminireset.net/api/v1/events.json',
    fallbackUrl: 'https://gemini-resets.com/data/resets.json',
  }),
  Object.freeze({
    id: 'si-reset',
    label: 'si-reset.com',
    provider: 'both',
    url: 'https://si-reset.com/data/summary.json',
  }),
]);

export const INTEL_TTL_DEFAULTS_HOURS = Object.freeze({
  L3: 12,
  L2: 8,
  L0: 24,
  L1: 0,
});

export const COOLDOWN_KEYWORD_RE = /last one for a bit|one final push|no more resets|最后一次|短期内最后/i;
const FUTURE_WINDOW_HINT_RE = /tonight|tomorrow|later today|next \d+\s*(?:h|hr|hrs|hour|hours|d|day|days)|upcoming|scheduled|in \d+\s*(?:h|hr|hrs|hour|hours|min|mins|minute|minutes)|今晚|明晚|明天|稍后|即将|预计|预告|生效|窗口/i;
const SECRET_LIKE_RE = /\b(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi;

function stripSecrets(text) {
  return cleanText(text).replace(SECRET_LIKE_RE, '[redacted]');
}

function truncateText(text, maxLen = SUMMARY_MAX_LEN) {
  const cleaned = stripSecrets(text);
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function sanitizeHttpUrl(value) {
  const cleaned = cleanText(value);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0 && /^\d+(?:\.\d+)?$/.test(trimmed)) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeProvider(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (cleaned === 'codex' || cleaned === 'openai') return 'codex';
  if (cleaned === 'antigravity' || cleaned === 'agy' || cleaned === 'gemini') return 'antigravity';
  return null;
}

function normalizeOverridePlatform(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (!cleaned || cleaned === 'all') return 'all';
  return normalizeProvider(cleaned);
}

function normalizeMode(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (cleaned === 'sprint' || cleaned === 'soft_sprint' || cleaned === 'cooldown' || cleaned === 'none') {
    return cleaned;
  }
  return null;
}

function normalizeOverrideMode(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (cleaned === 'auto' || cleaned === 'sprint' || cleaned === 'soft_sprint' || cleaned === 'cooldown') {
    return cleaned;
  }
  return null;
}

function normalizeLevel(value) {
  const cleaned = cleanText(value).toUpperCase();
  if (cleaned === 'L0' || cleaned === 'L1' || cleaned === 'L2' || cleaned === 'L3') return cleaned;
  return null;
}

function defaultModeForLevel(level) {
  if (level === 'L3') return 'sprint';
  if (level === 'L2') return 'soft_sprint';
  if (level === 'L0') return 'cooldown';
  return 'none';
}

function levelForMode(mode) {
  if (mode === 'sprint') return 'L3';
  if (mode === 'soft_sprint') return 'L2';
  if (mode === 'cooldown') return 'L0';
  return 'L1';
}

function defaultConfidenceForLevel(level) {
  if (level === 'L3') return 90;
  if (level === 'L2') return 70;
  if (level === 'L0') return 90;
  return 50;
}

function clampNumber(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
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

function isWithinHours(at, now, hours) {
  if (!Number.isFinite(at)) return false;
  const ageMs = now - at;
  return ageMs >= -48 * HOUR_MS && ageMs <= hours * HOUR_MS;
}

/**
 * Deterministic 4-level classification for a normalized reset-intel event.
 * L0: official cooldown / wrap-up ("last one for a bit", etc.)
 * L3: high-confidence sprint window (future-hint reset, geminireset promise, local_jump)
 * L2: soft sprint / speculative cue needing aux review (codex note / pending_reset)
 * L1: historical / informational record
 */
export function classifyIntelEvent(event, context = {}) {
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const newerResetAt = Number.isFinite(context.newerResetAt) ? context.newerResetAt : null;
  const hasLaterCooldown = Boolean(context.hasLaterCooldown);

  const at = parseTimestamp(event?.at);
  const windowEndAt = parseTimestamp(event?.windowEndAt);
  const hasFutureWindowEnd = Number.isFinite(windowEndAt) && windowEndAt > now;
  const text = [event?.title, event?.note, event?.quote, event?.summary, event?.rawText]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ');
  const kind = cleanText(event?.kind).toLowerCase();
  const source = cleanText(event?.source).toLowerCase();

  const hasCooldownKeyword = COOLDOWN_KEYWORD_RE.test(text);
  const hasFutureHint = FUTURE_WINDOW_HINT_RE.test(text) || hasFutureWindowEnd;
  const coveredByNewerReset = Number.isFinite(newerResetAt) && Number.isFinite(at) && newerResetAt > at;

  if (kind === 'local_jump' && isWithinHours(at, now, 12)) {
    const ttlHours = 12;
    return {
      level: 'L3',
      mode: 'sprint',
      confidence: 100,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'local_jump',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      reason: '本机号池同次刷新 ≥2 账号在原重置前异常回血',
    };
  }

  // Cooldown / wrap-up phrases suppress sprint once effective (no active future deadline).
  if (hasCooldownKeyword && isWithinHours(at, now, 36) && !hasFutureWindowEnd) {
    const ttlHours = 24;
    return {
      level: 'L0',
      mode: 'cooldown',
      confidence: 90,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: at + ttlHours * HOUR_MS,
      reason: '命中官方收口/降温表述，抑制自动冲刺预期',
    };
  }

  // Recent reset with future-effective hint (and no later cooldown), or geminireset promise within 48h.
  if (
    kind === 'reset' &&
    isWithinHours(at, now, 36) &&
    hasFutureHint &&
    !hasLaterCooldown &&
    (!hasCooldownKeyword || hasFutureWindowEnd)
  ) {
    const ttlHours = 12;
    return {
      level: 'L3',
      mode: 'sprint',
      confidence: 90,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      reason: '近期 reset 含未来生效窗口提示且无后续收口',
    };
  }

  if (
    source === 'geminireset' &&
    kind === 'promise' &&
    isWithinHours(at, now, 48) &&
    !coveredByNewerReset &&
    !hasLaterCooldown
  ) {
    const ttlHours = 12;
    return {
      level: 'L3',
      mode: 'sprint',
      confidence: 90,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      reason: 'geminireset 48h 内未兑现重置承诺',
    };
  }

  // Speculative cues from codex-reset-cn warrant aux semantic review before scaling up aggressively.
  if (source === 'codex-reset-cn' && kind === 'note' && isWithinHours(at, now, 12) && !coveredByNewerReset) {
    const ttlHours = 8;
    return {
      level: 'L2',
      mode: 'soft_sprint',
      confidence: 70,
      ttlHours,
      needsAuxReview: true,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      reason: 'codex-reset-cn 12h 内试探性动态，建议辅会话复核',
    };
  }

  if (source === 'codex-reset-cn' && kind === 'pending_reset' && isWithinHours(at, now, 6) && !coveredByNewerReset) {
    const ttlHours = 6;
    return {
      level: 'L2',
      mode: 'soft_sprint',
      confidence: 65,
      ttlHours,
      needsAuxReview: true,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      reason: 'codex-reset-cn 6h 内待生效预告，建议辅会话复核',
    };
  }

  return {
    level: 'L1',
    mode: 'none',
    confidence: 50,
    ttlHours: 0,
    needsAuxReview: false,
    judgedBy: 'rule',
    expiresAt: null,
    reason: '历史/常规记录，仅作展示',
  };
}

export function parseCodexResetRecords(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.records)
      ? payload.records
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
  const events = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const kind = cleanText(row.type || row.kind || 'note').toLowerCase();
    const postTexts = Array.isArray(row.posts)
      ? row.posts.map((p) => cleanText(p?.textZh || p?.text || '')).filter(Boolean)
      : [];
    const at = parseTimestamp(row.createdAt ?? row.date ?? row.timestamp ?? row.iso);
    const id = cleanText(String(row.id ?? '')) || `${kind}:${at ?? 'na'}:${cleanText(row.title).slice(0, 24)}`;
    const title = truncateText(row.title || postTexts[0] || `Codex ${kind}`, 120);
    const note = truncateText([row.note, ...postTexts].filter(Boolean).join(' · '), SUMMARY_MAX_LEN);
    const url = sanitizeHttpUrl(row.url);
    const windowEndAt = parseTimestamp(row.windowEndAt ?? row.effectiveAt ?? row.expiresAt);
    events.push({
      eventId: `codex-reset-cn:${id}`,
      id: String(id),
      source: 'codex-reset-cn',
      provider: 'codex',
      kind,
      at,
      windowEndAt,
      title,
      note,
      summary: note || title,
      url,
      crossChecked: false,
    });
  }
  return events;
}

export function parseGeminiResetEvents(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.events)
      ? payload.events
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
  const events = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const kind = cleanText(row.kind || row.type || 'reset').toLowerCase();
    const at = parseTimestamp(row.iso ?? row.announced_at ?? row.date ?? row.createdAt ?? row.timestamp);
    const rawAuthor = typeof row.source === 'object' && row.source ? row.source.author : row.author;
    const rawUrl = typeof row.source === 'object' && row.source ? row.source.url : (row.source ?? row.url);
    const rawBody = row.quote ?? row.text ?? '';
    const title = truncateText(row.title || rawBody || `Gemini ${kind}`, 120);
    const quoteParts = [row.scope, rawAuthor, rawBody].map((v) => cleanText(v)).filter(Boolean);
    const quote = truncateText(quoteParts.join(' · '), SUMMARY_MAX_LEN);
    const url = sanitizeHttpUrl(rawUrl);
    const rawId = cleanText(String(row.id ?? '')) || `${kind}:${at ?? 'na'}:${title.slice(0, 24)}`;
    const windowEndAt = parseTimestamp(row.windowEndAt ?? row.usable_until ?? row.effectiveAt ?? row.expiresAt);
    events.push({
      eventId: `geminireset:${rawId}`,
      id: rawId,
      source: 'geminireset',
      provider: 'antigravity',
      kind,
      at,
      windowEndAt,
      title,
      quote,
      note: quote,
      summary: quote || title,
      url,
      crossChecked: false,
    });
  }
  return events;
}

export function parseSiResetSummary(payload) {
  if (!payload || typeof payload !== 'object') return { events: [], averages: {} };
  const providers = payload.providers && typeof payload.providers === 'object' ? payload.providers : {};
  const mapping = [
    ['codex', providers.codex],
    ['antigravity', providers.gemini ?? providers.antigravity],
  ];
  const events = [];
  const averages = {};
  for (const [provider, info] of mapping) {
    if (!info || typeof info !== 'object') continue;
    if (Number.isFinite(Number(info.avgIntervalDays)) && Number(info.avgIntervalDays) > 0) {
      averages[provider] = Math.round(Number(info.avgIntervalDays) * 10) / 10;
    }
    const at = parseTimestamp(info.lastResetAt);
    const resetType = cleanText(info.lastResetType || 'reset').toLowerCase();
    const kind = 'reset';
    const note = truncateText(info.lastResetNote || '', SUMMARY_MAX_LEN);
    const url = sanitizeHttpUrl(info.lastResetUrl);
    if (at !== null || note || url) {
      const label = provider === 'codex' ? 'Codex' : 'Gemini';
      const avgNote = averages[provider] ? `（平均间隔 ${averages[provider]} 天）` : '';
      events.push({
        eventId: `si-reset:${provider}:${at ?? resetType}`,
        id: `${provider}:${at ?? resetType}`,
        source: 'si-reset',
        provider,
        kind,
        resetType,
        at,
        windowEndAt: null,
        title: `${label} 交叉印证：${resetType || 'reset'}${avgNote}`,
        note,
        summary: note || `${label} 最近重置记录${avgNote}`,
        url,
        avgIntervalDays: averages[provider] ?? null,
        crossChecked: true,
      });
    }
  }
  return { events, averages };
}

function mergeAndClassifyEvents(rawEvents, { now, activeReports = {}, previousEvents = [] }) {
  // Keep URL index from primary sources to mark cross-checking from si-reset.
  const primaryUrls = new Set();
  const siUrls = new Set();
  for (const ev of rawEvents) {
    if (!ev?.url) continue;
    if (ev.source === 'si-reset') siUrls.add(ev.url);
    else primaryUrls.add(ev.url);
  }

  const deduped = new Map();
  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue;
    // Skip duplicate si-reset summary rows when primary source carries the same URL.
    if (ev.source === 'si-reset' && ev.url && primaryUrls.has(ev.url)) continue;
    const key = ev.eventId || `${ev.source}:${ev.provider}:${ev.kind}:${ev.at ?? 0}:${ev.title}`;
    const prev = deduped.get(key);
    const crossChecked = Boolean(ev.crossChecked || (ev.url && siUrls.has(ev.url)));
    if (!prev || (ev.summary?.length || 0) > (prev.summary?.length || 0)) {
      deduped.set(key, { ...ev, crossChecked });
    }
  }

  const list = [...deduped.values()];

  // Precompute per-provider latest reset timestamp and cooldown timestamps for override suppression.
  const resetsByProvider = { codex: [], antigravity: [] };
  const cooldownsByProvider = { codex: [], antigravity: [] };
  for (const ev of list) {
    if (!Number.isFinite(ev.at)) continue;
    const bucket = ev.provider === 'antigravity' ? 'antigravity' : 'codex';
    if (ev.kind === 'reset') resetsByProvider[bucket].push(ev.at);
    const combinedText = [ev.title, ev.note, ev.quote, ev.summary].filter(Boolean).join(' ');
    if (COOLDOWN_KEYWORD_RE.test(combinedText) && isWithinHours(ev.at, now, 36)) {
      cooldownsByProvider[bucket].push(ev.at);
    }
  }

  const prevAuxById = new Map();
  for (const old of previousEvents) {
    if (old?.eventId && old.judgedBy === 'aux') prevAuxById.set(old.eventId, old);
  }
  const activeAuxById = new Map();
  for (const report of Object.values(activeReports)) {
    if (report?.eventId && report.judgedBy === 'aux') activeAuxById.set(report.eventId, report);
  }

  const classified = list.map((ev) => {
    const providerKey = ev.provider === 'antigravity' ? 'antigravity' : 'codex';
    const newerResetAt = resetsByProvider[providerKey].reduce(
      (max, ts) => (Number.isFinite(ev.at) && ts > ev.at && ts > max ? ts : max),
      null,
    );
    const hasLaterCooldown = cooldownsByProvider[providerKey].some(
      (ts) => Number.isFinite(ev.at) && ts >= ev.at && ts !== ev.at,
    );

    const auxOverride = activeAuxById.get(ev.eventId) ?? prevAuxById.get(ev.eventId) ?? null;
    if (auxOverride && (!Number.isFinite(auxOverride.expiresAt) || auxOverride.expiresAt > now)) {
      return {
        ...ev,
        level: auxOverride.level,
        mode: auxOverride.mode,
        confidence: auxOverride.confidence,
        ttlHours: auxOverride.ttlHours ?? INTEL_TTL_DEFAULTS_HOURS[auxOverride.level] ?? 0,
        expiresAt: auxOverride.expiresAt ?? null,
        needsAuxReview: false,
        judgedBy: 'aux',
        reason: auxOverride.summary || '辅会话研判结果',
      };
    }

    const cls = classifyIntelEvent(ev, { now, newerResetAt, hasLaterCooldown });
    return {
      ...ev,
      level: cls.level,
      mode: cls.mode,
      confidence: cls.confidence,
      ttlHours: cls.ttlHours,
      expiresAt: cls.expiresAt,
      needsAuxReview: cls.needsAuxReview,
      judgedBy: cls.judgedBy,
      reason: cls.reason,
    };
  });

  classified.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return classified.slice(0, INTEL_EVENTS_LIMIT);
}

async function fetchJsonWithTimeout(url, fetchFn, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'orca-rotator/1.2 (+https://github.com/nearyc/orca-antigravity-rotator)',
      },
      signal: controller.signal,
    });
    if (!res?.ok) {
      throw new Error(`HTTP ${res?.status ?? 'ERR'}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function createResetIntel({
  storage,
  fetchFn = globalThis.fetch,
  now = Date.now,
  onLog = () => {},
  onChanged = () => {},
  timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  let loaded = false;
  let fetching = false;
  let lastFetchedAt = null;
  let events = [];
  let localJumps = [];
  let activeReports = { codex: null, antigravity: null };
  let override = null;
  let lastSeenAccounts = { codex: {}, antigravity: {} };
  let reviewedEventIds = [];
  let dispatchedAuxEventIds = [];
  let averages = {};
  let sources = INTEL_SOURCES.map((s) => ({
    id: s.id,
    label: s.label,
    provider: s.provider,
    url: s.url,
    ok: null,
    lastFetchedAt: null,
    error: null,
    count: 0,
  }));

  function persist() {
    const payload = {
      lastFetchedAt,
      events: events.slice(0, INTEL_EVENTS_LIMIT),
      localJumps: localJumps.slice(0, LOCAL_JUMPS_LIMIT),
      activeReports,
      override,
      lastSeenAccounts,
      reviewedEventIds: reviewedEventIds.slice(-REVIEWED_IDS_LIMIT),
      dispatchedAuxEventIds: dispatchedAuxEventIds.slice(-REVIEWED_IDS_LIMIT),
      averages,
      sources,
    };
    return Promise.resolve()
      .then(() => storage?.set?.(INTEL_STORAGE_KEY, payload))
      .catch(() => {});
  }

  function hydrate(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (Number.isFinite(saved.lastFetchedAt)) lastFetchedAt = saved.lastFetchedAt;
    if (Array.isArray(saved.events)) events = saved.events.slice(0, INTEL_EVENTS_LIMIT);
    if (Array.isArray(saved.localJumps)) localJumps = saved.localJumps.slice(0, LOCAL_JUMPS_LIMIT);
    if (saved.activeReports && typeof saved.activeReports === 'object') {
      activeReports = {
        codex: saved.activeReports.codex && typeof saved.activeReports.codex === 'object' ? saved.activeReports.codex : null,
        antigravity: saved.activeReports.antigravity && typeof saved.activeReports.antigravity === 'object' ? saved.activeReports.antigravity : null,
      };
    }
    if (saved.override && typeof saved.override === 'object' && normalizeOverrideMode(saved.override.mode)) {
      override = saved.override;
    }
    if (saved.lastSeenAccounts && typeof saved.lastSeenAccounts === 'object') {
      lastSeenAccounts = {
        codex: saved.lastSeenAccounts.codex && typeof saved.lastSeenAccounts.codex === 'object' ? { ...saved.lastSeenAccounts.codex } : {},
        antigravity: saved.lastSeenAccounts.antigravity && typeof saved.lastSeenAccounts.antigravity === 'object' ? { ...saved.lastSeenAccounts.antigravity } : {},
      };
    }
    if (Array.isArray(saved.reviewedEventIds)) {
      reviewedEventIds = saved.reviewedEventIds.filter((x) => typeof x === 'string' && x).slice(-REVIEWED_IDS_LIMIT);
    }
    if (Array.isArray(saved.dispatchedAuxEventIds)) {
      dispatchedAuxEventIds = saved.dispatchedAuxEventIds.filter((x) => typeof x === 'string' && x).slice(-REVIEWED_IDS_LIMIT);
    }
    if (saved.averages && typeof saved.averages === 'object') {
      averages = { ...saved.averages };
    }
    if (Array.isArray(saved.sources)) {
      const byId = new Map(saved.sources.map((s) => [s?.id, s]));
      sources = INTEL_SOURCES.map((meta) => {
        const prev = byId.get(meta.id);
        return prev ? { ...meta, ok: prev.ok ?? null, lastFetchedAt: prev.lastFetchedAt ?? null, error: prev.error ?? null, count: prev.count ?? 0 } : {
          ...meta, ok: null, lastFetchedAt: null, error: null, count: 0,
        };
      });
    }
  }

  const ready = Promise.resolve()
    .then(() => storage?.get?.(INTEL_STORAGE_KEY))
    .then((saved) => hydrate(saved))
    .catch(() => {})
    .finally(() => { loaded = true; });

  function pruneExpired(at = now()) {
    let changed = false;
    if (override && Number.isFinite(override.expiresAt) && override.expiresAt <= at) {
      override = null;
      changed = true;
    }
    for (const p of ['codex', 'antigravity']) {
      const rep = activeReports[p];
      if (rep && Number.isFinite(rep.expiresAt) && rep.expiresAt <= at) {
        activeReports[p] = null;
        changed = true;
      }
    }
    return changed;
  }

  async function refresh() {
    await ready;
    if (fetching) return { success: false, busy: true, errors: ['正在拉取情报，请稍候'], snapshot: snapshot() };
    if (typeof fetchFn !== 'function') {
      return { success: false, errors: ['当前环境不支持 fetch'], snapshot: snapshot() };
    }
    fetching = true;
    const at = now();
    const errors = [];
    const collected = [];
    const nextSources = [];
    let okCount = 0;

    try {
      await Promise.all(INTEL_SOURCES.map(async (meta) => {
        try {
          let payload;
          try {
            payload = await fetchJsonWithTimeout(meta.url, fetchFn, timeoutMs);
          } catch (primaryErr) {
            if (!meta.fallbackUrl) throw primaryErr;
            try {
              payload = await fetchJsonWithTimeout(meta.fallbackUrl, fetchFn, timeoutMs);
            } catch {
              throw primaryErr;
            }
          }
          let parsedEvents = [];
          if (meta.id === 'codex-reset-cn') {
            parsedEvents = parseCodexResetRecords(payload);
          } else if (meta.id === 'geminireset') {
            parsedEvents = parseGeminiResetEvents(payload);
          } else if (meta.id === 'si-reset') {
            const summary = parseSiResetSummary(payload);
            parsedEvents = summary.events;
            averages = { ...averages, ...summary.averages };
          }
          collected.push(...parsedEvents);
          okCount++;
          nextSources.push({
            ...meta,
            ok: true,
            lastFetchedAt: at,
            error: null,
            count: parsedEvents.length,
          });
        } catch (err) {
          const msg = stripSecrets(err?.name === 'AbortError' ? '请求超时（8s）' : (err?.message || '拉取失败'));
          errors.push(`${meta.label}: ${msg}`);
          nextSources.push({
            ...meta,
            ok: false,
            lastFetchedAt: at,
            error: msg,
            count: 0,
          });
        }
      }));

      // Preserve deterministic source ordering.
      const nextById = new Map(nextSources.map((s) => [s.id, s]));
      sources = INTEL_SOURCES.map((meta) => nextById.get(meta.id) ?? meta);
      lastFetchedAt = at;
      pruneExpired(at);

      if (okCount > 0) {
        const failedSourceIds = new Set(nextSources.filter((s) => !s.ok).map((s) => s.id));
        const retained = failedSourceIds.size
          ? events.filter((ev) => failedSourceIds.has(ev?.source))
          : [];
        events = mergeAndClassifyEvents([...collected, ...retained], {
          now: at,
          activeReports,
          previousEvents: events,
        });
      }
      await persist();
      if (errors.length) onLog(`重置情报部分源拉取失败：${errors.join('；')}`);
      else onLog(`已刷新三源重置情报（${events.length} 条）`);
      onChanged();
      return { success: okCount > 0, errors, okCount, snapshot: snapshot() };
    } finally {
      fetching = false;
    }
  }

  /**
   * Detect unexpected mid-cycle pool jumps: >= 2 non-API-key accounts jumping >= +25 pp
   * to >= 95% while original resetsAt is still > 2h in the future.
   */
  function detectLocalPoolJump(provider, accounts, at = now()) {
    const p = normalizeProvider(provider);
    if (!p || !Array.isArray(accounts)) return null;
    const prevMap = lastSeenAccounts[p] && typeof lastSeenAccounts[p] === 'object' ? lastSeenAccounts[p] : {};
    const nextMap = { ...prevMap };
    const jumped = [];

    for (const acc of accounts) {
      if (!acc || typeof acc !== 'object' || !acc.id) continue;
      if (isApiKeyAccount(acc)) continue;
      const weekly = acc.weekly;
      const rem = weekly?.remaining;
      const resetsAt = parseTimestamp(weekly?.resetsAt);
      if (weekly?.valid === false || !Number.isFinite(rem)) continue;

      const prev = prevMap[acc.id];
      if (
        prev &&
        Number.isFinite(prev.weeklyRemaining) &&
        Number.isFinite(prev.weeklyResetsAt) &&
        (prev.weeklyResetsAt - at) > 2 * HOUR_MS
      ) {
        const delta = Math.round((rem - prev.weeklyRemaining) * 10) / 10;
        if (delta >= 25 && rem >= 95) {
          jumped.push({
            id: cleanText(String(acc.id)).slice(0, 64),
            from: Math.round(prev.weeklyRemaining),
            to: Math.round(rem),
            delta: Math.round(delta),
          });
        }
      }
      nextMap[acc.id] = {
        weeklyRemaining: rem,
        weeklyResetsAt: resetsAt,
        seenAt: at,
      };
    }

    lastSeenAccounts[p] = nextMap;
    if (jumped.length < 2) {
      void persist();
      return null;
    }

    const record = {
      eventId: `local_jump:${p}:${at}:${jumped.length}`,
      id: `local_jump:${p}:${at}`,
      source: 'local_jump',
      provider: p,
      kind: 'local_jump',
      level: 'L3',
      mode: 'sprint',
      confidence: 100,
      judgedBy: 'local_jump',
      at,
      ttlHours: 12,
      expiresAt: at + 12 * HOUR_MS,
      needsAuxReview: false,
      title: `${p === 'codex' ? 'Codex' : 'Antigravity'} 本机号池异常回血（${jumped.length} 号）`,
      summary: `同次刷新 ${jumped.length} 个非 API-key 账号在原 resetsAt 到期前周余量回涨 ≥25% 且达 ≥95%`,
      count: jumped.length,
      jumpedCount: jumped.length,
      samples: jumped.slice(0, 5),
    };
    localJumps = [record, ...localJumps].slice(0, LOCAL_JUMPS_LIMIT);
    onLog(record.summary);
    void persist();
    onChanged();
    return record;
  }

  async function reportIntel(input = {}) {
    await ready;
    const at = now();
    const provider = normalizeProvider(input.provider);
    if (!provider) return { success: false, reason: 'provider 必须为 codex 或 antigravity' };
    const level = normalizeLevel(input.level);
    if (!level) return { success: false, reason: 'level 必须为 L0 / L1 / L2 / L3' };
    const mode = input.mode !== undefined ? normalizeMode(input.mode) : defaultModeForLevel(level);
    if (!mode) return { success: false, reason: 'mode 必须为 sprint / soft_sprint / cooldown / none' };
    const confidence = clampNumber(input.confidence, 0, 100, defaultConfidenceForLevel(level));
    const defaultTtl = INTEL_TTL_DEFAULTS_HOURS[level] ?? 0;
    const ttlHours = input.ttlHours !== undefined ? clampNumber(input.ttlHours, 0, 72, defaultTtl) : defaultTtl;
    const parsedWindowEnd = parseTimestamp(input.windowEndAt);
    const expiresAt = Number.isFinite(parsedWindowEnd) && parsedWindowEnd > at
      ? parsedWindowEnd
      : (ttlHours > 0 ? at + ttlHours * HOUR_MS : at);
    const summary = truncateText(input.summary || `${level} 研判（${mode}）`, SUMMARY_MAX_LEN);
    const sourceUrl = sanitizeHttpUrl(input.sourceUrl);
    const eventId = cleanText(input.eventId) || `aux:${provider}:${at}`;

    const report = {
      eventId,
      provider,
      level,
      confidence,
      mode,
      summary,
      sourceUrl,
      windowEndAt: Number.isFinite(parsedWindowEnd) ? parsedWindowEnd : null,
      ttlHours,
      reportedAt: at,
      expiresAt,
      judgedBy: 'aux',
    };

    activeReports[provider] = report;
    if (!reviewedEventIds.includes(eventId)) {
      reviewedEventIds = [...reviewedEventIds, eventId].slice(-REVIEWED_IDS_LIMIT);
    }
    // Override matching rule event in-place if present.
    events = events.map((ev) => (ev.eventId === eventId
      ? {
          ...ev,
          level,
          mode,
          confidence,
          ttlHours,
          expiresAt,
          needsAuxReview: false,
          judgedBy: 'aux',
          reason: summary,
        }
      : ev));

    await persist();
    onLog(`辅会话研判落盘：${provider} → ${level}/${mode}（${confidence}分）`);
    onChanged();
    return { success: true, report };
  }

  async function setOverride(input = {}) {
    await ready;
    const at = now();
    const platform = normalizeOverridePlatform(input.platform);
    if (!platform) return { success: false, reason: 'platform 必须为 all / codex / antigravity' };
    const mode = normalizeOverrideMode(input.mode);
    if (!mode) return { success: false, reason: 'mode 必须为 auto / sprint / soft_sprint / cooldown' };

    if (mode === 'auto') {
      if (!override || platform === 'all' || override.platform === platform) {
        override = null;
      }
      await persist();
      onLog(`已清除人工策略覆写（${platform}）`);
      onChanged();
      return { success: true, override: null };
    }

    const ttlHours = clampNumber(input.ttlHours, 1, 168, 12);
    const note = truncateText(input.note || '', 160);
    override = {
      platform,
      mode,
      ttlHours,
      note,
      setAt: at,
      expiresAt: at + ttlHours * HOUR_MS,
      judgedBy: 'manual',
    };
    await persist();
    onLog(`人工策略覆写：${platform} → ${mode}（${ttlHours}h）`);
    onChanged();
    return { success: true, override: { ...override } };
  }

  /**
   * Resolve effective intel for a platform using strict priority:
   * manual override > unexpired aux report > unexpired local_jump / rule-classified event.
   */
  function getEffectiveIntelForPlatform(provider, at = now()) {
    const p = normalizeProvider(provider);
    if (!p) return null;
    pruneExpired(at);

    if (override && (override.platform === 'all' || override.platform === p)) {
      if (!Number.isFinite(override.expiresAt) || override.expiresAt > at) {
        return {
          source: 'override',
          eventId: `override:${override.platform}:${override.setAt}`,
          provider: p,
          level: levelForMode(override.mode),
          mode: override.mode,
          confidence: 100,
          summary: override.note || `人工覆写为 ${override.mode}`,
          expiresAt: override.expiresAt ?? null,
          judgedBy: 'manual',
        };
      }
    }

    const auxReport = activeReports[p];
    if (auxReport && (!Number.isFinite(auxReport.expiresAt) || auxReport.expiresAt > at)) {
      return {
        source: 'aux',
        eventId: auxReport.eventId,
        provider: p,
        level: auxReport.level,
        mode: auxReport.mode,
        confidence: auxReport.confidence,
        summary: auxReport.summary,
        sourceUrl: auxReport.sourceUrl ?? null,
        expiresAt: auxReport.expiresAt ?? null,
        judgedBy: 'aux',
      };
    }

    const candidates = [];
    for (const jump of localJumps) {
      if (jump?.provider === p && (!Number.isFinite(jump.expiresAt) || jump.expiresAt > at)) {
        candidates.push(jump);
      }
    }
    for (const ev of events) {
      if (
        ev?.provider === p &&
        ev.level &&
        ev.level !== 'L1' &&
        ev.mode !== 'none' &&
        (!Number.isFinite(ev.expiresAt) || ev.expiresAt > at)
      ) {
        candidates.push(ev);
      }
    }
    if (!candidates.length) return null;

    const levelRank = { L0: 3, L3: 2, L2: 1, L1: 0 };
    candidates.sort((a, b) => {
      const dt = (b.at ?? 0) - (a.at ?? 0);
      if (dt !== 0) return dt;
      return (levelRank[b.level] ?? 0) - (levelRank[a.level] ?? 0);
    });
    const best = candidates[0];
    return {
      source: best.source,
      eventId: best.eventId,
      provider: p,
      level: best.level,
      mode: best.mode,
      confidence: best.confidence,
      summary: best.summary || best.title,
      sourceUrl: best.url ?? null,
      expiresAt: best.expiresAt ?? null,
      judgedBy: best.judgedBy || 'rule',
    };
  }

  function getUnreviewedAuxEvents(at = now()) {
    return events.filter(
      (ev) =>
        ev?.needsAuxReview === true &&
        (!Number.isFinite(ev.expiresAt) || ev.expiresAt > at) &&
        !reviewedEventIds.includes(ev.eventId) &&
        !dispatchedAuxEventIds.includes(ev.eventId),
    );
  }

  async function markAuxDispatched(eventIds = []) {
    await ready;
    const merged = new Set(dispatchedAuxEventIds);
    for (const id of eventIds) {
      const cleaned = cleanText(id);
      if (cleaned) merged.add(cleaned);
    }
    dispatchedAuxEventIds = [...merged].slice(-REVIEWED_IDS_LIMIT);
    await persist();
  }

  function snapshot() {
    const at = now();
    pruneExpired(at);
    return {
      loaded,
      lastFetchedAt,
      fetching,
      sources: sources.map((s) => ({
        ...s,
        name: s.name || s.label || s.id,
        fetchedAt: s.fetchedAt ?? s.lastFetchedAt ?? null,
        itemCount: s.itemCount ?? s.count ?? 0,
      })),
      events: events.map((ev) => ({ ...ev })),
      localJumps: localJumps.map((j) => ({ ...j, count: j.count ?? j.jumpedCount ?? 0 })),
      activeReports: {
        codex: activeReports.codex ? { ...activeReports.codex } : null,
        antigravity: activeReports.antigravity ? { ...activeReports.antigravity } : null,
      },
      override: override ? { ...override } : null,
      averages: { ...averages },
    };
  }

  return {
    ready,
    refresh,
    detectLocalPoolJump,
    reportIntel,
    setOverride,
    getEffectiveIntelForPlatform,
    getUnreviewedAuxEvents,
    markAuxDispatched,
    getOverride: (at = now()) => {
      pruneExpired(at);
      return override ? { ...override } : null;
    },
    snapshot,
  };
}
