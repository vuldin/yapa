import { describe, expect, it } from 'vitest';
import { parseSpecSections, specSectionViews } from './spec-sections.js';

const BEFORE = [
  '# Spec',
  '',
  '### SCOPE-1 — Scope {authority=human-only}',
  'The scope is explicit.',
  '',
  '### SCOPE-2 — Silence {authority=human-only}',
  'Silence is not permission.',
  '',
  '### YAPA-SCOPE-1 — Product scope {authority=human-only}',
  'YAPA provides tasks.',
  '',
  '```yaml',
  '### FAKE-1 — Not a clause {authority=human-only}',
  '```',
].join('\n');

const AFTER = [
  '# Spec',
  '',
  '### SCOPE-1 — Scope {authority=human-only}',
  'The scope is explicit.',
  '',
  '### YAPA-SCOPE-1 — Product scope {authority=human-only}',
  'YAPA provides tasks and specs.',
  '',
  '### YAPA-NEW-1 — New clause {authority=human-only}',
  'A new capability.',
].join('\n');

describe('spec sections for task-card review', () => {
  it('parses clause headings and bodies without treating fenced lines as headings', () => {
    const sections = parseSpecSections(BEFORE);
    expect([...sections.keys()]).toEqual(['SCOPE-1', 'SCOPE-2', 'YAPA-SCOPE-1']);
    expect(sections.get('YAPA-SCOPE-1')).toMatchObject({
      title: 'Product scope',
      authority: 'human-only',
      body: 'YAPA provides tasks.\n\n```yaml\n### FAKE-1 — Not a clause {authority=human-only}\n```',
    });
    expect(sections.has('FAKE-1')).toBe(false);
  });

  it('shows named clauses as current, and names missing ones when there is no proposal', () => {
    const views = specSectionViews({ requested: ['SCOPE-2', 'MISSING-1'], before: BEFORE });
    expect(views).toEqual([
      { id: 'SCOPE-2', title: 'Silence', authority: 'human-only', before: 'Silence is not permission.', status: 'current', targeted: true },
      { id: 'MISSING-1', title: 'MISSING-1', status: 'missing', targeted: true },
    ]);
  });

  it('can include every clause in document order and mark the requested ones', () => {
    const views = specSectionViews({ requested: ['YAPA-SCOPE-1'], before: BEFORE, includeAll: true });
    expect(views.map(view => [view.id, view.status, view.targeted])).toEqual([
      ['SCOPE-1', 'current', undefined],
      ['SCOPE-2', 'current', undefined],
      ['YAPA-SCOPE-1', 'current', true],
    ]);
  });

  it('shows changed, added, removed and unchanged clauses when a proposal exists', () => {
    const views = specSectionViews({ requested: ['SCOPE-1', 'YAPA-SCOPE-1'], before: BEFORE, after: AFTER });
    expect(views.map(view => [view.id, view.status])).toEqual([
      ['SCOPE-1', 'unchanged'],
      ['YAPA-SCOPE-1', 'changed'],
      ['SCOPE-2', 'removed'],
      ['YAPA-NEW-1', 'added'],
    ]);
    expect(views.find(view => view.id === 'YAPA-SCOPE-1')).toMatchObject({
      before: 'YAPA provides tasks.\n\n```yaml\n### FAKE-1 — Not a clause {authority=human-only}\n```',
      after: 'YAPA provides tasks and specs.',
    });
  });
});
