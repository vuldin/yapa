import { afterEach, describe, expect, it, vi } from 'vitest';
import type { YapaTaskView } from '../status-types.js';
import { clearTaskCard, getTaskCard } from './task-card-store.js';
import {
  createTaskStartActions,
  taskCardAction,
  taskReviewErrorMessage,
  taskStartErrorMessage,
  workspaceForSession,
  type TaskStartClaimInput,
} from './task-start.js';

function harness() {
  const calls: any[] = [];
  const sessions = {
    using: async (sessionId: string, options: any, operation: (reference: any) => Promise<void>) => {
      calls.push(['using', sessionId, options.source]);
      await operation({
        binding: {
          session: {
            prompt: async (content: any, mode: string) => {
              calls.push(['prompt', mode, content]);
              return { ok: true };
            },
          },
        },
      });
    },
  };
  const uiWorkspace = {
    connectWorkspace: async (workspaceId: string) => {
      calls.push(['connect', workspaceId]);
      return 'session-new';
    },
    openSession: (sessionId: string) => {
      calls.push(['open', sessionId]);
    },
  };
  const claim = async (input: TaskStartClaimInput) => {
    calls.push(['claim', input]);
  };
  return { calls, claim, sessions, uiWorkspace };
}

const task: YapaTaskView = {
  id: 'user-1',
  title: 'A task',
  status: 'pending',
  priority: 'medium',
};

const base = {
  taskId: 'user-1',
  collection: 'project-yapa',
  currentSessionId: 'session-current',
  target: 'current' as const,
  prompt: 'Work on the task.',
};

const openBase = {
  task,
  collection: 'project-yapa',
  currentSessionId: 'session-current',
};

afterEach(() => {
  clearTaskCard('session-current');
  clearTaskCard('session-new');
});

describe('session task-card orchestration', () => {
  it('shows the task card in the current session without claiming or prompting', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.open({ ...openBase, workspaceId: 'workspace-1' });
    expect(calls).toEqual([]);
    expect(getTaskCard('session-current')).toEqual({
      task,
      collection: 'project-yapa',
      workspaceId: 'workspace-1',
    });
  });

  it('opens the task card in the current session even for a proposed task', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.open({ ...openBase, task: { ...task, status: 'proposed' } });
    expect(calls).toEqual([]);
    expect(getTaskCard('session-current')).toEqual({
      task: { ...task, status: 'proposed' },
      collection: 'project-yapa',
    });
  });

  it('claims the task then prompts the current session', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.start(base);
    expect(calls).toEqual([
      ['claim', { taskId: 'user-1', collection: 'project-yapa', sessionId: 'session-current' }],
      ['using', 'session-current', 'yapaTaskAction'],
      ['prompt', 'queue', [{ type: 'text', text: 'Work on the task.' }]],
    ]);
  });

  it('claims for the new session, prompts it, then opens it', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.start({ ...base, target: 'new', workspaceId: 'workspace-1' });
    expect(calls).toEqual([
      ['connect', 'workspace-1'],
      ['claim', { taskId: 'user-1', collection: 'project-yapa', sessionId: 'session-new' }],
      ['using', 'session-new', 'yapaTaskAction'],
      ['prompt', 'queue', [{ type: 'text', text: 'Work on the task.' }]],
      ['open', 'session-new'],
    ]);
  });

  it('requires a workspace before starting in a new session', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await expect(actions.start({ ...base, target: 'new' })).rejects.toMatchObject({ code: 'no_workspace' });
    expect(calls).toEqual([]);
  });

  it('reviews in the current session without claiming', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.review({ ...base, prompt: 'Review the task.' });
    expect(calls).toEqual([
      ['using', 'session-current', 'yapaTaskAction'],
      ['prompt', 'queue', [{ type: 'text', text: 'Review the task.' }]],
    ]);
  });

  it('reviews in a new session without claiming, then opens it', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.review({ ...base, target: 'new', workspaceId: 'workspace-1', prompt: 'Review the task.' });
    expect(calls).toEqual([
      ['connect', 'workspace-1'],
      ['using', 'session-new', 'yapaTaskAction'],
      ['prompt', 'queue', [{ type: 'text', text: 'Review the task.' }]],
      ['open', 'session-new'],
    ]);
  });

  it('requires a workspace before reviewing in a new session', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await expect(actions.review({ ...base, target: 'new', prompt: 'Review the task.' }))
      .rejects.toMatchObject({ code: 'no_workspace' });
    expect(calls).toEqual([]);
  });

  it('does not prompt when claiming is refused', async () => {
    const { calls, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({
      sessions,
      uiWorkspace,
      claim: async () => { throw new Error('already claimed'); },
    });
    await expect(actions.start(base)).rejects.toThrow('already claimed');
    expect(calls).toEqual([]);
  });

  it('carries the Host error code and message through the default claim request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 'task_intake',
      error: 'Task is still proposed',
      message: 'This task is still proposed.',
    }), { status: 409, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { sessions, uiWorkspace } = harness();
      const actions = createTaskStartActions({ sessions, uiWorkspace });
      await expect(actions.start(base)).rejects.toMatchObject({
        code: 'task_intake',
        message: 'This task is still proposed.',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('task start gating and failure text', () => {
  it('decides which action a task card offers', () => {
    expect(taskCardAction({ status: 'proposed' })).toBe('review');
    expect(taskCardAction({ status: 'verifying' })).toBe('none');
    expect(taskCardAction({ status: 'pending' })).toBe('start');
    expect(taskCardAction({ status: 'blocked' })).toBe('start');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'none', shared: true } })).toBe('start');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'mine', shared: true, mine: true } })).toBe('none');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'unshared', shared: false, mine: true } })).toBe('none');
  });

  it('resolves the owning workspace from the workspaceId field', () => {
    expect(workspaceForSession({
      items: [{
        id: 'wrong-id',
        workspaceId: 'workspace-1',
        path: '/tmp/project',
        sessionIds: ['session-current'],
      }],
    }, 'session-current')).toEqual({ workspaceId: 'workspace-1', path: '/tmp/project' });
    expect(workspaceForSession({
      items: [{ id: 'legacy-only', sessionIds: ['session-current'] }],
    }, 'session-current')).toBeUndefined();
  });

  it('maps known codes and otherwise shows the real error message', () => {
    const t = (key: string) => key;
    const coded = (code: string) => Object.assign(new Error('server detail'), { code });
    expect(taskStartErrorMessage(coded('task_intake'), t)).toBe('tasks.start.proposed');
    expect(taskStartErrorMessage(coded('task_verifying'), t)).toBe('tasks.start.verifying');
    expect(taskStartErrorMessage(coded('no_workspace'), t)).toBe('tasks.start.noWorkspace');
    expect(taskStartErrorMessage(new Error('already claimed'), t)).toBe('already claimed');
    expect(taskStartErrorMessage({}, t)).toBe('tasks.start.failed');
    expect(taskReviewErrorMessage(coded('no_workspace'), t)).toBe('tasks.start.noWorkspace');
    expect(taskReviewErrorMessage(new Error('review failed'), t)).toBe('review failed');
    expect(taskReviewErrorMessage({}, t)).toBe('tasks.review.failed');
  });
});
