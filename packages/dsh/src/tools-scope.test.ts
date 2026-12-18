import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, createLocalStore, getActiveProjectSpec, getDocumentsByFilter, listCollections, resetConfig, resetStore, setConfig, setStore } from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, any>();
const execIn = (cwd: string) => ({ signal: new AbortController().signal, agent: { id: 'a1', session: { header: { cwd } } } }) as any;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-scope-'));
  writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json') }));
  setStore(createLocalStore(join(dir, 'store')));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH tools judge the session\'s folder (its header cwd)', () => {
  it('a session outside every project root cannot create a shared collection', async () => {
    const outside = execIn(join(dir, 'home'));
    await expect(tools.get('yapa_memory_store').execute({ content: 'x', collection: 'customer-newco' }, outside))
      .rejects.toThrow(/Refused: "customer-newco" does not exist here/);
    await expect(tools.get('yapa_collection_create').execute({ name: 'customer-newco' }, outside)).rejects.toThrow(/Refused/);
    expect((await listCollections()).map(c => c.name)).not.toContain('customer-newco');
    expect((await tools.get('yapa_scope').execute({ action: 'show' }, outside)).text).toMatch(/may not create new shared collections/);
  });

  it('a collection marked as keeping its records elsewhere stores a kind as a note', async () => {
    const here = execIn(join(dir, 'home'));
    expect((await tools.get('yapa_scope').execute({ action: 'add_records_elsewhere', collection: 'private-recs' }, here)).text).toMatch(/now keeps its records elsewhere/);
    const r = await tools.get('yapa_memory_store').execute({ content: 'the recs cap is 4 MB', collection: 'private-recs', kind: 'finding' }, here);
    expect(r.label).toBeUndefined();
    expect(r.kept_as_note).toMatch(/^Kept as a note, without the kind finding/);
    await tools.get('yapa_scope').execute({ action: 'remove_records_elsewhere', collection: 'private-recs' }, here);
  });

  it('a session under a project root can', async () => {
    const inside = execIn(join(dir, 'projects', 'newco'));
    expect((await tools.get('yapa_memory_store').execute({ content: 'the newco port is 9000', collection: 'customer-newco' }, inside)).ids).toHaveLength(1);
    expect(await tools.get('yapa_collection_create').execute({ name: 'project-newco-two' }, inside)).toEqual({ name: 'project-newco-two' });
  });

  it('auto-creates the workspace scope and defaults writes to it', async () => {
    const cwd = join(dir, 'workspaces', 'yapa');
    const ex = execIn(cwd);
    const memory = await tools.get('yapa_memory_store').execute({ content: 'the yapa workspace auto-scopes' }, ex);
    expect(memory.ids).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'scope.json'), 'utf8')).collection_map[cwd]).toBe('private-yapa');
    expect((await listCollections()).map(c => c.name)).toContain('private-yapa');
    expect((await getActiveProjectSpec('private-yapa'))?.sequence).toBe(1);
    const task = await tools.get('yapa_task_create').execute({ title: 'auto-scoped task' }, ex);
    expect(task.id).toMatch(/^tester-/);
    await tools.get('yapa_journal_append').execute({ entry: 'auto-scoped journal entry' }, ex);
    expect((await tools.get('yapa_journal_consolidate').execute({}, ex)).consolidated).toBe(true);
  });

  it('maps the DSH default workspace to global and defaults writes there', async () => {
    const cwd = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
    const ex = execIn(cwd);
    await tools.get('yapa_memory_store').execute({ content: 'default workspace note' }, ex);
    expect(JSON.parse(readFileSync(join(dir, 'scope.json'), 'utf8')).collection_map[cwd]).toBe('global');
    expect((await getDocumentsByFilter('global', {}, 1000)).some(d => d.content === 'default workspace note')).toBe(true);
    expect(await getActiveProjectSpec('global')).toBeNull();
  });

  it('declares every field yapa_collection_merge returns, including the remote warnings (vuldin-813)', async () => {
    const def = tools.get('yapa_collection_merge');
    const declared = Object.keys(def.output.schema.properties);
    expect(declared).toEqual(expect.arrayContaining(['remoteKeepsContent', 'remoteRulesUnknown']));
    const inside = execIn(join(dir, 'projects', 'mergeco'));
    await tools.get('yapa_memory_store').execute({ content: 'the mergeco build runs nightly', collection: 'project-mergeco' }, inside);
    await tools.get('yapa_collection_create').execute({ name: 'private-mergeco' }, inside);
    // A shared -> private merge with sync configured reports remoteRulesUnknown.
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u@127.0.0.1:1/x',
    }));
    try {
      const r = await def.execute({ from: 'project-mergeco', into: 'private-mergeco', dry_run: true }, inside);
      expect(r.remoteRulesUnknown).toBe(true);
      expect(Object.keys(r).filter(k => !declared.includes(k))).toEqual([]);
    } finally {
      setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json') }));
    }
  });

  it('a session linked to the remote refuses explicit reads of personal or local-only collections (vuldin-852)', async () => {
    const linked = execIn(join(dir, 'projects', 'fenceco'));
    const personal = execIn(join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace'));
    await tools.get('yapa_memory_store').execute({ content: 'the fenceco gateway listens on port 7443', collection: 'project-fenceco' }, linked);
    await tools.get('yapa_memory_store').execute({ content: 'my personal gateway note: port 7443 at home', collection: 'global' }, personal);
    await tools.get('yapa_memory_store').execute({ content: 'a private gateway note on port 7443', collection: 'private-fencenotes' }, execIn(join(dir, 'home')));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u@db.invalid:5432/yapa',
    }));
    try {
      for (const collection of ['global', 'private-fencenotes']) {
        await expect(tools.get('yapa_memory_recall').execute({ query: 'gateway port', collection }, linked)).rejects.toThrow(/does not read it here/);
        await expect(tools.get('yapa_memory_list').execute({ collection }, linked)).rejects.toThrow(/does not read it here/);
        await expect(tools.get('yapa_task_search').execute({ query: 'gateway', collection }, linked)).rejects.toThrow(/does not read it here/);
        await expect(tools.get('yapa_task_list').execute({ collection }, linked)).rejects.toThrow(/does not read it here/);
        await expect(tools.get('yapa_waiting').execute({ collection }, linked)).rejects.toThrow(/does not read it here/);
      }
      const all = await tools.get('yapa_memory_recall').execute({ query: 'gateway port 7443', n_results: 20 }, linked);
      expect(all.results.some((r: any) => r.collection === 'project-fenceco')).toBe(true);
      expect(all.results.every((r: any) => r.collection !== 'global' && !String(r.collection).startsWith('private-'))).toBe(true);
      const listed = await tools.get('yapa_memory_list').execute({ limit: 500 }, linked);
      expect(listed.results.every((r: any) => r.collection !== 'global' && !String(r.collection).startsWith('private-'))).toBe(true);

      // By id (vuldin-854): a record in a personal collection is refused, whatever the tool.
      const personalId = (await tools.get('yapa_memory_list').execute({ collection: 'global', limit: 500 }, personal)).results
        .find((r: any) => r.content.includes('my personal gateway note')).id;
      await expect(tools.get('yapa_memory_update').execute({ id: personalId, note: 'x' }, linked)).rejects.toThrow(/is in a personal or local-only collection/);
      await expect(tools.get('yapa_memory_forget').execute({ id: personalId }, linked)).rejects.toThrow(/is in a personal or local-only collection/);
      await expect(tools.get('yapa_trash').execute({ action: 'list' }, linked)).rejects.toThrow(/name a shared collection/);
      const cols = await tools.get('yapa_collection_list').execute({}, linked);
      expect(cols.collections.every((c: any) => c.name !== 'global' && !c.name.startsWith('private-'))).toBe(true);
      expect(cols.hidden).toBeGreaterThan(0);

      // D1: a synced project's session writes only to its remote's collections.
      await expect(tools.get('yapa_memory_store').execute({ content: 'a preference', collection: 'global' }, linked)).rejects.toThrow(/personal or local-only/);
      // D2: a personal session writes no shared collection.
      await expect(tools.get('yapa_memory_store').execute({ content: 'x', collection: 'project-fenceco' }, personal)).rejects.toThrow(/scope is personal/);

      // A personal session still reads everything.
      const mine = await tools.get('yapa_memory_recall').execute({ query: 'gateway port 7443', collection: 'global' }, personal);
      expect(mine.results.some((r: any) => r.collection === 'global')).toBe(true);
    } finally {
      setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json') }));
    }
  });
});
