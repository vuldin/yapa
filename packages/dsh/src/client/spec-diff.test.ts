import { describe, expect, it } from 'vitest';
import { changedHunks, diffLines, diffStats, diffWords, foldDiff, readProposalMeta, wordSpansFor } from './spec-diff.js';

describe('spec proposal diff', () => {
  const before = ['# Spec', '', '### A-1 — One', 'Alpha text.', '', '### A-2 — Two', 'Beta text.', '', '### A-3 — Three', 'Gamma.'].join('\n');

  it('marks an added clause as additions with new line numbers', () => {
    const after = `${before}\n\n### A-4 — Four\nDelta.`;
    const lines = diffLines(before, after);
    expect(diffStats(lines)).toEqual({ added: 3, removed: 0 });
    expect(lines.filter(l => l.kind === 'add').map(l => l.text)).toEqual(['', '### A-4 — Four', 'Delta.']);
    expect(lines.at(-1)).toMatchObject({ kind: 'add', newNo: 13 });
  });

  it('shows a changed line as a removal then an addition, with word-level changes', () => {
    const after = before.replace('Beta text.', 'Beta text, revised.');
    const lines = diffLines(before, after);
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1 });
    const del = lines.findIndex(l => l.kind === 'del');
    expect(lines[del + 1].kind).toBe('add');
    const spans = wordSpansFor(lines);
    expect(spans.get(del)!.filter(s => s.changed).map(s => s.text).join('')).toBe('text.');
    expect(spans.get(del + 1)!.filter(s => s.changed).map(s => s.text).join('')).toBe('text, revised.');
  });

  it('folds long unchanged runs and keeps context around changes', () => {
    const after = before.replace('Gamma.', 'Gamma!');
    const rows = foldDiff(diffLines(before, after), 2);
    expect(rows[0]).toEqual({ type: 'fold', count: 7 });
    expect(rows.filter(r => r.type === 'line')).toHaveLength(4);
  });

  it('keeps only changed hunks and their immediate context', () => {
    const lines = diffLines('a\nb\nc\nd\ne\nf\ng', 'a\nb\nc\nD\ne\nf\ng');
    expect(changedHunks(lines, 1).map(line => `${line.kind}:${line.text}`)).toEqual([
      'same:c', 'del:d', 'add:D', 'same:e',
    ]);
  });

  it('diffs words without losing whitespace', () => {
    const w = diffWords('a b c', 'a x c');
    expect(w.before.map(s => s.text).join('')).toBe('a b c');
    expect(w.after.map(s => s.text).join('')).toBe('a x c');
  });

  it('reads only well-formed proposal metadata', () => {
    expect(readProposalMeta(undefined)).toBeUndefined();
    expect(readProposalMeta({ before: 'x' })).toBeUndefined();
    expect(readProposalMeta({ before: 'x', after: 'y', collection: 'project-a' })).toMatchObject({ collection: 'project-a', parent: '' });
  });
});

describe('spec card decision message', () => {
  const p = { id: 'spec-proposal-1', requestId: 'vuldin-819', collection: 'project-yapa', parentRevisionId: 'r1', changeLine: '', before: '', after: '' };
  it('names the published revision on approve and says nothing was published on reject', async () => {
    const { specDecisionMessage } = await import('./spec-diff.js');
    expect(specDecisionMessage(p, 'approve', { revision: 'r2', sequence: 4, rechecked: 3, requestCompleted: true }))
      .toBe('[YAPA spec card] I approved spec proposal spec-proposal-1: published revision r2 (sequence 4) of project-yapa\'s own spec; request vuldin-819 completed; 3 open tasks revalidated — proceed.');
    expect(specDecisionMessage(p, 'reject', {})).toContain('Nothing was published');
  });

  it('names the closed batch and tells the agent to proceed only after completion', async () => {
    const { specDecisionMessage } = await import('./spec-diff.js');
    expect(specDecisionMessage({ ...p, batch: true }, 'approve', {
      revision: 'r2', sequence: 4, rechecked: 3, requestCompleted: true,
    })).toBe('[YAPA spec card] I approved spec proposal spec-proposal-1: published revision r2 (sequence 4) of project-yapa\'s own spec; batch vuldin-819 closed; 3 open tasks revalidated — proceed.');
  });

  it('carries a baseline approval without claiming a project spec revision was published', async () => {
    const { specDecisionMessage } = await import('./spec-diff.js');
    const baseline = { ...p, target: 'baseline' };
    const message = specDecisionMessage(baseline, 'approve', {
      baseline: true, approvalId: 'baseline-spec-approval-1', rechecked: 2, requestCompleted: true,
    });
    expect(message).toContain('approved baseline spec proposal spec-proposal-1');
    expect(message).toContain('approval baseline-spec-approval-1 recorded');
    expect(message).toContain('2 waiting tasks re-checked');
    expect(message).toContain('— proceed.');
    expect(message).not.toContain('published revision');
    expect(specDecisionMessage(baseline, 'reject', {})).toContain('Nothing was approved or published');
  });

  it('notifies the agent distinctly when a lost approval response resolves to failure', async () => {
    const { specApprovalFailureMessage } = await import('./spec-diff.js');
    const message = specApprovalFailureMessage(p, 'The approval request lost its response; the revision was not published.');
    expect(message).toContain('Approval of spec proposal spec-proposal-1 for request vuldin-819 did not complete; the request remains gated.');
    expect(message).toContain('The approval request lost its response; the revision was not published.');
    expect(message).not.toContain('proceed');
    expect(specApprovalFailureMessage({ ...p, target: 'baseline' }, 'Post-publication checks failed.'))
      .toContain('Approval of baseline spec proposal spec-proposal-1');
  });

  it('says post-publication revalidation is still running when the approval response came first', async () => {
    const { specDecisionMessage } = await import('./spec-diff.js');
    expect(specDecisionMessage(p, 'approve', {
      revision: 'r2', sequence: 4, requestCompleted: false, revalidation: 'running',
    })).toBe('[YAPA spec card] I approved spec proposal spec-proposal-1: published revision r2 (sequence 4) of project-yapa\'s own spec; post-publication revalidation is still running.');
    expect(specDecisionMessage({ ...p, target: 'baseline' }, 'approve', {
      baseline: true, approvalId: 'baseline-spec-approval-2', requestCompleted: false,
    })).toBe('[YAPA spec card] I approved baseline spec proposal spec-proposal-1: approval baseline-spec-approval-2 recorded for project-yapa\'s baseline spec change; post-publication revalidation is still running.');
  });
});
