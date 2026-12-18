import { getConfig, SALIENCE_BOOST_ON_ACCESS, SALIENCE_MAX, SALIENCE_FLOOR } from './config.js';

export interface LifecycleMetadata {
  salience: number;
  accessed_at: number;
  created_at: number;
  sector: 'semantic' | 'episodic';

  /** Unix seconds this memory's salience was last decayed (wall-clock decay anchor). */
  decayed_at?: number;
  /** UTC day number (unix seconds / 86400) of the last boost, and boosts that day. */
  boost_day?: number;
  boosts_today?: number;

}

/**
 * Record a use of the document: refresh `accessed_at` and boost salience by
 * SALIENCE_BOOST_ON_ACCESS — at most SALIENCE_MAX_BOOSTS_PER_DAY times per UTC
 * day, so a burst of prompts in one session can't pin a memory at the max.
 */
export function touchDocument(metadata: LifecycleMetadata, now: number = Math.floor(Date.now() / 1000)): LifecycleMetadata {
  const day = Math.floor(now / 86400);
  const boostsToday = metadata.boost_day === day ? (metadata.boosts_today ?? 0) : 0;
  if (boostsToday >= getConfig().SALIENCE_MAX_BOOSTS_PER_DAY) {
    return { ...metadata, accessed_at: now };
  }
  return {
    ...metadata,
    accessed_at: now,
    salience: Math.min(metadata.salience + SALIENCE_BOOST_ON_ACCESS, SALIENCE_MAX),
    boost_day: day,
    boosts_today: boostsToday + 1,
  };
}

/** Salience multiplier for `days` of elapsed time. Semantic memories decay at half the rate. */
export function decayFactor(sector: 'semantic' | 'episodic', days: number): number {
  const perDay = sector === 'semantic'
    ? Math.pow(getConfig().SALIENCE_DECAY_RATE, 0.5) // Slower decay for facts
    : getConfig().SALIENCE_DECAY_RATE;
  return Math.pow(perDay, Math.max(0, days));
}

/**
 * Decay salience for `days` of elapsed wall-clock time (fractional days are
 * fine). Time-based rather than per-sweep, so the curve doesn't depend on how
 * often a server happens to start.
 */
export function applyDecay(metadata: LifecycleMetadata, days: number = 1): LifecycleMetadata {
  return {
    ...metadata,
    salience: Math.max(metadata.salience * decayFactor(metadata.sector, days), SALIENCE_FLOOR),
  };
}

/** Detect semantic signals in content. */
export function detectSector(content: string): 'semantic' | 'episodic' {
  const semanticSignals = /\b(my|i am|i'm|i prefer|remember|always|never|they use|they have|their|runs on|version)\b/i;
  return semanticSignals.test(content) ? 'semantic' : 'episodic';
}

/**
 * How fast a memory decays, by kind and status (vuldin-881): 0 holds it
 * (it still governs work or waits on someone: an accepted, needed or
 * proposed decision, an open or accepted limitation, an open question), 3
 * fades it three times as fast (work that is over: a finding resolved with
 * no action, a superseded or rejected decision, a closed limitation, a
 * dropped idea), 1 is the normal pace.
 */
export function decayPace(metadata: Record<string, any> | undefined | null): 0 | 1 | 3 {
  const kind = metadata?.kind;
  const status = metadata?.status;
  switch (kind) {
    case 'decision':
      if (status === 'accepted' || status === 'needed' || status === 'proposed' || status === undefined) return 0;
      if (status === 'superseded' || status === 'rejected') return 3;
      return 1;
    case 'limitation':
      if (status === 'open' || status === 'accepted' || status === undefined) return 0;
      if (status === 'closed') return 3;
      return 1;
    case 'question':
      return status === 'open' || status === undefined ? 0 : 1;
    case 'finding':
      return status === 'resolved' && metadata?.disposition === 'no-action' ? 3 : 1;
    case 'idea':
      return status === 'dropped' ? 3 : 1;
    default:
      return 1;
  }
}

/**
 * Whether moving a typed memory to `status` ends what it was about, so its
 * salience is halved at that moment (vuldin-881): a finding resolved, a
 * decision superseded or rejected, a limitation closed, an idea dropped.
 */
export function statusEndsIt(kind: unknown, status: unknown): boolean {
  return (kind === 'finding' && status === 'resolved')
    || (kind === 'decision' && (status === 'superseded' || status === 'rejected'))
    || (kind === 'limitation' && status === 'closed')
    || (kind === 'idea' && status === 'dropped');
}
