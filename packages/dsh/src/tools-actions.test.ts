import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, createLocalStore, getWorkstreamFlow, resetConfig, resetStore, setConfig, setStore } from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, any>();
const exec = { signal: new AbortController().signal } as any;
const run = async (name: string, args: Record<string, any>) => {
  const def = tools.get(name);
  const value = await def.execute(args, exec);
  return { value, text: def.output.render(args, value)[0].text as string };
};
const C = 'private-dsh-actions';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-actions-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('yapa_act tool', () => {
  it('lists valid actions with input schemas', async () => {
    const listed = await run('yapa_act', { collection: C });
    expect(listed.value.actions.map((action: any) => action.name)).toEqual(['plan.workstream']);
    expect(listed.value.actions[0].input_schema.required).toContain('items');
    expect(listed.text).toContain('input_schema');
  });

  it('invokes plan.workstream and returns the parented tree ids', async () => {
    const created = await run('yapa_act', {
      collection: C,
      action: 'plan.workstream',
      inputs: {
        title: 'PLAN-TOOL-1 action surface',
        items: [{ title: 'Implement the action' }, { title: 'Verify the action', blocked_by: [0] }],
      },
    });
    expect(created.value.status).toBe('done');
    expect(created.value.parent_id).toBe(created.value.task_id);
    expect(created.value.details.parent_id).toBe(created.value.parent_id);
    const view = await getWorkstreamFlow(created.value.parent_id);
    expect(view.implementation).toHaveLength(2);
    expect(Object.keys(view.final).sort()).toEqual(['documentation', 'tests', 'verification']);
  });

  it('does not accept agent-supplied test or review booleans on direct integration', () => {
    const params = tools.get('yapa_task_integrate').parameters.properties;
    expect(params.tests_passed).toBeUndefined();
    expect(params.review_passed).toBeUndefined();
  });
});
