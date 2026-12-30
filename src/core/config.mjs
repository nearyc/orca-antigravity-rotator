import { readFileSync } from 'node:fs';
import { FIVE_HOUR_LOW, UPGRADE_INTERVAL_MINUTES, WEEKLY_LOW } from './quota-policy.mjs';

function loadConfig() {
  try { return JSON.parse(readFileSync(new URL('../../config.json', import.meta.url), 'utf8')); }
  catch { return {}; }
}

const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
export const clampThreshold = (value, fallback) => {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isFinite(num) ? Math.max(1, Math.min(99, Math.round(num))) : fallback;
};

export const UPGRADE_MINUTES_MIN = 5;
export const UPGRADE_MINUTES_MAX = 1440;
export const clampUpgradeMinutes = (value, fallback) => {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isFinite(num)
    ? Math.max(UPGRADE_MINUTES_MIN, Math.min(UPGRADE_MINUTES_MAX, Math.round(num)))
    : fallback;
};

export const config = loadConfig();
export const POLL_SECONDS = Math.max(60, Math.min(3600, positive(config.native_refresh_seconds, 60)));
export const FIVE_HOUR_THRESHOLD = clampThreshold(config.five_hour_low_quota, FIVE_HOUR_LOW);
export const WEEKLY_THRESHOLD = clampThreshold(config.weekly_low_quota, WEEKLY_LOW);
export const UPGRADE_MINUTES = Number.isFinite(config.upgrade_interval_minutes)
  ? Math.max(1, Math.min(1440, Math.round(config.upgrade_interval_minutes)))
  : UPGRADE_INTERVAL_MINUTES;
export const COOLDOWN = positive(config.cooldown_seconds, 30) * 1000;
export const CIRCUIT_WINDOW = positive(config.circuit_breaker_window_seconds, 180) * 1000;
export const CIRCUIT_MAX = Math.ceil(positive(config.circuit_breaker_max_switches, 5));
export const HISTORY_LIMIT = 50;
