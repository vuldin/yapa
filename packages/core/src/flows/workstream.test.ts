import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from '../tasks/create.js';
import { addDependency } from '../tasks/dependencies.js';
import { listTasks } from '../tasks/list.js';
import { getTask, updateTask } from '../tasks/update.js';
import { TaskFlowError } from '../tasks/status.js';
import {
  attachImplementationChild, ensureWorkstreamFlow, FlowError, getWorkstreamFlow, workstreamOpenChildren,
  workstreamParentsOfTask,
} from './workstream.js';

let root: string;
let storeDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-workstream-'));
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

describe('workstream flows', () => {
  it('creates a program parent with required final children and ordering edges', async () => {
    const C = 'private-flow-create';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Simplify the thing', key: 'sess-1', createdBySession: 'sess-1' });
    expect(flow.created).toBe(true);
    expect(flow.phase).toBe('plan');
    expect(Object.keys(flow.final).sort()).toEqual(['documentation', 'tests', 'verification']);
    expect(flow.implementation).toEqual([]);

    const parent = await getTask(flow.parentId);
    expect(parent?.metadata).toMatchObject({ program: true, flow_kind: 'workstream', flow_key: 'sess-1', flow_phase: 'plan' });
    expect(parent?.metadata.depends_on).toEqual(expect.arrayContaining([
      flow.final.documentation, flow.final.tests, flow.final.verification,
    ]));

    for (const role of ['documentation', 'tests', 'verification'] as const) {
      const child = await getTask(flow.final[role]!);
      expect(child?.metadata).toMatchObject({ flow_kind: 'workstream', flow_role: role, status: 'pending' });
      expect(child?.metadata.value).toBeTruthy();
      expect(child?.metadata.acceptance).toBeTruthy();
      expect(child?.metadata.size_hint).toBeTruthy();
    }
    const verification = await getTask(flow.final.verification!);
    expect(verification?.metadata.depends_on).toEqual(expect.arrayContaining([
      flow.final.documentation, flow.final.tests,
    ]));
  });

  it('treats a program parent made by hand as plain: no brief, no final children, execute phase (vuldin-884)', async () => {
    const C = 'private-flow-plain';
    const parent = await createTask('Hand-made program', { ...DOR, program: true }, C);
    const child = await createTask('A child', DOR, C);
    await addDependency(parent, child);
    const view = await getWorkstreamFlow(parent);
    expect(view).toMatchObject({ plain: true, phase: 'execute', missing_brief: [], final: {}, children: [child] });
    // A real workstream flow is never plain.
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Real flow', key: 'plain-vs-flow' });
    expect((await getWorkstreamFlow(flow.parentId)).plain).toBe(false);
  });

  it('is idempotent by flow key', async () => {
    const C = 'private-flow-idempotent';
    const first = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Idempotent workstream', key: 'sess-2' });
    const countAfterFirst = (await listTasks({ collection: C, includeComplete: true })).length;
    const second = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Idempotent workstream', key: 'sess-2' });
    expect(second.created).toBe(false);
    expect(second.parentId).toBe(first.parentId);
    expect(second.final).toEqual(first.final);
    expect((await listTasks({ collection: C, includeComplete: true })).length).toBe(countAfterFirst);

    // A completed flow with the same key is still the same durable flow, not a
    // new duplicate parent.
    for (const id of Object.values(first.final)) await updateTask(id!, { status: 'complete' });
    await updateTask(first.parentId, { status: 'complete' });
    const countAfterComplete = (await listTasks({ collection: C, includeComplete: true })).length;
    const third = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Idempotent workstream', key: 'sess-2' });
    expect(third.created).toBe(false);
    expect(third.parentId).toBe(first.parentId);
    expect((await listTasks({ collection: C, includeComplete: true })).length).toBe(countAfterComplete);
  });

  it('reuses a legacy tag-only program parent by flow key', async () => {
    const C = 'private-flow-legacy-key';
    const first = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Legacy flow', key: 'legacy-flow' });
    await updateTask(first.parentId, { program: false, flow_kind: undefined });
    expect((await getTask(first.parentId))?.metadata.program).toBe(false);
    expect((await getTask(first.parentId))?.metadata.flow_kind).toBeUndefined();

    const second = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Legacy flow', key: 'legacy-flow' });
    expect(second.created).toBe(false);
    expect(second.parentId).toBe(first.parentId);
    expect(second.final).toEqual(first.final);
    expect((await getTask(first.parentId))?.metadata).toMatchObject({ program: true, flow_kind: 'workstream' });
  });

  it('attaches implementation children to the parent and final children and leaves the plan phase', async () => {
    const C = 'private-flow-attach';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Attach implementation', key: 'sess-3' });
    const impl = await createTask('Implement part', DOR, C);

    const view = await attachImplementationChild(flow.parentId, impl);
    expect(view.phase).toBe('execute');
    expect(view.implementation).toContain(impl);
    const parent = await getTask(flow.parentId);
    expect(parent?.metadata.depends_on).toContain(impl);
    for (const role of ['documentation', 'tests', 'verification'] as const) {
      const child = await getTask(flow.final[role]!);
      expect(child?.metadata.depends_on).toContain(impl);
    }
    expect((await getTask(impl))?.metadata).toMatchObject({ flow_kind: 'workstream', flow_role: 'implementation' });
    expect((await workstreamParentsOfTask(impl)).map(t => t.id)).toContain(flow.parentId);
    expect((await workstreamParentsOfTask(flow.final.documentation!)).map(t => t.id)).toContain(flow.parentId);

    // Idempotent attach: no duplicate edges.
    const again = await attachImplementationChild(flow.parentId, impl);
    expect(again.children.filter(id => id === impl)).toHaveLength(1);
    expect((await getTask(flow.parentId))?.metadata.depends_on.filter((id: string) => id === impl)).toHaveLength(1);
    expect((await workstreamOpenChildren(flow.parentId)).sort()).toEqual([...view.children].sort());
  });

  it('rejects cycles and final children attached as implementation', async () => {
    const C = 'private-flow-reject';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Reject invalid attachments', key: 'sess-4' });
    const child = await createTask('Would cycle', DOR, C);
    await addDependency(child, flow.parentId);
    await expect(attachImplementationChild(flow.parentId, child)).rejects.toThrow(FlowError);
    expect((await getTask(flow.parentId))?.metadata.depends_on ?? []).not.toContain(child);

    await expect(attachImplementationChild(flow.parentId, flow.final.documentation!)).rejects.toThrow(/required documentation/);
  });

  it('adopts an existing open task from another flow as an implementation child', async () => {
    const C = 'private-flow-adopt';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Adopt existing work', key: 'adopt-1' });
    const existing = await createTask('Existing change work', DOR, C);
    await updateTask(existing, { flow_kind: 'change', flow_key: 'dsh:some-session:message-1' });

    const view = await attachImplementationChild(flow.parentId, existing);
    expect(view.phase).toBe('execute');
    expect(view.implementation).toContain(existing);
    const adopted = (await getTask(existing))!.metadata;
    expect(adopted).toMatchObject({ flow_kind: 'workstream', flow_role: 'implementation' });
    expect(adopted.flow_key).toBeUndefined();
  });

  it('rejects cross-flow adoption, program children, self/missing ids and invalid flow fields', async () => {
    const C = 'private-flow-guards';
    const first = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'First flow', key: 'guard-1' });
    const second = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Second flow', key: 'guard-2' });
    const child = await createTask('Belongs to first', DOR, C);
    await attachImplementationChild(first.parentId, child);
    await expect(attachImplementationChild(second.parentId, child)).rejects.toThrow(/already belongs/);

    await expect(attachImplementationChild(first.parentId, second.parentId)).rejects.toThrow(/program parent/);
    await expect(attachImplementationChild(first.parentId, first.parentId)).rejects.toThrow(/own implementation child/);
    await expect(attachImplementationChild('missing-parent', child)).rejects.toThrow(/not found/);
    await expect(attachImplementationChild(first.parentId, 'missing-child')).rejects.toThrow(/not found/);
    await expect(ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: '  ' })).rejects.toThrow(FlowError);
    await expect(createTask('bad flow phase', { ...DOR, flow_phase: 'verify' as any }, C)).rejects.toThrow(TaskFlowError);
    await expect(updateTask(child, { flow_role: 'bogus' as any })).rejects.toThrow(TaskFlowError);
  });

  it('links duplicate final-role children to new implementation children without counting them as implementation', async () => {
    const C = 'private-flow-duplicate-final';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Duplicate final role', key: 'sess-5' });
    const extraDocs = await createTask('Extra documentation', { ...DOR, flow_kind: 'workstream', flow_role: 'documentation' }, C);
    await addDependency(flow.parentId, extraDocs);
    const impl = await createTask('Implementation child', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    expect((await getTask(extraDocs))?.metadata.depends_on).toContain(impl);
    expect((await getWorkstreamFlow(flow.parentId)).implementation).not.toContain(extraDocs);
  });

  it('reopens completed final children when a new required implementation child is attached', async () => {
    const C = 'private-flow-late-child';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Late child flow', key: 'sess-6' });
    await updateTask(flow.final.documentation!, { status: 'complete' });
    await updateTask(flow.final.tests!, { status: 'complete' });
    await updateTask(flow.final.verification!, { status: 'complete' });
    const late = await createTask('Late required implementation', DOR, C);
    await attachImplementationChild(flow.parentId, late);
    for (const role of ['documentation', 'tests', 'verification'] as const) {
      const t = await getTask(flow.final[role]!);
      expect(t?.metadata.status).toBe('pending');
      expect(t?.metadata.depends_on).toContain(late);
    }
    const verification = await getTask(flow.final.verification!);
    expect(verification?.metadata.depends_on).toEqual(expect.arrayContaining([
      flow.final.documentation, flow.final.tests, late,
    ]));
  });

  it('refuses to read a non-flow task as a flow', async () => {
    const C = 'private-flow-not';
    const ordinary = await createTask('Ordinary task', DOR, C);
    await expect(getWorkstreamFlow(ordinary)).rejects.toThrow(FlowError);
  });
});
