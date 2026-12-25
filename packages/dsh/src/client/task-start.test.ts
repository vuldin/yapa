import { afterEach, describe, expect, it, vi } from 'vitest';
import type { YapaTaskView } from '../status-types.js';
import { clearTaskCard, getTaskCard } from './task-card-store.js';
import {
  createTaskStartActions,
  startRunsSpecCheck,
  taskCardAction,
  taskDecisionErrorMessage,
  taskReviewErrorMessage,
  taskSpecApprovalErrorMessage,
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
  status: 'ready',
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
    await actions.open({ ...openBase, task: { ...task, status: 'intake' } });
    expect(calls).toEqual([]);
    expect(getTaskCard('session-current')).toEqual({
      task: { ...task, status: 'intake' },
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

  it('tells the session what the person decided, queued as their message, without claiming', async () => {
    const { calls, claim, sessions, uiWorkspace } = harness();
    const actions = createTaskStartActions({ sessions, uiWorkspace, claim });
    await actions.notify!('session-current', '[YAPA spec card] I approved spec proposal p-1.');
    await actions.notify!('session-current', '   ');
    expect(calls).toEqual([
      ['using', 'session-current', 'yapaTaskAction'],
      ['prompt', 'queue', [{ type: 'text', text: '[YAPA spec card] I approved spec proposal p-1.' }]],
    ]);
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

  it('sends a proposed-task decision to the Host without prompting or claiming', async () => {
    const { calls, sessions, uiWorkspace } = harness();
    const decisions: any[] = [];
    const actions = createTaskStartActions({
      sessions,
      uiWorkspace,
      decide: async input => { decisions.push(input); },
    });
    await actions.decide({
      taskId: 'user-1',
      collection: 'project-yapa',
      currentSessionId: 'session-current',
      decision: 'accept',
    });
    expect(calls).toEqual([]);
    expect(decisions).toEqual([{
      taskId: 'user-1',
      collection: 'project-yapa',
      currentSessionId: 'session-current',
      decision: 'accept',
    }]);
  });

  it('posts the decision to the Host review route and surfaces its readiness error', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 'task_definition_of_ready',
      message: 'The definition of ready is missing: value, acceptance, size_hint.',
    }), { status: 409, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const actions = createTaskStartActions({});
      await expect(actions.decide({
        taskId: 'user-1',
        collection: 'project-yapa',
        currentSessionId: 'session-current',
        decision: 'accept',
      })).rejects.toMatchObject({
        code: 'task_definition_of_ready',
        message: 'The definition of ready is missing: value, acceptance, size_hint.',
      });
      expect(fetchMock).toHaveBeenCalledWith('api/yapa.task-review', expect.objectContaining({ method: 'POST' }));
      const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
      expect(body).toEqual({
        taskId: 'user-1',
        collection: 'project-yapa',
        decision: 'accept',
        sessionId: 'session-current',
      });
    } finally {
      vi.unstubAllGlobals();
    }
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
    expect(taskCardAction({ status: 'intake' })).toBe('review');
    expect(taskCardAction({ status: 'intake', needsPerson: true })).toBe('review');
    expect(taskCardAction({
      status: 'ready',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    })).toBe('spec');
    expect(taskCardAction({
      status: 'ready',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], publishedRevisionId: 'spec-rev-2',
      },
    })).toBe('none');
    expect(taskCardAction({ status: 'verifying' })).toBe('start');
    expect(taskCardAction({ status: 'verifying', needsPerson: true })).toBe('blocked');
    expect(taskCardAction({
      status: 'verifying',
      specGate: { kind: 'spec-change', reason: 'needs a spec change', nextActor: 'agent' },
    })).toBe('blocked');
    expect(taskCardAction({
      status: 'verifying', claim: { kind: 'mine', shared: true, mine: true },
    })).toBe('none');
    expect(taskCardAction({ status: 'ready' })).toBe('start');
    expect(taskCardAction({ status: 'ready', needsPerson: true })).toBe('blocked');
    expect(taskCardAction({ status: 'ready', tags: ['needs-human'] })).toBe('blocked');
    expect(taskCardAction({
      status: 'ready',
      specGate: { kind: 'spec-change', reason: 'needs a spec change', nextActor: 'agent' },
    })).toBe('blocked');
    expect(taskCardAction({
      status: 'ready',
      specAdmission: { applicable: true, ready: false, revision: 'spec-rev-1', reason: 'needs a spec check' },
    })).toBe('blocked');
    expect(taskCardAction({
      status: 'ready',
      specAdmission: { applicable: true, ready: false, revision: 'spec-rev-1', reason: 'needs a spec check' },
      specGate: { kind: 'spec-check', reason: 'needs a spec check', nextActor: 'agent' },
    })).toBe('start');
    expect(taskCardAction({
      status: 'ready',
      specAdmission: { applicable: true, ready: false, revision: 'spec-rev-1', reason: 'conflicts with the spec' },
      specGate: { kind: 'human-decision', reason: 'conflicts with the spec', nextActor: 'human' },
    })).toBe('blocked');
    expect(taskCardAction({
      status: 'ready',
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-1' },
    })).toBe('start');
    expect(taskCardAction({ status: 'closed' })).toBe('none');
    expect(taskCardAction({ status: 'ready', paused: true })).toBe('blocked');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'none', shared: true } })).toBe('start');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'mine', shared: true, mine: true } })).toBe('none');
    expect(taskCardAction({ status: 'in_progress', claim: { kind: 'unshared', shared: false, mine: true } })).toBe('none');
  });

  it('promises a spec check on Start only the start path runs one', () => {
    const gate = { kind: 'spec-check' as const, reason: 'needs a spec check', nextActor: 'agent' as const };
    const admission = { applicable: true, ready: false, revision: 'spec-rev-1', reason: 'needs a spec check' };
    expect(startRunsSpecCheck({
      status: 'ready', specAdmission: admission, specGate: gate,
    })).toBe(true);
    expect(startRunsSpecCheck({
      status: 'verifying', specAdmission: admission, specGate: gate,
    })).toBe(false);
    expect(startRunsSpecCheck({
      status: 'in_progress', specAdmission: admission, specGate: gate,
    })).toBe(false);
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

  it('loads the active spec and approves it through the provided handlers', async () => {
    const calls: any[] = [];
    const actions = createTaskStartActions({
      loadSpec: async (collection) => {
        calls.push(['load', collection]);
        return { revision: 'spec-rev-1', content: 'active spec content' };
      },
      approveSpec: async (request) => {
        calls.push(['approve', request]);
      },
    });
    await expect(actions.loadSpec!('project-yapa')).resolves.toEqual({
      revision: 'spec-rev-1', content: 'active spec content',
    });
    await actions.approveSpec!({
      taskId: 'request-1',
      collection: 'project-yapa',
      expectedRevision: 'spec-rev-1',
      content: '  new spec content  ',
      evidence: '  owner reviewed  ',
    });
    expect(calls).toEqual([
      ['load', 'project-yapa'],
      ['approve', {
        taskId: 'request-1', collection: 'project-yapa',
        expectedRevision: 'spec-rev-1',
        content: 'new spec content', evidence: 'owner reviewed',
      }],
    ]);
  });

  it('refuses human approval when the active spec revision is unknown', async () => {
    const actions = createTaskStartActions({});
    await expect(actions.approveSpec!({
      taskId: 'request-1', collection: 'project-yapa', expectedRevision: '   ',
      content: 'new spec content', evidence: 'owner reviewed',
    })).rejects.toThrow('Reload the task to read the active spec revision');
  });

  it('posts human approval to the Host approval route and surfaces its refusal', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 'spec_change', message: 'The revision must change the spec content.',
    }), { status: 409, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const actions = createTaskStartActions({});
      await expect(actions.approveSpec!({
        taskId: 'request-1', collection: 'project-yapa',
        expectedRevision: 'spec-rev-1',
        content: 'new spec content', evidence: 'owner reviewed',
      })).rejects.toMatchObject({
        code: 'spec_change',
        message: 'The revision must change the spec content.',
      });
      expect(fetchMock).toHaveBeenCalledWith('api/yapa.spec-approve', expect.objectContaining({ method: 'POST' }));
      expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({
        taskId: 'request-1', collection: 'project-yapa',
        expectedRevision: 'spec-rev-1',
        content: 'new spec content', evidence: 'owner reviewed',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps a spec approval failure to the card fallback', () => {
    const t = (key: string) => key;
    expect(taskSpecApprovalErrorMessage({}, t)).toBe('tasks.spec.failed');
    expect(taskSpecApprovalErrorMessage(new Error('approval refused'), t)).toBe('approval refused');
  });

  it('maps known codes and otherwise shows the real error message', () => {
    const t = (key: string) => key;
    const coded = (code: string) => Object.assign(new Error('server detail'), { code });
    expect(taskStartErrorMessage(coded('task_intake'), t)).toBe('tasks.start.proposed');
    expect(taskStartErrorMessage(coded('no_workspace'), t)).toBe('tasks.start.noWorkspace');
    expect(taskStartErrorMessage(new Error('already claimed'), t)).toBe('already claimed');
    expect(taskStartErrorMessage({}, t)).toBe('tasks.start.failed');
    expect(taskReviewErrorMessage(coded('no_workspace'), t)).toBe('tasks.start.noWorkspace');
    expect(taskReviewErrorMessage(new Error('review failed'), t)).toBe('review failed');
    expect(taskReviewErrorMessage({}, t)).toBe('tasks.review.failed');
    expect(taskDecisionErrorMessage(new Error('missing value'), t)).toBe('missing value');
    expect(taskDecisionErrorMessage({}, t)).toBe('tasks.decision.failed');
  });
});
