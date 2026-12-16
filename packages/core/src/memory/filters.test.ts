import { describe, expect, it } from 'vitest';
import { normalizedSalience, rankScore } from './filters.js';
import { SALIENCE_FLOOR, SALIENCE_MAX } from '../config.js';

describe('normalizedSalience', () => {
  it('maps floor to 0', () => {
    expect(normalizedSalience(SALIENCE_FLOOR)).toBe(0);
  });

  it('maps max to 1', () => {
    expect(normalizedSalience(SALIENCE_MAX)).toBe(1);
  });

  it('clamps out-of-range values', () => {
    expect(normalizedSalience(-5)).toBe(0);
    expect(normalizedSalience(1000)).toBe(1);
  });

  it('defaults undefined to SALIENCE_START (1.0)', () => {
    const n = normalizedSalience(undefined);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(1);
  });
});

describe('rankScore', () => {
  it('lower distance ranks lower (better) than higher distance at equal salience', () => {
    expect(rankScore(0.2, 1.0)).toBeLessThan(rankScore(0.5, 1.0));
  });

  it('higher salience produces a lower score at equal distance', () => {
    const lowSalience = rankScore(0.5, 0.5);
    const highSalience = rankScore(0.5, 4.5);
    expect(highSalience).toBeLessThan(lowSalience);
  });

  it('salience can flip ordering vs pure distance', () => {
    // Close-distance but low salience should lose to farther but high salience
    // when salience weighting is strong enough. With default 0.3 weight:
    // a: distance 0.25, salience floor → rank ≈ 0.25
    // b: distance 0.30, salience max → rank ≈ 0.30 - 0.3 * 1 = 0.00
    const a = rankScore(0.25, SALIENCE_FLOOR);
    const b = rankScore(0.30, SALIENCE_MAX);
    expect(b).toBeLessThan(a);
  });
});

describe('filters integration — typical ranking scenario', () => {
  it('produces a reasonable ordering over a mixed synthetic set', () => {
    const items = [
      { id: 'a', distance: 0.20, metadata: { salience: 0.5 } }, // close, low
      { id: 'b', distance: 0.25, metadata: { salience: 4.5 } }, // nearly-close, high
      { id: 'c', distance: 0.50, metadata: { salience: 4.9 } }, // far, very high
      { id: 'd', distance: 0.22, metadata: { salience: 2.5 } }, // close, medium
    ];

    const ranked = items
      .sort((x, y) =>
        rankScore(x.distance, x.metadata.salience) - rankScore(y.distance, y.metadata.salience),
      );

    // 'b' (high salience) should beat 'a' (low salience, slightly closer)
    const posA = ranked.findIndex(r => r.id === 'a');
    const posB = ranked.findIndex(r => r.id === 'b');
    expect(posB).toBeLessThan(posA);
  });
});
