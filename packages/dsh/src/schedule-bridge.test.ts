import { describe, it, expect, vi } from 'vitest';
import { parseRelativeDate } from '@yapa/core';
import { registerScheduleBridge } from './schedule-bridge.js';
import type { ResolvedConfig } from './config.js';

type Listener = (...args: any[]) => void;

const agent = { id: 'agent-1', session: { id: 'session-1' } };

function makeCtx(opts: { scheduleTool?: boolean } = {}) {
  const listeners = new Map<string, Listener>();
  const execute = vi.fn(async () => ({ calls: [] }));
  const get = vi.fn((name: string) => (name === 'schedule_create' && opts.scheduleTool !== false ? { name: 'schedule_create' } : undefined));
  const ctx = {
    on: (event: string, listener: Listener) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    tools: { get, execute },
  };
  return { ctx, listeners, execute, get };
}

function fire(listeners: Map<string, Listener>, exec: Record<string, any>, result: Record<string, any>): void {
  listeners.get('tools/result')?.(exec, result);
}

async function settled(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

const enabled = { scheduleBridge: true } as ResolvedConfig;

describe('due-date schedule bridge', () => {
  it('creates a one-time schedule_create reminder with the current argument shape', async () => {
    const { ctx, listeners, execute } = makeCtx();
    registerScheduleBridge(ctx as any, () => enabled);
    const due = Date.parse('2099-01-01T00:00:00Z') / 1000;

    fire(listeners, {
      name: 'yapa_task_create',
      arguments: { title: 'Original' },
      agent,
    }, {
      value: { id: 'tester-7', title: 'Water the plants', due_date: due },
    });
    await settled();

    expect(execute).toHaveBeenCalledTimes(1);
    const input = execute.mock.calls[0][0];
    expect(input.agent).toBe(agent);
    expect(input.calls).toHaveLength(1);
    const call = input.calls[0];
    expect(call.name).toBe('schedule_create');
    expect(JSON.parse(call.arguments)).toEqual({
      title: 'YAPA task due: Water the plants',
      prompt: 'YAPA task tester-7 is due: Water the plants. Check it with yapa_task_list({ id }) and nudge or act as appropriate.',
      rrule: 'DTSTART:20990101T000000Z\nRRULE:FREQ=DAILY;COUNT=1',
      target: 'this_session',
    });
  });

  it('bridges a due-date update using the parsed due time and a task-id title fallback', async () => {
    const { ctx, listeners, execute } = makeCtx();
    registerScheduleBridge(ctx as any, () => enabled);
    const due = parseRelativeDate('tomorrow');
    expect(due).not.toBeNull();

    fire(listeners, {
      name: 'yapa_task_update',
      arguments: { id: 'tester-8', due: 'tomorrow' },
      agent,
    }, {
      value: { id: 'tester-8' },
    });
    await settled();

    expect(execute).toHaveBeenCalledTimes(1);
    const args = JSON.parse(execute.mock.calls[0][0].calls[0].arguments);
    expect(args.title).toBe('YAPA task tester-8 is due');
    expect(args.prompt).toBe('YAPA task tester-8 is due. Check it with yapa_task_list({ id }) and nudge or act as appropriate.');
    expect(args.target).toBe('this_session');
    const match = args.rrule.match(/^DTSTART:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\nRRULE:FREQ=DAILY;COUNT=1$/);
    expect(match).not.toBeNull();
    const instant = Date.UTC(+match![1], +match![2] - 1, +match![3], +match![4], +match![5], +match![6]) / 1000;
    expect(instant).toBe(due);
  });

  it('shortens long task titles to the schedule_create limit without splitting surrogate pairs', async () => {
    const { ctx, listeners, execute } = makeCtx();
    registerScheduleBridge(ctx as any, () => enabled);
    const due = Date.parse('2099-01-01T00:00:00Z') / 1000;
    const longTitle = '🚀'.repeat(70);

    fire(listeners, {
      name: 'yapa_task_create',
      arguments: { title: longTitle },
      agent,
    }, {
      value: { id: 'tester-9', title: longTitle, due_date: due },
    });
    await settled();

    const args = JSON.parse(execute.mock.calls[0][0].calls[0].arguments);
    expect(args.title).toHaveLength(120);
    expect(args.title.endsWith('…')).toBe(true);
    expect(args.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('skips past due dates, failed results, disabled bridging, and a missing schedule tool', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      { opts: {}, result: { value: { id: 'tester-1', title: 'Old', due_date: now - 60 } } },
      { opts: {}, result: { value: { id: 'tester-1', title: 'Now', due_date: now } } },
      { opts: {}, result: { isError: true, value: { id: 'tester-2', title: 'Failed', due_date: now + 3600 } } },
      { opts: { scheduleTool: false }, result: { value: { id: 'tester-3', title: 'No tool', due_date: now + 3600 } } },
    ];
    for (const item of cases) {
      const { ctx, listeners, execute } = makeCtx(item.opts);
      registerScheduleBridge(ctx as any, () => enabled);
      fire(listeners, { name: 'yapa_task_create', arguments: {}, agent }, item.result);
      await settled();
      expect(execute).not.toHaveBeenCalled();
    }

    const unparseable = makeCtx();
    registerScheduleBridge(unparseable.ctx as any, () => enabled);
    fire(unparseable.listeners, {
      name: 'yapa_task_update',
      arguments: { id: 'tester-5', due: 'not a date at all' },
      agent,
    }, { value: { id: 'tester-5' } });
    await settled();
    expect(unparseable.execute).not.toHaveBeenCalled();

    const { ctx, listeners, execute } = makeCtx();
    registerScheduleBridge(ctx as any, () => ({ scheduleBridge: false } as ResolvedConfig));
    fire(listeners, { name: 'yapa_task_create', arguments: {}, agent }, {
      value: { id: 'tester-4', title: 'Disabled', due_date: now + 3600 },
    });
    await settled();
    expect(execute).not.toHaveBeenCalled();
  });
});
