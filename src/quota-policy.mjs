export const FIVE_HOUR_LOW = 10;
export const WEEKLY_LOW = 1;
export const LOW_QUOTA = FIVE_HOUR_LOW;
export const UPGRADE_INTERVAL_MINUTES = 60;

export function chooseAutomaticTarget({ current, alternative }, activeSince, now, upgradeMinutes = UPGRADE_INTERVAL_MINUTES) {
  if (!current?.valid || !alternative) return null;
  if (current.low) return alternative;
  const upgradeMs = upgradeMinutes * 60_000;
  return activeSince !== null && now - activeSince >= upgradeMs && alternative.score > current.score
    ? alternative : null;
}
export const ACTIVE_MAX_AGE = 10 * 60_000;
export const RESERVE_MAX_AGE = 5 * 60 * 60_000;
const THREE_DAYS = 3 * 24 * 60 * 60_000;

export const GEMINI_GROUP = 'Gemini Models';

function readWindow(buckets, minutes, now, fresh) {
  const matches = buckets.filter((item) => item.windowMinutes === minutes);
  if (matches.length !== 1) return null;
  const { usedPercent, resetsAt } = matches[0];
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
  const reset = Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : null;
  return { remaining: 100 - usedPercent, resetsAt: reset, valid: fresh && !(reset !== null && reset <= now) };
}

export function scoreQuota(fiveHour, weekly, resetsAt, now) {
  const w = weekly / 100;
  const u = resetsAt > now ? Math.max(0, 1 - (resetsAt - now) / THREE_DAYS) : 0;
  const factor = 1 - 0.6 * (1 - w) * (1 - 0.7 * u) + 0.15 * w * u;
  return (fiveHour / 100) * Math.max(0.35, Math.min(1.15, factor)) * Math.min(1, weekly / 20);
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

export function rankAccounts(result, now, { fiveHourLow = FIVE_HOUR_LOW, weeklyLow = WEEKLY_LOW, excludedKeys } = {}) {
  const accounts = result.accounts.map(({ id, email, usage, switchable = true }, index) => {
    const active = id === result.activeAccountId;
    const updatedAt = Number.isFinite(usage?.updatedAt) && usage.updatedAt > 0 ? usage.updatedAt : null;
    const maxAge = active ? ACTIVE_MAX_AGE : RESERVE_MAX_AGE;
    const fresh = updatedAt !== null && updatedAt <= now && now - updatedAt <= maxAge && usage?.status === 'ok';
    const buckets = Array.isArray(usage?.buckets) ? usage.buckets.filter((item) => item?.group === GEMINI_GROUP) : [];
    const fiveHour = readWindow(buckets, 300, now, fresh);
    const weekly = readWindow(buckets, 10080, now, fresh);
    const valid = !!(fiveHour?.valid && weekly?.valid);
    const low = valid && (fiveHour.remaining < fiveHourLow || weekly.remaining < weeklyLow);
    const lowReason = !valid ? null : fiveHour.remaining < fiveHourLow ? 'five_hour' : weekly.remaining < weeklyLow ? 'weekly' : null;
    const score = valid ? scoreQuota(fiveHour.remaining, weekly.remaining, weekly.resetsAt, now) : null;
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const excluded = Boolean(excludedKeys && (excludedKeys.has(id) || (normalized && excludedKeys.has(normalized))));
    return { id, email, index, active, updatedAt, fiveHour, weekly, valid, low, lowReason, score, switchable, excluded };
  });
  const usable = accounts.filter((account) => !account.excluded && (account.active || account.switchable));
  const allLow = usable.length > 0 && usable.every((account) => account.valid && account.low);
  const ranked = usable.filter((account) => account.valid && !account.low).sort((a, b) =>
    b.score - a.score || b.fiveHour.remaining - a.fiveHour.remaining ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
