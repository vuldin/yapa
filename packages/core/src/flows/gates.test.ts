import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from '../tasks/create.js';
import { addDependency } from '../tasks/dependencies.js';
import { nextTasks } from '../tasks/next.js';
import { getTask, updateTask } from '../tasks/update.js';
import { TaskDependencyError } from '../tasks/status.js';
import { attachImplementationChild, ensureWorkstreamFlow } from './workstream.js';

let root: string;
let storeDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-flow-gates-'));
  storeDir = join(root, 'store');
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: storeDir, YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' };

describe('flow task gates', () => {
  it('does not offer final flow children while the workstream is still in plan', async () => {
    const C = 'private-gate-plan';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Plan-gated flow', key: 'gate-plan' });
    const finalIds = Object.values(flow.final);
    const before = await nextTasks({ collection: C });
    for (const id of finalIds) {
      expect(before.ready.map(t => t.id)).not.toContain(id);
      expect(before.skipped.find(s => s.id === id)?.reason).toContain('flow plan');
    }

    const impl = await createTask('First implementation', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    const after = await nextTasks({ collection: C });
    expect(after.ready.map(t => t.id)).toContain(impl);
    for (const id of finalIds) {
      expect(after.ready.map(t => t.id)).not.toContain(id);
      expect(after.skipped.find(s => s.id === id)?.reason).toContain('waiting on');
    }
  });

  it('refuses to complete a program parent while required children are open', async () => {
    const C = 'private-gate-parent';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Parent gate', key: 'gate-parent' });
    const impl = await createTask('Open implementation', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    await expect(updateTask(flow.parentId, { status: 'complete' })).rejects.toThrow(TaskDependencyError);
    expect((await getTask(flow.parentId))?.metadata.status).toBe('pending');
  });

  it('warns for an ordinary task with open dependencies, and refuses in strict mode', async () => {
    const C = 'private-gate-ordinary';
    const a = await createTask('Parent task', DOR, C);
    const b = await createTask('Open prerequisite', DOR, C);
    await addDependency(a, b);
    const warned = await updateTask(a, { status: 'complete' });
    expect(warned.dependencyWarning).toContain(b);
    expect((await getTask(a))?.metadata.status).toBe('complete');

    const c = await createTask('Strict parent', DOR, C);
    const d = await createTask('Strict prerequisite', DOR, C);
    await addDependency(c, d);
    const previous = getConfig();
    setConfig({ ...previous, TASK_DEPENDENCY_STRICT: true });
    try {
      await expect(updateTask(c, { status: 'complete' })).rejects.toThrow(TaskDependencyError);
      expect((await getTask(c))?.metadata.status).toBe('pending');
      await updateTask(d, { status: 'complete' });
      await expect(updateTask(c, { status: 'complete' })).resolves.toMatchObject({ id: c });
    } finally {
      setConfig(previous);
    }
  });
});
