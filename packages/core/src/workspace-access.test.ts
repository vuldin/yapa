import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTask,
  getStore,
  listTasks,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from './index.js';
import { allProjectRoots, type ScopeSettings } from './scope-file.js';
import {
  assertTaskToolWorkspaceAccess,
  assertTaskWorkspaceAccess,
  routeTaskWorkspace,
  sessionMayAccessTaskWorkspace,
  WorkspaceAccessError,
  workspaceFolderForCollection,
} from './workspace-access.js';

let root: string;
let projects: string;
let settings: ScopeSettings;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-workspace-access-'));
  projects = join(root, 'projects');
  mkdirSync(join(projects, 'dsh'), { recursive: true });
  mkdirSync(join(projects, 'yapa'), { recursive: true });
  settings = { project_roots: [projects], customers: [], collection_map: {}, records_elsewhere: [] };
  const scopeFile = join(root, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify(settings));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('workspace task visibility and routing', () => {
  it('finds the workspace folder represented by a collection', () => {
    expect(allProjectRoots(settings)).toEqual([projects]);
    expect(workspaceFolderForCollection('project-yapa', settings)).toBe(join(projects, 'yapa'));
    expect(workspaceFolderForCollection('project-dsh', settings)).toBe(join(projects, 'dsh'));
    expect(workspaceFolderForCollection('global', settings)).toBeUndefined();
  });

  it('keeps workspaces separate unless a grant connects them', () => {
    expect(sessionMayAccessTaskWorkspace('project-dsh', 'project-dsh', { settings })).toBe(true);
    expect(sessionMayAccessTaskWorkspace('project-dsh', 'project-yapa', { settings })).toBe(false);
    expect(sessionMayAccessTaskWorkspace('project-dsh', 'global', { settings })).toBe(true);
    expect(sessionMayAccessTaskWorkspace('project-dsh', 'project-yapa', {
      settings,
      grants: [{ from: 'project-dsh', to: 'project-yapa' }],
    })).toBe(true);
    expect(() => assertTaskWorkspaceAccess('project-dsh', 'project-yapa', { settings }))
      .toThrow(WorkspaceAccessError);
  });

  it('treats a mapped private workspace like any other workspace', () => {
    const privateFolder = join(root, 'private', 'yapa');
    mkdirSync(privateFolder, { recursive: true });
    const withPrivate = {
      ...settings,
      collection_map: { [privateFolder]: 'private-yapa' },
    };
    expect(workspaceFolderForCollection('private-yapa', withPrivate)).toBe(privateFolder);
    expect(sessionMayAccessTaskWorkspace('private-yapa', 'project-dsh', { settings: withPrivate })).toBe(false);
    expect(sessionMayAccessTaskWorkspace('private-yapa', 'project-yapa', { settings: withPrivate })).toBe(false);
    expect(sessionMayAccessTaskWorkspace('private-yapa', 'private-yapa', { settings: withPrivate })).toBe(true);
    // A collection with no workspace folder is not a workspace for this rule.
    expect(sessionMayAccessTaskWorkspace('private-yapa', 'private-unmapped', { settings: withPrivate })).toBe(true);
  });

  it('routes a task from the request and referenced paths, not the session folder', async () => {
    const collections = ['project-dsh', 'project-yapa'];
    const explicit = await routeTaskWorkspace({
      text: `Work in the project-yapa workspace. Source: ${join(projects, 'dsh', '.scratch', 'src')}`,
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(explicit).toMatchObject({ collection: 'project-yapa', routed: true });

    const byPath = await routeTaskWorkspace({
      text: `Fix the README in ${join(projects, 'yapa', 'README.md')}`,
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byPath).toMatchObject({ collection: 'project-yapa', routed: true });

    const fallback = await routeTaskWorkspace({
      text: 'Refactor the parser',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(fallback).toMatchObject({ collection: 'project-dsh', routed: false });
  });

  it('reports ambiguous requests instead of guessing a workspace', async () => {
    const collections = ['project-dsh', 'project-yapa'];
    const byName = await routeTaskWorkspace({
      text: 'Do the work in project-dsh and project-yapa',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byName.ambiguous).toEqual(['project-dsh', 'project-yapa']);

    const byPath = await routeTaskWorkspace({
      text: `Touch ${join(projects, 'dsh', 'a.ts')} and ${join(projects, 'yapa', 'b.ts')}`,
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byPath.ambiguous).toEqual(['project-dsh', 'project-yapa']);
  });

  it('routes from an ordinary project name, task or memory reference, and project docs path', async () => {
    const taskId = await createTask('Update YAPA docs', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-yapa');
    await getStore().addDocument('project-yapa', 'mem-cross-project-1', 'YAPA project ownership rule', { type: 'memory' });
    const collections = ['project-dsh', 'project-yapa'];

    const byProject = await routeTaskWorkspace({
      text: 'Prepare instructions for the YAPA project session',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byProject).toMatchObject({ collection: 'project-yapa', routed: true });
    expect(byProject.reason).toContain('project `yapa`');

    const byTask = await routeTaskWorkspace({
      text: `Merge the new requirement into ${taskId}`,
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byTask).toMatchObject({ collection: 'project-yapa', routed: true });
    expect(byTask.reason).toContain(taskId);

    const byMemory = await routeTaskWorkspace({
      text: 'Follow up on mem-cross-project-1',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byMemory).toMatchObject({ collection: 'project-yapa', routed: true });
    expect(byMemory.reason).toContain('mem-cross-project-1');

    const byDocs = await routeTaskWorkspace({
      text: 'Update yapa/docs/tasks.md for the handoff',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byDocs).toMatchObject({ collection: 'project-yapa', routed: true });

    const byTildePath = await routeTaskWorkspace({
      text: 'Update ~/projects/yapa/docs/tasks.md for the handoff',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byTildePath).toMatchObject({ collection: 'project-yapa', routed: true });
  });

  it('reports an unknown named project instead of defaulting to the session workspace', async () => {
    const route = await routeTaskWorkspace({
      text: 'File this in the frobnicate project',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections: ['project-dsh', 'project-yapa'],
    });
    expect(route).toMatchObject({ collection: 'project-dsh', routed: false, unresolved: ['frobnicate'] });
  });

  it('prefers an explicit workspace declaration over background project mentions', async () => {
    const route = await routeTaskWorkspace({
      text: 'You are working in the YAPA project (workspace project-yapa) on a fresh session. Background: a session in another project (project-dsh) uncovered work that belongs to YAPA.',
      sessionFolder: join(projects, 'yapa'),
      sessionCollection: 'project-yapa',
      settings,
      collections: ['project-dsh', 'project-yapa'],
    });
    expect(route).toMatchObject({ collection: 'project-yapa', routed: true });
    expect(route.ambiguous).toBeUndefined();
    expect(route.reason).toContain('declares workspace `project-yapa`');
  });

  it('handles collection/name declarations and ignores generic prose words', async () => {
    const collections = ['project-dsh', 'project-yapa'];
    const byCollection = await routeTaskWorkspace({
      text: 'File this in collection project-yapa. Do not change the active workspace.',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byCollection).toMatchObject({ collection: 'project-yapa', routed: true });
    expect(byCollection.ambiguous).toBeUndefined();

    const byNamed = await routeTaskWorkspace({
      text: 'Use workspace named "project-yapa" for this work.',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(byNamed).toMatchObject({ collection: 'project-yapa', routed: true });

    const twoDeclarations = await routeTaskWorkspace({
      text: 'Work in workspace project-dsh and then collection project-yapa.',
      sessionFolder: join(projects, 'dsh'),
      settings,
      collections,
    });
    expect(twoDeclarations.ambiguous).toEqual(['project-dsh', 'project-yapa']);
  });

  it('fences task list, search and claim tools by the session workspace', async () => {
    const id = await createTask('Task in YAPA', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-yapa');
    await createTask('Task in DSH', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-dsh');
    await expect(assertTaskToolWorkspaceAccess('yapa_task_list', { collection: 'project-yapa' }, 'project-dsh', { settings }))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(assertTaskToolWorkspaceAccess('yapa_task_next', { collection: 'project-yapa', claim: true }, 'project-dsh', { settings }))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(assertTaskToolWorkspaceAccess('yapa_task_update', { id, status: 'in_progress' }, 'project-dsh', { settings }))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(assertTaskToolWorkspaceAccess('yapa_task_list', { collection: 'project-dsh' }, 'project-dsh', { settings }))
      .resolves.toBeUndefined();
    // Creating a task in another workspace is routed, not fenced.
    await expect(assertTaskToolWorkspaceAccess('yapa_task_create', { collection: 'project-yapa' }, 'project-dsh', { settings }))
      .resolves.toBeUndefined();
  });

  it('scopes task listing by workspace and refuses an explicit other workspace', async () => {
    const dshTask = await createTask('DSH task', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-dsh');
    await createTask('YAPA task', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-yapa');
    const listed = await listTasks({ within: 'project-dsh', includeComplete: true, includeUpcoming: true });
    expect(listed.map(task => task.id)).toEqual([dshTask]);
    await expect(listTasks({ collection: 'project-yapa', within: 'project-dsh' }))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
  });
});
