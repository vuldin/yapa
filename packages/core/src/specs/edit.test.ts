import { describe, expect, it } from 'vitest';
import { applySpecClauseEdits, generatedClauseEditsChange, readSpecClauseEdits } from './edit.js';

const SPEC = [
  '# Demo spec',
  '',
  '### DEMO-A — First clause {authority=human-only}',
  'Original A.',
  '',
  '### DEMO-B — Second clause {authority=human-only}',
  'Original B.',
  '',
].join('\n');

describe('generated clause edits', () => {
  it('replaces a clause body while keeping its heading and the rest of the spec', () => {
    const applied = applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-A', action: 'replace', content: 'New A.\nSecond line.' },
    ]);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.content).toContain('### DEMO-A — First clause {authority=human-only}\nNew A.\nSecond line.');
    expect(applied.content).toContain('### DEMO-B — Second clause {authority=human-only}\nOriginal B.');
    expect(applied.content).not.toContain('Original A.');
  });

  it('adds a full clause definition and removes a clause by id', () => {
    const applied = applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-C', action: 'add', content: '### DEMO-C — Third clause {authority=human-only}\nNew C.' },
      { clauseId: 'DEMO-B', action: 'remove' },
    ]);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.content).toContain('### DEMO-C — Third clause {authority=human-only}\nNew C.');
    expect(applied.content).not.toContain('DEMO-B');
    expect(applied.content).toContain('Original A.');
  });

  it('refuses missing, duplicate, malformed and non-applicable edits', () => {
    expect(applySpecClauseEdits(SPEC, []).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-A', action: 'replace', content: 'One.' },
      { clauseId: 'DEMO-A', action: 'replace', content: 'Two.' },
    ]).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-A', action: 'replace', content: '### DEMO-A — Nested {authority=human-only}\nNo.' },
    ]).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-MISSING', action: 'remove' },
    ]).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-B', action: 'add', content: '### DEMO-B — Second clause {authority=human-only}\nAlready there.' },
    ]).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-C', action: 'add', content: '### DEMO-D — Wrong id {authority=human-only}\nNo.' },
    ]).ok).toBe(false);
    expect(applySpecClauseEdits(SPEC, [
      { clauseId: 'DEMO-B', action: 'remove', content: 'unexpected' },
    ]).ok).toBe(false);
  });

  it('keeps text after a following non-clause heading when editing or removing the preceding clause', () => {
    const withSection = `${SPEC}\n## Notes\nKeep this section.\n`;
    const replaced = applySpecClauseEdits(withSection, [
      { clauseId: 'DEMO-B', action: 'replace', content: 'New B.' },
    ]);
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.content).toContain('### DEMO-B — Second clause {authority=human-only}\nNew B.');
      expect(replaced.content).toContain('## Notes\nKeep this section.');
    }
    const removed = applySpecClauseEdits(withSection, [
      { clauseId: 'DEMO-B', action: 'remove' },
    ]);
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.content).not.toContain('DEMO-B');
      expect(removed.content).toContain('## Notes\nKeep this section.');
    }
  });

  it('refuses to edit an active spec that does not parse cleanly', () => {
    const malformed = `${SPEC}\n## SCOPE-BAD — Missing authority\nNot a valid clause.\n`;
    expect(applySpecClauseEdits(malformed, [
      { clauseId: 'DEMO-A', action: 'replace', content: 'New A.' },
    ]).ok).toBe(false);
  });

  it('reads connector-style clause edit objects', () => {
    const read = readSpecClauseEdits([
      { clause_id: 'DEMO-A', action: 'replace', content: 'New A.' },
      { clause_id: 'DEMO-B', action: 'remove' },
    ]);
    expect(read).toEqual({
      ok: true,
      edits: [
        { clauseId: 'DEMO-A', action: 'replace', content: 'New A.' },
        { clauseId: 'DEMO-B', action: 'remove' },
      ],
    });
    expect(readSpecClauseEdits([{ clauseId: 'DEMO-A', action: 'replace' }]).ok).toBe(false);
  });

  it('requires every replaced clause to change, not just the overall document', () => {
    const edits = [
      { clauseId: 'DEMO-A', action: 'replace' as const, content: 'Original A.' },
      { clauseId: 'DEMO-B', action: 'replace' as const, content: 'New B.' },
    ];
    const applied = applySpecClauseEdits(SPEC, edits);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.content).not.toBe(SPEC);
    expect(generatedClauseEditsChange(SPEC, applied.content, edits)).toBe(false);
    expect(generatedClauseEditsChange(SPEC, applied.content, [edits[1]])).toBe(true);
  });

  it('treats CRLF and trailing-newline normalization as unchanged clause bodies', () => {
    const windows = SPEC.replace(/\n/g, '\r\n').replace(/\r\n$/, '');
    const edits = [{ clauseId: 'DEMO-A', action: 'replace' as const, content: 'Original A.' }];
    const applied = applySpecClauseEdits(windows, edits);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.content).not.toBe(windows);
    expect(generatedClauseEditsChange(windows, applied.content, edits)).toBe(false);
  });
});
