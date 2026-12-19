import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  readWorkspaceGrants,
  recordWorkspaceGrant,
  resetConfig,
  resetStore,
  sessionMayAccessTaskWorkspace,
  setConfig,
  setStore,
  workspaceAccessTargets,
  workspaceGrantsFile,
  workspaceWritableRoots,
} from './index.js';

let root: string;
let projects: string;
let settings: { project_roots: string[]; customers: string[]; collection_map: Record<string, string>; records_elsewhere: string[] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-workspace-grants-'));
  projects = join(root, 'projects');
  mkdirSync(join(projects, 'dsh'), { recursive: true });
  mkdirSync(join(projects, 'yapa'), { recursive: true });
  const scopeFile = join(root, 'scope.json');
  settings = { project_roots: [projects], customers: [], collection_map: {}, records_elsewhere: [] };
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

describe('persisted workspace grants', () => {
  it('records a person-approved grant, persists it, and applies it to task visibility', () => {
    expect(readWorkspaceGrants()).toEqual([]);
    const grant = recordWorkspaceGrant({
      workspace: 'project-dsh',
      writable_roots: [join(projects, 'dsh')],
      can_access: ['project-yapa'],
      approved_by: 'vuldin',
      approved_at: 1_800_000_000,
    });
    expect(grant).toMatchObject({
      workspace: 'project-dsh',
      writable_roots: [join(projects, 'dsh')],
      can_access: ['project-yapa'],
      approved_by: 'vuldin',
    });
    expect(workspaceGrantsFile()).toBe(join(root, 'workspace-grants.json'));
    expect(JSON.parse(readFileSync(workspaceGrantsFile(), 'utf8'))).toHaveLength(1);
    expect(workspaceWritableRoots('project-dsh')).toEqual([join(projects, 'dsh')]);
    expect(workspaceAccessTargets('project-dsh')).toEqual(['project-yapa']);
    expect(sessionMayAccessTaskWorkspace('project-dsh', 'project-yapa', { settings })).toBe(true);
    expect(sessionMayAccessTaskWorkspace('project-yapa', 'project-dsh', { settings })).toBe(false);
  });

  it('requires a person to approve a grant and merges later fields', () => {
    expect(() => recordWorkspaceGrant({ workspace: 'project-dsh', approved_by: '  ' })).toThrow(/person approves/i);
    recordWorkspaceGrant({ workspace: 'project-dsh', can_access: ['project-yapa'], approved_by: 'vuldin' });
    const updated = recordWorkspaceGrant({
      workspace: 'project-dsh',
      writable_roots: [projects],
      approved_by: 'vuldin',
    });
    expect(updated.can_access).toEqual(['project-yapa']);
    expect(updated.writable_roots).toEqual([projects]);
  });
});
