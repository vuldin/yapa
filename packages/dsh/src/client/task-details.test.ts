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

  it('builds a guided acceptance prompt for a proposed task', () => {
    const prompt = taskReviewPrompt('user-1');
    expect(prompt).toContain('proposed YAPA task user-1');
    expect(prompt).toContain('explain to the user');
    expect(prompt).toContain('accept or reject');
    expect(prompt).toContain('yapa_task_close');
    expect(prompt).toContain('their reason is optional');
    expect(prompt).toContain('Rejected at task review');
    expect(prompt).toContain('leave it proposed');
    expect(prompt).toContain('missing answers in one pass');
    expect(prompt).toContain('recommended answer');
    expect(prompt).toContain('override or edit');
    expect(prompt).toContain('keeping status proposed');
    expect(prompt).toContain('final confirmation');
    expect(prompt).toContain('set status pending with yapa_task_update');
    expect(prompt).toContain('Then stop');
    expect(prompt).toContain('Do not create a new task or goal');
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
