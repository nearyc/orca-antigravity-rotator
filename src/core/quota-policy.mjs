export const FIVE_HOUR_LOW = 10;
export const WEEKLY_LOW = 1;
export const LOW_QUOTA = FIVE_HOUR_LOW;
export const UPGRADE_INTERVAL_MINUTES = 60;
export const DEFAULT_SWITCH_STRATEGY = 'low-and-expiry';
export const PREEMPTION_MIN_STAY_MINUTES = 15;
export const PREEMPTION_SCORE_MARGIN = 0.20;
export const ACTIVE_MAX_AGE = 10 * 60_000;
export const RESERVE_MAX_AGE = 5 * 60 * 60_000;

export const GEMINI_GROUP = 'Gemini Models';

export function chooseAutomaticTarget(
  { current, alternative },
  activeSince,
  now,
  upgradeOrOptions = UPGRADE_INTERVAL_MINUTES,
) {
  if (!current?.valid || !alternative) return null;
  if (current.low) return alternative;
  const opts = typeof upgradeOrOptions === 'number'
    ? { strategy: 'periodic-upgrade', upgradeMinutes: upgradeOrOptions }
    : (upgradeOrOptions && typeof upgradeOrOptions === 'object' ? upgradeOrOptions : {});
  const {
    strategy = DEFAULT_SWITCH_STRATEGY,
    upgradeMinutes = UPGRADE_INTERVAL_MINUTES,
    preemptionMinStayMinutes = PREEMPTION_MIN_STAY_MINUTES,
    preemptionScoreMargin = PREEMPTION_SCORE_MARGIN,
  } = opts;
  if (strategy === 'low-and-expiry') {
    if (alternative.expiringSoon !== true) return null;
    if (activeSince === null || now - activeSince < preemptionMinStayMinutes * 60_000) return null;
    if (!current.expiringSoon) return alternative.score > current.score ? alternative : null;
    return alternative.score >= current.score + preemptionScoreMargin ? alternative : null;
  }
  if (strategy === 'periodic-upgrade') {
    const upgradeMs = upgradeMinutes * 60_000;
    return activeSince !== null && now - activeSince >= upgradeMs && alternative.score > current.score
      ? alternative : null;
  }
  return null;
}

export function normalizeWindow(rawWindow, now, fresh) {
  if (!rawWindow) return null;
  const { usedPercent, resetsAt } = rawWindow;
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
  const reset = Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : null;
  return { remaining: Math.round((100 - usedPercent) * 100) / 100, resetsAt: reset, valid: fresh && !(reset !== null && reset <= now) };
}

function readBucketWindow(buckets, minutes, now, fresh) {
  const matches = buckets.filter((item) => item.windowMinutes === minutes);
  if (matches.length !== 1) return null;
  return normalizeWindow(matches[0], now, fresh);
}

export function extractGeminiWindows(usage, now, fresh) {
  const buckets = Array.isArray(usage?.buckets) ? usage.buckets.filter((item) => item?.group === GEMINI_GROUP) : [];
  return {
    fiveHour: readBucketWindow(buckets, 300, now, fresh),
    weekly: readBucketWindow(buckets, 10080, now, fresh),
    monthly: null,
  };
}

export function extractCodexWindows(usage, now, fresh) {
  if (!usage) return { fiveHour: null, weekly: null, monthly: null };
  return {
    fiveHour: normalizeWindow(usage.session, now, fresh),
    weekly: normalizeWindow(usage.weekly, now, fresh),
    monthly: normalizeWindow(usage.monthly, now, fresh),
  };
}

export function explainQuotaScore(fiveHour, weekly, resetsAt, now) {
  const baseScore = (fiveHour / 100) * (0.45 + 0.55 * (weekly / 100)) * Math.min(1, weekly / 15);
  const hoursLeft = Number.isFinite(resetsAt) && resetsAt > now ? (resetsAt - now) / 3_600_000 : null;
  let expiryBonus = 0;
  let expiringSoon = false;
  if (hoursLeft !== null && hoursLeft > 0 && hoursLeft <= 24) {
    const u24 = Math.max(0, Math.min(1, 1 - hoursLeft / 24));
    expiryBonus = (0.50 + 0.50 * u24) * Math.min(1, fiveHour / 30);
    expiringSoon = true;
  } else if (hoursLeft !== null && hoursLeft > 24 && hoursLeft <= 72) {
    const u72 = Math.max(0, Math.min(1, 1 - (hoursLeft - 24) / 48));
    expiryBonus = 0.08 * u72 * Math.min(1, fiveHour / 30) * Math.min(1, weekly / 20);
  }
  return {
    baseScore,
    expiryBonus,
    score: baseScore + expiryBonus,
    expiringSoon,
    hoursLeft,
  };
}

export function scoreQuota(fiveHour, weekly, resetsAt, now) {
  return explainQuotaScore(fiveHour, weekly, resetsAt, now).score;
}

function nextWindowReset(account, fiveHourLow, weeklyLow, now) {
  const candidates = [];
  if (account.fiveHour && (!account.fiveHour.valid || account.fiveHour.remaining < fiveHourLow)) {
    if (Number.isFinite(account.fiveHour.resetsAt) && account.fiveHour.resetsAt > now) {
      candidates.push(account.fiveHour.resetsAt);
    }
  }
  if (account.weekly && (!account.weekly.valid || account.weekly.remaining < weeklyLow)) {
    if (Number.isFinite(account.weekly.resetsAt) && account.weekly.resetsAt > now) {
      candidates.push(account.weekly.resetsAt);
    }
  }
  return candidates.length ? Math.min(...candidates) : null;
}

export function rankAccounts(
  result,
  now,
  {
    fiveHourLow = FIVE_HOUR_LOW,
    weeklyLow = WEEKLY_LOW,
    excludedKeys,
    unhealthyProxyKeys,
    extractWindows = extractGeminiWindows,
    activeMaxAge = ACTIVE_MAX_AGE,
    reserveMaxAge = RESERVE_MAX_AGE,
  } = {},
) {
  const accounts = result.accounts.map((entry, index) => {
    const { id, email, usage, switchable = true, identityKey = null } = entry;
    const active = id === result.activeAccountId;
    const updatedAt = Number.isFinite(usage?.updatedAt) && usage.updatedAt > 0 ? usage.updatedAt : null;
    const maxAge = active ? activeMaxAge : reserveMaxAge;
    const fresh = updatedAt !== null && updatedAt <= now && now - updatedAt <= maxAge && usage?.status === 'ok';
    const { fiveHour, weekly, monthly = null } = extractWindows(usage, now, fresh);
    const monthlyOnly = !fiveHour && !weekly && Boolean(monthly);
    const valid = !monthlyOnly && Boolean(fiveHour?.valid && weekly?.valid);
    const low = valid && (fiveHour.remaining < fiveHourLow || weekly.remaining < weeklyLow);
    const lowReason = !valid ? null : fiveHour.remaining < fiveHourLow ? 'five_hour' : weekly.remaining < weeklyLow ? 'weekly' : null;
    const scoreBreakdown = valid ? explainQuotaScore(fiveHour.remaining, weekly.remaining, weekly.resetsAt, now) : null;
    const score = scoreBreakdown?.score ?? null;
    const expiringSoon = Boolean(scoreBreakdown?.expiringSoon);
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const excluded = Boolean(
      excludedKeys && (
        excludedKeys.has(id) ||
        (identityKey && excludedKeys.has(identityKey)) ||
        (normalized && excludedKeys.has(normalized))
      ),
    );
    const proxyUnhealthy = Boolean(
      unhealthyProxyKeys && (
        unhealthyProxyKeys.has(id) ||
        (identityKey && unhealthyProxyKeys.has(identityKey)) ||
        (normalized && unhealthyProxyKeys.has(normalized))
      ),
    );
    return {
      id, email, index, active, updatedAt, fiveHour, weekly, monthly, monthlyOnly,
      valid, low, lowReason, score, scoreBreakdown, expiringSoon, switchable, excluded, proxyUnhealthy,
    };
  });
  const usable = accounts.filter((account) => !account.excluded && !account.monthlyOnly && (account.active || account.switchable));
  const allLow = usable.length > 0 && usable.every((account) => account.valid && account.low);
  const rankedAll = usable.filter((account) => account.valid && !account.low).sort((a, b) =>
    // Prefer accounts whose bound proxy is healthy; only fall back to unhealthy-proxy accounts if none are healthy.
    (Number(a.proxyUnhealthy) - Number(b.proxyUnhealthy)) ||
    b.score - a.score || b.fiveHour.remaining - a.fiveHour.remaining ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ranked = rankedAll;
  let nextRecovery = null;
  for (const account of usable) {
    if (!account.low && account.valid) continue;
    const at = nextWindowReset(account, fiveHourLow, weeklyLow, now);
    if (at !== null && (!nextRecovery || at < nextRecovery.at)) {
      nextRecovery = { id: account.id, email: account.email, index: account.index, at };
    }
  }
  return {
    accounts,
    current: accounts.find((account) => account.active) ?? null,
    best: ranked[0] ?? null,
    alternative: ranked.find((account) => !account.active) ?? null,
    allLow,
    eligibleCount: ranked.length,
    usableCount: usable.length,
    nextRecovery,
  };
}
