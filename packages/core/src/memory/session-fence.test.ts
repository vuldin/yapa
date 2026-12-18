import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { storeMemory } from './store.js';
import { listMemories } from './list.js';
import { waitingOn } from '../tasks/waiting.js';
import { assertSessionMayRead, sessionFenced, sessionMayRead, sessionReadable, SessionFenceError } from './session-fence.js';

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
});
