import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, createLocalStore, createTask, resetConfig, resetStore, setConfig, setStore } from '@yapa/core';
import {
  ensureTaskReconcileSchedule,
  reconcileSchedulePrompt,
  reconcileScheduleTitle,
  registerTaskReconcileSchedule,
} from './reconcile-schedule.js';

function service(existing: Array<{ title: string; status?: string }> = []) {
  return {
    list: vi.fn(async () => ({ items: existing, total: existing.length })),
    create: vi.fn(async () => ({ id: 'schedule-1' })),
  };
}

describe('task reconciliation schedule', () => {
  it('creates one weekly new-session audit for a project collection', async () => {
    const s = service();
    const r = await ensureTaskReconcileSchedule(s, {
      collection: 'project-yapa',
      cwd: '/work/yapa',
      sessionId: 'session-a',
      timeZone: 'America/Chicago',
    });
    expect(r).toBe('created');
    expect(s.create).toHaveBeenCalledWith({
      title: reconcileScheduleTitle('project-yapa'),
      prompt: reconcileSchedulePrompt('project-yapa', '/work/yapa'),
      timing: { kind: 'weekly', weekly: { time: '09:00:00', time_zone: 'America/Chicago', weekdays: [1] } },
      target: { kind: 'new', create: { cwd: '/work/yapa' } },
    }, 'session-a');
    expect(reconcileSchedulePrompt('project-yapa', '/work/yapa')).toContain('yapa-reconcile');
    expect(reconcileSchedulePrompt('project-yapa', '/work/yapa')).toContain('cleanup:reconcile');
    expect(reconcileSchedulePrompt('project-yapa', '/work/yapa')).toContain('up to 3 batches');
    expect(reconcileSchedulePrompt('project-yapa', '/work/yapa')).toContain('yapa_task_audit');
    expect(reconcileSchedulePrompt('project-yapa', '/work/yapa')).toContain('.cache/task-audit-project-yapa-');
  });

  it('does not duplicate an existing active schedule or schedule the global scope', async () => {
    const exists = service([{ title: reconcileScheduleTitle('project-yapa'), status: 'active' }]);
    expect(await ensureTaskReconcileSchedule(exists, {
      collection: 'project-yapa', cwd: '/work/yapa', sessionId: 'session-a',
    })).toBe('exists');
    expect(exists.create).not.toHaveBeenCalled();

    const skipped = service();
    expect(await ensureTaskReconcileSchedule(skipped, {
      collection: 'global', cwd: '/work', sessionId: 'session-a',
    })).toBe('skipped');
    expect(skipped.create).not.toHaveBeenCalled();
  });

  it('refreshes the stored prompt of an existing active schedule', async () => {
    const title = reconcileScheduleTitle('project-yapa');
    const s = {
      list: vi.fn(async () => ({
        items: [{ id: 'schedule-1', title, prompt: 'old prompt', status: 'active' }],
        total: 1,
      })),
      create: vi.fn(async () => ({ id: 'schedule-2' })),
      edit: vi.fn(async () => ({ id: 'schedule-1' })),
    };
    const r = await ensureTaskReconcileSchedule(s, {
      collection: 'project-yapa',
      cwd: '/work/yapa',
      sessionId: 'session-a',
      timeZone: 'America/Chicago',
    });
    expect(r).toBe('exists');
    expect(s.create).not.toHaveBeenCalled();
    expect(s.edit).toHaveBeenCalledWith({
      id: 'schedule-1',
      action: 'update',
      patch: { prompt: reconcileSchedulePrompt('project-yapa', '/work/yapa') },
    }, 'session-a');
  });

  it('treats an existing schedule as present when refresh fails, lacks an id, or cannot be edited', async () => {
    const title = reconcileScheduleTitle('project-yapa');
    const options = { collection: 'project-yapa', cwd: '/work/yapa', sessionId: 'session-a' };

    const failing = {
      list: vi.fn(async () => ({
        items: [{ id: 'schedule-1', title, prompt: 'old prompt', status: 'active' }],
        total: 1,
      })),
      create: vi.fn(async () => ({ id: 'schedule-2' })),
      edit: vi.fn(async () => { throw new Error('edit refused'); }),
    };
    expect(await ensureTaskReconcileSchedule(failing, options)).toBe('exists');
    expect(failing.create).not.toHaveBeenCalled();
    expect(failing.edit).toHaveBeenCalledTimes(1);

    const missingId = {
      list: vi.fn(async () => ({
        items: [{ title, prompt: 'old prompt', status: 'active' }],
        total: 1,
      })),
      create: vi.fn(async () => ({ id: 'schedule-2' })),
      edit: vi.fn(async () => ({ id: 'unused' })),
    };
    expect(await ensureTaskReconcileSchedule(missingId, options)).toBe('exists');
    expect(missingId.create).not.toHaveBeenCalled();
    expect(missingId.edit).not.toHaveBeenCalled();

    const noEdit = {
      list: vi.fn(async () => ({
        items: [{ id: 'schedule-1', title, prompt: 'old prompt', status: 'active' }],
        total: 1,
      })),
      create: vi.fn(async () => ({ id: 'schedule-2' })),
    };
    expect(await ensureTaskReconcileSchedule(noEdit, options)).toBe('exists');
    expect(noEdit.create).not.toHaveBeenCalled();
  });

  it('schedules once for a project workspace with open tasks after a human prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-reconcile-schedule-'));
    const scope = join(dir, 'scope.json');
    mkdirSync(join(dir, 'projects'), { recursive: true });
    writeFileSync(scope, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_SCOPE_FILE: scope,
      YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    }));
    setStore(createLocalStore(join(dir, 'store')));
    try {
      await createTask('an old open task', {}, 'project-proj');
      const s = service();
      const listeners = new Map<string, Array<(...args: any[]) => any>>();
      const ctx = {
        on: (event: string, fn: (...args: any[]) => any) => {
          listeners.set(event, [...(listeners.get(event) ?? []), fn]);
          return () => {};
        },
        get: (name: string) => name === 'schedule' ? s : undefined,
      };
      registerTaskReconcileSchedule(ctx as any, () => ({ tasksEnabled: true }) as any);
      const session = { id: 'session-a', header: { cwd: join(dir, 'projects', 'proj') } };
      const fire = () => {
        for (const fn of listeners.get('session/event') ?? []) {
          fn(session, { type: 'user/message', data: { source: { kind: 'user' } } });
        }
      };
      fire();
      for (let i = 0; i < 100 && s.create.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      expect(s.create).toHaveBeenCalledTimes(1);
      expect(s.create.mock.calls[0][0]).toMatchObject({
        title: reconcileScheduleTitle('project-proj'),
        target: { kind: 'new', create: { cwd: session.header.cwd } },
      });
      // The collection is now attempted; a later message in another session
      // does not create a second schedule in this process.
      fire();
      await new Promise(r => setTimeout(r, 20));
      expect(s.create).toHaveBeenCalledTimes(1);
    } finally {
      resetStore();
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
