import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, getDocumentsByFilter, resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import {
  IMPACT_DIGEST_SCHEDULE_TITLE,
  ensureImpactDigestSchedule,
  impactDigestSchedulePrompt,
  registerImpactDigestSchedule,
} from './impact-schedule.js';

function service(existing: Array<{ id?: string; title: string; prompt?: string; status?: string }> = []) {
  return {
    list: vi.fn(async () => ({ items: existing, total: existing.length })),
    create: vi.fn(async () => ({ id: 'schedule-1' })),
    edit: vi.fn(async () => ({ id: 'schedule-1' })),
  };
}

describe('impact digest schedule', () => {
  it('creates one weekly new-session digest with regression follow-up and approval instructions', async () => {
    const s = service();
    const r = await ensureImpactDigestSchedule(s, {
      cwd: '/work/yapa', sessionId: 'session-a', timeZone: 'America/Chicago',
    });
    expect(r).toBe('created');
    expect(s.create).toHaveBeenCalledWith({
      title: IMPACT_DIGEST_SCHEDULE_TITLE,
      prompt: impactDigestSchedulePrompt('/work/yapa'),
      timing: { kind: 'weekly', weekly: { time: '09:30:00', time_zone: 'America/Chicago', weekdays: [1] } },
      target: { kind: 'new', create: { cwd: '/work/yapa' } },
    }, 'session-a');
    const prompt = impactDigestSchedulePrompt('/work/yapa');
    expect(prompt).toContain('yapa_impact_digest');
    expect(prompt).toContain('requires human approval');
    expect(prompt).toContain('file a durable YAPA finding');
    expect(prompt).toContain('yapa_task_create');
    expect(prompt).toContain('.cache/impact-digest-');
    expect(prompt).toContain('estimates, not measured dollars');
  });

  it('does not duplicate an existing schedule and refreshes a stale prompt', async () => {
    const fresh = service([{ id: 'schedule-1', title: IMPACT_DIGEST_SCHEDULE_TITLE, prompt: impactDigestSchedulePrompt('/work/yapa'), status: 'active' }]);
    expect(await ensureImpactDigestSchedule(fresh, { cwd: '/work/yapa', sessionId: 'session-a' })).toBe('exists');
    expect(fresh.create).not.toHaveBeenCalled();

    const stale = service([{ id: 'schedule-1', title: IMPACT_DIGEST_SCHEDULE_TITLE, prompt: 'old prompt', status: 'active' }]);
    expect(await ensureImpactDigestSchedule(stale, {
      cwd: '/work/yapa', sessionId: 'session-a', timeZone: 'America/Chicago',
    })).toBe('exists');
    expect(stale.create).not.toHaveBeenCalled();
    expect(stale.edit).toHaveBeenCalledWith({
      id: 'schedule-1', action: 'update', patch: { prompt: impactDigestSchedulePrompt('/work/yapa') },
    }, 'session-a');
  });

  it('schedules once after a direct human message when impact and tasks are enabled', async () => {
    const s = service();
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const ctx = {
      on: (event: string, fn: (...args: any[]) => any) => {
        listeners.set(event, [...(listeners.get(event) ?? []), fn]);
        return () => {};
      },
      get: (name: string) => name === 'schedule' ? s : undefined,
    };
    registerImpactDigestSchedule(ctx as any, () => ({ tasksEnabled: true, core: { IMPACT_ENABLED: true } }) as any);
    const session = { id: 'session-a', header: { cwd: '/work/yapa' } };
    const fire = (data: any = { source: { kind: 'user' } }) => {
      for (const fn of listeners.get('session/event') ?? []) fn(session, { type: 'user/message', data });
    };
    fire();
    for (let i = 0; i < 100 && s.create.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10));
    expect(s.create).toHaveBeenCalledTimes(1);
    expect(s.create.mock.calls[0][0]).toMatchObject({
      title: IMPACT_DIGEST_SCHEDULE_TITLE,
      target: { kind: 'new', create: { cwd: '/work/yapa' } },
    });
    fire();
    await new Promise(r => setTimeout(r, 20));
    expect(s.create).toHaveBeenCalledTimes(1);
  });

  it('skips when impact measurement or tasks are disabled', async () => {
    const s = service();
    const listeners: Array<(...args: any[]) => any> = [];
    const ctx = {
      on: (_event: string, fn: (...args: any[]) => any) => { listeners.push(fn); return () => {}; },
      get: (name: string) => name === 'schedule' ? s : undefined,
    };
    registerImpactDigestSchedule(ctx as any, () => ({ tasksEnabled: true, core: { IMPACT_ENABLED: false } }) as any);
    for (const fn of listeners) fn({ id: 's', header: { cwd: '/work/yapa' } }, { type: 'user/message', data: { source: { kind: 'user' } } });
    await new Promise(r => setTimeout(r, 20));
    expect(s.create).not.toHaveBeenCalled();
  });

  it('surfaces a schedule create failure once as a finding and does not retry every prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-schedule-fail-'));
    const scopeFile = join(dir, 'scope.json');
    writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    const cwd = join(dir, 'projects', 'impact-fail');
    mkdirSync(cwd, { recursive: true });
    setConfig(createConfig({
      YAPA_USERNAME: 'tester',
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
      YAPA_SCOPE_FILE: scopeFile,
    }));
    setStore(createLocalStore(join(dir, 'store')));
    try {
      const s = service();
      s.create.mockRejectedValueOnce(new Error('schedule service unavailable'));
      const listeners: Array<(...args: any[]) => any> = [];
      const ctx = {
        on: (_event: string, fn: (...args: any[]) => any) => { listeners.push(fn); return () => {}; },
        get: (name: string) => name === 'schedule' ? s : undefined,
      };
      registerImpactDigestSchedule(ctx as any, () => ({ tasksEnabled: true, core: { IMPACT_ENABLED: true } }) as any);
      const session = { id: 'session-fail', header: { cwd } };
      const fire = () => {
        for (const fn of listeners) fn(session, { type: 'user/message', data: { source: { kind: 'user' } } });
      };

      fire();
      for (let i = 0; i < 100 && (await getDocumentsByFilter('project-impact-fail', { type: 'memory' }, 10)).length === 0; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      fire();
      await new Promise(r => setTimeout(r, 20));

      expect(s.create).toHaveBeenCalledTimes(1);
      const docs = await getDocumentsByFilter('project-impact-fail', { type: 'memory' }, 10);
      expect(docs).toHaveLength(1);
      expect(docs[0].metadata).toMatchObject({ kind: 'finding', status: 'open' });
      expect(docs[0].content).toContain('Weekly impact digest schedule setup failed');
      expect(docs[0].content).toContain('schedule service unavailable');
    } finally {
      resetStore();
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates a schedule creation failure to callers', async () => {
    const s = service();
    s.create.mockRejectedValueOnce(new Error('schedule service unavailable'));
    await expect(ensureImpactDigestSchedule(s, {
      cwd: '/work/yapa', sessionId: 'session-a',
    })).rejects.toThrow('schedule service unavailable');
  });
});
