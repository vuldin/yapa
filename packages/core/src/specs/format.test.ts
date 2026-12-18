import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BASELINE_CHANGE_RECORDS, DEFAULT_PROJECT_SPEC, DEFAULT_PROJECT_SPEC_ID, DEFAULT_PROJECT_SPEC_VERSION } from './baseline.js';
import { DEFAULT_PROJECT_SPEC_CONTENT } from './default-project-spec.generated.js';
import { hashProjectSpecContent, parseSpecClauses, ProjectSpecFormatError } from './format.js';

describe('project spec format', () => {
  it('keeps the embedded baseline in lockstep with the Markdown source file', () => {
    const source = readFileSync(fileURLToPath(new URL('../../specs/default-project-spec.md', import.meta.url)), 'utf8');
    expect(DEFAULT_PROJECT_SPEC_CONTENT).toBe(source);
    expect(DEFAULT_PROJECT_SPEC.content).toBe(source);
    expect(DEFAULT_PROJECT_SPEC.hash).toBe(hashProjectSpecContent(source));
    expect(DEFAULT_PROJECT_SPEC.id).toBe(DEFAULT_PROJECT_SPEC_ID);
    expect(DEFAULT_PROJECT_SPEC.version).toBe(DEFAULT_PROJECT_SPEC_VERSION);
  });

  it('pins the baseline content hash to its version and records its rollout choice', () => {
    const record = BASELINE_CHANGE_RECORDS[DEFAULT_PROJECT_SPEC_VERSION];
    expect(record).toBeDefined();
    expect(record?.hash).toBe(DEFAULT_PROJECT_SPEC.hash);
    expect(['not-offered', 'offered']).toContain(record?.rollout);
  });

  it('parses every clause in the generic baseline with a unique stable id and authority', () => {
    const clauses = parseSpecClauses(DEFAULT_PROJECT_SPEC_CONTENT);
    expect(clauses.length).toBeGreaterThan(10);
    expect(new Set(clauses.map(c => c.id)).size).toBe(clauses.length);
    expect(clauses.find(c => c.id === 'SCOPE-2')).toEqual({
      id: 'SCOPE-2',
      title: 'Spec silence is not permission',
      authority: 'human-only',
    });
    expect(clauses.find(c => c.id === 'IMPLEMENTATION-1')?.authority).toBe('human-only');
    expect(clauses.find(c => c.id === 'ADMISSION-1')).toBeTruthy();
    expect(clauses.find(c => c.id === 'WORKTREE-1')).toEqual({
      id: 'WORKTREE-1',
      title: 'Concurrent sessions use isolated worktrees',
      authority: 'human-only',
    });
    expect(clauses.find(c => c.id === 'LIFECYCLE-1')).toEqual({
      id: 'LIFECYCLE-1',
      title: 'Changes follow an explicit integration lifecycle',
      authority: 'human-only',
    });
  });

  it('ignores ordinary headings and fenced examples, but rejects malformed clause headings', () => {
    const content = [
      '## A normal section',
      '```md',
      '### CODE-1 — Not a live clause {authority=human-only}',
      '```',
      '### KEEP-1 — Real clause {authority=editorial}',
      'body',
    ].join('\n');
    expect(parseSpecClauses(content)).toEqual([{ id: 'KEEP-1', title: 'Real clause', authority: 'editorial' }]);

    expect(() => parseSpecClauses('### BAD-1 — Missing authority')).toThrow(ProjectSpecFormatError);
    expect(() => parseSpecClauses('### BAD-1 — Bad authority {authority=root}')).toThrow(/unknown authority/);
    expect(() => parseSpecClauses([
      '### DUP-1 — First {authority=human-only}',
      '### DUP-1 — Second {authority=human-only}',
    ].join('\n'))).toThrow(/duplicate clause id/);
  });

  it('hashes the exact content bytes', () => {
    expect(hashProjectSpecContent('a')).toBe(hashProjectSpecContent('a'));
    expect(hashProjectSpecContent('a')).not.toBe(hashProjectSpecContent('a '));
    expect(hashProjectSpecContent('a')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('accepts a project clause marked with {overrides=<baseline id>} and exposes the marker', () => {
    const clauses = parseSpecClauses('### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nLocal rule.\n');
    expect(clauses).toEqual([{
      id: 'DEMO-SCOPE-1', title: 'Local scope', authority: 'human-only', overrides: 'SCOPE-2',
    }]);
  });
});
