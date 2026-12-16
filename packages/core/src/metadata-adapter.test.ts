import { describe, expect, it } from 'vitest';
import { fromChroma, toChroma } from './metadata-adapter.js';

describe('metadata-adapter round trip', () => {
  it('preserves existing lifecycle fields', () => {
    const input = {
      salience: 2.5,
      accessed_at: 1700000000,
      created_at: 1699000000,
      sector: 'semantic',
      tags: ['a', 'b'],
    };
    const roundTripped = fromChroma(toChroma(input));
    expect(roundTripped.salience).toBe(2.5);
    expect(roundTripped.accessed_at).toBe(1700000000);
    expect(roundTripped.created_at).toBe(1699000000);
    expect(roundTripped.sector).toBe('semantic');
    expect(roundTripped.tags).toEqual(['a', 'b']);
  });

  it('decodes objects and lists, and keeps free text that looks like JSON as text', () => {
    const input = {
      kind: 'decision', recommendation: '["retry", "give up"]', exit_criteria: '{"p99_ms": 5}', title: '[2026] plan', notes: '{draft}',
      context: '{"from": "the review"}', question: '[a] or [b]?', disposition_reason: '[dup]', recurrence_notes: '["venue"]',
      project: '[2026]', customer: '{internal}',
      options: ['retry, then give up', 'give up'], tags: ['a', 'b'], redirects: { 'project-old': 'project-new' },
      provenance: { tool: 'importer', version: 2 }, scores: [0.5, 0.25],
    };
    const out = fromChroma(toChroma(input));
    expect(out).toEqual(input);
  });

    it('drops null/undefined fields (consistent with existing adapter behavior)', () => {
    const input = {
      salience: 1.0,
      title: null,
      notes: undefined,
      recommendation: null,
    };
    const chroma = toChroma(input);
    expect('title' in chroma).toBe(false);
    expect('notes' in chroma).toBe(false);
    expect('recommendation' in chroma).toBe(false);
    expect(chroma.salience).toBe(1.0);
  });
});
