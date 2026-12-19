import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../index.js'; // registers the remotes config transform, as every host does
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { recallMemory } from '../memory/recall.js';
import { readScopeSettings, ScopeFileError } from '../scope-file.js';
import { detectCollection } from '../scope.js';
import { assertToolMayTouch, resetSessionDomains, SessionFenceError } from '../memory/session-fence.js';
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
import { collectionRemote, domainOf, isAnySyncConfigured, resetHomeCache } from './remotes.js';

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
let home: MemoryBackend;
let work: MemoryBackend;
const scopeFile = () => join(dir, 'scope.json');
const writeScope = (o: Record<string, unknown>) => writeFileSync(scopeFile(), JSON.stringify(o));
const twoRemotes = (extra: Record<string, unknown> = {}) => writeScope({
  project_roots: [join(dir, 'loose')],
  remotes: [
    { name: 'home', username: 'alex', project_roots: [join(dir, 'personal')] },
    { name: 'work', username: 'alexw', project_roots: [join(dir, 'work'), join(dir, 'personal', 'clients')] },
  ],
  ...extra,
});
const cols = (b: MemoryBackend) => [...new Set([...b.rows.values()].map(r => r.collection))].sort();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-project-roots-'));
  for (const d of ['personal/yapa/src', 'personal/notes', 'personal/clients/acme', 'work/api', 'work/secret-stuff', 'loose/scratch', 'elsewhere/thing']) {
    mkdirSync(join(dir, d), { recursive: true });
  }
  process.env.YAPA_REMOTE_HOME_DATABASE_URL = 'postgres://u:pw@home/yapa';
  process.env.YAPA_REMOTE_WORK_DATABASE_URL = 'postgres://u:pw@work/yapa';
  setSyncBackend(undefined);
});

beforeEach(() => {
  home = new MemoryBackend('memory://home');
  work = new MemoryBackend('memory://work');
  setSyncBackendForRemote('home', home);
  setSyncBackendForRemote('work', work);
  resetHomeCache();
  resetSessionDomains();
  twoRemotes({ collection_map: { [join(dir, 'work', 'secret-stuff')]: 'private-secret' } });
  setConfig(createConfig({
    YAPA_USERNAME: 'alex',
    YAPA_DEVICE_ID: 'dev-A',
    YAPA_SYNC_ENABLED: 'true',
    YAPA_SCOPE_FILE: scopeFile(),
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  delete process.env.YAPA_REMOTE_HOME_DATABASE_URL;
  delete process.env.YAPA_REMOTE_WORK_DATABASE_URL;
  setSyncBackendForRemote('home', undefined);
  setSyncBackendForRemote('work', undefined);
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('each remote lists its own project roots (vuldin-1021)', () => {
  it('a folder under a remote\'s root is a project of that remote, nested folders included, and the assignment is recorded', async () => {
    expect((await detectCollection(join(dir, 'personal', 'yapa', 'src'))).collection).toBe('project-yapa');
    expect((await detectCollection(join(dir, 'work', 'api'))).collection).toBe('project-api');
    const routes = readScopeSettings({ file: scopeFile() }).collection_remotes;
    expect(routes).toMatchObject({ 'project-yapa': 'home', 'project-api': 'work' });
    expect(collectionRemote('project-yapa')?.name).toBe('home');
    expect(collectionRemote('project-api')?.name).toBe('work');
  });

  it('the innermost root wins when roots nest', async () => {
    expect((await detectCollection(join(dir, 'personal', 'clients', 'acme'))).collection).toBe('project-acme');
    expect(collectionRemote('project-acme')?.name).toBe('work');
  });

  it('routes by folder before any session recorded it', () => {
    expect(readScopeSettings({ file: scopeFile() }).collection_remotes).toBeUndefined();
    expect(collectionRemote('project-notes')?.name).toBe('home');
    expect(collectionRemote('project-api')?.name).toBe('work');
  });

  it('a folder mapped to a private collection stays local wherever it lies; outside every root nothing syncs', async () => {
    const d = await detectCollection(join(dir, 'work', 'secret-stuff'));
    expect(d.collection).toBe('private-secret');
    expect(collectionRemote('private-secret')).toBeUndefined();
    expect(readScopeSettings({ file: scopeFile() }).collection_remotes?.['private-secret']).toBeUndefined();
    expect((await detectCollection(join(dir, 'elsewhere', 'thing'))).collection).toBe('global');
    // Under a top-level root that belongs to no remote: a shared name, but no remote.
    expect((await detectCollection(join(dir, 'loose', 'scratch'))).collection).toBe('project-scratch');
    expect(collectionRemote('project-scratch')).toBeUndefined();
  });

  it('a cycle pushes each project to the remote of its root, and nothing without one', async () => {
    await storeMemory('the notes app keeps drafts locally', { collection: 'project-notes' });
    await storeMemory('the api runs three replicas', { collection: 'project-api' });
    await storeMemory('a scratch idea', { collection: 'project-scratch' });
    await storeMemory('a secret note', { collection: 'private-secret' });
    await syncCycle();
    expect(cols(home)).toEqual(['project-notes']);
    expect(cols(work)).toEqual(['project-api']);
  });

  it('an assignment stays with the collection when its folder moves', async () => {
    await detectCollection(join(dir, 'personal', 'notes'));
    renameSync(join(dir, 'personal', 'notes'), join(dir, 'work', 'notes'));
    try {
      expect(collectionRemote('project-notes')?.name).toBe('home');
      await detectCollection(join(dir, 'work', 'notes'));
      expect(readScopeSettings({ file: scopeFile() }).collection_remotes?.['project-notes']).toBe('home');
    } finally {
      renameSync(join(dir, 'work', 'notes'), join(dir, 'personal', 'notes'));
    }
  });

  it('one remote with roots: projects under its roots sync, the rest do not', async () => {
    writeScope({ project_roots: [join(dir, 'loose')], remotes: [{ name: 'home', username: 'alex', project_roots: [join(dir, 'personal')] }] });
    setConfig(createConfig({
      YAPA_USERNAME: 'alex', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: scopeFile(),
      YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'), YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    }));
    expect(getConfig().SYNC_ROUTED).toBe(true);
    expect(isAnySyncConfigured()).toBe(true);
    expect(collectionRemote('project-notes')?.name).toBe('home');
    expect(collectionRemote('project-scratch')).toBeUndefined();
    await storeMemory('another notes fact', { collection: 'project-notes' });
    await storeMemory('another scratch idea', { collection: 'project-scratch' });
    await syncCycle();
    expect(cols(home)).toEqual(['project-notes']);
  });

  it('a project root may belong to one remote only', () => {
    writeScope({ remotes: [
      { name: 'home', username: 'alex', project_roots: [join(dir, 'personal')] },
      { name: 'work', username: 'alexw', project_roots: [join(dir, 'personal')] },
    ] });
    expect(() => readScopeSettings({ file: scopeFile(), strict: true })).toThrow(ScopeFileError);
  });
});

describe('a shared project with no remote is kept on its own (YAPA-DATA-1)', () => {
  it('is its own domain: no extras in recall, no reads or writes of anything else', async () => {
    expect(domainOf('project-scratch')).toBe('?project-scratch');
    await storeMemory('the deploy target is the staging cluster', { collection: 'project-api' });
    await storeMemory('the deploy target is my laptop', { collection: 'global' });
    await storeMemory('deploy target notes for scratch', { collection: 'project-scratch' });
    const hits = await recallMemory('what is the deploy target', { collection: 'project-scratch', nResults: 3, crossCollection: 10, boost: false });
    expect(hits.every(h => h.collection === 'project-scratch')).toBe(true);
    for (const [tool, args] of [
      ['memory_list', { collection: 'project-api' }],
      ['memory_list', { collection: 'global' }],
      ['memory_store', { content: 'x', collection: 'global' }],
      ['memory_store', { content: 'x', collection: 'project-api' }],
    ] as const) {
      await expect(assertToolMayTouch(tool, args, 'project-scratch'), `${tool} ${args.collection}`).rejects.toThrow(/no remote assigned yet/);
    }
    await expect(assertToolMayTouch('memory_store', { content: 'x', collection: 'project-scratch' }, 'project-scratch')).resolves.toBeUndefined();
    // And it never feeds an assigned project's recall either.
    const work = await recallMemory('what is the deploy target', { collection: 'project-api', nResults: 3, crossCollection: 10, boost: false });
    expect(work.some(h => h.collection === 'project-scratch' || h.collection === 'global')).toBe(false);
  });

  it('a session keeps its side: from an unassigned project to an assigned one is refused', async () => {
    await assertToolMayTouch('memory_list', {}, 'project-scratch', 'sess-x');
    await expect(assertToolMayTouch('memory_list', {}, 'project-api', 'sess-x')).rejects.toBeInstanceOf(SessionFenceError);
  });

  it('a folder mapped to a collection decides alone: a same-named folder under a remote root does not route it', () => {
    writeScope({
      remotes: [{ name: 'home', username: 'alex', project_roots: [join(dir, 'personal')] }, { name: 'work', username: 'alexw' }],
      collection_map: { [join(dir, 'elsewhere', 'thing')]: 'project-notes' },
    });
    expect(collectionRemote('project-notes')).toBeUndefined();
  });

  it('a top-level root nested in a remote root keeps its projects remote-less', async () => {
    mkdirSync(join(dir, 'work', 'lab', 'exp'), { recursive: true });
    writeScope({
      project_roots: [join(dir, 'work', 'lab')],
      remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw', project_roots: [join(dir, 'work')] }],
    });
    expect((await detectCollection(join(dir, 'work', 'lab', 'exp'))).collection).toBe('project-exp');
    expect(readScopeSettings({ file: scopeFile() }).collection_remotes?.['project-exp']).toBeUndefined();
    expect(collectionRemote('project-exp')).toBeUndefined();
  });

  it('a name held under two roots is not routed by folder', () => {
    mkdirSync(join(dir, 'work', 'notes'), { recursive: true });
    try {
      expect(collectionRemote('project-notes')).toBeUndefined();
    } finally {
      rmSync(join(dir, 'work', 'notes'), { recursive: true, force: true });
    }
  });

  it('roots match on path boundaries, and accept ~ and a trailing slash', async () => {
    mkdirSync(join(dir, 'workshop', 'tool'), { recursive: true });
    expect((await detectCollection(join(dir, 'workshop', 'tool'))).collection).toBe('global');
    writeScope({ remotes: [{ name: 'home', username: 'alex', project_roots: ['~/yapa-roots-test-none/', `${join(dir, 'personal')}/`] }] });
    const roots = readScopeSettings({ file: scopeFile(), strict: true }).remotes?.[0].project_roots ?? [];
    expect(roots).toContain(join(dir, 'personal'));
    expect(roots.every(r => !r.endsWith('/') && !r.startsWith('~'))).toBe(true);
  });

  it('without remote roots nothing is routed: no remote, the implicit one, or a named one without roots', () => {
    const base = { YAPA_USERNAME: 'alex', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: scopeFile(), YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json') };
    writeScope({ project_roots: [join(dir, 'loose')] });
    setConfig(createConfig(base));
    expect(getConfig().SYNC_ROUTED).toBe(false);
    expect(domainOf('project-scratch')).toBe('');
    setConfig(createConfig({ ...base, YAPA_SYNC_DATABASE_URL: 'postgres://u:pw@h/db' }));
    expect(getConfig().SYNC_ROUTED).toBe(false);
    expect(domainOf('project-scratch')).toBe('default');
    writeScope({ project_roots: [join(dir, 'loose')], remotes: [{ name: 'home', username: 'alex' }] });
    setConfig(createConfig(base));
    expect(getConfig().SYNC_ROUTED).toBe(false);
    expect(domainOf('project-scratch')).toBe('home');
  });
});
