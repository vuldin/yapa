import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from './config.js';
import { createLocalStore, resetStore, setStore, getOrCreateCollection } from './store/index.js';
import { vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  autoProjectCollection, editScopeSettings, ensureAutoScope, importLegacyScope, mayCreateSharedFrom, readScopeSettings,
  ScopeFileError, scopeFileVersion, SharedCollectionNotAllowedError, sessionFolder,
} from './scope-file.js';
import { captureNudge, checkFollowUpCollections } from './tasks/close.js';
import { runScopeAction } from './scope.js';
import { assertMayCreateCollection, addLeftCollection, resolveWriteCollection } from './sync/sentinel.js';
import { storeMemory } from './memory/store.js';
import { createTask } from './tasks/create.js';

let dir: string;
let file: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-scope-file-'));
  setStore(createLocalStore(join(dir, 'store')));
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});
let n = 0;
beforeEach(() => {
  file = join(dir, `scope-${++n}.json`);
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: file }));
});

describe('the scope file', () => {
  it('is empty when missing, and edits create it with tidy, sorted entries', async () => {
    expect(readScopeSettings()).toEqual({ project_roots: [], customers: [], collection_map: {}, records_elsewhere: [] });
    await editScopeSettings({ op: 'add_root', dir: '~/work/' });
    await editScopeSettings({ op: 'add_root', dir: 'sub/../projects', }, { base: '/srv' });
    await editScopeSettings({ op: 'add_customer', name: ' globex ' });
    const r = await editScopeSettings({ op: 'map', dir: '/srv/acme/', collection: 'private-acme' });
    expect(r.changed).toBe(true);
    expect(readScopeSettings()).toEqual({
      project_roots: [`${homedir()}/work`, '/srv/projects'].sort(),
      customers: ['globex'],
      collection_map: { '/srv/acme': 'private-acme' },
      records_elsewhere: [],
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(readScopeSettings());
  });

  it('reports no change for a repeated add or a missing remove', async () => {
    expect((await editScopeSettings({ op: 'add_root', dir: '/srv/p' })).changed).toBe(true);
    expect((await editScopeSettings({ op: 'add_root', dir: '/srv/p/' })).changed).toBe(false);
    expect((await editScopeSettings({ op: 'remove_root', dir: '/srv/q' })).changed).toBe(false);
    expect((await editScopeSettings({ op: 'unmap', dir: '/srv/q' })).changed).toBe(false);
    expect((await editScopeSettings({ op: 'remove_root', dir: '/srv/p' })).changed).toBe(true);
    expect(readScopeSettings().project_roots).toEqual([]);
  });

  it('sees a change made by another process on the next read', async () => {
    writeFileSync(file, JSON.stringify({ project_roots: ['/a'] }));
    expect(readScopeSettings().project_roots).toEqual(['/a']);
    writeFileSync(file, JSON.stringify({ project_roots: ['/b'] }));
    expect(readScopeSettings().project_roots).toEqual(['/b']);
  });

  it('treats an invalid file as no rules when reading, and refuses to edit it', async () => {
    writeFileSync(file, '{"project_roots": "/srv"');
    expect(readScopeSettings()).toEqual({ project_roots: [], customers: [], collection_map: {}, records_elsewhere: [] });
    expect(() => readScopeSettings({ strict: true })).toThrow(ScopeFileError);
    await expect(editScopeSettings({ op: 'add_root', dir: '/srv' })).rejects.toThrow(/not valid JSON/);
    writeFileSync(file, JSON.stringify({ project_roots: ['relative/dir'] }));
    expect(() => readScopeSettings({ strict: true })).toThrow(/must be an absolute path/);
    writeFileSync(file, JSON.stringify({ records_elsewhere: 'private-a' }));
    expect(() => readScopeSettings({ strict: true })).toThrow(/"records_elsewhere" must be a list/);
    writeFileSync(file, JSON.stringify({ records_elsewhere: ['no spaces allowed'] }));
    expect(() => readScopeSettings({ strict: true })).toThrow(/in records_elsewhere is not a valid collection name/);
    writeFileSync(file, JSON.stringify({ records_elsewhere: ['private-b', ' private-a', 'private-b'] }));
    expect(readScopeSettings({ strict: true }).records_elsewhere).toEqual(['private-a', 'private-b']);
  });

  it('refuses invalid names, and warns about a mapped name that looks private but syncs', async () => {
    await expect(editScopeSettings({ op: 'map', dir: '/srv/a', collection: 'x' })).rejects.toThrow(/not a valid collection name/);
    await expect(editScopeSettings({ op: 'add_customer', name: 'a/b' })).rejects.toThrow(/not a folder name/);
    const r = await editScopeSettings({ op: 'map', dir: '/srv/a', collection: 'Private-acme' });
    expect(r.warning).toMatch(/"Private-acme" is a shared collection name and syncs/);
  });
});

describe('automatic workspace scopes', () => {
  it('names a scope from the workspace folder, within the collection-name rules', () => {
    expect(autoProjectCollection('/home/u/projects/yapa')).toBe('private-yapa');
    expect(autoProjectCollection('/home/u/projects/yapa', 'project')).toBe('project-yapa');
    expect(autoProjectCollection('/home/u/projects/My Project')).toBe('private-My-Project');
    expect(autoProjectCollection('/home/u/projects/.hidden')).toBeUndefined();
    expect(autoProjectCollection('/home/u/projects/---')).toBeUndefined();
    expect(autoProjectCollection('/')).toBeUndefined();
    expect(autoProjectCollection(undefined)).toBeUndefined();
    const long = `private-${'a'.repeat(100)}`;
    expect(autoProjectCollection(`/home/u/projects/${'a'.repeat(100)}`)!.length).toBeLessThanOrEqual(63);
    expect(autoProjectCollection(`/home/u/projects/${'a'.repeat(100)}`)).not.toBe(long);
  });

  it('adds a local-only mapping when no rule covers the folder, and detectCollection then uses it', async () => {
    const workspace = join(dir, 'workspaces', 'yapa');
    const r = await ensureAutoScope(workspace);
    expect(r).toMatchObject({ changed: true, collection: 'private-yapa' });
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'private-yapa' });
    expect((await ensureAutoScope(workspace)).changed).toBe(false);
    const { detectCollection } = await import('./scope.js');
    expect(await detectCollection(join(workspace, 'src'))).toMatchObject({ collection: 'private-yapa', mapped: true });
    expect(mayCreateSharedFrom(workspace, 'project-yapa')).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).collection_map).toEqual({ [workspace]: 'private-yapa' });
  });

  it('keeps an out-of-root folder private while an in-root folder stays a shared project, and a user mapping still overrides', async () => {
    const { detectCollection } = await import('./scope.js');
    await editScopeSettings({ op: 'add_root', dir: join(dir, 'projects') });
    const inRoot = join(dir, 'projects', 'api');
    const outside = join(dir, 'elsewhere', 'general');

    expect((await ensureAutoScope(inRoot)).changed).toBe(false);
    expect(await detectCollection(inRoot)).toEqual({ collection: 'project-api' });
    expect(mayCreateSharedFrom(inRoot, 'project-api')).toBe(true);

    expect(await ensureAutoScope(outside)).toMatchObject({ changed: true, collection: 'private-general' });
    expect(await detectCollection(outside)).toMatchObject({ collection: 'private-general', mapped: true });
    expect(mayCreateSharedFrom(outside, 'project-general')).toBe(false);

    await editScopeSettings({ op: 'map', dir: outside, collection: 'project-general' });
    expect((await ensureAutoScope(outside)).changed).toBe(false);
    expect(await detectCollection(outside)).toMatchObject({ collection: 'project-general', mapped: true });
    expect(mayCreateSharedFrom(outside, 'project-general')).toBe(true);
  });

  it('leaves folders covered by explicit rules, and the home/root folders, alone', async () => {
    const workspace = join(dir, 'workspaces', 'yapa');
    await editScopeSettings({ op: 'map', dir: workspace, collection: 'private-yapa' });
    expect((await ensureAutoScope(workspace)).changed).toBe(false);
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'private-yapa' });

    const rooted = join(dir, 'projects', 'dsh');
    await editScopeSettings({ op: 'add_root', dir: join(dir, 'projects') });
    expect((await ensureAutoScope(rooted)).changed).toBe(false);
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'private-yapa' });

    expect((await ensureAutoScope(homedir())).changed).toBe(false);
    expect((await ensureAutoScope('/')).changed).toBe(false);
    expect((await ensureAutoScope(join(dir, '.hidden'))).changed).toBe(false);
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'private-yapa' });
  });

  it('does not rewrite an invalid scope file', async () => {
    writeFileSync(file, '{"project_roots": "/srv"');
    const before = readFileSync(file, 'utf8');
    expect((await ensureAutoScope(join(dir, 'workspaces', 'yapa'))).changed).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('can force a host folder to global even under a project root, while an explicit mapping still wins', async () => {
    const workspace = join(dir, 'Documents', 'deepseek-harness', 'default-workspace');
    await editScopeSettings({ op: 'add_root', dir: join(dir, 'Documents') });
    expect((await ensureAutoScope(workspace)).changed).toBe(false);
    expect((await ensureAutoScope(workspace, { collection: 'global' })).collection).toBe('global');
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'global' });

    await editScopeSettings({ op: 'map', dir: workspace, collection: 'private-notes' });
    expect((await ensureAutoScope(workspace, { collection: 'global' })).changed).toBe(false);
    expect(readScopeSettings().collection_map).toEqual({ [workspace]: 'private-notes' });
  });
});

describe('which folders may create a new shared collection', () => {
  beforeEach(async () => {
    await editScopeSettings({ op: 'add_root', dir: '/home/u/projects' });
    await editScopeSettings({ op: 'map', dir: '/home/u/work/acme', collection: 'project-acme' });
    await editScopeSettings({ op: 'map', dir: '/home/u/projects/acme-notes', collection: 'private-acme' });
  });

  it('a folder at or under a project root may create any; a mapped folder only its own', () => {
    expect(mayCreateSharedFrom('/home/u/projects', 'customer-globex')).toBe(true);
    expect(mayCreateSharedFrom('/home/u/projects/api/src', 'project-other')).toBe(true);
    expect(mayCreateSharedFrom('/home/u/projects-old/api', 'project-api')).toBe(false);
    expect(mayCreateSharedFrom('/home/u/work/acme/src', 'project-acme')).toBe(true);
    expect(mayCreateSharedFrom('/home/u/work/acme/src', 'project-other')).toBe(false);
    // project-acme is mapped to a project folder, so another session may create it.
    expect(mayCreateSharedFrom('/home/u', 'project-acme')).toBe(true);
    expect(mayCreateSharedFrom('/home/u', 'project-other')).toBe(false);
    expect(mayCreateSharedFrom('/home/u', 'private-anything')).toBe(true);
    expect(mayCreateSharedFrom('/home/u', 'global')).toBe(true);
  });

  it('writes from a session outside them are refused, before anything is written', async () => {
    const folder = '/home/u';
    await expect(resolveWriteCollection('project-newthing', { folder })).rejects.toBeInstanceOf(SharedCollectionNotAllowedError);
    await expect(resolveWriteCollection('project-newthing', { folder })).rejects.toThrow(/use a local-only collection such as "private-newthing"/i);
    expect((await resolveWriteCollection('private-newthing', { folder })).collection).toBe('private-newthing');
    expect((await resolveWriteCollection('project-newthing', { folder: '/home/u/projects/x' })).collection).toBe('project-newthing');
    expect((await resolveWriteCollection('project-newthing')).collection).toBe('project-newthing');
  });

  it('a shared collection that already exists here, or one this machine left, is never refused', async () => {
    await getOrCreateCollection('project-existing');
    await expect(assertMayCreateCollection('project-existing', '/home/u')).resolves.toBeUndefined();
    await addLeftCollection('project-gone');
    await expect(assertMayCreateCollection('project-gone', '/home/u')).resolves.toBeUndefined();
    await expect(assertMayCreateCollection('project-unknown', '/home/u')).rejects.toBeInstanceOf(SharedCollectionNotAllowedError);
  });

  it('background writes (no folder) are not checked: they go to the folder\'s own collection', async () => {
    const r = await storeMemory('a captured note', { collection: 'project-captured' });
    expect(r.ids.length).toBe(1);
    expect(await createTask('a task', {}, 'project-captured-tasks')).toMatch(/^tester-/);
  });

  it('allowing a folder takes effect on the next write', async () => {
    await expect(resolveWriteCollection('project-later', { folder: '/srv/later/x' })).rejects.toBeInstanceOf(SharedCollectionNotAllowedError);
    await editScopeSettings({ op: 'add_root', dir: '/srv/later' });
    expect((await resolveWriteCollection('project-later', { folder: '/srv/later/x' })).collection).toBe('project-later');
  });
});

describe('runScopeAction (the scope tools)', () => {
  it('shows the rules and what they mean for the session folder, and edits relative to it', async () => {
    let r = await runScopeAction({ action: 'show' }, '/home/u');
    expect(r.text).toMatch(/project_roots: \(none: every folder is "global", and no new shared collection can be created\)/);
    expect(r.text).toMatch(/\/home\/u: collection global; it may not create new shared collections/);
    r = await runScopeAction({ action: 'add_root', dir: 'projects' }, '/home/u');
    expect(r.text).toMatch(/^Added project root \/home\/u\/projects: /);
    r = await runScopeAction({ action: 'add_root', dir: '/home/u/projects' }, '/home/u');
    expect(r.text).toMatch(/^\/home\/u\/projects was already a project root\./);
    r = await runScopeAction({ action: 'show' }, '/home/u/projects/api');
    expect(r.text).toMatch(/collection project-api; it may create new shared collections/);
    r = await runScopeAction({ action: 'map', dir: '/home/u/work/acme', collection: 'project-acme' }, '/home/u');
    expect(r.text).toMatch(/Mapped \/home\/u\/work\/acme → project-acme\./);
    expect((await runScopeAction({ action: 'show' }, '/home/u/work/acme')).text).toMatch(/may create only its mapped shared collection, project-acme/);
    await expect(runScopeAction({ action: 'map', dir: '/x' }, '/home/u')).rejects.toThrow(/map needs a collection/);
  });
});

describe('sessionFolder', () => {
  it('is Claude Code\'s project folder when set, else the process folder', () => {
    expect(sessionFolder({ CLAUDE_PROJECT_DIR: '/home/u/projects/api/' })).toBe('/home/u/projects/api');
    expect(sessionFolder({})).toBe(process.cwd());
  });
});

describe('moving the old options into the scope file', () => {
  it('imports option strings once, while the file does not exist, skipping invalid entries', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const wrote = importLegacyScope({
        project_roots: '~/work/, /srv/projects:relative/dir',
        customers: 'acme, globex',
        collection_map: '~/work/acme=private-acme;\n/srv/a:b,c=private-ab;typo;/srv/x=y',
      });
      expect(wrote).toBe(true);
      expect(readScopeSettings()).toEqual({
        project_roots: [`${homedir()}/work`, '/srv/projects'].sort(),
        customers: ['acme', 'globex'],
        collection_map: { [`${homedir()}/work/acme`]: 'private-acme', '/srv/a:b,c': 'private-ab' },
        records_elsewhere: [],
      });
      const said = err.mock.calls.map(c => String(c[0])).join('');
      expect(said).toMatch(/Moved your folder rules .* into .*scope-\d+\.json/);
      expect(said).toMatch(/Skipped: relative\/dir, typo, \/srv\/x=y\./);
    } finally {
      err.mockRestore();
    }
  });

  it('never touches an existing file, and warns that the old options are ignored', async () => {
    await editScopeSettings({ op: 'add_root', dir: '/srv/kept' });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(importLegacyScope({ project_roots: ['/srv/old'], collection_map: ['/srv/old/a=private-a'] })).toBe(false);
      expect(readScopeSettings()).toEqual({ project_roots: ['/srv/kept'], customers: [], collection_map: {}, records_elsewhere: [] });
      expect(err.mock.calls.map(c => String(c[0])).join('')).toMatch(/still set but no longer read/);
    } finally {
      err.mockRestore();
    }
  });

  it('writes nothing when there is nothing to move', () => {
    expect(importLegacyScope({ project_roots: '', customers: undefined, collection_map: [] })).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
});

describe('scopeFileVersion', () => {
  it('changes with every edit, so a cached detection can tell it is stale', async () => {
    expect(scopeFileVersion()).toBe('missing');
    await editScopeSettings({ op: 'add_root', dir: '/srv/a' });
    const v1 = scopeFileVersion();
    await editScopeSettings({ op: 'add_root', dir: '/srv/b' });
    expect(scopeFileVersion()).not.toBe(v1);
  });
});

describe('closing a task from a folder outside every root', () => {
  it('refuses a follow-up in a new shared collection before anything is written', async () => {
    await editScopeSettings({ op: 'add_root', dir: '/home/u/projects' });
    await expect(checkFollowUpCollections([{ title: 'x', collection: 'project-fresh' }], '/home/u')).rejects.toBeInstanceOf(SharedCollectionNotAllowedError);
    await expect(checkFollowUpCollections([{ title: 'x' }, { title: 'y', collection: 'private-fresh' }], '/home/u')).resolves.toBeUndefined();
  });

  it('a close that recorded only follow-ups gets no "nothing was recorded" nudge', () => {
    expect(captureNudge('t-1', {}, { memories: [], follow_ups: ['t-2'] })).toBeUndefined();
    expect(captureNudge('t-1', {}, { memories: [], follow_ups: [] })).toMatch(/Nothing was recorded for t-1/);
  });
});
