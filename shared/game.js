// Shared game rules used by both the server (authoritative) and the browser UI.
// Pure, dependency-free ES module so it can be served directly to the client.

export const SESSION_DURATION_MS = 4 * 60 * 60 * 1000; // 4 hours
export const BASE_RATE_PER_HOUR = 600; // coins/hour at level 1
export const RATE_GROWTH = 1.6; // each level multiplies the rate by 1.6x
export const BASE_UPGRADE_COST = 500; // cost to go from level 1 to level 2
export const UPGRADE_COST_GROWTH = 1.8;
export const MAX_LEVEL = 20;

export function roundCoins(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function clampLevel(level) {
  const n = Math.trunc(Number(level));
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_LEVEL, Math.max(1, n));
}

/** Mining rate in coins per hour for a given rig level. */
export function ratePerHour(level) {
  const lvl = clampLevel(level);
  return roundCoins(BASE_RATE_PER_HOUR * Math.pow(RATE_GROWTH, lvl - 1));
}

/** Cost in coins to upgrade from `level` to `level + 1`, or null at max level. */
export function upgradeCost(level) {
  const lvl = clampLevel(level);
  if (lvl >= MAX_LEVEL) return null;
  return Math.round(BASE_UPGRADE_COST * Math.pow(UPGRADE_COST_GROWTH, lvl - 1));
}

/** Coins accrued for a session, capped at the session duration. */
export function accruedForSession(rate, elapsedMs, durationMs = SESSION_DURATION_MS) {
  const safeRate = Number(rate);
  if (!Number.isFinite(safeRate) || safeRate <= 0) return 0;
  const elapsed = Number(elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  const capped = Math.min(elapsed, durationMs);
  return roundCoins(safeRate * (capped / 3600000));
}

/** Human friendly coin amount, e.g. 1,234.50 */
export function formatCoins(value) {
  return roundCoins(Number(value) || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
