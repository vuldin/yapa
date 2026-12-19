import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTask,
  getStore,
  getTask,
  listTasks,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
let dsh: string;
let yapa: string;
const tools = new Map<string, any>();

const execIn = (cwd: string, id = 'session-workspace') => ({
  signal: new AbortController().signal,
  agent: { id, session: { header: { cwd } } },
}) as any;

const run = async (name: string, args: Record<string, any>, ex: any) => {
  const def = tools.get(name);
  const value = await def.execute(args, ex);
  return { value, text: def.output.render(args, value)[0].text as string };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-workspace-routing-'));
  const projects = join(dir, 'projects');
  dsh = join(projects, 'dsh');
  yapa = join(projects, 'yapa');
  mkdirSync(dsh, { recursive: true });
  mkdirSync(yapa, { recursive: true });
  const scopeFile = join(dir, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [projects] }));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(dir, 'store')));
  await getStore().addDocument('project-dsh', 'seed-dsh', 'seed', { type: 'note' });
  await getStore().addDocument('project-yapa', 'seed-yapa', 'seed', { type: 'note' });
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH task workspace routing and visibility', () => {
  it('routes a task from a project-dsh session into the referenced project-yapa workspace', async () => {
    const created = await run('yapa_task_create', {
      title: 'Port claim changes',
      notes: `Work in the project-yapa workspace. Source: ${join(dsh, '.scratch', 'src')}`,
      status: 'proposed',
    }, execIn(dsh));
    expect(created.value).toMatchObject({ created: true, workspace: 'project-yapa', workspace_routed: true });
    expect(created.text).toContain('in workspace project-yapa (routed from the request)');
    expect((await getTask(created.value.id))?.collection).toBe('project-yapa');
  });

  it('defaults to the session workspace when the request names no other workspace', async () => {
    const created = await run('yapa_task_create', {
      title: 'Fix the local parser',
      notes: 'No other workspace is referenced.',
      status: 'proposed',
    }, execIn(dsh));
    expect(created.value).toMatchObject({ created: true, workspace: 'project-dsh' });
    expect(created.value.workspace_routed).toBeUndefined();
  });

  it('refuses to list or claim tasks in another workspace from a project-dsh session', async () => {
    const yapaTask = await createTask(
      'YAPA task',
      { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' },
      'project-yapa',
    );
    await expect(run('yapa_task_list', { collection: 'project-yapa' }, execIn(dsh)))
      .rejects.toThrow(/not visible from this session's workspace/);
    await expect(run('yapa_task_next', { collection: 'project-yapa', claim: true }, execIn(dsh)))
      .rejects.toThrow(/not visible from this session's workspace/);
    await expect(run('yapa_task_update', { id: yapaTask, status: 'in_progress' }, execIn(dsh)))
      .rejects.toThrow(/not visible from this session's workspace/);
    // The session's own workspace remains usable.
    await expect(run('yapa_task_list', { collection: 'project-dsh' }, execIn(dsh))).resolves.toBeTruthy();
  });

  it('asks instead of creating when the request spans two workspaces', async () => {
    const before = (await listTasks({ collection: 'project-yapa', includeComplete: true })).length;
    await expect(run('yapa_task_create', {
      title: 'Cross-workspace work',
      notes: `Touch ${join(dsh, 'a.ts')} and ${join(yapa, 'b.ts')}`,
      status: 'proposed',
    }, execIn(dsh))).rejects.toThrow(/ambiguous/i);
    expect((await listTasks({ collection: 'project-yapa', includeComplete: true })).length).toBe(before);
  });
});
