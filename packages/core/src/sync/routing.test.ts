import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../index.js'; // registers the remotes config transform, as every host does
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { createTask } from '../tasks/create.js';
import { readScopeSettings } from '../scope-file.js';
import {
  setSyncBackend,
  setSyncBackendForRemote,
  type PullPage,
  type PullRequest,
  type RemoteDocument,
  type RemoteOwner,
  type SimilarMatch,
  type SyncBackend,
  type Coordination,
  type UpsertDoc,
  type UpsertOutcome,
} from './backend.js';
import { syncCycle } from './index.js';
import { readSyncHealth } from './health.js';
import { collectionRemote, isAnySyncConfigured, resetHomeCache, syncsHere, unassignedSharedCollections } from './remotes.js';
import { assertToolMayTouch, resetSessionDomains, SessionFenceError } from '../memory/session-fence.js';
import { recallMemory } from '../memory/recall.js';
import { addDependency } from '../tasks/dependencies.js';
import { createLocalCoordination } from './local-coordination.js';
import { updateTask } from '../tasks/update.js';
import { mergeCollections } from '../collections/manage.js';
import { waitingOn } from '../tasks/waiting.js';
import { isMe, ownUsernames } from './backend.js';
import { existsSync, readdirSync } from 'node:fs';

/** A minimal in-memory shared remote, enough for full document push/pull. */
class MemoryBackend implements SyncBackend {
  readonly kind = 'postgres' as const;
  constructor(readonly target: string) {}
  coordination?: Coordination;
  readonly homeNames = new Set<string>();
  readonly homes = {
    remoteId: async () => this.target,
    homesHere: async (cs: string[]) => new Set(cs.filter(c => this.homeNames.has(c))),
    claim: async (cs: string[]) => { for (const c of cs) this.homeNames.add(c); },
  };
  readonly capabilities = { deletionsFeed: false };
  readonly rows = new Map<string, UpsertDoc>();

  private remote(document: UpsertDoc): RemoteDocument {
    return {
      id: document.id,
      collection: document.collection,
      content: document.content,
      embedding: [],
      metadata: document.metadata,
      origin_user: document.origin_user,
      related_ids: [],
      synced_at: document.updated_at,
      created_at: document.created_at,
      updated_at: document.updated_at,
    };
  }

  async pull(collection: string, req: PullRequest): Promise<PullPage> {
    const me = getConfig().USERNAME;
    const documents = [...this.rows.values()]
      .filter(doc => doc.collection === collection
        && (req.since <= 0 || doc.updated_at > req.since)
        && (req.includeOwnDevice === true || doc.origin_user !== me))
      .map(doc => this.remote(doc));
    return { documents, deletions: [], hasMore: false };
  }

  async upsertMany(docs: UpsertDoc[]): Promise<UpsertOutcome[]> {
    for (const doc of docs) this.rows.set(doc.id, doc);
    return docs.map(doc => ({ id: doc.id, ok: true, status: 'updated', similar: [] }));
  }

  async delete(ids: string[]): Promise<number> {
    let count = 0;
    for (const id of ids) if (this.rows.delete(id)) count++;
    return count;
  }

  async collections(): Promise<Array<{ name: string; count: number }>> {
    const counts = new Map<string, number>();
    for (const row of this.rows.values()) counts.set(row.collection, (counts.get(row.collection) ?? 0) + 1);
    return [...counts].map(([name, count]) => ({ name, count }));
  }

  async collectionsForUser(): Promise<string[]> {
    return [...new Set([...this.rows.values()].map(row => row.collection))];
  }

  async collectionsByIds(ids: string[]): Promise<Map<string, string>> {
    return new Map(ids.flatMap(id => {
      const row = this.rows.get(id);
      return row ? [[id, row.collection] as [string, string]] : [];
    }));
  }

  async ownersByIds(ids: string[]): Promise<Map<string, RemoteOwner>> {
    return new Map(ids.flatMap(id => {
      const row = this.rows.get(id);
      return row ? [[id, { owner: row.origin_user, createdAt: row.created_at }] as [string, RemoteOwner]] : [];
    }));
  }

  async createdAt(id: string): Promise<number | undefined> {
    return this.rows.get(id)?.created_at;
  }

  async maxTaskNumber(): Promise<number> {
    return 0;
  }

  async similar(_collection: string, _embedding: number[], _threshold?: number): Promise<SimilarMatch[]> {
    return [];
  }

  async addRelatedIds(): Promise<void> {}
  async health(): Promise<{ ok: boolean }> { return { ok: true }; }
  async prepare(): Promise<void> {}
  async maintain(): Promise<void> {}
  async describe(): Promise<string[]> { return ['memory']; }
  async close(): Promise<void> {}
}


let dir: string;
const homeRemote = new MemoryBackend('memory://home');
const workRemote = new MemoryBackend('memory://work');
const env = ['YAPA_REMOTE_HOME_DATABASE_URL', 'YAPA_REMOTE_WORK_DATABASE_URL'] as const;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-routing-'));
  writeFileSync(join(dir, 'scope.json'), JSON.stringify({
    remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }],
    collection_remotes: { 'project-yapa': 'home', 'project-work': 'work' },
  }));
  process.env.YAPA_REMOTE_HOME_DATABASE_URL = 'postgres://u:pw@home/yapa';
  process.env.YAPA_REMOTE_WORK_DATABASE_URL = 'postgres://u:pw@work/yapa';
  setSyncBackend(undefined);
  homeRemote.coordination = createLocalCoordination({ dir: join(dir, 'remote-home') });
  workRemote.coordination = createLocalCoordination({ dir: join(dir, 'remote-work') });
  setSyncBackendForRemote('home', homeRemote);
  setSyncBackendForRemote('work', workRemote);
  setConfig(createConfig({
    YAPA_USERNAME: 'alex',
    YAPA_DEVICE_ID: 'dev-A',
    YAPA_SYNC_ENABLED: 'true',
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  for (const k of env) delete process.env[k];
  setSyncBackendForRemote('home', undefined);
  setSyncBackendForRemote('work', undefined);
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('several remotes, each shared collection to its own (vuldin-861)', () => {
  it('the process itself reaches no remote; each collection maps to its remote or none', () => {
    const cfg = getConfig();
    expect(cfg.SYNC_ROUTED).toBe(true);
    expect(cfg.SYNC_DATABASE_URL).toBe('');
    expect(isAnySyncConfigured(cfg)).toBe(true);
    expect(collectionRemote('project-yapa')?.name).toBe('home');
    expect(collectionRemote('project-work')?.name).toBe('work');
    expect(collectionRemote('project-other')).toBeUndefined();
    expect(collectionRemote('global')).toBeUndefined();
    expect(syncsHere('project-yapa')).toBe(false); // outside any remote's scope
  });

  it('a cycle pushes each collection to its remote only, and nothing unassigned or local-only', async () => {
    await storeMemory('the yapa release runs from the home server', { collection: 'project-yapa' });
    await storeMemory('the work cluster has three brokers', { collection: 'project-work' });
    await storeMemory('an unassigned shared note', { collection: 'project-other' });
    await storeMemory('a personal note', { collection: 'global' });
    await syncCycle();
    const cols = (b: MemoryBackend) => [...new Set([...b.rows.values()].map(r => r.collection))].sort();
    expect(cols(homeRemote)).toEqual(['project-yapa']);
    expect(cols(workRemote)).toEqual(['project-work']);
    expect(await unassignedSharedCollections()).toEqual(['project-other']);
    for (const name of ['home', 'work']) {
      expect(readSyncHealth(join(dir, `sync-health-${name}.json`))?.status).toBe('ok');
    }
  });

  it('a teammate\'s collection first seen on a remote is pulled and assigned to that remote', async () => {
    const now = Math.floor(Date.now() / 1000);
    workRemote.rows.set('mate-1', {
      id: 'mate-1', collection: 'project-team', content: 'the team deploys on Tuesdays', embedding: [],
      metadata: { type: 'memory', username: 'dana' }, origin_user: 'dana', created_at: now, updated_at: now,
    } as unknown as UpsertDoc);
    const { addSyncSubscriptions } = await import('./sentinel.js');
    await addSyncSubscriptions(['project-team']);
    await syncCycle();
    expect(readScopeSettings({ file: join(dir, 'scope.json') }).collection_remotes?.['project-team']).toBe('work');
    expect((await getDocumentsByFilter('project-team', {}, 10)).map(d => d.id)).toContain('mate-1');
    expect([...homeRemote.rows.values()].some(r => r.collection === 'project-team')).toBe(false);
  });

  it('records and task ids carry the username of their collection\'s remote', async () => {
    const work = await storeMemory('the work standup is at nine', { collection: 'project-work' });
    const mine = await storeMemory('the home server backup runs nightly', { collection: 'project-yapa' });
    const [w] = await getDocumentsByFilter('project-work', { type: 'memory' }, 50).then(d => d.filter(x => x.id === work.ids[0]));
    const [m] = await getDocumentsByFilter('project-yapa', { type: 'memory' }, 50).then(d => d.filter(x => x.id === mine.ids[0]));
    expect(w.metadata.username).toBe('alexw');
    expect(m.metadata.username).toBe('alex');
    const opts = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 's' };
    expect(await createTask('a work task', opts, 'project-work')).toMatch(/^alexw-\d+$/);
    expect(await createTask('a personal task', opts, 'project-yapa')).toMatch(/^alex-\d+$/);
    // The process's own identity is unchanged.
    expect(getConfig().USERNAME).toBe('alex');
    await syncCycle();
    expect([...workRemote.rows.values()].every(r => r.origin_user === 'alexw' || r.origin_user === 'dana')).toBe(true);
    expect([...homeRemote.rows.values()].every(r => r.origin_user === 'alex')).toBe(true);
  });

  describe('the boundary between remotes', () => {
    it('a session on one remote never reads or writes the other remote\'s collections (D1, D5)', async () => {
      const ref = (tool: string, args: Record<string, unknown>, scope: string) =>
        expect(assertToolMayTouch(tool, args, scope)).rejects.toThrow(/another remote/);
      await ref('memory_list', { collection: 'project-work' }, 'project-yapa');
      await ref('memory_store', { content: 'x', collection: 'project-yapa' }, 'project-work');
      await ref('collection_merge', { from: 'project-work', into: 'project-yapa' }, 'project-work');
      const workTask = (await getDocumentsByFilter('project-work', { type: 'task' }, 10))[0].id;
      const myTask = (await getDocumentsByFilter('project-yapa', { type: 'task' }, 10))[0].id;
      await ref('task_add_dependency', { task_id: myTask, depends_on_id: workTask }, 'project-yapa');
      await expect(assertToolMayTouch('memory_list', { collection: 'project-yapa' }, 'project-yapa')).resolves.toBeUndefined();
      // Recall in a work scope draws extras only from the work remote.
      const hits = await recallMemory('backup standup brokers release', { collection: 'project-work', nResults: 3, crossCollection: 10, boost: false });
      expect(hits.every(h => h.collection === 'project-work' || h.collection === 'project-team')).toBe(true);
    });

    it('links between remotes are refused in core too (D5)', async () => {
      const workTask = (await getDocumentsByFilter('project-work', { type: 'task' }, 10))[0].id;
      const myTask = (await getDocumentsByFilter('project-yapa', { type: 'task' }, 10))[0].id;
      await expect(addDependency(myTask, workTask)).rejects.toThrow(/different remotes/);
    });

    it('a session keeps the domain it started in (D6)', async () => {
      resetSessionDomains();
      await assertToolMayTouch('memory_list', {}, 'project-yapa', 'sess-1');
      await expect(assertToolMayTouch('memory_list', {}, 'project-work', 'sess-1')).rejects.toThrow(/Start a new session/);
      await expect(assertToolMayTouch('memory_list', {}, 'global', 'sess-1')).rejects.toBeInstanceOf(SessionFenceError);
      await expect(assertToolMayTouch('memory_list', {}, 'project-yapa', 'sess-1')).resolves.toBeUndefined();
      await expect(assertToolMayTouch('memory_list', {}, 'project-work', 'sess-2')).resolves.toBeUndefined();
      resetSessionDomains();
    });
  });

  it('a collection another remote calls its own is never pushed here (collection home registry)', async () => {
    expect(workRemote.homeNames.has('project-work')).toBe(true);
    expect(homeRemote.homeNames.has('project-yapa')).toBe(true);
    expect(homeRemote.homeNames.has('project-work')).toBe(false);
    // A wrong assignment on this machine: project-shared is work's, but mapped to home here.
    workRemote.homeNames.add('project-shared');
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({
      remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }],
      collection_remotes: { 'project-yapa': 'home', 'project-work': 'work', 'project-team': 'work', 'project-shared': 'home' },
    }));
    resetHomeCache();
    await storeMemory('a note that belongs to the work remote', { collection: 'project-shared' });
    await syncCycle();
    expect([...homeRemote.rows.values()].some(r => r.collection === 'project-shared')).toBe(false);
    expect(homeRemote.homeNames.has('project-shared')).toBe(false);
  });

  it('each remote hands out its own task numbers and holds its own claims', async () => {
    const opts = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 's' };
    const work = await createTask('claim me at work', opts, 'project-work');
    const mine = await createTask('claim me at home', opts, 'project-yapa');
    expect(work).toMatch(/^alexw-\d+$/);
    expect(mine).toMatch(/^alex-\d+$/);
    await updateTask(work, { status: 'in_progress' }, { session: 'sess-claims' });
    await updateTask(mine, { status: 'in_progress' }, { session: 'sess-claims' });
    const files = (d: string) => (existsSync(join(dir, d)) ? readdirSync(join(dir, d)) : []);
    expect(files('remote-work')).toContain('project-work.json');
    expect(files('remote-work')).not.toContain('project-yapa.json');
    expect(files('remote-home')).toContain('project-yapa.json');
    expect(files('remote-home')).not.toContain('project-work.json');
  });

  it('collections on different remotes are never merged (D5)', async () => {
    await expect(mergeCollections('project-work', 'project-yapa', { dryRun: true })).rejects.toThrow(/different remotes/);
  });

  it('every remote\'s username is you: waiting on you and own-author checks', async () => {
    expect(ownUsernames().sort()).toEqual(['alex', 'alexw']);
    expect(isMe('Alexw')).toBe(true);
    expect(isMe('dana')).toBe(false);
    await storeMemory('Ship the work release on Friday?', {
      collection: 'project-work', typed: { kind: 'decision', status: 'needed', owner: 'alexw', options: ['yes', 'no'] },
    });
    await storeMemory('Upgrade the home server disks?', {
      collection: 'project-yapa', typed: { kind: 'decision', status: 'needed', owner: 'alex', options: ['yes', 'no'] },
    });
    const w = await waitingOn({ user: 'alex' });
    expect(w.decisions.map(d => d.title).sort()).toEqual(['Ship the work release on Friday?', 'Upgrade the home server disks?']);
    expect((await waitingOn({ user: 'dana' })).decisions.filter(d => d.for.length)).toEqual([]);
  });
});
