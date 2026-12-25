import { describe, expect, it } from 'vitest';
import type { YapaTaskView } from '../status-types.js';
import { en } from './locales.js';
import {
  approvedTaskDetailLines,
  taskDetailLines,
  taskReviewPrompt,
  taskStartPrompt,
} from './task-details.js';

const t = (key: string, params?: Record<string, string | number>): string => {
  let value = (en as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
};

const now = 2_000_000_000_000;
const task: YapaTaskView = {
  id: 'user-1',
  title: 'Fix the panel',
  status: 'pending',
  priority: 'high',
  dueDate: now + 86_400_000,
  claim: { kind: 'none', shared: true },
  value: 'Make the panel clearer',
  acceptance: 'A proposed task can be decided from the card',
  sizeHint: '<= 1 day',
  nonGoals: 'No backend changes',
  taskType: 'experiment',
  hypothesis: 'Inline details reduce review round-trips',
  discardCriteria: 'If the card cannot show the fields',
  notes: 'line one\nline two',
  tags: ['ui', 'beta'],
  dependsOn: ['user-0'],
  blocks: ['user-2'],
  waitsOn: ['user-9'],
  createdBySession: 'session-1',
  createdByActor: 'capture',
  blockedReason: 'waiting on the API',
  recurrence: { pattern: 'weekly', interval: 2, timezone: 'America/Chicago' },
  reviewedAt: now - 86_400_000,
  verifiedCommit: 'abc123',
  claimScope: ['repo:web'],
  durationMinutes: 30,
  createdAt: now - 172_800_000,
  updatedAt: now - 86_400_000,
  linkedMemories: [{
    id: 'mem-1',
    kind: 'decision',
    status: 'accepted',
    content: 'The backlog needed reconciliation because duplicate and stale tasks made prioritization unreliable.',
  }],
};

describe('task start details', () => {
  it('lists all current task details in the approval prompt', () => {
    const lines = taskDetailLines(task, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey).toMatchObject({
      id: 'user-1',
      collection: 'project-yapa',
      status: 'pending',
      priority: 'high',
      claim: 'unclaimed',
      value: 'Make the panel clearer',
      acceptance: 'A proposed task can be decided from the card',
      sizeHint: '<= 1 day',
      nonGoals: 'No backend changes',
      taskType: 'experiment',
      hypothesis: 'Inline details reduce review round-trips',
      discardCriteria: 'If the card cannot show the fields',
      tags: 'ui, beta',
      notes: 'line one\nline two',
      dependsOn: 'user-0',
      blocks: 'user-2',
      waitsOn: 'user-9',
      createdBySession: 'session-1',
      createdByActor: 'capture',
      blockedReason: 'waiting on the API',
      recurrence: 'weekly, every 2, America/Chicago',
      verifiedCommit: 'abc123',
      claimScope: 'repo:web',
      durationMinutes: '30 min',
      'memory:mem-1': 'The backlog needed reconciliation because duplicate and stale tasks made prioritization unreliable.',
    });
    expect(byKey.due).toBeTruthy();
    expect(byKey.reviewedAt).toBeTruthy();
    expect(byKey.createdAt).toBeTruthy();
    expect(byKey.updatedAt).toBeTruthy();
    expect(lines.map(line => line.key)).toEqual(expect.arrayContaining([
      'id', 'collection', 'status', 'priority', 'due', 'claim', 'tags', 'notes',
      'value', 'acceptance', 'sizeHint', 'nonGoals', 'taskType', 'hypothesis', 'discardCriteria',
      'createdBySession', 'createdByActor', 'dependsOn', 'blocks', 'waitsOn', 'blockedReason',
      'recurrence', 'reviewedAt', 'verifiedCommit', 'claimScope', 'durationMinutes', 'createdAt', 'updatedAt',
      'memory:mem-1',
    ]));
  });

  it('omits details the task does not have', () => {
    const lines = taskDetailLines({
      id: 'user-2', title: 'Plain task', status: 'pending', priority: 'medium',
    }, 'project-yapa', now, 'en', t);
    expect(lines.map(line => line.key)).toEqual(['id', 'collection', 'status', 'priority', 'claim']);
  });

  it('shows the parent of a child task when that parent is linked', () => {
    const lines = taskDetailLines({
      id: 'child',
      title: 'Child task',
      status: 'pending',
      parentId: 'parent',
      linkedTasks: [{ id: 'parent', title: 'Parent task', status: 'in_progress', relation: 'blocks' }],
    }, 'project-yapa', now, 'en', t);
    expect(lines.find(line => line.key === 'parent')).toEqual({
      key: 'parent',
      label: 'Parent',
      value: 'Parent task (parent · in progress)',
    });
  });

  it('shows the missing ready fields for a proposed task', () => {
    const lines = taskDetailLines({
      id: 'proposal', title: 'Proposal', status: 'proposed', value: 'v',
      missingDefinitionOfReady: ['acceptance', 'size_hint'],
    }, 'project-yapa', now, 'en', t);
    const missing = lines.find(line => line.key === 'missingDefinitionOfReady');
    expect(missing).toEqual({
      key: 'missingDefinitionOfReady',
      label: 'Missing ready fields',
      value: 'Acceptance check, Size hint',
    });
  });

  it('builds a work prompt that carries every shown detail', () => {
    const lines = taskDetailLines(task, 'project-yapa', now, 'en', t);
    const prompt = taskStartPrompt(task, 'project-yapa', lines);
    expect(prompt).toContain('The user approved starting YAPA task "Fix the panel" (user-1) in project-yapa.');
    expect(prompt).toContain('The task is now claimed for this session.');
    for (const line of lines) expect(prompt).toContain(`- ${line.label}: ${line.value}`);
  });

  it('updates the status and claim shown in the approved work prompt', () => {
    const approved = approvedTaskDetailLines(
      taskDetailLines(task, 'project-yapa', now, 'en', t),
      t,
    );
    const byKey = Object.fromEntries(approved.map(line => [line.key, line.value]));
    expect(byKey.status).toBe('in progress');
    expect(byKey.claim).toBe('claimed for this session');
    expect(byKey.notes).toBe('line one\nline two');
  });

  it('keeps a verifying task in verification in the approved work prompt', () => {
    const verifying = { ...task, status: 'verifying' };
    const approved = approvedTaskDetailLines(
      taskDetailLines(verifying, 'project-yapa', now, 'en', t),
      t,
      { status: 'verifying' },
    );
    expect(approved.find(line => line.key === 'status')?.value).toBe('verifying');
    expect(approved.find(line => line.key === 'claim')?.value).toBe('claimed for this session');
  });

  it('leaves a parent task\'s status and claim as they are, and says it is the session scope (vuldin-872)', () => {
    const parent = { ...task, program: true };
    const lines = taskDetailLines(parent, 'project-yapa', now, 'en', t);
    const approved = approvedTaskDetailLines(lines, t, { program: true });
    expect(approved).toEqual(lines);
    const prompt = taskStartPrompt(parent, 'project-yapa', approved);
    expect(prompt).toContain('It is a parent task, so it is not claimed');
    expect(prompt).not.toContain('The task is now claimed for this session.');
  });

  it('builds a refinement prompt for a proposed task that keeps it proposed', () => {
    const prompt = taskReviewPrompt('user-1');
    expect(prompt).toContain('proposed YAPA task user-1');
    expect(prompt).toContain('refinement request');
    expect(prompt).toContain('definition-of-ready');
    expect(prompt).toContain('recommended answers in one pass');
    expect(prompt).toContain('override them');
    expect(prompt).toContain('keeping the task in intake');
    expect(prompt).toContain('do not accept it into ready');
    expect(prompt).toContain('Do not create a new task or goal');
    expect(prompt).not.toContain('final confirmation');
  });

  it('shows spec checks, gates, next actor and spec-change request details', () => {
    const lines = taskDetailLines({
      ...task,
      status: 'proposed',
      specAdmission: { applicable: true, ready: false, revision: 'spec-rev-2', reason: 'Needs a new rule.' },
      specCheck: {
        revision: 'spec-rev-2', outcome: 'needs-spec-change', clauses: ['SCOPE-2'],
        rationale: 'A new rule is needed.', assessor: 'agent:test', assessedAt: 1_800_000_000_000,
      },
      specGate: {
        kind: 'spec-change', reason: 'Revise SCOPE-2 first', nextActor: 'agent', target: 'request-1',
      },
      specChangeRequest: {
        revisionId: 'spec-rev-2', clauses: ['SCOPE-2'],
        target: 'project:project-yapa', targetText: "project-yapa's own spec (YAPA product contract)",
      },
    }, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.specRevision).toBe('spec-rev-2');
    expect(byKey.specCheck).toBe('needs-spec-change · spec-rev-2 · SCOPE-2 — A new rule is needed.');
    expect(byKey.specGate).toBe('spec-change · next: agent · request-1 · Revise SCOPE-2 first');
    expect(byKey.specChangeRequest).toBe("target: project-yapa's own spec (YAPA product contract) · revise SCOPE-2 against revision spec-rev-2");
    expect(byKey.specChangeRequest).not.toContain('published as');
    const baselineLines = taskDetailLines({
      ...task,
      status: 'proposed',
      specChangeRequest: {
        revisionId: 'spec-rev-2', clauses: ['SCOPE-2'],
        target: 'baseline', targetText: 'the default spec every new project copies',
      },
    }, 'project-yapa', now, 'en', t);
    expect(Object.fromEntries(baselineLines.map(line => [line.key, line.value])).specChangeRequest)
      .toBe('target: the default spec every new project copies · revise SCOPE-2 against revision spec-rev-2');
  });

  it('labels a defect-fix admission as a fix', () => {
    const lines = taskDetailLines({
      ...task,
      status: 'pending',
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-2' },
      specCheck: {
        revision: 'spec-rev-2', outcome: 'defect-fix', clauses: ['SCOPE-2'],
        rationale: 'Restores what SCOPE-2 already requires.', assessor: 'agent:test', assessedAt: 1_800_000_000_000,
      },
    }, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.specCheck).toBe('fix (defect-fix) · spec-rev-2 · SCOPE-2 — Restores what SCOPE-2 already requires.');
    const revising = taskDetailLines({
      ...task,
      status: 'proposed',
      specCheck: {
        revision: 'spec-rev-2', outcome: 'needs-spec-change', clauses: ['SCOPE-2'], revise: ['SCOPE-1'],
        rationale: 'Needs a scope revision.', assessor: 'agent:test', assessedAt: 1_800_000_000_000,
      },
    }, 'project-yapa', now, 'en', t);
    const revisingKey = Object.fromEntries(revising.map(line => [line.key, line.value]));
    expect(revisingKey.specCheck).toBe('needs-spec-change · spec-rev-2 · SCOPE-2 · revise SCOPE-1 — Needs a scope revision.');
  });

  it('shows the override next to the overridden clause on a spec check', () => {
    const lines = taskDetailLines({
      ...task,
      status: 'pending',
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-2' },
      specCheck: {
        revision: 'spec-rev-2', outcome: 'conforms', clauses: ['SCOPE-2'], revise: ['SCOPE-2'],
        overrides: [{ clause: 'SCOPE-2', by: ['DEMO-SCOPE-1'] }],
        rationale: 'Allowed by the local scope override.', assessor: 'agent:test', assessedAt: 1_800_000_000_000,
      },
    }, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.specCheck).toBe(
      'conforms · spec-rev-2 · SCOPE-2 (overridden by DEMO-SCOPE-1) · revise SCOPE-2 (overridden by DEMO-SCOPE-1) — Allowed by the local scope override.',
    );
  });

  it('shows a missing check, a conflict gate needing a person, and a published request', () => {
    const lines = taskDetailLines({
      ...task,
      specAdmission: { applicable: true, ready: false, revision: 'spec-rev-2', reason: 'no spec check against active revision spec-rev-2' },
      specGate: { kind: 'human-decision', reason: 'Conflicts with a protected clause', nextActor: 'human' },
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], publishedRevisionId: 'spec-rev-2',
      },
    }, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.specCheck).toBe('no spec check against active revision spec-rev-2');
    expect(byKey.specGate).toBe('human-decision · next: human · Conflicts with a protected clause');
    expect(byKey.specChangeRequest).toContain('published as spec-rev-2');
  });

  it('shows a spec-read failure and a legacy pre-spec task', () => {
    const unavailable = taskDetailLines({
      ...task,
      status: 'pending',
      specAdmission: { applicable: true, ready: false, reason: 'project spec is unavailable: store unavailable' },
      specUnavailable: { source: 'active-spec', reason: 'store unavailable' },
    }, 'project-yapa', now, 'en', t);
    const unavailableKey = Object.fromEntries(unavailable.map(line => [line.key, line.value]));
    expect(unavailableKey.specUnavailable).toBe('active spec revision could not be read: store unavailable');
    expect(unavailableKey.specCheck).toBeUndefined();

    const legacy = taskDetailLines({
      ...task,
      status: 'pending',
      specAdmission: { applicable: true, ready: false, legacy: true, revision: 'spec-rev-2' },
    }, 'project-yapa', now, 'en', t);
    const legacyKey = Object.fromEntries(legacy.map(line => [line.key, line.value]));
    expect(legacyKey.specLegacy).toContain("Pending task created before the project's first spec copy");
  });

  it('shows the origin session title in place of its raw id when known', () => {
    const lines = taskDetailLines(task, 'project-yapa', now, 'en', t, {
      originSessionTitle: 'Reconcile the YAPA backlog',
    });
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.createdBySession).toBe('Reconcile the YAPA backlog');
  });

  it('shows linked task titles and statuses beside dependency ids', () => {
    const lines = taskDetailLines({
      ...task,
      blocks: ['vuldin-269'],
      linkedTasks: [{
        id: 'vuldin-269',
        title: 'Keep the backlog from growing while reconciling',
        status: 'pending',
        relation: 'blocks',
      }],
    }, 'project-yapa', now, 'en', t);
    const byKey = Object.fromEntries(lines.map(line => [line.key, line.value]));
    expect(byKey.blocks).toBe('Keep the backlog from growing while reconciling (vuldin-269 · pending)');
  });

  it('shows a linked memory the task waits on as waiting-on context', () => {
    const lines = taskDetailLines({
      ...task,
      waitsOn: ['mem-1'],
    }, 'project-yapa', now, 'en', t);
    expect(lines.find(line => line.key === 'memory:mem-1')?.label).toBe('Waiting on');
    expect(lines.some(line => line.key === 'waitsOn')).toBe(false);
  });
});
