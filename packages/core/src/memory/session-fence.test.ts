import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { storeMemory } from './store.js';
import { listMemories } from './list.js';
import { waitingOn } from '../tasks/waiting.js';
import { assertSessionMayRead, assertToolMayTouch, recordCollection, sessionFenced, sessionMayRead, sessionReadable, SessionFenceError } from './session-fence.js';

let dir: string;
const linked = () => setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u@db.invalid:5432/yapa' }));
const unlinked = () => setConfig(createConfig({ YAPA_USERNAME: 'tester' }));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-session-fence-'));
  unlinked();
  setStore(createLocalStore(dir));
  await storeMemory('acme note', { collection: 'project-acme' });
  await storeMemory('personal note', { collection: 'global' });
  await storeMemory('private note', { collection: 'private-notes' });
  await storeMemory('Buy the RAM kit?', { collection: 'global', typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['yes', 'no'] } });
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('session read fence', () => {
  it('fences only a shared scope with sync configured', () => {
    unlinked();
    expect(sessionFenced('project-acme')).toBe(false);
    linked();
    expect(sessionFenced('project-acme')).toBe(true);
    expect(sessionFenced('global')).toBe(false);
    expect(sessionFenced('private-notes')).toBe(false);
    expect(sessionFenced(undefined)).toBe(false);
    expect(sessionMayRead('project-acme', 'project-other')).toBe(true);
    for (const c of ['global', 'private-notes', 'local-scratch']) {
      expect(sessionMayRead('project-acme', c)).toBe(false);
      expect(() => assertSessionMayRead('project-acme', c)).toThrow(SessionFenceError);
      expect(() => assertSessionMayRead('global', c)).not.toThrow();
    }
    expect(sessionReadable('project-acme', ['global', 'project-acme', 'private-notes'])).toEqual(['project-acme']);
    unlinked();
  });

  it('a linked scope lists and waits only on shared collections; naming a local-only one throws', async () => {
    linked();
    try {
      const listed = await listMemories({ within: 'project-acme', limit: 100 });
      expect(listed.map(r => r.collection)).toEqual(['project-acme']);
      await expect(listMemories({ within: 'project-acme', collection: 'global' })).rejects.toBeInstanceOf(SessionFenceError);
      const w = await waitingOn({ within: 'project-acme', user: 'tester' });
      expect(w.decisions.map(d => d.collection)).not.toContain('global');
      await expect(waitingOn({ within: 'project-acme', collection: 'global' })).rejects.toBeInstanceOf(SessionFenceError);
      // The personal scope still reads everything.
      expect((await waitingOn({ within: 'global', user: 'tester' })).decisions.map(d => d.collection)).toContain('global');
    } finally {
      unlinked();
    }
  });

  it('a linked scope refuses tool calls naming a local-only collection or record, and unscoped scans (vuldin-854)', async () => {
    const { ids: [shared] } = await storeMemory('shared fence note', { collection: 'project-acme' });
    const { ids: [personal] } = await storeMemory('personal fence note', { collection: 'global' });
    expect(await recordCollection(personal)).toBe('global');
    linked();
    try {
      const refused = (tool: string, args: Record<string, unknown>) => expect(assertToolMayTouch(tool, args, 'project-acme')).rejects.toBeInstanceOf(SessionFenceError);
      const allowed = (tool: string, args: Record<string, unknown>) => expect(assertToolMayTouch(tool, args, 'project-acme')).resolves.toBeUndefined();
      await refused('memory_update', { id: personal, note: 'x' });
      await refused('yapa_memory_forget', { id: personal });
      await refused('compaction_apply', { collection: 'project-acme', member_ids: [shared, personal], summary: 's' });
      await refused('memory_store', { content: 'x', supersedes: personal });
      await refused('task_complete', { id: 'x-1', learned: [{ content: 'c', disposition_ids: [personal] }] });
      await refused('compaction_suggest', { collection: 'global' });
      await refused('collection_merge', { from: 'private-notes', into: 'project-acme' });
      await refused('journal_consolidate', { collection: 'private-notes' });
      await refused('memory_expire', {});
      await refused('janitor_now', {});
      await refused('trash', { action: 'list' });
      await expect(assertToolMayTouch('memory_expire', {}, 'project-acme')).rejects.toThrow(/name a shared collection/);
      await allowed('memory_expire', { collection: 'project-acme' });
      await allowed('memory_update', { id: shared, note: 'x' });
      await allowed('memory_update', { id: 'mem-unknown' });
      // D1: a session on a remote writes only to that remote's collections.
      await refused('memory_store', { content: 'x', collection: 'global' });
      await allowed('memory_store', { content: 'x', collection: 'project-acme' });
      // D2: a personal session reads anything, but writes no shared collection.
      await expect(assertToolMayTouch('memory_store', { content: 'x', collection: 'project-acme' }, 'global')).rejects.toThrow(/scope is personal/);
      await expect(assertToolMayTouch('memory_forget', { id: shared }, 'global')).rejects.toThrow(/scope is personal/);
      await expect(assertToolMayTouch('memory_list', { collection: 'project-acme' }, 'global')).resolves.toBeUndefined();
      await expect(assertToolMayTouch('collection_merge', { from: 'project-acme', into: 'private-notes', dry_run: true }, 'project-acme')).resolves.toBeUndefined();
      await refused('collection_merge', { from: 'project-acme', into: 'private-notes' });
      await allowed('scope', { action: 'map', collection: 'private-x' });
      // A personal session writing its own personal records: allowed.
      await expect(assertToolMayTouch('memory_forget', { id: personal }, 'global')).resolves.toBeUndefined();
    } finally {
      unlinked();
    }
    await expect(assertToolMayTouch('memory_forget', { id: personal }, 'project-acme')).resolves.toBeUndefined();
  });
});
