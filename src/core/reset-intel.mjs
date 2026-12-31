import { createHash } from 'node:crypto';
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
const EVENT_REVIEWS_LIMIT = 100;
const AUX_REVIEW_MAX_AGE_MS = 24 * HOUR_MS;
const SUMMARY_MAX_LEN = 280;
const CODEX_SUMMARY_MAX_LEN = 200;
const FULL_TEXT_MAX_LEN = 1000;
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
    id: 'codex-reset-com',
    label: 'codex-reset.com',
    provider: 'codex',
    url: 'https://codex-reset.com/api/forecast',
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
const FUTURE_COMMIT_SOURCES = new Set(['codex-reset-cn', 'codex-reset-com', 'geminireset']);
const X_STATUS_ID_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[^/\s]+\/status\/(\d{5,25})(?:[/?#]|$)/i;
const DIGITS_ONLY_RE = /^\d{5,25}$/;

export function extractOriginPostKey(url, fallbackTweetId = '') {
  if (typeof url === 'string' && url.trim()) {
    const m = url.trim().match(X_STATUS_ID_RE);
    if (m) return `x:${m[1]}`;
  }
  const rawId = cleanText(String(fallbackTweetId ?? ''));
  if (DIGITS_ONLY_RE.test(rawId)) return `x:${rawId}`;
  return null;
}

export const COOLDOWN_KEYWORD_RE = /last one for a bit|one final push|no more resets|最后一次|短期内最后/i;
const CLAUSE_SPLIT_RE = /[\r\n，,。；;！!？?·|]+/;
const CONJUNCTION_SPLIT_RE = /(?=\s*(?:但是|不过|然而|同时|但|\bbut\b|\bhowever\b))/i;
const NEGATED_RESET_CLAUSE_RE = /不会|不再|没有|无新|暂不|不打算|停止|别指望|no\s+(?:more|further|additional|new)|won['’]?t|will\s+not|not\s+reset(?:ting)?|unlikely\s+to\s+reset/i;
const COMPLETED_CLAUSE_RE = /已完成|已重置|已恢复|已生效|已结束|已兑现|已完毕|重置完毕|恢复完毕|恢复完成|已经完成|已经重置|刚刚重置|already\s+reset|has\s+been\s+reset|completed|finished\s+resetting|is\s+done|wrapped\s+up|all\s+set/i;
const FUTURE_WORD_RE = /明天|明晚|明日|今晚|明早|次日|午夜|下轮|下一轮|还会|将再次|即将重置|将重置|预计重置|预告|\btomorrow\b|\btonight\b|\bmidnight\b|\bnext\s+reset\b|\bwill\s+(?:be\s+)?reset\b|\breset\s+again\b|\banother\s+reset\b|\breset(?:ting)?\s+(?:again|soon|tonight|tomorrow|later\s+today)\b|\bin\s+\d+\s*(?:h|hr|hrs|hour|hours|min|mins|minute|minutes|d|day|days)\b|\b(?:one\s+more|more)\s+resets?\b|\d+\s*(?:小时|分钟|天)后/i;
const RESET_WORD_RE = /重置|恢复|再来一次|还有一次|再给一次|再来一波|\breset(?:s|ting)?\b|\brefresh(?:es|ed|ing)?\b/i;

function splitPromiseClauses(input) {
  const parts = Array.isArray(input) ? input : [input];
  const out = [];
  for (const item of parts) {
    if (typeof item !== 'string' || !item.trim()) continue;
    for (const part of item.split(CLAUSE_SPLIT_RE)) {
      for (const sub of part.split(CONJUNCTION_SPLIT_RE)) {
        const trimmed = sub.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

function collectEventClauses(event) {
  if (Array.isArray(event?.rawClauses) && event.rawClauses.length > 0) {
    return splitPromiseClauses(event.rawClauses);
  }
  const fields = [event?.rawText, event?.title, event?.note, event?.quote, event?.summary]
    .filter((part) => typeof part === 'string' && part.trim());
  return splitPromiseClauses(fields);
}

function isPositiveFutureResetClause(clause) {
  if (!clause) return false;
  if (NEGATED_RESET_CLAUSE_RE.test(clause)) return false;
  if (COMPLETED_CLAUSE_RE.test(clause)) return false;
  return FUTURE_WORD_RE.test(clause) && RESET_WORD_RE.test(clause);
}

function isSprintLikeAuxVerdict(level, mode) {
  return (level === 'L3' || level === 'L2') && (mode === 'sprint' || mode === 'soft_sprint');
}

function makeBeijingTimestamp(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month, day, hour - 8, minute, 0, 0);
}

function parseClockAfterPhrase(tail) {
  const m = tail.match(/^[\s『』「」“”"'，,、:：（(]{0,8}(?:(?:北京时间|北京时|UTC\+8|CST|约|预计|大概|大约|将于|会在|将在|在|at)\s*){0,3}(午夜|凌晨|早上|上午|中午|下午|晚上|晚间|傍晚|midnight|noon|morning|afternoon|evening|night)?\s*(?:(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*(am|pm))?|(\d{1,2})\s*点(?:\s*(半|(\d{1,2})\s*分))?|(\d{1,2})\s*(am|pm))/i);
  if (!m) {
    if (/^[\s『』「」“”"'，,、:：（(]{0,8}(?:(?:北京时间|UTC\+8|CST|约|预计|在|at)\s*){0,2}(午夜|midnight)/i.test(tail)) {
      return { hour: 0, minute: 0, period: '午夜', nextDayMidnight: true };
    }
    return null;
  }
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
  const isNoon = period === '中午' || period === 'noon';
  const isMidnightPeriod = period === '午夜' || period === 'midnight';
  const isPmPeriod = period === '下午' || period === '晚上' || period === '晚间' || period === '傍晚' || period === 'pm' || period === 'afternoon' || period === 'evening' || period === 'night';
  if (isPmPeriod && hour >= 1 && hour < 12) {
    hour += 12;
  } else if ((period === '凌晨' || period === 'am' || isMidnightPeriod) && hour === 12) {
    return { hour: 0, minute, period, nextDayMidnight: isMidnightPeriod };
  }
  return { hour, minute, period, nextDayMidnight: isMidnightPeriod && hour === 0, isNoon };
}

function parseRelativeClauseTarget(clause, publishedAt, y, mo, d, cap) {
  const relDayRe = /(明晚|明天晚上|明天晚间|tomorrow\s+(?:evening|night)|明早|明天早上|tomorrow\s+morning|次日|明天|明日|tomorrow|今晚|tonight|午夜|midnight)/gi;
  let match;
  let fallbackTarget = null;
  while ((match = relDayRe.exec(clause)) !== null) {
    const phrase = match[1].toLowerCase();
    const isTomorrowNight = phrase === '明晚' || phrase === '明天晚上' || phrase === '明天晚间' || /tomorrow\s+(?:evening|night)/.test(phrase);
    const isTomorrowMorning = phrase === '明早' || phrase === '明天早上' || /tomorrow\s+morning/.test(phrase);
    const isTomorrow = isTomorrowNight || isTomorrowMorning || phrase === '次日' || phrase === '明天' || phrase === '明日' || phrase === 'tomorrow';
    const isTonight = phrase === '今晚' || phrase === 'tonight';
    const isMidnight = phrase === '午夜' || phrase === 'midnight';
    const dayOffset = isTomorrow ? 1 : 0;
    const tail = clause.slice(match.index + match[0].length, match.index + match[0].length + 40);
    const parsedClock = parseClockAfterPhrase(tail);
    if (isMidnight) {
      const minute = parsedClock ? parsedClock.minute : 0;
      return { ts: cap(makeBeijingTimestamp(y, mo, d + 1, 0, minute)), hasExplicitClock: true };
    }
    if (parsedClock) {
      let hour = parsedClock.hour;
      const minute = parsedClock.minute;
      // "今晚 12 点" / "明晚 12 点" / "午夜 12 点" -> next day 00:00 (+08:00), never 12:00 noon.
      if (parsedClock.nextDayMidnight || ((isTonight || isTomorrowNight) && hour === 12 && !parsedClock.isNoon && parsedClock.period !== 'pm')) {
        return { ts: cap(makeBeijingTimestamp(y, mo, d + dayOffset + 1, 0, minute)), hasExplicitClock: true };
      }
      if ((isTonight || isTomorrowNight) && hour >= 1 && hour < 12 && !/^(凌晨|早上|上午|morning|am)$/.test(parsedClock.period)) {
        hour += 12;
      }
      return { ts: cap(makeBeijingTimestamp(y, mo, d + dayOffset, hour, minute)), hasExplicitClock: true };
    }
    if (!fallbackTarget) {
      if (isTomorrowNight) fallbackTarget = { ts: cap(makeBeijingTimestamp(y, mo, d + 1, 20, 0)), hasExplicitClock: false };
      else if (isTomorrowMorning) fallbackTarget = { ts: cap(makeBeijingTimestamp(y, mo, d + 1, 8, 0)), hasExplicitClock: false };
      else if (isTomorrow) fallbackTarget = { ts: cap(makeBeijingTimestamp(y, mo, d + 1, 10, 0)), hasExplicitClock: false };
      else if (isTonight) {
        const defaultTonight = makeBeijingTimestamp(y, mo, d, 22, 0);
        fallbackTarget = {
          ts: cap(defaultTonight > publishedAt ? defaultTonight : makeBeijingTimestamp(y, mo, d + 1, 0, 0)),
          hasExplicitClock: false,
        };
      }
    }
  }
  if (fallbackTarget) return fallbackTarget;

  const inHours = clause.match(/\bin\s+(\d{1,2})\s*(?:h|hr|hrs|hour|hours)\b|(\d{1,2})\s*小时后/i);
  if (inHours) {
    const h = Number(inHours[1] || inHours[2]);
    if (Number.isFinite(h) && h > 0) return { ts: cap(publishedAt + h * HOUR_MS), hasExplicitClock: true };
  }
  const inMins = clause.match(/\bin\s+(\d{1,3})\s*(?:min|mins|minute|minutes)\b|(\d{1,3})\s*分钟后/i);
  if (inMins) {
    const min = Number(inMins[1] || inMins[2]);
    if (Number.isFinite(min) && min > 0) return { ts: cap(publishedAt + min * MINUTE_MS), hasExplicitClock: true };
  }
  const inDays = clause.match(/\bin\s+(\d)\s*(?:d|day|days)\b|(\d)\s*天后/i);
  if (inDays) {
    const days = Number(inDays[1] || inDays[2]);
    if (Number.isFinite(days) && days > 0) return { ts: cap(publishedAt + days * 24 * HOUR_MS), hasExplicitClock: true };
  }
  return null;
}

function resolveTargetFromPositiveClauses(positiveClauses, publishedAt) {
  if (!Number.isFinite(publishedAt) || !Array.isArray(positiveClauses) || positiveClauses.length === 0) {
    return null;
  }
  const bj = new Date(publishedAt + BEIJING_OFFSET_MS);
  const y = bj.getUTCFullYear();
  const mo = bj.getUTCMonth();
  const d = bj.getUTCDate();
  const cap = (ts) => Math.min(ts, publishedAt + FUTURE_RESET_MAX_HORIZON_MS);

  let firstDefaultFuture = null;
  let firstParsed = null;
  for (const clause of positiveClauses) {
    const parsed = parseRelativeClauseTarget(clause, publishedAt, y, mo, d, cap);
    if (!parsed || !Number.isFinite(parsed.ts)) continue;
    if (parsed.ts > publishedAt && parsed.hasExplicitClock) return parsed.ts;
    if (parsed.ts > publishedAt && firstDefaultFuture === null) firstDefaultFuture = parsed.ts;
    if (firstParsed === null) firstParsed = parsed.ts;
  }
  return firstDefaultFuture ?? firstParsed;
}

/**
 * Deterministically resolve the target timestamp of a promised future reset.
 * Priority: explicit future effectiveAt (> publishedAt) / windowEndAt -> clause-filtered
 * positive future-reset Beijing-time inference (explicit clock preferred, <= 72h).
 * Past effectiveAt (<= publishedAt) without windowEndAt NEVER short-circuits body parsing.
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
  if (Number.isFinite(windowEndAt) && (!Number.isFinite(publishedAt) || windowEndAt > publishedAt)) {
    return windowEndAt;
  }
  if (!Number.isFinite(publishedAt)) {
    return null;
  }

  const clauses = Array.isArray(context.clauses)
    ? context.clauses
    : (typeof context.text === 'string' && context.text.trim()
      ? splitPromiseClauses(context.text)
      : collectEventClauses(event));
  const positiveClauses = clauses.filter((clause) => isPositiveFutureResetClause(clause));
  const fromClauses = resolveTargetFromPositiveClauses(positiveClauses, publishedAt);
  if (Number.isFinite(fromClauses)) return fromClauses;

  if (!event?.rawText && !event?.rawClauses && Number.isFinite(event?.targetResetAt)) {
    return event.targetResetAt;
  }
  return null;
}

function truncateText(text, maxLen = SUMMARY_MAX_LEN) {
  return cleanRedactedText(text, maxLen);
}

function shortContentHash(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!norm) return null;
  return createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

function extractTargetDate(ts) {
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toISOString().slice(0, 10);
}

function normalizeWindowSlug(label) {
  return cleanText(String(label ?? ''))
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function buildIntelAnchorKey(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const origin = cleanText(ev.originPostKey || '') || extractOriginPostKey(ev.url);
  if (origin) return origin;
  if (ev.source === 'codex-reset-com' && ev.kind === 'promise') {
    const winEnd = parseTimestamp(ev.windowEndAt ?? ev.targetResetAt);
    const datePart = isReasonableTimestamp(winEnd) ? extractTargetDate(winEnd) : '';
    const slugPart = normalizeWindowSlug(ev.windowLabel || '');
    return `promise:codex-reset-com:${datePart || slugPart || 'open'}`;
  }
  return null;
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
 * Phase A (pure, NEVER accepts `now`): freeze original judgment from full ingest text & timestamps.
 */
export function evaluateOriginalClassification(event) {
  const publishedAt = parseTimestamp(event?.publishedAt ?? event?.at);
  const effectiveAt = parseTimestamp(event?.effectiveAt);
  const windowEndAt = parseTimestamp(event?.windowEndAt);
  const at = Number.isFinite(publishedAt) ? publishedAt : null;
  const kind = cleanText(event?.kind).toLowerCase();
  const source = cleanText(event?.source).toLowerCase();

  const clauses = collectEventClauses(event);
  const positiveClauses = clauses.filter((clause) => isPositiveFutureResetClause(clause));
  const hasFuturePromise = positiveClauses.length > 0;
  const hasCooldownSignal = clauses.some((clause) => COOLDOWN_KEYWORD_RE.test(clause));
  const hasCompletedOnly = clauses.length > 0 && clauses.some((clause) => COMPLETED_CLAUSE_RE.test(clause)) && !hasFuturePromise;

  const explicitFutureEff = Number.isFinite(effectiveAt) && (!Number.isFinite(at) || effectiveAt > at)
    ? effectiveAt
    : null;
  const explicitFutureWin = Number.isFinite(windowEndAt) && (!Number.isFinite(at) || windowEndAt > at)
    ? windowEndAt
    : null;
  const explicitTarget = explicitFutureEff ?? explicitFutureWin;
  const clauseTarget = hasFuturePromise ? resolveTargetFromPositiveClauses(positiveClauses, at) : null;
  const targetResetAt = explicitTarget ?? clauseTarget ?? null;

  const freeze = (originalLevel, originalMode, originalConfidence, baseExpiresAt, reason, {
    needsAuxReview = false,
    judgedBy = 'rule',
    target = targetResetAt,
  } = {}) => ({
    source,
    kind,
    publishedAt: at,
    windowEndAt: Number.isFinite(windowEndAt) ? windowEndAt : null,
    originalLevel,
    originalMode,
    originalConfidence,
    hasFuturePromise,
    hasCooldownSignal,
    targetResetAt: Number.isFinite(target) ? target : null,
    baseExpiresAt: Number.isFinite(baseExpiresAt) ? baseExpiresAt : null,
    needsAuxReview,
    judgedBy,
    reason,
  });

  if (source === 'local_jump' && kind === 'local_jump') {
    const baseExp = explicitFutureWin ?? (Number.isFinite(at) ? at + 12 * HOUR_MS : null);
    return freeze('L3', 'sprint', 100, baseExp, '本机号池同次刷新 ≥2 账号在原重置前异常回血', {
      judgedBy: 'local_jump',
      target: null,
    });
  }

  // Fail-Closed future reset promise: L3 only when a concrete targetResetAt > publishedAt is resolved.
  if (FUTURE_COMMIT_SOURCES.has(source) && FUTURE_COMMIT_KINDS.has(kind) && hasFuturePromise) {
    if (Number.isFinite(targetResetAt) && (!Number.isFinite(at) || targetResetAt > at)) {
      return freeze('L3', 'sprint', 90, targetResetAt, '官方确认未来将重置且目标时点未到，建议放量狂蹬', {
        target: targetResetAt,
      });
    }
    const baseExp = Number.isFinite(at) ? at + INTEL_TTL_DEFAULTS_HOURS.L2 * HOUR_MS : null;
    return freeze('L2', 'soft_sprint', 70, baseExp, '存在正向未来重置表述但缺少明确目标时刻，Fail-Closed 交辅核', {
      needsAuxReview: true,
      target: null,
    });
  }

  // Official cooldown / wrap-up (negated future resets like "明天不会再次重置额度" land cleanly here).
  if (hasCooldownSignal) {
    const baseExp = Number.isFinite(at) ? at + INTEL_TTL_DEFAULTS_HOURS.L0 * HOUR_MS : null;
    return freeze('L0', 'cooldown', 90, baseExp, '命中官方收口/降温表述，抑制自动冲刺预期', {
      target: explicitTarget,
    });
  }

  // Explicit upstream future windowEndAt on reset records (never for completed-only or bare promise).
  if (FUTURE_COMMIT_SOURCES.has(source) && kind === 'reset' && explicitFutureWin !== null && !hasCompletedOnly) {
    const target = explicitTarget ?? explicitFutureWin;
    return freeze('L3', 'sprint', 90, target, '近期官方重置记录含明确未来有效窗口', {
      target,
    });
  }

  if (source === 'codex-reset-cn' && kind === 'note') {
    const baseExp = explicitFutureWin ?? (Number.isFinite(at) ? at + 8 * HOUR_MS : null);
    return freeze('L2', 'soft_sprint', 70, baseExp, 'codex-reset-cn 12h 内试探性动态，建议辅会话复核', {
      needsAuxReview: true,
      target: explicitTarget,
    });
  }

  if (source === 'codex-reset-cn' && kind === 'pending_reset') {
    const baseExp = explicitFutureWin ?? (Number.isFinite(at) ? at + 6 * HOUR_MS : null);
    return freeze('L2', 'soft_sprint', 65, baseExp, 'codex-reset-cn 6h 内待生效预告，建议辅会话复核', {
      needsAuxReview: true,
      target: explicitTarget,
    });
  }

  return freeze('L1', 'none', 50, null, '历史/常规完成记录，无未来重置预告', {
    target: explicitTarget,
  });
}

/**
 * Phase B: apply time expiry & supersede state WITHOUT ever mutating frozen Phase A fields.
 */
export function applyTimeAndSupersedeState(original, context = {}, now = Date.now()) {
  const effectiveNow = Number.isFinite(now) ? now : Date.now();
  const newerResetAt = Number.isFinite(context.newerResetAt) ? context.newerResetAt : null;
  const hasLaterCooldown = Boolean(context.hasLaterCooldown);
  const latestLocalJumpAt = Number.isFinite(context.latestLocalJumpAt) ? context.latestLocalJumpAt : null;

  const publishedAt = parseTimestamp(original?.publishedAt ?? original?.at);
  const windowEndAt = parseTimestamp(original?.windowEndAt);
  const targetResetAt = parseTimestamp(original?.targetResetAt);
  const baseExpiresAt = parseTimestamp(original?.baseExpiresAt);
  const originalLevel = normalizeLevel(original?.originalLevel) || 'L1';
  const originalMode = normalizeMode(original?.originalMode) || defaultModeForLevel(originalLevel);
  const originalConfidence = Number.isFinite(original?.originalConfidence)
    ? original.originalConfidence
    : defaultConfidenceForLevel(originalLevel);
  const source = cleanText(original?.source).toLowerCase();
  const kind = cleanText(original?.kind).toLowerCase();

  const frozen = {
    originalLevel,
    originalMode,
    originalConfidence,
    hasFuturePromise: Boolean(original?.hasFuturePromise),
    hasCooldownSignal: Boolean(original?.hasCooldownSignal),
    targetResetAt: Number.isFinite(targetResetAt) ? targetResetAt : null,
    baseExpiresAt: Number.isFinite(baseExpiresAt) ? baseExpiresAt : null,
  };

  const makeExpired = (expiredReason, reason) => ({
    ...frozen,
    level: 'L1',
    mode: 'none',
    confidence: 50,
    expired: true,
    expiredReason,
    ttlHours: 0,
    expiresAt: null,
    needsAuxReview: false,
    judgedBy: 'rule',
    reason,
  });

  const makeActive = (reason) => {
    const ttlHours = Number.isFinite(publishedAt) && Number.isFinite(baseExpiresAt) && baseExpiresAt > publishedAt
      ? Math.max(1, Math.round((baseExpiresAt - publishedAt) / HOUR_MS))
      : (INTEL_TTL_DEFAULTS_HOURS[originalLevel] ?? 0);
    return {
      ...frozen,
      level: originalLevel,
      mode: originalMode,
      confidence: originalConfidence,
      expired: false,
      expiredReason: null,
      ttlHours,
      expiresAt: Number.isFinite(baseExpiresAt) ? baseExpiresAt : null,
      needsAuxReview: Boolean(original?.needsAuxReview),
      judgedBy: original?.judgedBy || 'rule',
      reason: reason || original?.reason || '',
    };
  };

  // Far-future publishedAt (> now + 2h) cannot take effect prematurely, yet Phase A grade stays frozen.
  if (Number.isFinite(publishedAt) && publishedAt > effectiveNow + MAX_FUTURE_SKEW_MS) {
    return {
      ...frozen,
      level: 'L1',
      mode: 'none',
      confidence: 50,
      expired: false,
      expiredReason: null,
      ttlHours: 0,
      expiresAt: null,
      needsAuxReview: false,
      judgedBy: 'rule',
      reason: '发布时间超出当前 +2h，视为异常远期记录不得提前生效',
    };
  }

  if (originalLevel === 'L1') {
    const winPassed = Number.isFinite(windowEndAt) && windowEndAt <= effectiveNow;
    return {
      ...frozen,
      level: 'L1',
      mode: 'none',
      confidence: 50,
      expired: winPassed,
      expiredReason: winPassed ? 'ttl_expired' : null,
      ttlHours: 0,
      expiresAt: null,
      needsAuxReview: false,
      judgedBy: 'rule',
      reason: winPassed ? '窗口截止时间已过期，归为历史记录' : (original?.reason || '历史/常规完成记录，无未来重置预告'),
    };
  }

  const coveredByNewerReset = Number.isFinite(newerResetAt) && Number.isFinite(publishedAt) && newerResetAt > publishedAt;
  const redeemedByJump = Number.isFinite(latestLocalJumpAt) && latestLocalJumpAt <= effectiveNow && Number.isFinite(publishedAt) && latestLocalJumpAt > publishedAt;

  if (originalLevel === 'L3') {
    if (source === 'local_jump') {
      if ((Number.isFinite(baseExpiresAt) && baseExpiresAt <= effectiveNow) || !isWithinHours(publishedAt, effectiveNow, 12)) {
        return makeExpired('ttl_expired', '本机回血记录已过 12h 时效');
      }
      return makeActive('本机号池同次刷新 ≥2 账号在原重置前异常回血');
    }
    if (Number.isFinite(targetResetAt) && targetResetAt <= effectiveNow) {
      return makeExpired('passed_target', '预告重置目标时间已过，自动核销归零');
    }
    if (Number.isFinite(windowEndAt) && windowEndAt <= effectiveNow) {
      return makeExpired('passed_target', '窗口截止时间已过期，归为历史记录');
    }
    if (redeemedByJump) {
      return makeExpired('redeemed_by_jump', '本机已实锤回满，待兑现重置预告自动核销归零');
    }
    if (hasLaterCooldown) {
      return makeExpired('superseded_by_cooldown', '已被后续官方收口提示取代');
    }
    if (Number.isFinite(targetResetAt)) {
      if (Number.isFinite(newerResetAt) && newerResetAt >= targetResetAt) {
        return makeExpired('superseded_by_reset', '已被目标时点后的新重置记录覆盖');
      }
      if (!isWithinHours(publishedAt, effectiveNow, 72)) {
        return makeExpired('ttl_expired', '未来重置预告超出 72h 有效观察窗');
      }
    } else if (coveredByNewerReset) {
      return makeExpired('superseded_by_reset', '已被更新重置记录覆盖');
    }
    if (Number.isFinite(baseExpiresAt) && baseExpiresAt <= effectiveNow) {
      return makeExpired('ttl_expired', '未来重置预告已过有效期');
    }
    return makeActive();
  }

  if (originalLevel === 'L0') {
    if (Number.isFinite(windowEndAt) && windowEndAt <= effectiveNow) {
      return makeExpired('ttl_expired', '窗口截止时间已过期，归为历史记录');
    }
    if ((Number.isFinite(baseExpiresAt) && baseExpiresAt <= effectiveNow) || !isWithinHours(publishedAt, effectiveNow, INTEL_TTL_DEFAULTS_HOURS.L0)) {
      return makeExpired('ttl_expired', '官方收口提示已过 12h 时效');
    }
    return makeActive();
  }

  // L2 (soft_sprint / pending_reset / Fail-Closed unscheduled promise)
  if (Number.isFinite(windowEndAt) && windowEndAt <= effectiveNow) {
    return makeExpired('ttl_expired', '窗口截止时间已过期，归为历史记录');
  }
  if (redeemedByJump) {
    return makeExpired('redeemed_by_jump', '本机已实锤回满，待复核线索自动核销');
  }
  if (hasLaterCooldown) {
    return makeExpired('superseded_by_cooldown', '已被后续官方收口取代');
  }
  if (coveredByNewerReset) {
    return makeExpired('superseded_by_reset', '已被更新重置记录覆盖');
  }
  if (Number.isFinite(baseExpiresAt) && baseExpiresAt <= effectiveNow) {
    return makeExpired('ttl_expired', '待复核线索已过有效期');
  }
  if (kind === 'pending_reset' && !isWithinHours(publishedAt, effectiveNow, 6)) {
    return makeExpired('ttl_expired', '待生效预告已过 6h 时效');
  }
  if (kind === 'note' && !isWithinHours(publishedAt, effectiveNow, 12)) {
    return makeExpired('ttl_expired', '试探性动态已过 12h 时效');
  }
  return makeActive();
}

/**
 * Single-path wrapper: Phase A (pure, now-free) -> Phase B (expiry & supersede).
 */
export function classifyIntelEvent(event, context = {}) {
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const original = evaluateOriginalClassification(event);
  return applyTimeAndSupersedeState(original, context, now);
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
    const rawClauses = dedupeTextParts([rawTitle, rowNote, ...postTexts]);
    const rawText = rawClauses.join('\n');
    const fullText = truncateText(rawText, FULL_TEXT_MAX_LEN);
    const contentHash = shortContentHash(rawText);
    const note = truncateText(dedupedParts.join(' · '), CODEX_SUMMARY_MAX_LEN);
    const summary = truncateText(note || title, CODEX_SUMMARY_MAX_LEN);
    const url = sanitizeSafeUrl(row.url);
    const originPostKey = extractOriginPostKey(row.url || url, row.tweet_id ?? row.tweetId ?? '');
    const anchorKey = originPostKey || null;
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
      fullText,
      contentHash,
      anchorKey,
      rawClauses,
      rawText,
      url,
      originPostKey,
      corroboratedSources: ['codex-reset-cn'],
      crossChecked: false,
    });
  }
  if (strict && boundedRows.length > 0 && events.length === 0) {
    throw new Error('codex-reset-cn 全部记录结构或时间无效');
  }
  return events;
}

export function parseCodexResetComForecast(payload, { strict = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    if (strict) throw new Error('codex-reset.com 返回数据结构异常');
    return [];
  }
  const mode = cleanText(payload.mode || '').toLowerCase();
  const candidates = [payload.official_signal, payload.tease_signal, payload.latest_alert];
  const seenTweetIds = new Set();
  const seenEventIds = new Set();
  const events = [];

  for (const sig of candidates) {
    if (!sig || typeof sig !== 'object' || Array.isArray(sig)) continue;
    const tweetId = cleanText(String(sig.tweet_id ?? ''));
    if (tweetId) {
      if (seenTweetIds.has(tweetId)) continue;
      seenTweetIds.add(tweetId);
    }
    const publishedAt = parseTimestamp(sig.at ?? payload.updated_at);
    if (!isReasonableTimestamp(publishedAt)) continue;
    const rawWinEnd = parseTimestamp(sig.window?.end_at ?? sig.window?.target_at);
    const windowEndAt = isReasonableTimestamp(rawWinEnd) && rawWinEnd > publishedAt ? rawWinEnd : null;
    const signalType = cleanText(sig.signal_type || '').toLowerCase();
    const kind = (signalType === 'dated_commitment' || mode === 'announced') ? 'promise' : 'note';
    const winLabel = cleanText(sig.window?.label || '');
    const winSlug = normalizeWindowSlug(winLabel);
    const winDate = windowEndAt ? extractTargetDate(windowEndAt) : '';
    const anchorKey = DIGITS_ONLY_RE.test(tweetId)
      ? `x:${tweetId}`
      : (kind === 'promise' ? `promise:codex-reset-com:${winDate || winSlug || 'open'}` : null);
    const rawId = tweetId
      || (kind === 'promise'
        ? `promise:${winDate || winSlug || 'open'}`
        : `${kind}:${publishedAt}:${cleanText(sig.kind || '').slice(0, 16)}`);
    const id = sanitizeSafeExternalId(rawId, 'com');
    const eventId = `codex-reset-com:${id}`;
    if (seenEventIds.has(eventId)) continue;
    seenEventIds.add(eventId);

    const rawUrl = typeof sig.url === 'string' && sig.url.trim()
      ? sig.url.trim()
      : (DIGITS_ONLY_RE.test(tweetId) ? `https://x.com/i/web/status/${tweetId}` : '');
    const url = sanitizeSafeUrl(rawUrl);
    const originPostKey = extractOriginPostKey(rawUrl || url, tweetId);
    const band = cleanText(sig.score?.band || payload.signal_score?.band || '');
    const pctNum = Number(payload.probabilities?.signal_percent);
    const pct = Number.isFinite(pctNum) && payload.probabilities?.signal_percent !== null && payload.probabilities?.signal_percent !== ''
      ? `${Math.round(pctNum)}%`
      : '';
    const metaParts = [band, pct, winLabel].filter(Boolean);
    const title = truncateText(metaParts.length ? `codex-reset.com 信号（${metaParts.join(' · ')}）` : 'codex-reset.com 官方信号', 120);
    const sigSummary = cleanRedactedText(sig.summary || '', SUMMARY_MAX_LEN);
    const rawClauses = dedupeTextParts([title, sigSummary, winLabel]);
    const rawText = rawClauses.join('\n');
    const fullText = truncateText(rawText, FULL_TEXT_MAX_LEN);
    const contentHash = shortContentHash(dedupeTextParts([sigSummary, winLabel]).join('\n') || rawText);
    events.push({
      eventId,
      id,
      source: 'codex-reset-com',
      provider: 'codex',
      kind,
      at: publishedAt,
      publishedAt,
      effectiveAt: null,
      windowEndAt,
      windowLabel: winLabel || null,
      title,
      note: sigSummary,
      summary: truncateText(sigSummary || title, SUMMARY_MAX_LEN),
      fullText,
      contentHash,
      anchorKey: originPostKey || anchorKey,
      rawClauses,
      rawText,
      url,
      originPostKey,
      corroboratedSources: ['codex-reset-com'],
      crossChecked: false,
    });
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
    const rawBodyText = [title, quoteParts.join(' · ')].filter(Boolean).join('\n');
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
      fullText: truncateText(rawBodyText, FULL_TEXT_MAX_LEN),
      contentHash: shortContentHash(rawBodyText),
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
    const rawSiText = truncateText(info.lastResetNote || '', FULL_TEXT_MAX_LEN);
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
      fullText: rawSiText || note,
      contentHash: shortContentHash(rawSiText || note),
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

function sortCorroboratedSources(list) {
  const unique = [...new Set((Array.isArray(list) ? list : []).map((s) => cleanText(s)).filter(Boolean))];
  return unique.sort((a, b) => {
    if (a === 'codex-reset-cn') return -1;
    if (b === 'codex-reset-cn') return 1;
    return a.localeCompare(b);
  });
}

function mergeAndClassifyEvents(rawEvents, { now, jumpList = [], lastLocalJumpAtByPlatform = null, prevEvents = [] } = {}) {
  const prevById = new Map();
  for (const pev of Array.isArray(prevEvents) ? prevEvents : []) {
    if (pev?.eventId) prevById.set(pev.eventId, pev);
  }
  // Bound pairwise work before cross-checking.
  const validRaw = rawEvents
    .filter((ev) => ev && typeof ev === 'object')
    .slice(0, MAX_ROWS_PER_SOURCE * INTEL_SOURCES.length)
    .map((ev) => {
      const originPostKey = cleanText(ev.originPostKey || '') || extractOriginPostKey(ev.url);
      const anchorKey = cleanText(ev.anchorKey || '') || buildIntelAnchorKey({ ...ev, originPostKey });
      return {
        ...ev,
        kind: ev.source === 'local_jump' ? 'local_jump' : sanitizeExternalKind(ev.kind, ev.source === 'codex-reset-cn' ? 'note' : 'reset'),
        originPostKey,
        anchorKey,
        corroboratedSources: sortCorroboratedSources([
          ...(Array.isArray(ev.corroboratedSources) ? ev.corroboratedSources : []),
          ev.source,
        ]),
      };
    });
  const primaryUrls = new Set();
  for (const ev of validRaw) {
    if (ev.url && ev.source && ev.source !== 'si-reset') {
      primaryUrls.add(`${ev.provider}:${ev.url}`);
    }
  }

  // Strict cross-source verification: >= 2 distinct sources, same provider, both unexpired eligible
  // reset/announcement/promise (never cooldown or chatter note), same originPostKey / normalized URL OR same window + <=2h.
  const isCrossCheckedEvent = (candidate) => {
    if (!isCrossCheckEligible(candidate, now)) return false;
    const matchedSources = new Set([candidate.source]);
    const candAt = parseTimestamp(candidate.publishedAt ?? candidate.at);
    const candWin = parseTimestamp(candidate.windowEndAt);
    for (const other of validRaw) {
      if (other === candidate || other.provider !== candidate.provider || !other.source) continue;
      if (other.source === candidate.source) continue;
      if (!isCrossCheckEligible(other, now)) continue;
      const sameOrigin = Boolean(candidate.originPostKey && other.originPostKey && candidate.originPostKey === other.originPostKey);
      const sameUrl = Boolean(candidate.url && other.url && candidate.url === other.url);
      const otherAt = parseTimestamp(other.publishedAt ?? other.at);
      const otherWin = parseTimestamp(other.windowEndAt);
      const windowConsistent = Number.isFinite(candWin)
        && Number.isFinite(otherWin)
        && Math.abs(candWin - otherWin) <= CROSS_CHECK_WINDOW_MS;
      const nearTime = windowConsistent && Number.isFinite(candAt) && Number.isFinite(otherAt)
        && Math.abs(candAt - otherAt) <= CROSS_CHECK_WINDOW_MS;
      if (sameOrigin || sameUrl || nearTime) matchedSources.add(other.source);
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
      const prevCommitted = ev.eventId ? prevById.get(ev.eventId) : null;
      const inPlaceEdited = Boolean(
        ev.source === 'codex-reset-cn'
        && prevCommitted
        && prevCommitted.contentHash
        && ev.contentHash
        && ev.contentHash !== prevCommitted.contentHash,
      );
      const carryUpdated = Boolean(!inPlaceEdited && prevCommitted?.contentUpdated && prevCommitted.contentHash === ev.contentHash);
      deduped.set(key, {
        ...ev,
        url: sanitizeSafeUrl(ev.url),
        title: cleanRedactedText(ev.title, 120),
        note: cleanRedactedText(ev.note, ev.source === 'codex-reset-cn' ? CODEX_SUMMARY_MAX_LEN : SUMMARY_MAX_LEN),
        summary: cleanRedactedText(ev.summary, ev.source === 'codex-reset-cn' ? CODEX_SUMMARY_MAX_LEN : SUMMARY_MAX_LEN),
        fullText: ev.fullText ? cleanRedactedText(ev.fullText, FULL_TEXT_MAX_LEN) : cleanRedactedText(ev.rawText || ev.summary || ev.title, FULL_TEXT_MAX_LEN),
        contentHash: ev.contentHash || shortContentHash(ev.fullText || ev.summary || ev.title),
        contentUpdated: inPlaceEdited || carryUpdated,
        contentUpdatedAt: inPlaceEdited ? now : (carryUpdated ? (prevCommitted.contentUpdatedAt ?? null) : null),
        crossChecked,
      });
    }
  }

  // Cross-site same-origin fusion: merge distinct external sources sharing the same provider + originPostKey.
  const sourcePriority = (ev) => {
    if (ev.source === 'codex-reset-cn') return 4;
    if (ev.source === 'geminireset') return 3;
    if (ev.source === 'codex-reset-com') return 2;
    if (ev.source === 'si-reset') return 1;
    return 0;
  };
  const originGroups = new Map();
  const list = [];
  for (const ev of deduped.values()) {
    if (ev.source === 'local_jump' || !ev.originPostKey) {
      list.push(ev);
      continue;
    }
    const gKey = `${ev.provider}:${ev.originPostKey}`;
    if (!originGroups.has(gKey)) originGroups.set(gKey, []);
    originGroups.get(gKey).push(ev);
  }
  for (const group of originGroups.values()) {
    if (group.length === 1) {
      list.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      const pDiff = sourcePriority(b) - sourcePriority(a);
      if (pDiff !== 0) return pDiff;
      const aRaw = Number((Array.isArray(a.rawClauses) && a.rawClauses.length > 0) || Boolean(a.rawText));
      const bRaw = Number((Array.isArray(b.rawClauses) && b.rawClauses.length > 0) || Boolean(b.rawText));
      if (bRaw !== aRaw) return bRaw - aRaw;
      return (b.summary?.length || 0) - (a.summary?.length || 0);
    });
    const primary = sorted[0];
    const primaryPubAt = parseTimestamp(primary.publishedAt ?? primary.at);
    const hasPrimaryFreshRaw = (Array.isArray(primary.rawClauses) && primary.rawClauses.length > 0)
      || (typeof primary.rawText === 'string' && primary.rawText.trim().length > 0);
    const mergedSources = sortCorroboratedSources(sorted.flatMap((item) => [item.source, ...(item.corroboratedSources || [])]));
    let mergedWindowEnd = parseTimestamp(primary.windowEndAt);
    if (!isReasonableTimestamp(mergedWindowEnd) || (Number.isFinite(primaryPubAt) && mergedWindowEnd <= primaryPubAt)) {
      mergedWindowEnd = null;
    }
    if (hasPrimaryFreshRaw) {
      for (const sec of sorted.slice(1)) {
        const secWin = parseTimestamp(sec.windowEndAt);
        if (!isReasonableTimestamp(secWin)) continue;
        if (Number.isFinite(primaryPubAt) && secWin <= primaryPubAt) continue;
        if (mergedWindowEnd === null || secWin < mergedWindowEnd) {
          mergedWindowEnd = secWin;
        }
      }
    }
    const eligibleCount = new Set(sorted.filter((ev) => isCrossCheckEligible(ev, now)).map((ev) => ev.source)).size;
    list.push({
      ...primary,
      windowEndAt: mergedWindowEnd ?? primary.windowEndAt ?? null,
      originPostKey: primary.originPostKey,
      corroboratedSources: mergedSources,
      crossChecked: Boolean(primary.crossChecked || eligibleCount >= 2),
    });
  }

  // Phase A: compute original judgment once for fresh items; SKIP Phase A for retained items
  // that already carry frozen rulesVersion + originalLevel (never re-parse truncated titles!).
  const phaseAPairs = list.map((ev) => {
    const hasFreshRaw = (Array.isArray(ev.rawClauses) && ev.rawClauses.length > 0)
      || (typeof ev.rawText === 'string' && ev.rawText.trim().length > 0);
    const hasFrozenOriginal = !hasFreshRaw
      && !ev.contentUpdated
      && ev.rulesVersion === INTEL_RULES_VERSION
      && normalizeLevel(ev.originalLevel) !== null;
    const original = hasFrozenOriginal
      ? {
          source: cleanText(ev.source).toLowerCase(),
          kind: cleanText(ev.kind).toLowerCase(),
          publishedAt: parseTimestamp(ev.publishedAt ?? ev.at),
          windowEndAt: parseTimestamp(ev.windowEndAt),
          originalLevel: normalizeLevel(ev.originalLevel),
          originalMode: normalizeMode(ev.originalMode) || defaultModeForLevel(normalizeLevel(ev.originalLevel)),
          originalConfidence: Number.isFinite(ev.originalConfidence) ? ev.originalConfidence : defaultConfidenceForLevel(normalizeLevel(ev.originalLevel)),
          hasFuturePromise: Boolean(ev.hasFuturePromise),
          hasCooldownSignal: Boolean(ev.hasCooldownSignal),
          targetResetAt: parseTimestamp(ev.targetResetAt),
          baseExpiresAt: parseTimestamp(ev.baseExpiresAt),
          needsAuxReview: Boolean(ev.needsAuxReview || (ev.originalLevel === 'L2' && ev.source === 'codex-reset-cn')),
          judgedBy: ev.judgedBy === 'local_jump' ? 'local_jump' : 'rule',
          reason: ev.reason || '',
        }
      : evaluateOriginalClassification(ev);
    return { ev, original };
  });

  const resetsByProvider = { codex: [], antigravity: [] };
  const cooldownsByProvider = { codex: [], antigravity: [] };
  const latestJumpByProvider = {
    codex: Number.isFinite(lastLocalJumpAtByPlatform?.codex) && lastLocalJumpAtByPlatform.codex <= now ? lastLocalJumpAtByPlatform.codex : null,
    antigravity: Number.isFinite(lastLocalJumpAtByPlatform?.antigravity) && lastLocalJumpAtByPlatform.antigravity <= now ? lastLocalJumpAtByPlatform.antigravity : null,
  };
  for (const jump of Array.isArray(jumpList) ? jumpList : []) {
    const jt = parseTimestamp(jump?.publishedAt ?? jump?.at);
    if (!Number.isFinite(jt) || jt > now + MAX_FUTURE_SKEW_MS) continue;
    const bucket = jump?.provider === 'antigravity' ? 'antigravity' : 'codex';
    if (jt <= now && (latestJumpByProvider[bucket] === null || jt > latestJumpByProvider[bucket])) {
      latestJumpByProvider[bucket] = jt;
    }
  }
  for (const { ev, original } of phaseAPairs) {
    const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
    if (!Number.isFinite(pubAt) || pubAt > now + MAX_FUTURE_SKEW_MS) continue;
    const bucket = ev.provider === 'antigravity' ? 'antigravity' : 'codex';
    if (ev.kind === 'reset') resetsByProvider[bucket].push(pubAt);
    if (original.originalLevel === 'L0' && isWithinHours(pubAt, now, INTEL_TTL_DEFAULTS_HOURS.L0)) {
      cooldownsByProvider[bucket].push(pubAt);
    }
  }

  // Phase B: apply time & supersede state without mutating frozen Phase A fields.
  const classified = phaseAPairs.map(({ ev, original }) => {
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

    const cls = applyTimeAndSupersedeState(original, { newerResetAt, hasLaterCooldown, latestLocalJumpAt }, now);
    const { rawText: _rawText, rawClauses: _rawClauses, ...publicEv } = ev;
    return {
      ...publicEv,
      rulesVersion: INTEL_RULES_VERSION,
      level: cls.level,
      mode: cls.mode,
      confidence: cls.confidence,
      originalLevel: cls.originalLevel,
      originalMode: cls.originalMode,
      originalConfidence: cls.originalConfidence,
      expired: cls.expired,
      expiredReason: cls.expiredReason,
      hasFuturePromise: cls.hasFuturePromise,
      hasCooldownSignal: cls.hasCooldownSignal,
      ttlHours: cls.ttlHours,
      expiresAt: cls.expiresAt,
      baseExpiresAt: cls.baseExpiresAt,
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

function resolveBoundSourceWindowEnd(provider, eventId, evidenceAt, eventList = [], { strictEventId = false } = {}) {
  if (!provider || !Array.isArray(eventList) || eventList.length === 0) return null;
  let matched = [];
  if (eventId) {
    matched = eventList.filter((ev) => ev?.provider === provider && (ev?.eventId === eventId || ev?.id === eventId));
    if (strictEventId && matched.length === 0) return null;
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
    const targetAt = parseTimestamp(ev?.targetResetAt);
    if (Number.isFinite(targetAt) && (earliest === null || targetAt < earliest)) {
      earliest = targetAt;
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
  const reportedAt = parseTimestamp(report.reportedAt);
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
  if (level === 'L0') {
    if (!Number.isFinite(evidenceAt)) {
      // Unanchored legacy L0 report MUST NOT renew from now.
      if (Number.isFinite(reportedAt)) candidates.push(reportedAt + INTEL_TTL_DEFAULTS_HOURS.L0 * HOUR_MS);
      else return 0;
    } else {
      const effTtl = Math.min(
        Number.isFinite(report.ttlHours) && report.ttlHours > 0 ? report.ttlHours : INTEL_TTL_DEFAULTS_HOURS.L0,
        INTEL_TTL_DEFAULTS_HOURS.L0,
      );
      candidates.push(evidenceAt + effTtl * HOUR_MS);
      candidates.push(evidenceAt + L0_EVIDENCE_MAX_AGE_MS);
    }
  } else if (Number.isFinite(evidenceAt)) {
    const rawTtl = Number.isFinite(report.ttlHours) && report.ttlHours > 0
      ? report.ttlHours
      : (INTEL_TTL_DEFAULTS_HOURS[level] ?? 0);
    if (!Number.isFinite(ownWinEnd) && rawTtl > 0) {
      candidates.push(evidenceAt + Math.min(rawTtl, 72) * HOUR_MS);
    }
  }
  return candidates.length ? Math.min(...candidates) : null;
}

function resolveLastJumpAt(provider, at, jumpList = [], lastLocalJumpAtByPlatform = null) {
  let latest = Number.isFinite(lastLocalJumpAtByPlatform?.[provider]) && lastLocalJumpAtByPlatform[provider] <= at
    ? lastLocalJumpAtByPlatform[provider]
    : null;
  for (const jump of Array.isArray(jumpList) ? jumpList : []) {
    if (jump?.provider !== provider) continue;
    const jt = parseTimestamp(jump.publishedAt ?? jump.at);
    if (Number.isFinite(jt) && jt <= at && (latest === null || jt > latest)) {
      latest = jt;
    }
  }
  return latest;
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

function revalidateAuxReport(rep, provider, { at, eventList, jumpList, providerClearedAt, lastLocalJumpAtByPlatform = null }) {
  if (!rep || typeof rep !== 'object' || Array.isArray(rep)) return null;
  const level = normalizeLevel(rep.level);
  const mode = rep.mode !== undefined ? normalizeMode(rep.mode) : (level ? defaultModeForLevel(level) : null);
  if (!level || !mode) return null;
  const normalizedRep = { ...rep, provider, level, mode };
  const evidenceAt = parseTimestamp(normalizedRep.basedOnEventAt);
  const reportedAt = parseTimestamp(normalizedRep.reportedAt);

  // Legacy L0 report lacking evidence anchor MUST expire instead of renewing from now.
  if (level === 'L0' && !Number.isFinite(evidenceAt)) {
    return null;
  }

  const effectiveExpiresAt = resolveEffectiveAuxExpiry(normalizedRep, eventList);
  if (Number.isFinite(effectiveExpiresAt) && effectiveExpiresAt <= at) return null;

  if (Number.isFinite(providerClearedAt)) {
    if (!Number.isFinite(reportedAt) || reportedAt <= providerClearedAt || !Number.isFinite(evidenceAt) || evidenceAt <= providerClearedAt) {
      return null;
    }
  }

  const liveBound = resolveBoundSourceWindowEnd(provider, normalizedRep.eventId, evidenceAt, eventList);
  if (Number.isFinite(liveBound) && liveBound <= at) return null;
  const storedBound = parseTimestamp(normalizedRep.boundWindowEndAt);
  if (Number.isFinite(storedBound) && storedBound <= at) return null;

  // Permanent redemption via persisted lastLocalJumpAtByPlatform (survives 12h localJumps eviction) for BOTH L3 & L2 sprint aux reports.
  if (isSprintLikeAuxVerdict(level, mode)) {
    const lastJumpAt = resolveLastJumpAt(provider, at, jumpList, lastLocalJumpAtByPlatform);
    const basisAt = Number.isFinite(evidenceAt) ? evidenceAt : reportedAt;
    if (Number.isFinite(lastJumpAt) && lastJumpAt <= at && Number.isFinite(basisAt) && lastJumpAt > basisAt) {
      return null;
    }
  }

  if (normalizedRep.eventId) {
    const anyMatch = eventList.find((ev) => ev?.eventId === normalizedRep.eventId) || null;
    if (anyMatch) {
      if (anyMatch.provider !== provider) return null;
      const matchedPubAt = parseTimestamp(anyMatch.publishedAt ?? anyMatch.at);
      if (Number.isFinite(matchedPubAt) && matchedPubAt > at + MAX_FUTURE_SKEW_MS) return null;
      if (anyMatch.level === 'L1' && !anyMatch.expired && Number.isFinite(matchedPubAt) && (at - matchedPubAt) > 48 * HOUR_MS) return null;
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
  let lastLocalJumpAtByPlatform = { codex: null, antigravity: null };
  let activeReports = { codex: null, antigravity: null };
  let clearedAt = { codex: null, antigravity: null };
  let clearGeneration = { codex: 0, antigravity: 0 };
  let lastSeenAccounts = { codex: {}, antigravity: {} };
  let reviewedEventIds = [];
  let eventReviews = {}; // { [eventId]: { level, mode, confidence, summary, sourceUrl, provider, originPostKey, anchorKey, contentHash, judgedAt, expiresAt, targetResetAt } }
  let lastVerifiedAtByPlatform = { codex: null, antigravity: null }; // { [provider]: { verifiedAt, note } | null }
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

  function pruneEventReviewsObject(map) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    const entries = Object.entries(map)
      .filter(([id, rev]) => Boolean(id) && rev && typeof rev === 'object' && normalizeLevel(rev.level))
      .sort((a, b) => (Number(b[1].judgedAt) || 0) - (Number(a[1].judgedAt) || 0))
      .slice(0, EVENT_REVIEWS_LIMIT);
    return Object.fromEntries(entries);
  }

  function isFreshForAuxReview(ev, at = now()) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.source === 'local_jump') return false;
    if (ev.expired === true) return false;
    const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
    if (!Number.isFinite(pubAt)) return false;
    const ageMs = at - pubAt;
    if (ageMs < -MAX_FUTURE_SKEW_MS || ageMs > AUX_REVIEW_MAX_AGE_MS) return false;
    if (Number.isFinite(ev.targetResetAt) && ev.targetResetAt <= at) return false;
    if (Number.isFinite(ev.expiresAt) && ev.expiresAt <= at) return false;
    return true;
  }

  function findEventReview(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const direct = eventReviews[ev.eventId] || (ev.id ? eventReviews[ev.id] : null);
    if (direct) return direct;
    const originKey = cleanText(ev.originPostKey || '') || extractOriginPostKey(ev.url);
    const anchorKey = cleanText(ev.anchorKey || '') || buildIntelAnchorKey(ev);
    let best = null;
    for (const rev of Object.values(eventReviews)) {
      if (!rev || typeof rev !== 'object') continue;
      if (rev.provider && ev.provider && rev.provider !== ev.provider) continue;
      const matchOrigin = Boolean(originKey && rev.originPostKey && rev.originPostKey === originKey);
      const matchAnchor = Boolean(anchorKey && rev.anchorKey && rev.anchorKey === anchorKey);
      if (!matchOrigin && !matchAnchor) continue;
      if (!best || (Number(rev.judgedAt) || 0) > (Number(best.judgedAt) || 0)) {
        best = rev;
      }
    }
    return best;
  }

  function findMatchingEventForReview(provider, { eventId = '', sourceUrl = null, basedOnEventAt = null } = {}, eventList = events) {
    if (!Array.isArray(eventList) || eventList.length === 0) return null;
    const explicitId = cleanText(eventId);
    if (explicitId) {
      const byId = eventList.find((ev) => ev?.provider === provider && (ev.eventId === explicitId || ev.id === explicitId));
      return byId || null;
    }
    const safeUrl = sanitizeSafeUrl(sourceUrl);
    if (safeUrl) {
      const byUrl = eventList.filter((ev) => ev?.provider === provider && sanitizeSafeUrl(ev.url) === safeUrl);
      if (byUrl.length === 1) {
        const pubAt = parseTimestamp(byUrl[0].publishedAt ?? byUrl[0].at);
        if (Number.isFinite(basedOnEventAt) && Number.isFinite(pubAt) && pubAt !== basedOnEventAt) {
          return null;
        }
        return byUrl[0];
      }
      if (byUrl.length > 1) return null;
    }
    if (Number.isFinite(basedOnEventAt)) {
      const byTime = eventList.filter((ev) => {
        if (ev?.provider !== provider) return false;
        const pubAt = parseTimestamp(ev.publishedAt ?? ev.at);
        return Number.isFinite(pubAt) && pubAt === basedOnEventAt;
      });
      if (byTime.length === 1) {
        const candidateUrl = sanitizeSafeUrl(byTime[0].url);
        if (safeUrl && candidateUrl && candidateUrl !== safeUrl) return null;
        return byTime[0];
      }
    }
    return null;
  }

  function buildStoragePayload({
    nextLastFetchedAt = lastFetchedAt,
    nextEvents = events,
    nextLocalJumps = localJumps,
    nextLastLocalJumpAtByPlatform = lastLocalJumpAtByPlatform,
    nextActiveReports = activeReports,
    nextClearedAt = clearedAt,
    nextClearGeneration = clearGeneration,
    nextLastSeenAccounts = lastSeenAccounts,
    nextReviewedEventIds = reviewedEventIds,
    nextEventReviews = eventReviews,
    nextLastVerifiedAtByPlatform = lastVerifiedAtByPlatform,
    nextDispatchedAuxEvents = dispatchedAuxEvents,
    nextAverages = averages,
    nextSources = sources,
  } = {}) {
    const prunedDispatched = pruneDispatchedObject(nextDispatchedAuxEvents);
    const prunedReviews = pruneEventReviewsObject(nextEventReviews);
    return {
      rulesVersion: INTEL_RULES_VERSION,
      lastFetchedAt: nextLastFetchedAt,
      events: nextEvents.slice(0, INTEL_EVENTS_LIMIT),
      localJumps: nextLocalJumps.slice(0, LOCAL_JUMPS_LIMIT),
      lastLocalJumpAtByPlatform: {
        codex: Number.isFinite(nextLastLocalJumpAtByPlatform?.codex) ? nextLastLocalJumpAtByPlatform.codex : null,
        antigravity: Number.isFinite(nextLastLocalJumpAtByPlatform?.antigravity) ? nextLastLocalJumpAtByPlatform.antigravity : null,
      },
      activeReports: nextActiveReports,
      clearedAt: nextClearedAt,
      clearGeneration: nextClearGeneration,
      lastSeenAccounts: nextLastSeenAccounts,
      reviewedEventIds: nextReviewedEventIds.slice(-REVIEWED_IDS_LIMIT),
      eventReviews: prunedReviews,
      lastVerifiedAtByPlatform: {
        codex: nextLastVerifiedAtByPlatform?.codex ? { ...nextLastVerifiedAtByPlatform.codex } : null,
        antigravity: nextLastVerifiedAtByPlatform?.antigravity ? { ...nextLastVerifiedAtByPlatform.antigravity } : null,
      },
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
      const evidenceAt = parseTimestamp(rep.basedOnEventAt);
      if (normalizeLevel(rep.level) === 'L0' && !Number.isFinite(evidenceAt)) {
        nextActiveReports[p] = null;
        changed = true;
        continue;
      }
      if (isSprintLikeAuxVerdict(normalizeLevel(rep.level), rep.mode !== undefined ? normalizeMode(rep.mode) : defaultModeForLevel(normalizeLevel(rep.level)))) {
        const lastJumpAt = resolveLastJumpAt(p, at, localJumps, lastLocalJumpAtByPlatform);
        const basisAt = Number.isFinite(evidenceAt) ? evidenceAt : parseTimestamp(rep.reportedAt);
        if (Number.isFinite(lastJumpAt) && lastJumpAt <= at && Number.isFinite(basisAt) && lastJumpAt > basisAt) {
          nextActiveReports[p] = null;
          changed = true;
          continue;
        }
      }
      const effectiveExp = resolveEffectiveAuxExpiry({ ...rep, provider: rep.provider || p }, eventList);
      if (Number.isFinite(effectiveExp) && effectiveExp <= at) {
        nextActiveReports[p] = null;
        changed = true;
      } else if (effectiveExp !== null) {
        const liveBound = resolveBoundSourceWindowEnd(rep.provider || p, rep.eventId, evidenceAt, eventList);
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
    const savedLastJumps = saved.lastLocalJumpAtByPlatform && typeof saved.lastLocalJumpAtByPlatform === 'object'
      ? saved.lastLocalJumpAtByPlatform
      : {};
    lastLocalJumpAtByPlatform = {
      codex: Number.isFinite(savedLastJumps.codex) ? savedLastJumps.codex : null,
      antigravity: Number.isFinite(savedLastJumps.antigravity) ? savedLastJumps.antigravity : null,
    };
    for (const jump of localJumps) {
      const jp = normalizeProvider(jump?.provider);
      const jt = parseTimestamp(jump?.publishedAt ?? jump?.at);
      if (jp && Number.isFinite(jt) && (lastLocalJumpAtByPlatform[jp] === null || jt > lastLocalJumpAtByPlatform[jp])) {
        lastLocalJumpAtByPlatform[jp] = jt;
      }
    }
    if (Array.isArray(saved.events)) {
      const needsReclassify = saved.rulesVersion !== INTEL_RULES_VERSION
        || saved.events.some((ev) => ev && typeof ev === 'object' && (ev.judgedBy === 'aux' || ev.rulesVersion !== INTEL_RULES_VERSION || ev.originalLevel === undefined));
      if (needsReclassify) {
        const sanitizedRaw = saved.events
          .slice(0, INTEL_EVENTS_LIMIT)
          .filter((ev) => ev && typeof ev === 'object')
          .map((ev) => {
            const {
              level, mode, confidence, originalLevel, originalMode, originalConfidence,
              expired, expiredReason, hasFuturePromise, hasCooldownSignal,
              ttlHours, expiresAt, baseExpiresAt, targetResetAt, needsAuxReview, judgedBy, reason, rulesVersion, ...rest
            } = ev;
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
            if (src === 'codex-reset-cn' || src === 'codex-reset-com' || src === 'geminireset' || src === 'si-reset') {
              const prefix = src === 'codex-reset-cn' ? 'codex' : (src === 'codex-reset-com' ? 'com' : (src === 'geminireset' ? 'gemini' : 'si'));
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
        events = mergeAndClassifyEvents(sanitizedRaw, { now: bootAt, jumpList: localJumps, lastLocalJumpAtByPlatform });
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
          lastLocalJumpAtByPlatform,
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
    if (saved.eventReviews && typeof saved.eventReviews === 'object' && !Array.isArray(saved.eventReviews)) {
      const mapped = {};
      for (const [id, rev] of Object.entries(saved.eventReviews)) {
        if (!id || !rev || typeof rev !== 'object') continue;
        const lvl = normalizeLevel(rev.level);
        if (!lvl) continue;
        const mappedId = eventIdMap.get(id) ?? id;
        const matchedForRev = events.find((ev) => ev?.eventId === mappedId || ev?.id === mappedId) || null;
        mapped[mappedId] = {
          level: lvl,
          mode: normalizeMode(rev.mode) || defaultModeForLevel(lvl),
          confidence: clampNumber(rev.confidence, 0, 100, defaultConfidenceForLevel(lvl)),
          summary: cleanRedactedText(rev.summary || '', SUMMARY_MAX_LEN),
          sourceUrl: sanitizeSafeUrl(rev.sourceUrl),
          provider: normalizeProvider(rev.provider) || matchedForRev?.provider || null,
          originPostKey: cleanText(rev.originPostKey || '') || matchedForRev?.originPostKey || extractOriginPostKey(rev.sourceUrl) || null,
          anchorKey: cleanText(rev.anchorKey || '') || matchedForRev?.anchorKey || buildIntelAnchorKey(matchedForRev) || null,
          contentHash: cleanText(rev.contentHash || '') || null,
          judgedAt: Number.isFinite(rev.judgedAt) ? rev.judgedAt : bootAt,
          expiresAt: Number.isFinite(rev.expiresAt) ? rev.expiresAt : null,
          targetResetAt: Number.isFinite(rev.targetResetAt) ? rev.targetResetAt : null,
        };
      }
      eventReviews = pruneEventReviewsObject(mapped);
    }
    // Backfill eventReviews from validated activeReports (or recent rulesVersion>=3 reports that aged out) when matching event lacks a review entry.
    if (saved.activeReports && typeof saved.activeReports === 'object') {
      const savedRulesVersion = Number(saved.rulesVersion) || 0;
      const nextReviews = { ...eventReviews };
      for (const p of ['codex', 'antigravity']) {
        const rawRep = saved.activeReports[p];
        let srcRep = activeReports[p];
        if (!srcRep && savedRulesVersion >= 3 && rawRep && typeof rawRep === 'object') {
          const basisAt = parseTimestamp(rawRep.basedOnEventAt ?? rawRep.reportedAt);
          if (Number.isFinite(basisAt) && (bootAt - basisAt) >= -MAX_FUTURE_SKEW_MS && (bootAt - basisAt) <= 48 * HOUR_MS) {
            srcRep = rawRep;
          }
        }
        if (!srcRep || typeof srcRep !== 'object') continue;
        const lvl = normalizeLevel(srcRep.level);
        if (!lvl) continue;
        const mappedEventId = srcRep.eventId
          ? (eventIdMap.get(srcRep.eventId) ?? sanitizeSafeExternalId(srcRep.eventId, 'aux'))
          : '';
        const matchEventId = mappedEventId && !mappedEventId.startsWith('aux:') ? mappedEventId : '';
        const matched = findMatchingEventForReview(p, {
          eventId: matchEventId,
          sourceUrl: srcRep.sourceUrl,
          basedOnEventAt: parseTimestamp(srcRep.basedOnEventAt),
        }, events);
        if (matched && !nextReviews[matched.eventId]) {
          nextReviews[matched.eventId] = {
            level: lvl,
            mode: normalizeMode(srcRep.mode) || defaultModeForLevel(lvl),
            confidence: clampNumber(srcRep.confidence, 0, 100, defaultConfidenceForLevel(lvl)),
            summary: cleanRedactedText(srcRep.summary || '', SUMMARY_MAX_LEN),
            sourceUrl: sanitizeSafeUrl(srcRep.sourceUrl),
            provider: p,
            originPostKey: cleanText(matched.originPostKey || '') || extractOriginPostKey(srcRep.sourceUrl || matched.url) || null,
            judgedAt: Number.isFinite(srcRep.reportedAt) ? srcRep.reportedAt : bootAt,
            expiresAt: Number.isFinite(srcRep.expiresAt) ? srcRep.expiresAt : null,
            targetResetAt: Number.isFinite(srcRep.targetResetAt) ? srcRep.targetResetAt : null,
          };
        }
      }
      eventReviews = pruneEventReviewsObject(nextReviews);
    }
    if (saved.lastVerifiedAtByPlatform && typeof saved.lastVerifiedAtByPlatform === 'object') {
      const nextVerified = { codex: null, antigravity: null };
      for (const p of ['codex', 'antigravity']) {
        const entry = saved.lastVerifiedAtByPlatform[p];
        if (entry && typeof entry === 'object' && Number.isFinite(entry.verifiedAt)) {
          nextVerified[p] = {
            verifiedAt: entry.verifiedAt,
            note: cleanRedactedText(entry.note || '', 120),
          };
        }
      }
      lastVerifiedAtByPlatform = nextVerified;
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
          if (meta.id === 'codex-reset-com') {
            return { parsedEvents: parseCodexResetComForecast(payload, { strict: true }), nextAverages: null };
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
          committedEvents = mergeAndClassifyEvents([...collected, ...retained], {
            now: commitAt,
            jumpList: localJumps,
            lastLocalJumpAtByPlatform,
            prevEvents: events,
          });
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
      else onLog(`已刷新四源重置情报（${events.length} 条）`);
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
    if (!Number.isFinite(lastLocalJumpAtByPlatform[p]) || at > lastLocalJumpAtByPlatform[p]) {
      lastLocalJumpAtByPlatform = { ...lastLocalJumpAtByPlatform, [p]: at };
    }
    // Immediately retire any pending future-reset L3 events (and aux L3 reports) fulfilled by this local pool jump.
    events = mergeAndClassifyEvents(events, { now: at, jumpList: localJumps, lastLocalJumpAtByPlatform });
    const { nextActiveReports } = getPrunedActiveReports(activeReports, at, events);
    activeReports = nextActiveReports;
    onLog(record.summary);
    void persistQueued();
    onChanged();
    return record;
  }

  function latestPlatformBaselineAt(provider, at) {
    return computeLatestBaselineAt(provider, at, events, localJumps);
  }

  async function recordVerificationHeartbeat(rawProvider, rawNote = '') {
    await ready;
    if (disposed) return { success: false, ok: false, heartbeat: false, code: 'disposed', reason: '已停止' };
    const provider = normalizeProvider(rawProvider);
    if (!provider) return { success: false, ok: false, heartbeat: false, reason: 'provider 必须为 codex 或 antigravity' };
    return enqueueIntelWrite(async () => {
      const at = now();
      const note = cleanRedactedText(String(rawNote ?? '').trim(), 120);
      const nextVerified = {
        ...lastVerifiedAtByPlatform,
        [provider]: { verifiedAt: at, note },
      };
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, buildStoragePayload({
          nextLastVerifiedAtByPlatform: nextVerified,
        }));
      } catch {
        if (disposed) return { success: false, ok: false, heartbeat: false, code: 'disposed', reason: '已停止' };
        return { success: false, ok: false, heartbeat: false, code: 'storage_error', reason: '保存巡检心跳失败' };
      }
      if (disposed) return { success: false, ok: false, heartbeat: false, code: 'disposed', reason: '已停止' };
      lastVerifiedAtByPlatform = nextVerified;
      onLog(`巡检心跳已更新：${provider}${note ? `｜${note}` : ''}`);
      onChanged();
      return { success: true, ok: true, heartbeat: true, provider, verifiedAt: at, note };
    }, { success: false, ok: false, heartbeat: false, code: 'disposed', reason: '已停止' });
  }

  async function reportIntel(input = {}) {
    await ready;
    if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
    if (input?.verifiedNoNewIntel === true) {
      return recordVerificationHeartbeat(input.provider, input.note);
    }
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

      const sourceUrl = sanitizeSafeUrl(input.sourceUrl);
      const rawEventId = cleanText(input.basedOnEventId || input.eventId);
      let matchedEvent = null;
      if (rawEventId) {
        const anyMatch = events.find((ev) => ev?.eventId === rawEventId || (ev?.provider === provider && ev?.id === rawEventId)) || null;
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

      const reviewTargetEvent = rawEventId
        ? matchedEvent
        : findMatchingEventForReview(provider, { eventId: '', sourceUrl, basedOnEventAt: evidenceAt }, events);

      // Unified source window binding (never fall back across explicit unmatched eventId) & 48h evidence age cap.
      const boundWindowEndAt = resolveBoundSourceWindowEnd(
        provider,
        rawEventId || null,
        evidenceAt,
        events,
        { strictEventId: Boolean(rawEventId) },
      );
      if (boundWindowEndAt !== null && boundWindowEndAt <= at) {
        onLog(`辅会话研判被拒（匹配原事件窗口已截止）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      if (level === 'L0' && !Number.isFinite(evidenceAt)) {
        onLog(`辅会话研判被拒（L0 缺少依据时间）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'missing_evidence_baseline' };
      }
      if ((level === 'L3' || level === 'L2') && Number.isFinite(evidenceAt) && (at - evidenceAt) > 48 * HOUR_MS) {
        onLog(`辅会话研判被拒（证据已超过 48h）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      if (level === 'L0' && Number.isFinite(evidenceAt) && (at - evidenceAt) > L0_EVIDENCE_MAX_AGE_MS) {
        onLog(`辅会话研判被拒（L0 证据已超过 24h）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
      }
      if (isSprintLikeAuxVerdict(level, mode) && Number.isFinite(evidenceAt)) {
        const lastJumpAt = resolveLastJumpAt(provider, at, localJumps, lastLocalJumpAtByPlatform);
        if (Number.isFinite(lastJumpAt) && lastJumpAt <= at && lastJumpAt > evidenceAt) {
          onLog(`辅会话研判被拒（${level} 已被本机回血核销）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'expired_or_invalid_evidence' };
        }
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
      // Per-event review on a valid matched post is decoupled from platform-level activeReports override.
      const latestBaselineAt = latestPlatformBaselineAt(provider, at);
      if (evidenceAt === null && latestBaselineAt !== null) {
        onLog(`辅会话研判被拒（缺少依据时间基线）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'missing_evidence_baseline' };
      }
      const supersededByNewerEvidence = Boolean(
        Number.isFinite(evidenceAt) && Number.isFinite(latestBaselineAt) && evidenceAt < latestBaselineAt,
      );

      // Compare against currently active unexpired aux report.
      const existing = liveActiveReports[provider];
      let supersededByActiveReport = false;
      const incomingOriginKey = cleanText(reviewTargetEvent?.originPostKey || '')
        || extractOriginPostKey(sourceUrl || reviewTargetEvent?.url)
        || null;
      const incomingAnchorKey = cleanText(reviewTargetEvent?.anchorKey || '')
        || buildIntelAnchorKey(reviewTargetEvent)
        || incomingOriginKey;
      if (existing && (!Number.isFinite(existing.expiresAt) || existing.expiresAt > at)) {
        const existingAt = Number.isFinite(existing.basedOnEventAt)
          ? existing.basedOnEventAt
          : (Number.isFinite(existing.reportedAt) ? existing.reportedAt : null);
        if (evidenceAt === null && Number.isFinite(existing.basedOnEventAt)) {
          onLog(`辅会话研判被拒（已有基于原帖的裁决，新报缺少依据时间）：${provider}`);
          return { success: false, accepted: false, applied: false, reason: 'missing_evidence_baseline' };
        }
        // Block duplicate/same-origin/same-anchor L1/none from downgrading an active unexpired L3/sprint.
        if (
          level === 'L1'
          && mode === 'none'
          && existing.level === 'L3'
          && existing.mode === 'sprint'
          && input.overrideActive !== true
        ) {
          const existingOrigin = cleanText(existing.originPostKey || '') || extractOriginPostKey(existing.sourceUrl);
          const existingAnchor = cleanText(existing.anchorKey || '') || existingOrigin;
          const sameRef = Boolean(
            (rawEventId && existing.eventId && sanitizeSafeExternalId(rawEventId, 'aux') === existing.eventId)
            || (incomingOriginKey && existingOrigin && incomingOriginKey === existingOrigin)
            || (incomingAnchorKey && existingAnchor && incomingAnchorKey === existingAnchor)
            || !incomingOriginKey,
          );
          if (sameRef) {
            onLog(`辅会话研判被拒（同源或无新原帖证据的 L1/none 禁止降级生效中的 L3/sprint）：${provider}`);
            return { success: false, accepted: false, applied: false, reason: 'cannot_downgrade_active_l3' };
          }
        }
        const incomingAt = Number.isFinite(evidenceAt) ? evidenceAt : at;
        if (existingAt !== null && incomingAt < existingAt) {
          supersededByActiveReport = true;
        }
      }

      const platformActiveUpdated = !(supersededByNewerEvidence || supersededByActiveReport);
      if (!platformActiveUpdated && !reviewTargetEvent) {
        onLog(`辅会话研判被拒（${supersededByNewerEvidence ? '旧报覆新' : '晚到旧辅报'}）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'superseded_by_newer_evidence' };
      }

      const ttlAnchorAt = Number.isFinite(evidenceAt) ? evidenceAt : at;
      let rawExpiresAt;
      if (level === 'L0') {
        const ttlCapAt = ttlHours > 0
          ? evidenceAt + Math.min(ttlHours, INTEL_TTL_DEFAULTS_HOURS.L0) * HOUR_MS
          : at;
        rawExpiresAt = Number.isFinite(parsedWindowEnd) ? Math.min(ttlCapAt, parsedWindowEnd) : ttlCapAt;
        rawExpiresAt = Math.min(rawExpiresAt, evidenceAt + L0_EVIDENCE_MAX_AGE_MS);
      } else {
        rawExpiresAt = Number.isFinite(parsedWindowEnd) && parsedWindowEnd > at
          ? parsedWindowEnd
          : (ttlHours > 0 ? ttlAnchorAt + ttlHours * HOUR_MS : at);
      }
      const expiresAt = Number.isFinite(boundWindowEndAt)
        ? Math.min(rawExpiresAt, boundWindowEndAt)
        : rawExpiresAt;
      if (ttlHours > 0 && Number.isFinite(evidenceAt) && expiresAt <= at) {
        onLog(`辅会话研判被拒（按原帖时间已过期）：${provider}`);
        return { success: false, accepted: false, applied: false, reason: 'expired_window' };
      }
      const summary = truncateText(input.summary || `${level} 研判（${mode}）`, SUMMARY_MAX_LEN);
      const eventId = rawEventId ? sanitizeSafeExternalId(rawEventId, 'aux') : `aux:${provider}:${at}`;
      const targetResetAt = (level === 'L3' && mode === 'sprint')
        ? (Number.isFinite(parsedWindowEnd) ? parsedWindowEnd : (Number.isFinite(matchedEvent?.targetResetAt) ? matchedEvent.targetResetAt : null))
        : null;

      const report = platformActiveUpdated
        ? {
            eventId,
            provider,
            level,
            confidence,
            mode,
            summary,
            sourceUrl,
            originPostKey: incomingOriginKey,
            anchorKey: incomingAnchorKey,
            basedOnEventAt: evidenceAt,
            windowEndAt: Number.isFinite(parsedWindowEnd) ? parsedWindowEnd : null,
            boundWindowEndAt: Number.isFinite(boundWindowEndAt) ? boundWindowEndAt : null,
            targetResetAt,
            ttlHours,
            reportedAt: at,
            expiresAt,
            judgedBy: 'aux',
          }
        : null;

      // Persist local copies FIRST without mutating memory; NEVER mutate events[].
      if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
      const nextActiveReports = platformActiveUpdated
        ? { ...liveActiveReports, [provider]: report }
        : { ...liveActiveReports };
      const reviewKey = reviewTargetEvent?.eventId || '';
      const reviewOriginKey = incomingOriginKey;
      const reviewAnchorKey = incomingAnchorKey;
      const reviewContentHash = reviewTargetEvent?.contentHash || null;
      const eventReviewEntry = reviewKey
        ? {
            level,
            mode,
            confidence,
            summary,
            sourceUrl,
            provider,
            originPostKey: reviewOriginKey,
            anchorKey: reviewAnchorKey,
            contentHash: reviewContentHash,
            judgedAt: at,
            expiresAt: (level === 'L1' && ttlHours === 0) ? null : (Number.isFinite(expiresAt) ? expiresAt : null),
            targetResetAt: Number.isFinite(targetResetAt) ? targetResetAt : null,
          }
        : null;
      const nextEventReviews = reviewKey
        ? pruneEventReviewsObject({
            ...eventReviews,
            [reviewKey]: eventReviewEntry,
          })
        : eventReviews;
      const reviewIdsToAdd = [eventId, reviewKey].filter(Boolean);
      let nextReviewedEventIds = reviewedEventIds;
      for (const rid of reviewIdsToAdd) {
        if (!nextReviewedEventIds.includes(rid)) {
          nextReviewedEventIds = [...nextReviewedEventIds, rid];
        }
      }
      nextReviewedEventIds = nextReviewedEventIds.slice(-REVIEWED_IDS_LIMIT);
      try {
        await storage?.set?.(INTEL_STORAGE_KEY, buildStoragePayload({
          nextActiveReports,
          nextReviewedEventIds,
          nextEventReviews,
        }));
      } catch {
        if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
        onLog(`辅会话研判落盘失败（写盘异常）：${provider}`);
        return { success: false, accepted: false, applied: false, code: 'storage_error', reason: '保存辅会话研判失败' };
      }

      if (disposed) return { success: false, accepted: false, applied: false, code: 'disposed', reason: '已停止' };
      activeReports = nextActiveReports;
      reviewedEventIds = nextReviewedEventIds;
      eventReviews = nextEventReviews;
      if (platformActiveUpdated) {
        onLog(`辅会话研判落盘：${provider} → ${level}/${mode}（${confidence}分）`);
      } else {
        onLog(`辅会话单帖留评落盘（不覆盖平台主态）：${provider} ${reviewKey} → ${level}/${mode}（${confidence}分）`);
      }
      onChanged();
      return {
        success: true,
        accepted: true,
        applied: true,
        eventReviewApplied: Boolean(reviewKey),
        platformActiveUpdated,
        report,
        ...(eventReviewEntry ? { eventReview: eventReviewEntry } : {}),
      };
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
    const latestJumpAt = resolveLastJumpAt(p, at, localJumps, lastLocalJumpAtByPlatform);
    for (const ev of events) {
      if (ev?.expired === true) continue;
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
        if (ev?.source !== 'local_jump' && isSprintLikeAuxVerdict(ev.level, ev.mode) && Number.isFinite(latestJumpAt) && Number.isFinite(pubAt) && latestJumpAt > pubAt) {
          continue;
        }
        if (
          Number.isFinite(latestRawBaselineAt) &&
          Number.isFinite(pubAt) &&
          pubAt < latestRawBaselineAt &&
          ev.level !== 'L0' &&
          !(isActiveFutureTarget && latestRawBaselineAt < ev.targetResetAt && !(Number.isFinite(latestJumpAt) && latestJumpAt > pubAt))
        ) {
          continue;
        }
        candidates.push(ev);
      }
    }
    const levelRank = { L0: 3, L3: 2, L2: 1, L1: 0 };
    const hasLiveTarget = (ev) => (
      ev?.level === 'L3'
      && ev?.mode === 'sprint'
      && Number.isFinite(ev?.targetResetAt)
      && ev.targetResetAt > at
    );
    candidates.sort((a, b) => {
      const ta = hasLiveTarget(a) ? 1 : 0;
      const tb = hasLiveTarget(b) ? 1 : 0;
      if (tb !== ta) return tb - ta;
      const dt = (b.at ?? 0) - (a.at ?? 0);
      if (dt !== 0) return dt;
      return (levelRank[b.level] ?? 0) - (levelRank[a.level] ?? 0);
    });
    const best = candidates[0] || null;

    const auxReport = activeReports[p];
    const providerClearedAt = clearedAt[p];
    const validatedAux = auxReport
      ? revalidateAuxReport(auxReport, p, { at, eventList: events, jumpList: localJumps, providerClearedAt, lastLocalJumpAtByPlatform })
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
          targetResetAt: Number.isFinite(validatedAux.targetResetAt) ? validatedAux.targetResetAt : null,
          expired: false,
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

  function getUnreviewedAuxEvents(at = now(), { includeRuleL3 = false, includeAllFresh = false } = {}) {
    pruneExpired(at);
    return events.filter((ev) => {
      if (ev?.expired === true) return false;
      const freshForReview = isFreshForAuxReview(ev, at);
      if (includeAllFresh) {
        if (!freshForReview) return false;
      } else {
        const isRuleUnverifiedL3 = includeRuleL3
          && ev?.level === 'L3'
          && ev?.mode === 'sprint'
          && ev?.source !== 'local_jump'
          && ev?.judgedBy !== 'aux'
          && ev?.judgedBy !== 'local_jump';
        if (ev?.needsAuxReview !== true && !isRuleUnverifiedL3) return false;
        if (Number.isFinite(ev.expiresAt) && ev.expiresAt <= at) return false;
        if (Number.isFinite(ev.targetResetAt) && ev.targetResetAt <= at) return false;
      }
      const existingRev = findEventReview(ev);
      const editedSinceReview = Boolean(
        ev.contentUpdated === true
        && ev.contentHash
        && existingRev?.contentHash
        && ev.contentHash !== existingRev.contentHash,
      );
      if (existingRev && !editedSinceReview) return false;
      if (!editedSinceReview && reviewedEventIds.includes(ev.eventId)) return false;
      const evAt = parseTimestamp(ev.publishedAt ?? ev.at);
      const providerClearedAt = clearedAt[ev.provider];
      if (Number.isFinite(providerClearedAt) && (evAt === null || evAt <= providerClearedAt)) return false;
      if (!includeAllFresh) {
        const activeRep = activeReports[ev.provider];
        if (activeRep && (!Number.isFinite(activeRep.expiresAt) || activeRep.expiresAt > at)) {
          const repBasisAt = Number.isFinite(activeRep.basedOnEventAt)
            ? activeRep.basedOnEventAt
            : (Number.isFinite(activeRep.reportedAt) ? activeRep.reportedAt : null);
          if (Number.isFinite(repBasisAt) && Number.isFinite(evAt) && repBasisAt >= evAt) return false;
        }
      }
      const lastJumpAt = resolveLastJumpAt(ev.provider, at, localJumps, lastLocalJumpAtByPlatform);
      if ((ev.level === 'L3' || ev.level === 'L2') && Number.isFinite(lastJumpAt) && lastJumpAt <= at && Number.isFinite(evAt) && lastJumpAt > evAt) {
        return false;
      }
      if (!includeAllFresh) {
        const isRuleUnverifiedL3 = includeRuleL3
          && ev?.level === 'L3'
          && ev?.mode === 'sprint'
          && ev?.source !== 'local_jump'
          && ev?.judgedBy !== 'aux'
          && ev?.judgedBy !== 'local_jump';
        const latestAt = latestPlatformBaselineAt(ev.provider, at);
        const keepActiveFutureTarget = isRuleUnverifiedL3
          && Number.isFinite(ev.targetResetAt)
          && ev.targetResetAt > at
          && Number.isFinite(latestAt)
          && latestAt < ev.targetResetAt;
        if (Number.isFinite(evAt) && Number.isFinite(latestAt) && evAt < latestAt && !keepActiveFutureTarget) return false;
      }
      const dispatchedAt = dispatchedAuxEvents[ev.eventId];
      const editBypassBackoff = Boolean(
        editedSinceReview
        && Number.isFinite(ev.contentUpdatedAt)
        && (!Number.isFinite(dispatchedAt) || ev.contentUpdatedAt > dispatchedAt),
      );
      if (!editBypassBackoff && Number.isFinite(dispatchedAt) && (at - dispatchedAt) < AUX_REDISPATCH_BACKOFF_MS) return false;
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
      events: events.map((ev) => {
        const pubAt = parseTimestamp(ev?.publishedAt ?? ev?.at);
        const origLevel = ev?.originalLevel || ev?.level || 'L1';
        const origMode = ev?.originalMode || ev?.mode || 'none';
        const origConf = Number.isFinite(ev?.originalConfidence) ? ev.originalConfidence : (Number.isFinite(ev?.confidence) ? ev.confidence : 50);
        let projected = ev;
        if (origLevel !== 'L1' && !ev?.expired) {
          const lastJumpAt = resolveLastJumpAt(ev?.provider, at, localJumps, lastLocalJumpAtByPlatform);
          if (ev?.source !== 'local_jump' && isSprintLikeAuxVerdict(origLevel, origMode) && Number.isFinite(lastJumpAt) && Number.isFinite(pubAt) && lastJumpAt > pubAt) {
            projected = { ...ev, level: 'L1', mode: 'none', confidence: 50, expiresAt: null, expired: true, expiredReason: 'redeemed_by_jump' };
          } else if (origLevel === 'L3' && Number.isFinite(ev?.targetResetAt) && ev.targetResetAt <= at) {
            projected = { ...ev, level: 'L1', mode: 'none', confidence: 50, expiresAt: null, expired: true, expiredReason: 'passed_target' };
          } else if (Number.isFinite(ev?.expiresAt) && ev.expiresAt <= at) {
            projected = { ...ev, level: 'L1', mode: 'none', confidence: 50, expiresAt: null, expired: true, expiredReason: 'ttl_expired' };
          }
        }
        const rawRev = findEventReview(ev);
        const auxReview = rawRev
          ? {
              level: rawRev.level,
              mode: rawRev.mode,
              confidence: rawRev.confidence,
              summary: redactSensitiveText(rawRev.summary),
              sourceUrl: sanitizeSafeUrl(rawRev.sourceUrl),
              judgedAt: rawRev.judgedAt ?? null,
              expiresAt: rawRev.expiresAt ?? null,
              targetResetAt: rawRev.targetResetAt ?? null,
            }
          : null;
        if (auxReview && !projected?.expired) {
          const revExpired = (Number.isFinite(auxReview.targetResetAt) && auxReview.targetResetAt <= at)
            || (Number.isFinite(auxReview.expiresAt) && auxReview.expiresAt <= at);
          if (revExpired) {
            projected = {
              ...projected,
              level: 'L1',
              mode: 'none',
              confidence: 50,
              expiresAt: null,
              expired: true,
              expiredReason: Number.isFinite(auxReview.targetResetAt) && auxReview.targetResetAt <= at ? 'passed_target' : 'ttl_expired',
              judgedBy: 'aux',
            };
          } else {
            projected = {
              ...projected,
              level: auxReview.level,
              mode: auxReview.mode,
              confidence: auxReview.confidence,
              expiresAt: auxReview.expiresAt,
              targetResetAt: Number.isFinite(auxReview.targetResetAt) ? auxReview.targetResetAt : projected.targetResetAt,
              judgedBy: 'aux',
            };
          }
        }
        return {
          ...projected,
          originalLevel: origLevel,
          originalMode: origMode,
          originalConfidence: origConf,
          expired: Boolean(projected?.expired),
          expiredReason: projected?.expiredReason ?? null,
          originPostKey: projected?.originPostKey ?? null,
          anchorKey: projected?.anchorKey ?? null,
          contentHash: projected?.contentHash ?? null,
          contentUpdated: Boolean(projected?.contentUpdated),
          contentUpdatedAt: projected?.contentUpdatedAt ?? null,
          corroboratedSources: Array.isArray(projected?.corroboratedSources) && projected.corroboratedSources.length
            ? projected.corroboratedSources
            : (projected?.source ? [projected.source] : []),
          auxReview,
          url: sanitizeSafeUrl(projected?.url),
          title: redactSensitiveText(projected?.title),
          note: redactSensitiveText(projected?.note),
          summary: redactSensitiveText(projected?.summary),
          fullText: redactSensitiveText(projected?.fullText || projected?.summary || ''),
        };
      }),
      lastVerifiedAtByPlatform: {
        codex: lastVerifiedAtByPlatform.codex ? { ...lastVerifiedAtByPlatform.codex } : null,
        antigravity: lastVerifiedAtByPlatform.antigravity ? { ...lastVerifiedAtByPlatform.antigravity } : null,
      },
      eventReviews: Object.fromEntries(
        Object.entries(eventReviews).map(([id, rev]) => [id, {
          ...rev,
          summary: redactSensitiveText(rev.summary),
          sourceUrl: sanitizeSafeUrl(rev.sourceUrl),
        }]),
      ),
      lastLocalJumpAtByPlatform: { ...lastLocalJumpAtByPlatform },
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
    recordVerificationHeartbeat,
    clearAuxReport,
    getEffectiveIntelForPlatform,
    getRecentBaselineEvents,
    getUnreviewedAuxEvents,
    markAuxDispatched,
    dispose,
    snapshot,
  };
}
