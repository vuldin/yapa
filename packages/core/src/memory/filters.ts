import { getConfig, SALIENCE_FLOOR, SALIENCE_MAX, SALIENCE_START } from '../config.js';

/** Map salience onto [0, 1] across the configured floor/max range. */
export function normalizedSalience(salience: number | undefined): number {
  const s = salience ?? SALIENCE_START;
  const span = SALIENCE_MAX - SALIENCE_FLOOR;
  if (span <= 0) return 0;
  const n = (s - SALIENCE_FLOOR) / span;
  return Math.max(0, Math.min(1, n));
}

/**
 * Combined ranking score. Lower is better — mirrors the distance-ascending
 * order of store results. High salience subtracts,
 * effectively pulling high-salience documents up the ranking.
 */
export function rankScore(distance: number, salience: number | undefined): number {
  return distance - getConfig().SALIENCE_RANKING_WEIGHT * normalizedSalience(salience);
}

// One rule for what a session summary is (summaries.ts).
export { isSessionSummary } from './summaries.js';
