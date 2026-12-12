import { readFileSync } from 'node:fs';
import { FIVE_HOUR_LOW, UPGRADE_INTERVAL_MINUTES, WEEKLY_LOW } from './quota-policy.mjs';

function loadConfig() {
  try { return JSON.parse(readFileSync(new URL('../../config.json', import.meta.url), 'utf8')); }
  catch { return {}; }
}

const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
const clampInt = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;

export const config = loadConfig();
export const POLL_SECONDS = Math.max(60, Math.min(3600, positive(config.native_refresh_seconds, 60)));
export const FIVE_HOUR_THRESHOLD = clampInt(config.five_hour_low_quota, 1, 99, FIVE_HOUR_LOW);
export const WEEKLY_THRESHOLD = clampInt(config.weekly_low_quota, 1, 99, WEEKLY_LOW);
export const UPGRADE_MINUTES = clampInt(config.upgrade_interval_minutes, 1, 1440, UPGRADE_INTERVAL_MINUTES);
export const COOLDOWN = positive(config.cooldown_seconds, 30) * 1000;
export const CIRCUIT_WINDOW = positive(config.circuit_breaker_window_seconds, 180) * 1000;
export const CIRCUIT_MAX = Math.ceil(positive(config.circuit_breaker_max_switches, 5));
export const HISTORY_LIMIT = 50;
