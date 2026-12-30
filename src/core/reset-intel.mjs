import { cleanRedactedText, redactSensitiveText, redactValue, sanitizeSafeExternalId, sanitizeSafeUrl } from './redact.mjs';
import { cleanText } from './switch-history.mjs';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FUTURE_SKEW_MS = 2 * HOUR_MS;
const LOCAL_JUMP_SAMPLE_MAX_AGE_MS = 2 * HOUR_MS;
const AUX_REDISPATCH_BACKOFF_MS = 60 * MINUTE_MS;
const CROSS_CHECK_WINDOW_MS = 2 * HOUR_MS;
const MAX_ROWS_PER_SOURCE = 100;
const INTEL_RULES_VERSION = 4;
const INTEL_EVENTS_LIMIT = 25;
const LOCAL_JUMPS_LIMIT = 10;
const REVIEWED_IDS_LIMIT = 120;
const SUMMARY_MAX_LEN = 280;
const CODEX_SUMMARY_MAX_LEN = 160;
const SITE_NOTE_RE = /【本站注】[\s\S]*$/;
const QUARANTINED_IQ_STATUSES = new Set(['degraded', 'retesting', 'quarantined', 'reviving']);
const DEFAULT_BAD_TAGS = ['隔离3天', '弱智'];
const EXTERNAL_ALLOWED_KINDS = new Set(['reset', 'announcement', 'promise', 'note', 'pending_reset', 'rumor', 'cooldown']);
const CROSS_CHECK_ELIGIBLE_KINDS = new Set(['reset', 'announcement', 'promise']);
const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

function sanitizeExternalKind(rawKind, fallback) {
  const cleaned = cleanText(rawKind).toLowerCase();
  if (!cleaned || cleaned === 'local_jump' || !EXTERNAL_ALLOWED_KINDS.has(cleaned)) return fallback;
  return cleaned;
}

function isReasonableTimestamp(ts) {
  return Number.isFinite(ts) && ts >= MIN_VALID_EPOCH_MS && ts <= MAX_VALID_EPOCH_MS;
}

function parseClearPlatformArg(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'all' || lower === 'codex' || lower === 'antigravity') return lower;
  return null;
}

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
  L0: 12,
  L1: 0,
});

const L0_EVIDENCE_MAX_AGE_MS = 24 * HOUR_MS;
const FUTURE_RESET_MAX_HORIZON_MS = 72 * HOUR_MS;
const BEIJING_OFFSET_MS = 8 * HOUR_MS;
const FUTURE_COMMIT_KINDS = new Set(['reset', 'promise', 'announcement', 'note', 'pending_reset']);
const FUTURE_COMMIT_SOURCES = new Set(['codex-reset-cn', 'geminireset']);

export const COOLDOWN_KEYWORD_RE = /last one for a bit|one final push|no more resets|最后一次|短期内最后/i;
// Explicit future reset commitment hints only (removed generic words like "窗口" / "生效" / "官方重置公告").
const FUTURE_WINDOW_HINT_RE = /tonight|tomorrow|later today|next \d+\s*(?:h|hr|hrs|hour|hours|d|day|days)|upcoming|scheduled|will reset|resetting soon|in \d+\s*(?:h|hr|hrs|hour|hours|min|mins|minute|minutes)|今晚|明晚|明天|明日|稍后|即将重置|预计重置|重置预告/i;

function makeBeijingTimestamp(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month, day, hour - 8, minute, 0, 0);
}

function parseClockAfterPhrase(tail) {
  const m = tail.match(/^[\s『』「」“”"'，,、:：（(]{0,8}(?:(?:北京时间|北京时|UTC\+8|CST|约|预计|大概|大约|将于|会在|将在|在|at)\s*){0,3}(凌晨|早上|上午|中午|下午|晚上|晚间|傍晚|morning|afternoon|evening|night)?\s*(?:(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*点(?:\s*(半|(\d{1,2})\s*分))?|(\d{1,2})\s*(am|pm))/i);
  if (!m) return null;
  const period = (m[1] || m[4] || m[9] || '').toLowerCase();
  let hour;
  let minute = 0;
  if (m[2] !== undefined) {
    hour = Number(m[2]);
    minute = Number(m[3]);
  } else if (m[5] !== undefined) {
    hour = Number(m[5]);
    if (m[6] === '半') minute = 30;
    else if (m[7] !== undefined) minute = Number(m[7]);
  } else if (m[8] !== undefined) {
    hour = Number(m[8]);
  } else {
    return null;
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if ((period === '下午' || period === '晚上' || period === '晚间' || period === '傍晚' || period === 'pm' || period === 'afternoon' || period === 'evening' || period === 'night') && hour >= 1 && hour < 12) {
    hour += 12;
  } else if ((period === '凌晨' || period === 'am') && hour === 12) {
    hour = 0;
  }
  return { hour, minute, period };
}

/**
 * Deterministically resolve the target timestamp of a promised future reset.
 * Priority: explicit effectiveAt (> publishedAt) / windowEndAt -> Beijing-time text inference (<= 72h).
 * Default "明天" resolves to next day 10:00 +08:00.
 */
export function resolveScheduledResetAt(event, context = {}) {
  const publishedAt = Number.isFinite(context.publishedAt)
    ? context.publishedAt
    : parseTimestamp(event?.publishedAt ?? event?.at);
  const effectiveAt = Number.isFinite(context.effectiveAt)
    ? context.effectiveAt
    : parseTimestamp(event?.effectiveAt);
  const windowEndAt = Number.isFinite(context.windowEndAt)
    ? context.windowEndAt
    : parseTimestamp(event?.windowEndAt);

  if (Number.isFinite(effectiveAt) && (!Number.isFinite(publishedAt) || effectiveAt > publishedAt)) {
    return effectiveAt;
  }
  if (Number.isFinite(windowEndAt)) {
    return windowEndAt;
  }
  if (Number.isFinite(effectiveAt)) {
    return effectiveAt;
  }
  if (!Number.isFinite(publishedAt)) return null;

  const text = typeof context.text === 'string' && context.text.trim()
    ? context.text
    : [event?.rawText, event?.title, event?.note, event?.quote, event?.summary]
        .filter((part) => typeof part === 'string' && part.trim())
        .join(' ');
  if (!text) return null;

  const bj = new Date(publishedAt + BEIJING_OFFSET_MS);
  const y = bj.getUTCFullYear();
  const mo = bj.getUTCMonth();
  const d = bj.getUTCDate();
  const cap = (ts) => Math.min(ts, publishedAt + FUTURE_RESET_MAX_HORIZON_MS);

  const relDayRe = /(明晚|明天晚上|明天晚间|tomorrow\s+(?:evening|night)|明天|明日|tomorrow|今晚|tonight)/gi;
  let match;
  while ((match = relDayRe.exec(text)) !== null) {
    const phrase = match[1].toLowerCase();
    const isTomorrowNight = phrase === '明晚' || phrase === '明天晚上' || phrase === '明天晚间' || /tomorrow\s+(?:evening|night)/.test(phrase);
    const isTomorrow = isTomorrowNight || phrase === '明天' || phrase === '明日' || phrase === 'tomorrow';
    const isTonight = phrase === '今晚' || phrase === 'tonight';
    const dayOffset = isTomorrow ? 1 : 0;
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 40);
    const parsedClock = parseClockAfterPhrase(tail);
    if (parsedClock) {
      let hour = parsedClock.hour;
      if ((isTonight || isTomorrowNight) && hour >= 1 && hour < 12 && !/^(凌晨|早上|上午|morning|am)$/.test(parsedClock.period)) {
        hour += 12;
      }
      return cap(makeBeijingTimestamp(y, mo, d + dayOffset, hour, parsedClock.minute));
    }
    if (isTomorrowNight) {
      return cap(makeBeijingTimestamp(y, mo, d + 1, 20, 0));
    }
    if (isTomorrow) {
      return cap(makeBeijingTimestamp(y, mo, d + 1, 10, 0));
    }
    if (isTonight) {
      const defaultTonight = makeBeijingTimestamp(y, mo, d, 22, 0);
      return cap(defaultTonight > publishedAt ? defaultTonight : makeBeijingTimestamp(y, mo, d + 1, 0, 0));
    }
  }

  const inHours = text.match(/\bin\s+(\d{1,2})\s*(?:h|hr|hrs|hour|hours)\b|(\d{1,2})\s*小时后/i);
  if (inHours) {
    const h = Number(inHours[1] || inHours[2]);
    if (Number.isFinite(h) && h > 0) return cap(publishedAt + h * HOUR_MS);
  }
  const inMins = text.match(/\bin\s+(\d{1,3})\s*(?:min|mins|minute|minutes)\b|(\d{1,3})\s*分钟后/i);
  if (inMins) {
    const min = Number(inMins[1] || inMins[2]);
    if (Number.isFinite(min) && min > 0) return cap(publishedAt + min * MINUTE_MS);
  }
  const inDays = text.match(/\bin\s+(\d)\s*(?:d|day|days)\b|(\d)\s*天后/i);
  if (inDays) {
    const days = Number(inDays[1] || inDays[2]);
    if (Number.isFinite(days) && days > 0) return cap(publishedAt + days * 24 * HOUR_MS);
  }
  return null;
}

function truncateText(text, maxLen = SUMMARY_MAX_LEN) {
  return cleanRedactedText(text, maxLen);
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

function stripSiteNote(text) {
  return cleanText(String(text ?? '').replace(SITE_NOTE_RE, ''));
}

function normalizeForDedup(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isHighlyOverlapping(a, b) {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length < 8) return false;
  const toBigrams = (s) => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const gShort = toBigrams(shorter);
  const gLong = toBigrams(longer);
  let hits = 0;
  for (const gram of gShort) if (gLong.has(gram)) hits += 1;
  return gShort.size > 0 && (hits / gShort.size) >= 0.75;
}

function dedupeTextParts(parts) {
  const kept = [];
  for (const raw of parts) {
    const text = cleanRedactedText(raw);
    if (!text) continue;
    let merged = false;
    for (let i = 0; i < kept.length; i++) {
      if (isHighlyOverlapping(kept[i], text)) {
        if (normalizeForDedup(text).length > normalizeForDedup(kept[i]).length) {
          kept[i] = text;
        }
        merged = true;
        break;
      }
    }
    if (!merged) kept.push(text);
  }
  return kept;
}

function normalizeMode(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (cleaned === 'sprint' || cleaned === 'soft_sprint' || cleaned === 'cooldown' || cleaned === 'none') {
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

function isQuarantinedJumpAccount(account) {
  const tags = Array.isArray(account?.tags) ? account.tags : [];
  if (tags.some((t) => DEFAULT_BAD_TAGS.includes(t))) return true;
  const iqStatus = cleanText(account?.iq?.status ?? account?.iqState?.status ?? '').toLowerCase();
  return QUARANTINED_IQ_STATUSES.has(iqStatus);
}

function isWithinHours(at, now, hours) {
  if (!Number.isFinite(at)) return false;
  const ageMs = now - at;
  return ageMs >= -MAX_FUTURE_SKEW_MS && ageMs <= hours * HOUR_MS;
}

function readResetCreditCount(account) {
  const count = account?.resetCredits?.availableCount;
  return Number.isFinite(count) && count >= 0 ? Math.round(count) : null;
}

/**
 * Deterministic 4-level classification for a normalized reset-intel event.
 * L0: official cooldown / wrap-up ("last one for a bit", etc.)
 * L3: high-confidence sprint window (explicit future reset promise, multi-source cross-check, local_jump)
 * L2: soft sprint / speculative cue needing aux review (codex note / pending_reset)
 * L1: historical / expired / far-future / informational record
 */
export function classifyIntelEvent(event, context = {}) {
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const newerResetAt = Number.isFinite(context.newerResetAt) ? context.newerResetAt : null;
  const hasLaterCooldown = Boolean(context.hasLaterCooldown);
  const latestLocalJumpAt = Number.isFinite(context.latestLocalJumpAt) ? context.latestLocalJumpAt : null;

  const publishedAt = parseTimestamp(event?.publishedAt ?? event?.at);
  const effectiveAt = parseTimestamp(event?.effectiveAt);
  const windowEndAt = parseTimestamp(event?.windowEndAt);

  // Far-future publishedAt (> now + 2h) cannot take effect prematurely.
  if (Number.isFinite(publishedAt) && publishedAt > now + MAX_FUTURE_SKEW_MS) {
    return {
      level: 'L1',
      mode: 'none',
      confidence: 50,
      ttlHours: 0,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: null,
      targetResetAt: null,
      reason: '发布时间超出当前 +2h，视为异常远期记录不得提前生效',
    };
  }

  // Expired windowEndAt MUST stay expired (never fall back to a fresh ttlHours).
  if (Number.isFinite(windowEndAt) && windowEndAt <= now) {
    return {
      level: 'L1',
      mode: 'none',
      confidence: 50,
      ttlHours: 0,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: null,
      targetResetAt: null,
      reason: '窗口截止时间已过期，归为历史记录',
    };
  }

  const at = Number.isFinite(publishedAt) ? publishedAt : null;
  const hasFutureWindowEnd = Number.isFinite(windowEndAt) && windowEndAt > now;
  const text = [event?.rawText, event?.title, event?.note, event?.quote, event?.summary]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ');
  const kind = cleanText(event?.kind).toLowerCase();
  const source = cleanText(event?.source).toLowerCase();

  const hasCooldownKeyword = COOLDOWN_KEYWORD_RE.test(text);
  const targetResetAt = resolveScheduledResetAt(event, { publishedAt: at, effectiveAt, windowEndAt, text });
  const hasExplicitFutureHint = FUTURE_WINDOW_HINT_RE.test(text) || hasFutureWindowEnd || Number.isFinite(targetResetAt);
  const isCrossChecked = event?.crossChecked === true;
  const coveredByNewerReset = Number.isFinite(newerResetAt) && Number.isFinite(at) && newerResetAt > at;
  const fulfilledByLocalJump = Number.isFinite(latestLocalJumpAt) && Number.isFinite(at) && latestLocalJumpAt >= at;
  const baseStart = Number.isFinite(effectiveAt) && effectiveAt <= now + MAX_FUTURE_SKEW_MS
    ? effectiveAt
    : at;

  if (kind === 'local_jump' && source === 'local_jump' && isWithinHours(at, now, 12)) {
    const ttlHours = 12;
    return {
      level: 'L3',
      mode: 'sprint',
      confidence: 100,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'local_jump',
      expiresAt: hasFutureWindowEnd ? windowEndAt : at + ttlHours * HOUR_MS,
      targetResetAt: null,
      reason: '本机号池同次刷新 ≥2 账号在原重置前异常回血',
    };
  }

  // Confirmed future reset target (codex-reset-cn / geminireset across reset/promise/announcement/note/pending_reset).
  const isFutureCommitCandidate = FUTURE_COMMIT_SOURCES.has(source)
    && FUTURE_COMMIT_KINDS.has(kind)
    && hasExplicitFutureHint;
  if (isFutureCommitCandidate && Number.isFinite(targetResetAt)) {
    if (targetResetAt <= now) {
      return {
        level: 'L1',
        mode: 'none',
        confidence: 50,
        ttlHours: 0,
        needsAuxReview: false,
        judgedBy: 'rule',
        expiresAt: null,
        targetResetAt,
        reason: '预告重置目标时间已过，自动核销归零',
      };
    }
    if (fulfilledByLocalJump) {
      return {
        level: 'L1',
        mode: 'none',
        confidence: 50,
        ttlHours: 0,
        needsAuxReview: false,
        judgedBy: 'rule',
        expiresAt: null,
        targetResetAt,
        reason: '本机已实锤回满，待兑现重置预告自动核销归零',
      };
    }
    const supersededAfterTarget = Number.isFinite(newerResetAt) && newerResetAt >= targetResetAt;
    if (!hasLaterCooldown && !supersededAfterTarget && isWithinHours(at, now, 72)) {
      const ttlHours = Number.isFinite(at) ? Math.max(1, Math.round((targetResetAt - at) / HOUR_MS)) : 12;
      return {
        level: 'L3',
        mode: 'sprint',
        confidence: 90,
        ttlHours,
        needsAuxReview: false,
        judgedBy: 'rule',
        expiresAt: targetResetAt,
        targetResetAt,
        reason: isCrossChecked
          ? '多源交叉印证的未来重置预告（目标时点未到）'
          : '官方确认未来将重置且目标时点未到，建议放量狂蹬',
      };
    }
  }

  if (hasCooldownKeyword && isWithinHours(at, now, INTEL_TTL_DEFAULTS_HOURS.L0) && !hasFutureWindowEnd) {
    const ttlHours = INTEL_TTL_DEFAULTS_HOURS.L0;
    return {
      level: 'L0',
      mode: 'cooldown',
      confidence: 90,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: at + ttlHours * HOUR_MS,
      targetResetAt: null,
      reason: '命中官方收口/降温表述，抑制自动冲刺预期',
    };
  }

  if (
    ((kind === 'reset' && (hasExplicitFutureHint || isCrossChecked)) || (isFutureCommitCandidate && !Number.isFinite(targetResetAt))) &&
    isWithinHours(at, now, 36) &&
    !hasLaterCooldown &&
    !fulfilledByLocalJump &&
    !coveredByNewerReset &&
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
      expiresAt: hasFutureWindowEnd ? windowEndAt : (baseStart ?? at) + ttlHours * HOUR_MS,
      targetResetAt: hasFutureWindowEnd ? windowEndAt : null,
      reason: isCrossChecked
        ? '多源交叉印证的近期重置公告'
        : '近期官方重置公告含明确未来承诺或截止时间且无后续收口',
    };
  }

  if (
    source === 'geminireset' &&
    kind === 'promise' &&
    isWithinHours(at, now, 48) &&
    !coveredByNewerReset &&
    !hasLaterCooldown &&
    !fulfilledByLocalJump
  ) {
    const ttlHours = 12;
    return {
      level: 'L3',
      mode: 'sprint',
      confidence: 90,
      ttlHours,
      needsAuxReview: false,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : (baseStart ?? at) + ttlHours * HOUR_MS,
      targetResetAt: hasFutureWindowEnd ? windowEndAt : null,
      reason: 'geminireset 48h 内未兑现重置承诺',
    };
  }

  if (source === 'codex-reset-cn' && kind === 'note' && isWithinHours(at, now, 12) && !coveredByNewerReset) {
    const ttlHours = 8;
    return {
      level: 'L2',
      mode: 'soft_sprint',
      confidence: 70,
      ttlHours,
      needsAuxReview: true,
      judgedBy: 'rule',
      expiresAt: hasFutureWindowEnd ? windowEndAt : (baseStart ?? at) + ttlHours * HOUR_MS,
      targetResetAt: null,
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
      expiresAt: hasFutureWindowEnd ? windowEndAt : (baseStart ?? at) + ttlHours * HOUR_MS,
      targetResetAt: null,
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
    targetResetAt: null,
    reason: '历史/常规记录，仅作展示',
  };
}

export function parseCodexResetRecords(payload, { strict = false } = {}) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.records)
      ? payload.records
      : Array.isArray(payload?.data)
        ? payload.data
        : null;
  if (!rows) {
    if (strict) throw new Error('codex-reset-cn 返回数据结构异常');
    return [];
  }
  const boundedRows = rows.slice(0, MAX_ROWS_PER_SOURCE);
  const events = [];
  for (const row of boundedRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const kind = sanitizeExternalKind(row.type || row.kind || 'note', 'note');
    const postTexts = Array.isArray(row.posts)
      ? row.posts.slice(0, 20).map((p) => stripSiteNote(p?.textZh || p?.text || '')).filter(Boolean)
      : [];
    const rowNote = cleanText(row.note || '');
    const publishedAt = parseTimestamp(row.publishedAt ?? row.createdAt ?? row.date ?? row.timestamp ?? row.iso);
    if (!isReasonableTimestamp(publishedAt)) continue;
    const effectiveAt = parseTimestamp(row.effectiveAt);
    const windowEndAt = parseTimestamp(row.windowEndAt ?? row.expiresAt);
    const rawId = cleanText(String(row.id ?? '')) || `${kind}:${publishedAt}:${cleanText(row.title).slice(0, 24)}`;
    const id = sanitizeSafeExternalId(rawId, 'codex');
    const rawTitle = stripSiteNote(row.title);
    const title = truncateText(rawTitle || postTexts[0] || `Codex ${kind}`, 120);
    const dedupedParts = dedupeTextParts([rowNote, ...postTexts]);
    const fullParts = dedupeTextParts([rawTitle, rowNote, ...postTexts]);
    const rawText = fullParts.join(' · ');
    const note = truncateText(dedupedParts.join(' · '), CODEX_SUMMARY_MAX_LEN);
    const summary = truncateText(note || title, CODEX_SUMMARY_MAX_LEN);
    const url = sanitizeSafeUrl(row.url);
    events.push({
      eventId: `codex-reset-cn:${id}`,
      id,
      source: 'codex-reset-cn',
      provider: 'codex',
      kind,
      at: publishedAt,
      publishedAt,
      effectiveAt: isReasonableTimestamp(effectiveAt) ? effectiveAt : null,
      windowEndAt: isReasonableTimestamp(windowEndAt) ? windowEndAt : null,
      title,
      note,
      summary,
      rawText,
      url,
      crossChecked: false,
    });
  }
  if (strict && boundedRows.length > 0 && events.length === 0) {
    throw new Error('codex-reset-cn 全部记录结构或时间无效');
  }
  return events;
}

export function parseGeminiResetEvents(payload, { strict = false } = {}) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.events)
      ? payload.events
      : Array.isArray(payload?.data)
        ? payload.data
        : null;
  if (!rows) {
    if (strict) throw new Error('geminireset 返回数据结构异常');
    return [];
  }
  const boundedRows = rows.slice(0, MAX_ROWS_PER_SOURCE);
  const events = [];
  for (const row of boundedRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const kind = sanitizeExternalKind(row.kind || row.type || 'reset', 'reset');
    const publishedAt = parseTimestamp(row.publishedAt ?? row.iso ?? row.announced_at ?? row.date ?? row.createdAt ?? row.timestamp);
    if (!isReasonableTimestamp(publishedAt)) continue;
    const effectiveAt = parseTimestamp(row.effectiveAt);
    const windowEndAt = parseTimestamp(row.windowEndAt ?? row.usable_until ?? row.expiresAt);
    const rawAuthor = typeof row.source === 'object' && row.source ? row.source.author : row.author;
    const rawUrl = typeof row.source === 'object' && row.source ? row.source.url : (row.source ?? row.url);
    const rawBody = row.quote ?? row.text ?? '';
    const title = truncateText(row.title || rawBody || `Gemini ${kind}`, 120);
    const quoteParts = [row.scope, rawAuthor, rawBody].map((v) => cleanText(v)).filter(Boolean);
    const quote = truncateText(quoteParts.join(' · '), SUMMARY_MAX_LEN);
    const url = sanitizeSafeUrl(rawUrl);
    const rawId = cleanText(String(row.id ?? '')) || `${kind}:${publishedAt}:${title.slice(0, 24)}`;
    const safeId = sanitizeSafeExternalId(rawId, 'gemini');
    events.push({
      eventId: `geminireset:${safeId}`,
      id: safeId,
      source: 'geminireset',
      provider: 'antigravity',
      kind,
      at: publishedAt,
      publishedAt,
      effectiveAt: isReasonableTimestamp(effectiveAt) ? effectiveAt : null,
      windowEndAt: isReasonableTimestamp(windowEndAt) ? windowEndAt : null,
      title,
      quote,
      note: quote,
      summary: quote || title,
      url,
      crossChecked: false,
    });
  }
  if (strict && boundedRows.length > 0 && events.length === 0) {
    throw new Error('geminireset 全部记录结构或时间无效');
  }
  return events;
}

export function parseSiResetSummary(payload, { strict = false } = {}) {
  const validObj = payload && typeof payload === 'object' && !Array.isArray(payload)
    && payload.providers && typeof payload.providers === 'object' && !Array.isArray(payload.providers);
  if (!validObj) {
    if (strict) throw new Error('si-reset 返回数据结构异常');
    return { events: [], averages: {} };
  }
  const providers = payload.providers;
  const agyInfo = providers.gemini !== undefined && providers.gemini !== null
    ? providers.gemini
    : providers.antigravity;
  const mapping = [
    ['codex', providers.codex],
    ['antigravity', agyInfo],
  ];
  const events = [];
  const averages = {};
  let sawCandidate = false;
  for (const [provider, info] of mapping) {
    if (info === undefined || info === null) continue;
    if (typeof info !== 'object' || Array.isArray(info)) {
      if (strict) throw new Error(`si-reset ${provider} 平台数据结构异常`);
      continue;
    }
    if (Number.isFinite(Number(info.avgIntervalDays)) && Number(info.avgIntervalDays) > 0) {
      averages[provider] = Math.round(Number(info.avgIntervalDays) * 10) / 10;
    }
    const rawAt = info.lastResetAt;
    const note = truncateText(info.lastResetNote || '', SUMMARY_MAX_LEN);
    const url = sanitizeSafeUrl(info.lastResetUrl);
    if (rawAt !== undefined && rawAt !== null || note || url) sawCandidate = true;
    const publishedAt = parseTimestamp(rawAt);
    if (!isReasonableTimestamp(publishedAt)) continue;
    const resetType = sanitizeExternalKind(info.lastResetType || 'reset', 'note');
    const kind = resetType;
    const label = provider === 'codex' ? 'Codex' : 'Gemini';
    const avgNote = averages[provider] ? `（平均间隔 ${averages[provider]} 天）` : '';
    const safeId = sanitizeSafeExternalId(`${provider}:${publishedAt}`, 'si');
    events.push({
      eventId: `si-reset:${safeId}`,
      id: safeId,
      source: 'si-reset',
      provider,
      kind,
      resetType,
      at: publishedAt,
      publishedAt,
      effectiveAt: null,
      windowEndAt: null,
      title: `${label} 汇总记录：${resetType || 'reset'}${avgNote}`,
      note,
      summary: note || `${label} 最近重置记录${avgNote}`,
      url,
      avgIntervalDays: averages[provider] ?? null,
      crossChecked: false,
    });
  }
  if (strict && sawCandidate && events.length === 0) {
    throw new Error('si-reset 全部记录结构或时间无效');
  }
  return { events, averages };
}

function isCrossCheckEligible(ev, now) {
  if (!ev || typeof ev !== 'object') return false;
  if (!CROSS_CHECK_ELIGIBLE_KINDS.has(cleanText(ev.kind).toLowerCase())) return false;
  const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
  if (!isReasonableTimestamp(pubAt) || pubAt > now + MAX_FUTURE_SKEW_MS) return false;
  const winEnd = parseTimestamp(ev.windowEndAt);
  if (Number.isFinite(winEnd) && winEnd <= now) return false;
  const text = [ev.title, ev.note, ev.quote, ev.summary].filter(Boolean).join(' ');
  if (COOLDOWN_KEYWORD_RE.test(text)) return false;
  return true;
}

function mergeAndClassifyEvents(rawEvents, { now, jumpList = [] } = {}) {
  // Bound pairwise work before cross-checking.
  const validRaw = rawEvents
    .filter((ev) => ev && typeof ev === 'object')
    .slice(0, MAX_ROWS_PER_SOURCE * INTEL_SOURCES.length)
    .map((ev) => ({
      ...ev,
      kind: ev.source === 'local_jump' ? 'local_jump' : sanitizeExternalKind(ev.kind, ev.source === 'codex-reset-cn' ? 'note' : 'reset'),
    }));
  const primaryUrls = new Set();
  for (const ev of validRaw) {
    if (ev.url && ev.source && ev.source !== 'si-reset') {
      primaryUrls.add(`${ev.provider}:${ev.url}`);
    }
  }

  // Strict cross-source verification: >= 2 distinct sources, same provider, both unexpired eligible
  // reset/announcement/promise (never cooldown or chatter note), same normalized URL OR same window + <=2h.
  const isCrossCheckedEvent = (candidate) => {
    if (!isCrossCheckEligible(candidate, now)) return false;
    const matchedSources = new Set([candidate.source]);
    const candAt = parseTimestamp(candidate.publishedAt ?? candidate.at);
    const candWin = parseTimestamp(candidate.windowEndAt);
    for (const other of validRaw) {
      if (other === candidate || other.provider !== candidate.provider || !other.source) continue;
      if (other.source === candidate.source) continue;
      if (!isCrossCheckEligible(other, now)) continue;
      const sameUrl = Boolean(candidate.url && other.url && candidate.url === other.url);
      const otherAt = parseTimestamp(other.publishedAt ?? other.at);
      const otherWin = parseTimestamp(other.windowEndAt);
      const windowConsistent = Number.isFinite(candWin)
        && Number.isFinite(otherWin)
        && Math.abs(candWin - otherWin) <= CROSS_CHECK_WINDOW_MS;
      const nearTime = windowConsistent && Number.isFinite(candAt) && Number.isFinite(otherAt)
        && Math.abs(candAt - otherAt) <= CROSS_CHECK_WINDOW_MS;
      if (sameUrl || nearTime) matchedSources.add(other.source);
    }
    return matchedSources.size >= 2;
  };

  const deduped = new Map();
  for (const ev of validRaw) {
    if (ev.source === 'si-reset' && ev.url && primaryUrls.has(`${ev.provider}:${ev.url}`)) continue;
    const key = ev.eventId || `${ev.source}:${ev.provider}:${ev.kind}:${ev.at ?? 0}:${ev.title}`;
    const prev = deduped.get(key);
    const crossChecked = isCrossCheckedEvent(ev);
    if (!prev || (ev.summary?.length || 0) > (prev.summary?.length || 0)) {
      deduped.set(key, {
        ...ev,
        url: sanitizeSafeUrl(ev.url),
        title: cleanRedactedText(ev.title, 120),
        note: cleanRedactedText(ev.note, ev.source === 'codex-reset-cn' ? CODEX_SUMMARY_MAX_LEN : SUMMARY_MAX_LEN),
        summary: cleanRedactedText(ev.summary, ev.source === 'codex-reset-cn' ? CODEX_SUMMARY_MAX_LEN : SUMMARY_MAX_LEN),
        crossChecked,
      });
    }
  }

  const list = [...deduped.values()];

  const resetsByProvider = { codex: [], antigravity: [] };
  const cooldownsByProvider = { codex: [], antigravity: [] };
  const latestJumpByProvider = { codex: null, antigravity: null };
  for (const jump of Array.isArray(jumpList) ? jumpList : []) {
    const jt = parseTimestamp(jump?.publishedAt ?? jump?.at);
    if (!Number.isFinite(jt) || jt > now + MAX_FUTURE_SKEW_MS) continue;
    const bucket = jump?.provider === 'antigravity' ? 'antigravity' : 'codex';
    if (latestJumpByProvider[bucket] === null || jt > latestJumpByProvider[bucket]) {
      latestJumpByProvider[bucket] = jt;
    }
  }
  for (const ev of list) {
    const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
    if (!Number.isFinite(pubAt) || pubAt > now + MAX_FUTURE_SKEW_MS) continue;
    const bucket = ev.provider === 'antigravity' ? 'antigravity' : 'codex';
    if (ev.kind === 'reset') resetsByProvider[bucket].push(pubAt);
    const combinedText = [ev.rawText, ev.title, ev.note, ev.quote, ev.summary].filter(Boolean).join(' ');
    const targetResetAt = resolveScheduledResetAt(ev, { publishedAt: pubAt, text: combinedText });
    const hasActiveFutureTarget = Number.isFinite(targetResetAt) && targetResetAt > now;
    if (COOLDOWN_KEYWORD_RE.test(combinedText) && isWithinHours(pubAt, now, INTEL_TTL_DEFAULTS_HOURS.L0) && !hasActiveFutureTarget) {
      cooldownsByProvider[bucket].push(pubAt);
    }
  }

  const classified = list.map((ev) => {
    const providerKey = ev.provider === 'antigravity' ? 'antigravity' : 'codex';
    const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
    const newerResetAt = resetsByProvider[providerKey].reduce(
      (max, ts) => (Number.isFinite(pubAt) && ts > pubAt && ts > max ? ts : max),
      null,
    );
    const hasLaterCooldown = cooldownsByProvider[providerKey].some(
      (ts) => Number.isFinite(pubAt) && ts >= pubAt && ts !== pubAt,
    );
    const latestLocalJumpAt = latestJumpByProvider[providerKey];

    const cls = classifyIntelEvent(ev, { now, newerResetAt, hasLaterCooldown, latestLocalJumpAt });
    const { rawText: _rawText, ...publicEv } = ev;
    return {
      ...publicEv,
      rulesVersion: INTEL_RULES_VERSION,
      level: cls.level,
      mode: cls.mode,
      confidence: cls.confidence,
      ttlHours: cls.ttlHours,
      expiresAt: cls.expiresAt,
      targetResetAt: cls.targetResetAt ?? null,
      needsAuxReview: cls.needsAuxReview,
      judgedBy: cls.judgedBy,
      reason: cls.reason,
    };
  });

  classified.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return classified.slice(0, INTEL_EVENTS_LIMIT);
}

async function readResponseJsonLimited(res, maxBytes = MAX_RESPONSE_BYTES) {
  const clHeader = res?.headers?.get?.('content-length');
  if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error('响应体超过 2MB 上限');
    }
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('响应体超过 2MB 上限');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return JSON.parse(text);
  }

  if (typeof res?.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('响应体超过 2MB 上限');
    }
    return JSON.parse(text);
  }

  const parsed = await res.json();
  if (parsed !== undefined) {
    const approxBytes = Buffer.byteLength(JSON.stringify(parsed), 'utf8');
    if (approxBytes > maxBytes) {
      throw new Error('响应体超过 2MB 上限');
    }
  }
  return parsed;
}

async function fetchJsonWithTimeout(url, fetchFn, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, activeControllers = null) {
  const controller = new AbortController();
  if (activeControllers) activeControllers.add(controller);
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
    return await readResponseJsonLimited(res, maxBytes);
  } finally {
    clearTimeout(timer);
    if (activeControllers) activeControllers.delete(controller);
  }
}

function resolveBoundSourceWindowEnd(provider, eventId, evidenceAt, eventList = []) {
  if (!provider || !Array.isArray(eventList) || eventList.length === 0) return null;
  let matched = [];
  if (eventId) {
    matched = eventList.filter((ev) => ev?.provider === provider && ev?.eventId === eventId);
  }
  if (matched.length === 0 && Number.isFinite(evidenceAt)) {
    matched = eventList.filter((ev) => {
      if (ev?.provider !== provider) return false;
      const evPubAt = parseTimestamp(ev.publishedAt ?? ev.at);
      return Number.isFinite(evPubAt) && evPubAt === evidenceAt;
    });
  }
  let earliest = null;
  for (const ev of matched) {
    const winEnd = parseTimestamp(ev?.windowEndAt);
    if (Number.isFinite(winEnd) && (earliest === null || winEnd < earliest)) {
      earliest = winEnd;
    }
  }
  return earliest;
}

function resolveEffectiveAuxExpiry(report, eventList = []) {
  if (!report || typeof report !== 'object') return null;
  const candidates = [];
  const ownExpires = parseTimestamp(report.expiresAt);
  const ownWinEnd = parseTimestamp(report.windowEndAt);
  const storedBoundWinEnd = parseTimestamp(report.boundWindowEndAt);
  const evidenceAt = parseTimestamp(report.basedOnEventAt);
  const level = normalizeLevel(report.level);
  const liveBoundWinEnd = resolveBoundSourceWindowEnd(
    report.provider,
    report.eventId,
    evidenceAt,
    eventList,
  );
  if (Number.isFinite(ownExpires)) candidates.push(ownExpires);
  if (Number.isFinite(ownWinEnd)) candidates.push(ownWinEnd);
  if (Number.isFinite(storedBoundWinEnd)) candidates.push(storedBoundWinEnd);
  if (Number.isFinite(liveBoundWinEnd)) candidates.push(liveBoundWinEnd);
  if (Number.isFinite(evidenceAt)) {
    const rawTtl = Number.isFinite(report.ttlHours) && report.ttlHours > 0
      ? report.ttlHours
      : (INTEL_TTL_DEFAULTS_HOURS[level] ?? 0);
    const maxTtl = level === 'L0' ? INTEL_TTL_DEFAULTS_HOURS.L0 : 72;
    if (!Number.isFinite(ownWinEnd) && rawTtl > 0) {
      candidates.push(evidenceAt + Math.min(rawTtl, maxTtl) * HOUR_MS);
    }
    if (level === 'L0') {
      candidates.push(evidenceAt + L0_EVIDENCE_MAX_AGE_MS);
    }
  }
  return candidates.length ? Math.min(...candidates) : null;
}

function computeLatestBaselineAt(provider, at, eventList = [], jumpList = []) {
  let latest = null;
  for (const jump of jumpList) {
    if (jump?.provider !== provider) continue;
    if (Number.isFinite(jump.expiresAt) && jump.expiresAt <= at) continue;
    const jt = parseTimestamp(jump.publishedAt ?? jump.at);
    if (Number.isFinite(jt) && jt <= at + MAX_FUTURE_SKEW_MS && (latest === null || jt > latest)) {
      latest = jt;
    }
  }
  for (const ev of eventList) {
    if (ev?.provider !== provider) continue;
    const et = parseTimestamp(ev.publishedAt ?? ev.at);
    if (Number.isFinite(et) && et <= at + MAX_FUTURE_SKEW_MS && (latest === null || et > latest)) {
      latest = et;
    }
  }
  return latest;
}

function revalidateAuxReport(rep, provider, { at, eventList, jumpList, providerClearedAt }) {
  if (!rep || typeof rep !== 'object' || Array.isArray(rep)) return null;
  const level = normalizeLevel(rep.level);
  const mode = rep.mode !== undefined ? normalizeMode(rep.mode) : (level ? defaultModeForLevel(level) : null);
  if (!level || !mode) return null;
  const normalizedRep = { ...rep, provider, level, mode };
  const effectiveExpiresAt = resolveEffectiveAuxExpiry(normalizedRep, eventList);
  if (Number.isFinite(effectiveExpiresAt) && effectiveExpiresAt <= at) return null;

  const evidenceAt = parseTimestamp(normalizedRep.basedOnEventAt);
  const reportedAt = parseTimestamp(normalizedRep.reportedAt);
  if (Number.isFinite(providerClearedAt)) {
    if (!Number.isFinite(reportedAt) || reportedAt <= providerClearedAt || !Number.isFinite(evidenceAt) || evidenceAt <= providerClearedAt) {
      return null;
    }
  }

  const liveBound = resolveBoundSourceWindowEnd(provider, normalizedRep.eventId, evidenceAt, eventList);
  if (Number.isFinite(liveBound) && liveBound <= at) return null;
  const storedBound = parseTimestamp(normalizedRep.boundWindowEndAt);
  if (Number.isFinite(storedBound) && storedBound <= at) return null;

  if (normalizedRep.eventId) {
    const anyMatch = eventList.find((ev) => ev?.eventId === normalizedRep.eventId) || null;
    if (anyMatch) {
      if (anyMatch.provider !== provider) return null;
      const matchedPubAt = parseTimestamp(anyMatch.publishedAt ?? anyMatch.at);
      if (Number.isFinite(matchedPubAt) && matchedPubAt > at + MAX_FUTURE_SKEW_MS) return null;
      if (anyMatch.level === 'L1' && Number.isFinite(matchedPubAt) && (at - matchedPubAt) > 48 * HOUR_MS) return null;
    }
  }

  if ((level === 'L3' || level === 'L2') && Number.isFinite(evidenceAt) && (at - evidenceAt) > 48 * HOUR_MS) {
    return null;
  }
  if (level === 'L0' && Number.isFinite(evidenceAt) && (at - evidenceAt) > L0_EVIDENCE_MAX_AGE_MS) {
    return null;
  }

  const latestRaw = computeLatestBaselineAt(provider, at, eventList, jumpList);
  if (latestRaw !== null) {
    if (
      (Number.isFinite(evidenceAt) && latestRaw > evidenceAt) ||
      (!Number.isFinite(evidenceAt) && Number.isFinite(reportedAt) && latestRaw > reportedAt) ||
      (Number.isFinite(reportedAt) && latestRaw > reportedAt)
    ) {
      return null;
    }
  }

  const nextBound = Number.isFinite(liveBound) && Number.isFinite(storedBound)
    ? Math.min(liveBound, storedBound)
    : (Number.isFinite(liveBound) ? liveBound : (Number.isFinite(storedBound) ? storedBound : null));
  return {
    ...normalizedRep,
    boundWindowEndAt: nextBound,
    expiresAt: effectiveExpiresAt,
  };
}

export function createResetIntel({
  storage,
  fetchFn = globalThis.fetch,
  now = Date.now,
  onLog = () => {},
  onChanged = () => {},
  timeoutMs = FETCH_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BYTES,
} = {}) {
  let loaded = false;
  let disposed = false;
  let fetching = false;
  const activeControllers = new Set();
  let lastFetchedAt = null;
  let events = [];
  let localJumps = [];
  let activeReports = { codex: null, antigravity: null };
  let clearedAt = { codex: null, antigravity: null };
  let clearGeneration = { codex: 0, antigravity: 0 };
  let lastSeenAccounts = { codex: {}, antigravity: {} };
  let reviewedEventIds = [];
  let dispatchedAuxEvents = {}; // { [eventId]: dispatchedAtMs }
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

  let intelWriteQueue = Promise.resolve();
  function enqueueIntelWrite(fn, disposedResult = undefined) {
    const task = intelWriteQueue.then(() => {
      if (disposed) return disposedResult;
      return fn();
    });
    intelWriteQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  function pruneDispatchedObject(map) {
    const entries = Object.entries(map || {})
      .filter(([id, ts]) => Boolean(id) && Number.isFinite(ts))
      .sort((a, b) => b[1] - a[1])
      .slice(0, REVIEWED_IDS_LIMIT);
    return Object.fromEntries(entries);
  }

  function pruneDispatchedMap() {
    dispatchedAuxEvents = pruneDispatchedObject(dispatchedAuxEvents);
  }

  function buildStoragePayload({
    nextLastFetchedAt = lastFetchedAt,
    nextEvents = events,
    nextLocalJumps = localJumps,
    nextActiveReports = activeReports,
    nextClearedAt = clearedAt,
    nextClearGeneration = clearGeneration,
    nextLastSeenAccounts = lastSeenAccounts,
    nextReviewedEventIds = reviewedEventIds,
    nextDispatchedAuxEvents = dispatchedAuxEvents,
    nextAverages = averages,
    nextSources = sources,
  } = {}) {
    const prunedDispatched = pruneDispatchedObject(nextDispatchedAuxEvents);
    return {
      rulesVersion: INTEL_RULES_VERSION,
      lastFetchedAt: nextLastFetchedAt,
      events: nextEvents.slice(0, INTEL_EVENTS_LIMIT),
      localJumps: nextLocalJumps.slice(0, LOCAL_JUMPS_LIMIT),
      activeReports: nextActiveReports,
      clearedAt: nextClearedAt,
      clearGeneration: nextClearGeneration,
      lastSeenAccounts: nextLastSeenAccounts,
      reviewedEventIds: nextReviewedEventIds.slice(-REVIEWED_IDS_LIMIT),
      dispatchedAuxEvents: prunedDispatched,
      dispatchedAuxEventIds: Object.keys(prunedDispatched).slice(-REVIEWED_IDS_LIMIT),
      averages: nextAverages,
      sources: nextSources,
    };
  }

  function persistQueued() {
    if (disposed) return Promise.resolve();
    return enqueueIntelWrite(async () => {
      await ready;
      if (disposed) return;
      const payload = buildStoragePayload();
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, payload);
      } catch { /* ignore best-effort background persist */ }
    });
  }

  function getPrunedActiveReports(map, at = now(), eventList = events) {
    const nextActiveReports = { ...map };
    let changed = false;
    for (const p of ['codex', 'antigravity']) {
      const rep = nextActiveReports[p];
      if (!rep) continue;
      const effectiveExp = resolveEffectiveAuxExpiry({ ...rep, provider: rep.provider || p }, eventList);
      if (Number.isFinite(effectiveExp) && effectiveExp <= at) {
        nextActiveReports[p] = null;
        changed = true;
      } else if (effectiveExp !== null) {
        const liveBound = resolveBoundSourceWindowEnd(rep.provider || p, rep.eventId, parseTimestamp(rep.basedOnEventAt), eventList);
        const storedBound = parseTimestamp(rep.boundWindowEndAt);
        const nextBound = Number.isFinite(liveBound) && Number.isFinite(storedBound)
          ? Math.min(liveBound, storedBound)
          : (Number.isFinite(liveBound) ? liveBound : (Number.isFinite(storedBound) ? storedBound : null));
        if (effectiveExp !== rep.expiresAt || nextBound !== (rep.boundWindowEndAt ?? null)) {
          nextActiveReports[p] = {
            ...rep,
            boundWindowEndAt: nextBound,
            expiresAt: effectiveExp,
          };
          changed = true;
        }
      }
    }
    return { nextActiveReports, changed };
  }

  function hydrate(saved) {
    if (!saved || typeof saved !== 'object') return;
    const bootAt = now();
    const eventIdMap = new Map();
    if (Number.isFinite(saved.lastFetchedAt)) lastFetchedAt = saved.lastFetchedAt;
    if (Array.isArray(saved.localJumps)) localJumps = saved.localJumps.slice(0, LOCAL_JUMPS_LIMIT);
    if (Array.isArray(saved.events)) {
      const needsReclassify = saved.rulesVersion !== INTEL_RULES_VERSION
        || saved.events.some((ev) => ev && typeof ev === 'object' && (ev.judgedBy === 'aux' || ev.rulesVersion !== INTEL_RULES_VERSION));
      if (needsReclassify) {
        const sanitizedRaw = saved.events
          .slice(0, INTEL_EVENTS_LIMIT)
          .filter((ev) => ev && typeof ev === 'object')
          .map((ev) => {
            const { level, mode, confidence, ttlHours, expiresAt, targetResetAt, needsAuxReview, judgedBy, reason, rulesVersion, ...rest } = ev;
            const src = cleanText(rest.source).toLowerCase();
            const provider = normalizeProvider(rest.provider) || (src === 'geminireset' ? 'antigravity' : 'codex');
            const oldEventId = typeof rest.eventId === 'string' ? rest.eventId : '';
            let nextKind;
            if (src === 'local_jump') {
              nextKind = 'local_jump';
            } else if (src === 'si-reset') {
              nextKind = sanitizeExternalKind(rest.resetType || rest.kind, 'note');
            } else {
              nextKind = sanitizeExternalKind(rest.kind, src === 'codex-reset-cn' ? 'note' : 'reset');
            }
            let nextId = rest.id;
            let nextEventId = oldEventId;
            if (src === 'codex-reset-cn' || src === 'geminireset' || src === 'si-reset') {
              const prefix = src === 'codex-reset-cn' ? 'codex' : (src === 'geminireset' ? 'gemini' : 'si');
              const fallbackId = `${provider}:${parseTimestamp(rest.publishedAt ?? rest.at) ?? 0}`;
              const rawIdPart = rest.id !== undefined && rest.id !== null && String(rest.id).trim() !== ''
                ? String(rest.id)
                : (oldEventId.startsWith(`${src}:`) ? oldEventId.slice(src.length + 1) : fallbackId);
              const safeId = sanitizeSafeExternalId(rawIdPart, prefix);
              nextId = safeId;
              nextEventId = `${src}:${safeId}`;
            }
            if (oldEventId && nextEventId && oldEventId !== nextEventId) {
              eventIdMap.set(oldEventId, nextEventId);
            }
            return {
              ...rest,
              provider,
              id: nextId,
              eventId: nextEventId,
              kind: nextKind,
            };
          });
        events = mergeAndClassifyEvents(sanitizedRaw, { now: bootAt, jumpList: localJumps });
      } else {
        events = saved.events.slice(0, INTEL_EVENTS_LIMIT);
      }
    }
    if (saved.clearedAt && typeof saved.clearedAt === 'object') {
      clearedAt = {
        codex: Number.isFinite(saved.clearedAt.codex) ? saved.clearedAt.codex : null,
        antigravity: Number.isFinite(saved.clearedAt.antigravity) ? saved.clearedAt.antigravity : null,
      };
    }
    if (saved.clearGeneration && typeof saved.clearGeneration === 'object') {
      clearGeneration = {
        codex: Number.isInteger(saved.clearGeneration.codex) && saved.clearGeneration.codex >= 0 ? saved.clearGeneration.codex : 0,
        antigravity: Number.isInteger(saved.clearGeneration.antigravity) && saved.clearGeneration.antigravity >= 0 ? saved.clearGeneration.antigravity : 0,
      };
    }
    if (saved.activeReports && typeof saved.activeReports === 'object') {
      const nextReports = { codex: null, antigravity: null };
      for (const p of ['codex', 'antigravity']) {
        const rawRep = saved.activeReports[p];
        if (!rawRep || typeof rawRep !== 'object') continue;
        const mappedEventId = rawRep.eventId
          ? (eventIdMap.get(rawRep.eventId) ?? sanitizeSafeExternalId(rawRep.eventId, 'aux'))
          : rawRep.eventId;
        const candidate = { ...rawRep, eventId: mappedEventId };
        nextReports[p] = revalidateAuxReport(candidate, p, {
          at: bootAt,
          eventList: events,
          jumpList: localJumps,
          providerClearedAt: clearedAt[p],
        });
      }
      activeReports = nextReports;
    }
    if (saved.lastSeenAccounts && typeof saved.lastSeenAccounts === 'object') {
      lastSeenAccounts = {
        codex: saved.lastSeenAccounts.codex && typeof saved.lastSeenAccounts.codex === 'object' ? { ...saved.lastSeenAccounts.codex } : {},
        antigravity: saved.lastSeenAccounts.antigravity && typeof saved.lastSeenAccounts.antigravity === 'object' ? { ...saved.lastSeenAccounts.antigravity } : {},
      };
    }
    if (Array.isArray(saved.reviewedEventIds)) {
      reviewedEventIds = saved.reviewedEventIds
        .filter((x) => typeof x === 'string' && x)
        .map((id) => eventIdMap.get(id) ?? sanitizeSafeExternalId(id, 'aux'))
        .slice(-REVIEWED_IDS_LIMIT);
    }
    if (saved.dispatchedAuxEvents && typeof saved.dispatchedAuxEvents === 'object' && !Array.isArray(saved.dispatchedAuxEvents)) {
      dispatchedAuxEvents = {};
      for (const [id, ts] of Object.entries(saved.dispatchedAuxEvents)) {
        if (typeof id === 'string' && id && Number.isFinite(ts)) {
          const mappedId = eventIdMap.get(id) ?? sanitizeSafeExternalId(id, 'aux');
          dispatchedAuxEvents[mappedId] = ts;
        }
      }
      pruneDispatchedMap();
    } else if (Array.isArray(saved.dispatchedAuxEventIds)) {
      const fallbackAt = Number.isFinite(saved.lastFetchedAt) ? saved.lastFetchedAt : bootAt;
      dispatchedAuxEvents = {};
      for (const id of saved.dispatchedAuxEventIds.slice(-REVIEWED_IDS_LIMIT)) {
        if (typeof id === 'string' && id) {
          const mappedId = eventIdMap.get(id) ?? sanitizeSafeExternalId(id, 'aux');
          dispatchedAuxEvents[mappedId] = fallbackAt;
        }
      }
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
    const { nextActiveReports, changed } = getPrunedActiveReports(activeReports, at, events);
    if (changed) activeReports = nextActiveReports;
    return changed;
  }

  async function refresh() {
    await ready;
    if (disposed) return { success: false, disposed: true, errors: ['已停止'], snapshot: snapshot() };
    if (fetching) return { success: false, busy: true, errors: ['正在拉取情报，请稍候'], snapshot: snapshot() };
    if (typeof fetchFn !== 'function') {
      return { success: false, errors: ['当前环境不支持 fetch'], snapshot: snapshot() };
    }
    fetching = true;
    const at = now();
    const errors = [];
    const collected = [];
    const fetchedAverages = [];
    const nextSources = [];
    let okCount = 0;

    try {
      await Promise.all(INTEL_SOURCES.map(async (meta) => {
        if (disposed) return;
        const fetchAndParse = async (targetUrl) => {
          const payload = await fetchJsonWithTimeout(targetUrl, fetchFn, timeoutMs, maxResponseBytes, activeControllers);
          if (meta.id === 'codex-reset-cn') {
            return { parsedEvents: parseCodexResetRecords(payload, { strict: true }), nextAverages: null };
          }
          if (meta.id === 'geminireset') {
            return { parsedEvents: parseGeminiResetEvents(payload, { strict: true }), nextAverages: null };
          }
          const summary = parseSiResetSummary(payload, { strict: true });
          return { parsedEvents: summary.events, nextAverages: summary.averages };
        };

        try {
          let outcome;
          try {
            outcome = await fetchAndParse(meta.url);
          } catch (primaryErr) {
            if (disposed || !meta.fallbackUrl) throw primaryErr;
            try {
              outcome = await fetchAndParse(meta.fallbackUrl);
            } catch {
              throw primaryErr;
            }
          }
          const { parsedEvents, nextAverages } = outcome;
          if (nextAverages) fetchedAverages.push(nextAverages);
          collected.push(...parsedEvents);
          okCount += 1;
          nextSources.push({
            ...meta,
            ok: true,
            lastFetchedAt: at,
            error: null,
            count: parsedEvents.length,
          });
        } catch (err) {
          const msg = cleanRedactedText(
            err?.name === 'AbortError' ? '请求超时（8s）' : (err?.message || '拉取失败'),
            160,
          );
          const prevCount = events.filter((ev) => ev?.source === meta.id).length;
          errors.push(`${meta.label}: ${msg}`);
          nextSources.push({
            ...meta,
            ok: false,
            lastFetchedAt: at,
            error: msg,
            count: prevCount,
          });
        }
      }));

      if (disposed) {
        return { success: false, disposed: true, errors: ['已停止'], snapshot: snapshot() };
      }

      const committed = await enqueueIntelWrite(async () => {
        const commitAt = now();
        const nextById = new Map(nextSources.map((s) => [s.id, s]));
        const committedSources = INTEL_SOURCES.map((meta) => {
          const entry = nextById.get(meta.id);
          if (!entry) return meta;
          if (entry.ok === false) {
            return { ...entry, count: events.filter((ev) => ev?.source === meta.id).length };
          }
          return entry;
        });
        const mergedAverages = fetchedAverages.reduce((acc, item) => ({ ...acc, ...item }), { ...averages });
        let committedEvents = events;
        if (okCount > 0) {
          const failedSourceIds = new Set(nextSources.filter((s) => !s.ok).map((s) => s.id));
          const retained = failedSourceIds.size
            ? events.filter((ev) => failedSourceIds.has(ev?.source))
            : [];
          committedEvents = mergeAndClassifyEvents([...collected, ...retained], { now: commitAt, jumpList: localJumps });
        }
        // Re-tighten or expire activeReports against the freshly committed events (e.g. upstream shrank windowEndAt).
        const { nextActiveReports } = getPrunedActiveReports(activeReports, commitAt, committedEvents);
        if (disposed) return false;
        const payload = buildStoragePayload({
          nextLastFetchedAt: at,
          nextEvents: committedEvents,
          nextActiveReports,
          nextAverages: mergedAverages,
          nextSources: committedSources,
        });
        try {
          await storage?.set?.(INTEL_STORAGE_KEY, payload);
        } catch { /* ignore best-effort persist on refresh */ }
        if (disposed) return false;
        sources = committedSources;
        averages = mergedAverages;
        lastFetchedAt = at;
        activeReports = nextActiveReports;
        events = committedEvents;
        return true;
      }, false);
      if (!committed || disposed) {
        return { success: false, disposed: true, errors: ['已停止'], snapshot: snapshot() };
      }
      if (errors.length) onLog(`重置情报部分源拉取失败：${errors.join('；')}`);
      else onLog(`已刷新三源重置情报（${events.length} 条）`);
      onChanged();
      return { success: okCount > 0, errors, okCount, snapshot: snapshot() };
    } finally {
      fetching = false;
    }
  }

  /**
   * Detect unexpected mid-cycle pool jumps: >= 2 eligible in-pool non-API-key accounts
   * jumping >= +25 pp to >= 95% vs a fresh consecutive sample (<= 2h old) while original
   * resetsAt is still > 2h in the future, excluding known reset-credit redemptions.
   */
  function detectLocalPoolJump(provider, accounts, at = now(), opts = {}) {
    if (disposed) return null;
    const p = normalizeProvider(provider);
    if (!p || !Array.isArray(accounts)) return null;
    const prevMap = lastSeenAccounts[p] && typeof lastSeenAccounts[p] === 'object' ? lastSeenAccounts[p] : {};
    const nextMap = {};
    const jumped = [];
    const managedMode = Boolean(opts.managedMode || opts.requireInApiPool);

    for (const acc of accounts) {
      if (!acc || typeof acc !== 'object' || !acc.id) continue;
      if (acc.skipped === true || acc.excluded === true) continue;
      if (isApiKeyAccount(acc)) continue;
      if (isQuarantinedJumpAccount(acc)) continue;
      if (managedMode && acc.inApiPool === false) continue;
      const weekly = acc.weekly;
      const rem = weekly?.remaining;
      const resetsAt = parseTimestamp(weekly?.resetsAt);
      if (weekly?.valid === false || !Number.isFinite(rem)) continue;

      const sampleAt = parseTimestamp(acc.updatedAt ?? acc.quotaUpdatedAt ?? acc.fetchedAt);
      if (!Number.isFinite(sampleAt)) continue;
      if ((at - sampleAt) < 0 || (at - sampleAt) > LOCAL_JUMP_SAMPLE_MAX_AGE_MS) continue;

      const curCredits = readResetCreditCount(acc);
      const key = `${p}:${acc.id}`;
      const prev = prevMap[key] ?? prevMap[acc.id];
      const prevUpdatedAt = prev ? parseTimestamp(prev.updatedAt) : null;
      if (prev && Number.isFinite(prevUpdatedAt) && sampleAt <= prevUpdatedAt) {
        // Out-of-order older or duplicate sample: keep entire previous baseline intact.
        nextMap[key] = { ...prev };
        continue;
      }
      const isNewerSample = Boolean(
        Number.isFinite(prevUpdatedAt) &&
        sampleAt > prevUpdatedAt &&
        (sampleAt - prevUpdatedAt) <= LOCAL_JUMP_SAMPLE_MAX_AGE_MS,
      );
      const lastCreditRedeemedAt = parseTimestamp(acc.lastCreditRedeemedAt);
      const creditRedeemed = Boolean(
        acc.resetCreditRedeemed === true ||
        (Number.isFinite(lastCreditRedeemedAt) && (at - lastCreditRedeemedAt) >= 0 && (at - lastCreditRedeemedAt) <= LOCAL_JUMP_SAMPLE_MAX_AGE_MS) ||
        (prev && Number.isFinite(prev.resetCreditsAvailable) && Number.isFinite(curCredits) && curCredits < prev.resetCreditsAvailable),
      );

      if (
        isNewerSample &&
        !creditRedeemed &&
        Number.isFinite(prev.weeklyRemaining) &&
        Number.isFinite(prev.weeklyResetsAt) &&
        (prev.weeklyResetsAt - at) > 2 * HOUR_MS
      ) {
        const delta = Math.round((rem - prev.weeklyRemaining) * 10) / 10;
        if (delta >= 25 && rem >= 95) {
          jumped.push({
            id: cleanRedactedText(String(acc.id), 64),
            from: Math.round(prev.weeklyRemaining),
            to: Math.round(rem),
            delta: Math.round(delta),
          });
        }
      }

      nextMap[key] = {
        weeklyRemaining: rem,
        weeklyResetsAt: resetsAt,
        resetCreditsAvailable: curCredits,
        updatedAt: sampleAt,
      };
    }

    // Prune departed / ineligible accounts by replacing lastSeenAccounts[p] wholesale.
    lastSeenAccounts[p] = nextMap;
    if (jumped.length < 2) {
      void persistQueued();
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
      publishedAt: at,
      effectiveAt: at,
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
    // Immediately retire any pending future-reset L3 events fulfilled by this local pool jump.
    events = mergeAndClassifyEvents(events, { now: at, jumpList: localJumps });
    onLog(record.summary);
    void persistQueued();
    onChanged();
    return record;
  }

  function latestPlatformBaselineAt(provider, at) {
    return computeLatestBaselineAt(provider, at, events, localJumps);
  }

  async function reportIntel(input = {}) {
    await ready;
    if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
    const receivedAt = now();
    return enqueueIntelWrite(async () => {
      const at = now();
      const { nextActiveReports: liveActiveReports } = getPrunedActiveReports(activeReports, at, events);
      const provider = normalizeProvider(input?.provider);
      if (!provider) return { success: false, accepted: false, applied: false, reason: 'provider 必须为 codex 或 antigravity' };
      const level = normalizeLevel(input?.level);
      if (!level) return { success: false, accepted: false, applied: false, reason: 'level 必须为 L0 / L1 / L2 / L3' };
      const mode = input.mode !== undefined ? normalizeMode(input.mode) : defaultModeForLevel(level);
      if (!mode) return { success: false, accepted: false, applied: false, reason: 'mode 必须为 sprint / soft_sprint / cooldown / none' };
      const confidence = clampNumber(input.confidence, 0, 100, defaultConfidenceForLevel(level));
      const defaultTtl = INTEL_TTL_DEFAULTS_HOURS[level] ?? 0;
      const maxTtl = level === 'L0' ? INTEL_TTL_DEFAULTS_HOURS.L0 : 72;
      const ttlHours = input.ttlHours !== undefined ? clampNumber(input.ttlHours, 0, maxTtl, defaultTtl) : defaultTtl;

      let parsedWindowEnd = null;
      if (input.windowEndAt !== undefined && input.windowEndAt !== null && input.windowEndAt !== '') {
        parsedWindowEnd = parseTimestamp(input.windowEndAt);
        if (!Number.isFinite(parsedWindowEnd)) {
          return { success: false, accepted: false, applied: false, reason: 'invalid_window_end' };
        }
        if (parsedWindowEnd <= at) {
          onLog(`辅会话研判被拒（窗口已过期）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'expired_window' };
        }
      }

      const rawEventId = cleanText(input.eventId);
      let matchedEvent = null;
      if (rawEventId) {
        const anyMatch = events.find((ev) => ev?.eventId === rawEventId) || null;
        if (anyMatch && anyMatch.provider !== provider) {
          onLog(`辅会话研判被拒（跨平台 eventId）：${provider} != ${anyMatch.provider}`);
          return { success: false, accepted: false, applied: false, reason: 'cross_platform_event_id' };
        }
        if (anyMatch) {
          const matchedPubAt = parseTimestamp(anyMatch.publishedAt ?? anyMatch.at);
          const matchedWinEnd = parseTimestamp(anyMatch.windowEndAt);
          const isStaleLegacyL1 = anyMatch.level === 'L1'
            && Number.isFinite(matchedPubAt)
            && (at - matchedPubAt) > 48 * HOUR_MS;
          if (
            (Number.isFinite(matchedWinEnd) && matchedWinEnd <= at) ||
            (Number.isFinite(matchedPubAt) && matchedPubAt > at + MAX_FUTURE_SKEW_MS) ||
            isStaleLegacyL1
          ) {
            onLog(`辅会话研判被拒（原事件已过窗、陈旧 L1 或远期越界）：${provider}`);
            return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
          }
        }
        matchedEvent = anyMatch;
      }

      let explicitBasedOn = null;
      if (input.basedOnEventAt !== undefined && input.basedOnEventAt !== null && input.basedOnEventAt !== '') {
        explicitBasedOn = parseTimestamp(input.basedOnEventAt);
        if (!Number.isFinite(explicitBasedOn)) {
          return { success: false, accepted: false, applied: false, reason: 'invalid_based_on_event_at' };
        }
        if (explicitBasedOn > at + MAX_FUTURE_SKEW_MS) {
          return { success: false, accepted: false, applied: false, reason: 'future_based_on_event_at' };
        }
      }

      const matchedAt = matchedEvent ? parseTimestamp(matchedEvent.publishedAt ?? matchedEvent.at) : null;
      if (matchedEvent && Number.isFinite(matchedAt) && Number.isFinite(explicitBasedOn) && explicitBasedOn > matchedAt + MINUTE_MS) {
        onLog(`辅会话研判被拒（伪造依据时间晚于匹配原帖）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      const evidenceAt = matchedEvent && Number.isFinite(matchedAt)
        ? (Number.isFinite(explicitBasedOn) ? Math.min(explicitBasedOn, matchedAt) : matchedAt)
        : (Number.isFinite(explicitBasedOn) ? explicitBasedOn : null);

      // Unified source window binding (with OR without eventId) & 48h evidence age cap.
      const boundWindowEndAt = resolveBoundSourceWindowEnd(provider, rawEventId || null, evidenceAt, events);
      if (boundWindowEndAt !== null && boundWindowEndAt <= at) {
        onLog(`辅会话研判被拒（匹配原事件窗口已截止）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      if ((level === 'L3' || level === 'L2') && Number.isFinite(evidenceAt) && (at - evidenceAt) > 48 * HOUR_MS) {
        onLog(`辅会话研判被拒（证据已超过 48h）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      if (level === 'L0' && Number.isFinite(evidenceAt) && (at - evidenceAt) > L0_EVIDENCE_MAX_AGE_MS) {
        onLog(`辅会话研判被拒（L0 证据已超过 24h）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }

      // Check optional clearGeneration guard.
      if (input.expectedClearGeneration !== undefined && input.expectedClearGeneration !== null) {
        const currentGen = Number.isInteger(clearGeneration[provider]) ? clearGeneration[provider] : 0;
        if (!Number.isInteger(input.expectedClearGeneration) || input.expectedClearGeneration !== currentGen) {
          onLog(`辅会话研判被拒（清除代次已过期）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'stale_after_clear' };
        }
      }

      // Reject late or ungrounded replies after clearAuxReport even when events[] is empty.
      const providerClearedAt = clearedAt[provider];
      if (Number.isFinite(providerClearedAt)) {
        if (
          receivedAt <= providerClearedAt ||
          at <= providerClearedAt ||
          evidenceAt === null ||
          evidenceAt <= providerClearedAt
        ) {
          onLog(`辅会话研判被拒（晚于清除基线或缺少清除后依据时间）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'stale_after_clear' };
        }
      }

      // Compare against latest raw 3-source event & active local_jump baseline.
      const latestBaselineAt = latestPlatformBaselineAt(provider, at);
      if (evidenceAt === null && latestBaselineAt !== null) {
        onLog(`辅会话研判被拒（缺少依据时间基线）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'missing_evidence_baseline' };
      }
      if (Number.isFinite(evidenceAt) && Number.isFinite(latestBaselineAt) && evidenceAt < latestBaselineAt) {
        onLog(`辅会话研判被拒（旧报覆新）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'superseded_by_newer_evidence' };
      }

      // Compare against currently active unexpired aux report.
      const existing = liveActiveReports[provider];
      if (existing && (!Number.isFinite(existing.expiresAt) || existing.expiresAt > at)) {
        const existingAt = Number.isFinite(existing.basedOnEventAt)
          ? existing.basedOnEventAt
          : (Number.isFinite(existing.reportedAt) ? existing.reportedAt : null);
        if (evidenceAt === null && Number.isFinite(existing.basedOnEventAt)) {
          onLog(`辅会话研判被拒（已有基于原帖的裁决，新报缺少依据时间）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'missing_evidence_baseline' };
        }
        const incomingAt = Number.isFinite(evidenceAt) ? evidenceAt : at;
        if (existingAt !== null && incomingAt < existingAt) {
          onLog(`辅会话研判被拒（晚到旧辅报）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'superseded_by_newer_evidence' };
        }
      }

      const ttlAnchorAt = Number.isFinite(evidenceAt) ? evidenceAt : at;
      let rawExpiresAt = Number.isFinite(parsedWindowEnd) && parsedWindowEnd > at
        ? parsedWindowEnd
        : (ttlHours > 0 ? ttlAnchorAt + ttlHours * HOUR_MS : at);
      if (level === 'L0' && Number.isFinite(evidenceAt)) {
        rawExpiresAt = Math.min(rawExpiresAt, evidenceAt + L0_EVIDENCE_MAX_AGE_MS);
      }
      const expiresAt = Number.isFinite(boundWindowEndAt)
        ? Math.min(rawExpiresAt, boundWindowEndAt)
        : rawExpiresAt;
      if (ttlHours > 0 && Number.isFinite(evidenceAt) && expiresAt <= at) {
        onLog(`辅会话研判被拒（按原帖时间已过期）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_window' };
      }
      const summary = truncateText(input.summary || `${level} 研判（${mode}）`, SUMMARY_MAX_LEN);
      const sourceUrl = sanitizeSafeUrl(input.sourceUrl);
      const eventId = rawEventId ? sanitizeSafeExternalId(rawEventId, 'aux') : `aux:${provider}:${at}`;

      const report = {
        eventId,
        provider,
        level,
        confidence,
        mode,
        summary,
        sourceUrl,
        basedOnEventAt: evidenceAt,
        windowEndAt: Number.isFinite(parsedWindowEnd) ? parsedWindowEnd : null,
        boundWindowEndAt: Number.isFinite(boundWindowEndAt) ? boundWindowEndAt : null,
        ttlHours,
        reportedAt: at,
        expiresAt,
        judgedBy: 'aux',
      };

      // Persist local copies FIRST without mutating memory; NEVER mutate events[].
      if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
      const nextActiveReports = { ...liveActiveReports, [provider]: report };
      const nextReviewedEventIds = reviewedEventIds.includes(eventId)
        ? reviewedEventIds
        : [...reviewedEventIds, eventId].slice(-REVIEWED_IDS_LIMIT);
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, buildStoragePayload({
          nextActiveReports,
          nextReviewedEventIds,
        }));
      } catch {
        if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
        onLog(`辅会话研判落盘失败（写盘异常）：${provider}`);
        return { success: false, accepted: false, applied: false, code: 'storage_error', reason: '保存辅会话研判失败' };
      }

      if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
      activeReports = nextActiveReports;
      reviewedEventIds = nextReviewedEventIds;
      onLog(`辅会话研判落盘：${provider} → ${level}/${mode}（${confidence}分）`);
      onChanged();
      return { success: true, accepted: true, applied: true, report };
    }, { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' });
  }

  async function clearAuxReport(provider = 'all') {
    await ready;
    if (disposed) return { success: false, code: 'disposed', reason: '已停止' };
    const parsedTarget = parseClearPlatformArg(provider);
    if (!parsedTarget) {
      return { success: false, code: 'invalid_platform', reason: '无效平台参数（仅支持 all / codex / antigravity）' };
    }
    return enqueueIntelWrite(async () => {
      if (disposed) return { success: false, code: 'disposed', reason: '已停止' };
      const at = now();
      const targets = parsedTarget === 'all' ? ['codex', 'antigravity'] : [parsedTarget];
      const nextActiveReports = { ...activeReports };
      const nextClearedAt = { ...clearedAt };
      const nextClearGeneration = { ...clearGeneration };
      for (const p of targets) {
        nextActiveReports[p] = null;
        nextClearedAt[p] = at;
        nextClearGeneration[p] = (Number.isInteger(nextClearGeneration[p]) ? nextClearGeneration[p] : 0) + 1;
      }

      // Persist FIRST before mutating memory or notifying.
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, buildStoragePayload({
          nextActiveReports,
          nextClearedAt,
          nextClearGeneration,
        }));
      } catch {
        if (disposed) return { success: false, code: 'disposed', reason: '已停止' };
        onLog(`清除辅会话研判失败（写盘异常）：${parsedTarget}`);
        return { success: false, code: 'storage_error', reason: '清除状态持久化失败' };
      }

      if (disposed) return { success: false, code: 'disposed', reason: '已停止' };
      activeReports = nextActiveReports;
      clearedAt = nextClearedAt;
      clearGeneration = nextClearGeneration;
      onLog(parsedTarget === 'all' ? '已清除全部辅会话研判覆盖，恢复三源判定' : `已清除 ${parsedTarget} 辅会话研判覆盖，恢复三源判定`);
      onChanged();
      return { success: true, cleared: targets, clearGeneration: { ...clearGeneration } };
    }, { success: false, code: 'disposed', reason: '已停止' });
  }

  /**
   * Resolve effective intel for a platform:
   * unexpired aux report in activeReports wins unless superseded by ANY strictly newer
   * raw primary event (including ordinary L1 completed-reset posts) or active local_jump.
   * Raw non-L0 candidates older than latestRawBaselineAt are suppressed independently of aux TTL.
   */
  function getEffectiveIntelForPlatform(provider, at = now()) {
    const p = normalizeProvider(provider);
    if (!p) return null;
    pruneExpired(at);

    const latestRawBaselineAt = latestPlatformBaselineAt(p, at);

    const candidates = [];
    for (const jump of localJumps) {
      if (jump?.provider === p && (!Number.isFinite(jump.expiresAt) || jump.expiresAt > at)) {
        const jt = parseTimestamp(jump.publishedAt ?? jump.at);
        if (Number.isFinite(latestRawBaselineAt) && Number.isFinite(jt) && jt < latestRawBaselineAt && jump.level !== 'L0') {
          continue;
        }
        candidates.push(jump);
      }
    }
    const latestJumpAt = localJumps.reduce((max, j) => {
      if (j?.provider !== p) return max;
      const jt = parseTimestamp(j.publishedAt ?? j.at);
      if (!Number.isFinite(jt) || jt > at + MAX_FUTURE_SKEW_MS) return max;
      return max === null || jt > max ? jt : max;
    }, null);
    for (const ev of events) {
      const pubAt = parseTimestamp(ev?.publishedAt ?? ev?.at);
      if (Number.isFinite(pubAt) && pubAt > at + MAX_FUTURE_SKEW_MS) continue;
      if (Number.isFinite(ev?.windowEndAt) && ev.windowEndAt <= at) continue;
      if (Number.isFinite(ev?.targetResetAt) && ev.targetResetAt <= at) continue;
      if (
        ev?.provider === p &&
        ev.level &&
        ev.level !== 'L1' &&
        ev.mode !== 'none' &&
        (!Number.isFinite(ev.expiresAt) || ev.expiresAt > at)
      ) {
        const isActiveFutureTarget = ev.level === 'L3'
          && ev.mode === 'sprint'
          && Number.isFinite(ev.targetResetAt)
          && ev.targetResetAt > at;
        if (isActiveFutureTarget && Number.isFinite(latestJumpAt) && Number.isFinite(pubAt) && latestJumpAt >= pubAt) {
          continue;
        }
        if (
          Number.isFinite(latestRawBaselineAt) &&
          Number.isFinite(pubAt) &&
          pubAt < latestRawBaselineAt &&
          ev.level !== 'L0' &&
          !(isActiveFutureTarget && latestRawBaselineAt < ev.targetResetAt && !(Number.isFinite(latestJumpAt) && latestJumpAt >= pubAt))
        ) {
          continue;
        }
        candidates.push(ev);
      }
    }
    const levelRank = { L0: 3, L3: 2, L2: 1, L1: 0 };
    candidates.sort((a, b) => {
      const dt = (b.at ?? 0) - (a.at ?? 0);
      if (dt !== 0) return dt;
      return (levelRank[b.level] ?? 0) - (levelRank[a.level] ?? 0);
    });
    const best = candidates[0] || null;

    const auxReport = activeReports[p];
    const providerClearedAt = clearedAt[p];
    const validatedAux = auxReport
      ? revalidateAuxReport(auxReport, p, { at, eventList: events, jumpList: localJumps, providerClearedAt })
      : null;
    if (validatedAux) {
      const isValidL1Override = validatedAux.level !== 'L1' || (
        Number.isFinite(validatedAux.expiresAt) &&
        validatedAux.expiresAt > at &&
        (latestRawBaselineAt === null || (Number.isFinite(validatedAux.basedOnEventAt) && validatedAux.basedOnEventAt >= latestRawBaselineAt))
      );
      if (isValidL1Override) {
        return {
          source: 'aux',
          eventId: validatedAux.eventId,
          provider: p,
          level: validatedAux.level,
          mode: validatedAux.mode,
          confidence: validatedAux.confidence,
          summary: cleanRedactedText(validatedAux.summary, SUMMARY_MAX_LEN),
          sourceUrl: sanitizeSafeUrl(validatedAux.sourceUrl),
          reportedAt: validatedAux.reportedAt ?? null,
          basedOnEventAt: validatedAux.basedOnEventAt ?? null,
          expiresAt: validatedAux.expiresAt ?? null,
          judgedBy: 'aux',
        };
      }
    }

    if (!best) return null;

    const displaySummary = best.summary || best.title;
    return {
      source: best.source,
      eventId: best.eventId,
      provider: p,
      level: best.level,
      mode: best.mode,
      confidence: best.confidence,
      summary: cleanRedactedText(displaySummary, SUMMARY_MAX_LEN),
      sourceUrl: sanitizeSafeUrl(best.url),
      expiresAt: best.expiresAt ?? null,
      targetResetAt: Number.isFinite(best.targetResetAt) ? best.targetResetAt : null,
      judgedBy: best.judgedBy || 'rule',
    };
  }

  function getRecentBaselineEvents(perProvider = 3) {
    const limit = Math.max(1, Math.min(10, Math.floor(Number(perProvider) || 3)));
    const picked = [];
    const seen = new Set();
    for (const provider of ['codex', 'antigravity']) {
      let count = 0;
      for (const ev of events) {
        if (ev?.provider !== provider) continue;
        const key = ev.eventId || `${ev.provider}:${ev.at}:${ev.title}`;
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push({ ...ev });
        count += 1;
        if (count >= limit) break;
      }
    }
    picked.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return picked;
  }

  function getUnreviewedAuxEvents(at = now()) {
    pruneExpired(at);
    return events.filter((ev) => {
      if (ev?.needsAuxReview !== true) return false;
      if (Number.isFinite(ev.expiresAt) && ev.expiresAt <= at) return false;
      if (reviewedEventIds.includes(ev.eventId)) return false;
      const evAt = parseTimestamp(ev.publishedAt ?? ev.at);
      const providerClearedAt = clearedAt[ev.provider];
      if (Number.isFinite(providerClearedAt) && (evAt === null || evAt <= providerClearedAt)) return false;
      const activeRep = activeReports[ev.provider];
      if (activeRep && (!Number.isFinite(activeRep.expiresAt) || activeRep.expiresAt > at)) {
        const repBasisAt = Number.isFinite(activeRep.basedOnEventAt)
          ? activeRep.basedOnEventAt
          : (Number.isFinite(activeRep.reportedAt) ? activeRep.reportedAt : null);
        if (Number.isFinite(repBasisAt) && Number.isFinite(evAt) && repBasisAt >= evAt) return false;
      }
      const latestAt = latestPlatformBaselineAt(ev.provider, at);
      if (Number.isFinite(evAt) && Number.isFinite(latestAt) && evAt < latestAt) return false;
      const dispatchedAt = dispatchedAuxEvents[ev.eventId];
      if (Number.isFinite(dispatchedAt) && (at - dispatchedAt) < AUX_REDISPATCH_BACKOFF_MS) return false;
      return true;
    });
  }

  async function markAuxDispatched(eventIds = [], at = now()) {
    await ready;
    if (disposed) return;
    return enqueueIntelWrite(async () => {
      if (disposed) return;
      const nextDispatchedAuxEvents = { ...dispatchedAuxEvents };
      for (const id of eventIds) {
        const cleaned = cleanText(id);
        if (cleaned) nextDispatchedAuxEvents[cleaned] = at;
      }
      const pruned = pruneDispatchedObject(nextDispatchedAuxEvents);
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, buildStoragePayload({ nextDispatchedAuxEvents: pruned }));
      } catch { /* ignore best-effort persist */ }
      if (disposed) return;
      dispatchedAuxEvents = pruned;
    });
  }

  function dispose() {
    disposed = true;
    for (const controller of activeControllers) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
  }

  function snapshot() {
    const at = now();
    pruneExpired(at);
    return redactValue({
      loaded,
      lastFetchedAt,
      fetching,
      sources: sources.map((s) => ({
        ...s,
        name: s.name || s.label || s.id,
        url: sanitizeSafeUrl(s.url),
        error: s.error ? cleanRedactedText(s.error, 160) : null,
        fetchedAt: s.fetchedAt ?? s.lastFetchedAt ?? null,
        itemCount: s.itemCount ?? s.count ?? 0,
      })),
      events: events.map((ev) => ({
        ...ev,
        url: sanitizeSafeUrl(ev.url),
        title: redactSensitiveText(ev.title),
        note: redactSensitiveText(ev.note),
        summary: redactSensitiveText(ev.summary),
      })),
      localJumps: localJumps.map((j) => ({
        ...j,
        count: j.count ?? j.jumpedCount ?? 0,
        expiresAt: Number.isFinite(j.expiresAt) ? j.expiresAt : (Number.isFinite(j.at) ? j.at + 12 * HOUR_MS : null),
      })),
      activeReports: {
        codex: activeReports.codex ? { ...activeReports.codex, sourceUrl: sanitizeSafeUrl(activeReports.codex.sourceUrl), summary: redactSensitiveText(activeReports.codex.summary) } : null,
        antigravity: activeReports.antigravity ? { ...activeReports.antigravity, sourceUrl: sanitizeSafeUrl(activeReports.antigravity.sourceUrl), summary: redactSensitiveText(activeReports.antigravity.summary) } : null,
      },
      clearedAt: { ...clearedAt },
      clearGeneration: { ...clearGeneration },
      averages: { ...averages },
    });
  }

  return {
    ready,
    refresh,
    detectLocalPoolJump,
    reportIntel,
    clearAuxReport,
    getEffectiveIntelForPlatform,
    getRecentBaselineEvents,
    getUnreviewedAuxEvents,
    markAuxDispatched,
    dispose,
    snapshot,
  };
}
