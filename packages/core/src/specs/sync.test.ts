import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore, type VectorStore } from '../store/index.js';
import {
  setSyncBackend,
  type PullPage,
  type PullRequest,
  type RemoteDocument,
  type RemoteOwner,
  type SimilarMatch,
  type SyncBackend,
  type UpsertDoc,
  type UpsertOutcome,
} from '../sync/backend.js';
import { pullCollection } from '../sync/pull.js';
import { pushToRemote } from '../sync/push.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import {
  getActiveProjectSpec,
  getProjectSpecHead,
  installBaselineProjectSpec,
  type ProjectSpecRevision,
} from './store.js';

let root: string;
const stores = new Map<string, VectorStore>();

/** A minimal in-memory shared remote, enough for full document push/pull. */
class MemoryBackend implements SyncBackend {
  readonly kind = 'postgres' as const;
  readonly target = 'memory://project-spec-tests';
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

let backend: MemoryBackend;

function as(user: string, device: string): void {
  setConfig(createConfig({
    YAPA_USERNAME: user,
    YAPA_DEVICE_ID: device,
    YAPA_SYNC_ENABLED: 'true',
    YAPA_LOCAL_STORE_PATH: join(root, device),
    YAPA_LOCAL_COORD_DIR: join(root, `coord-${device}`),
    YAPA_LEASE_STATE_DIR: join(root, `leases-${device}`),
  }));
  if (!stores.has(device)) stores.set(device, createLocalStore(join(root, device)));
  setStore(stores.get(device)!);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-sync-'));
});

beforeEach(() => {
  backend = new MemoryBackend();
  setSyncBackend(backend);
});

afterAll(() => {
  setSyncBackend(undefined);
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

function specDocs(project: string): Promise<Array<{ metadata: Record<string, any>; content: string; id: string }>> {
  return getDocumentsByFilter(project, {}, 1000).then(docs => docs.filter(doc =>
    doc.metadata.type === 'project_spec' || doc.metadata.type === 'project_spec_revision'));
}

describe('project spec sync', () => {
  it('round-trips the active head and immutable revision through push and pull', async () => {
    const project = 'project-spec-sync-roundtrip';
    as('alice', 'a-roundtrip');
    const installed = await installBaselineProjectSpec(project);
    const pushed = await pushToRemote();
    expect(pushed.errors).toBe(0);
    expect([...backend.rows.values()].filter(doc => doc.collection === project)).toHaveLength(2);
    expect((await getDocumentsByFilter(project, {}, 1000)).filter(doc => doc.metadata.is_synced === true)).toHaveLength(2);

    as('bob', 'b-roundtrip');
    const pulled = await pullCollection(project, 0);
    expect(pulled.errors).toBe(0);
    expect(pulled.pulled).toBe(2);

    const active = await getActiveProjectSpec(project);
    expect(active).not.toBeNull();
    expect(active).toMatchObject({
      id: installed.revision.id,
      project,
      sequence: 1,
      contentHash: installed.revision.contentHash,
      origin: 'baseline',
      baseline: { id: DEFAULT_PROJECT_SPEC.id, version: DEFAULT_PROJECT_SPEC.version, hash: DEFAULT_PROJECT_SPEC.hash },
    });
    expect(active?.content).toBe(DEFAULT_PROJECT_SPEC.content);
    expect(active?.clauses).toEqual(installed.revision.clauses);
    expect(await getProjectSpecHead(project)).toMatchObject({
      activeRevisionId: installed.revision.id,
      activeRevisionSequence: 1,
      activeRevisionHash: installed.revision.contentHash,
      createdAt: installed.head.createdAt,
    });
    const docs = await specDocs(project);
    expect(docs.filter(doc => doc.metadata.type === 'project_spec')).toHaveLength(1);
    expect(docs.filter(doc => doc.metadata.type === 'project_spec_revision')).toHaveLength(1);
    expect(docs.find(doc => doc.metadata.type === 'project_spec')?.metadata.origin_user).toBe('alice');
  });

  it('converges to one active head when two users install the baseline before syncing', async () => {
    const project = 'project-spec-sync-race';
    let aliceRevision: ProjectSpecRevision | undefined;
    let bobRevision: ProjectSpecRevision | undefined;

    as('alice', 'a-race');
    aliceRevision = (await installBaselineProjectSpec(project)).revision;
    await new Promise(resolve => setTimeout(resolve, 1100));
    as('bob', 'b-race');
    bobRevision = (await installBaselineProjectSpec(project)).revision;
    expect(bobRevision.id).toBe(aliceRevision.id);

    as('alice', 'a-race');
    expect((await pushToRemote()).errors).toBe(0);
    as('bob', 'b-race');
    expect((await pushToRemote()).errors).toBe(0);
    as('alice', 'a-race');
    const pulledAfterRace = await pullCollection(project, 0);
    expect(pulledAfterRace.errors).toBe(0);
    expect(pulledAfterRace.updated).toBe(2);
    as('bob', 'b-race');
    const ownPull = await pullCollection(project, 0);
    expect(ownPull.errors).toBe(0);
    expect(ownPull.pulled + ownPull.updated + ownPull.skipped).toBe(0);

    for (const [user, device] of [['alice', 'a-race'], ['bob', 'b-race']] as const) {
      as(user, device);
      const docs = await specDocs(project);
      expect(docs.filter(doc => doc.metadata.type === 'project_spec')).toHaveLength(1);
      expect(docs.filter(doc => doc.metadata.type === 'project_spec_revision')).toHaveLength(1);
      expect(await getProjectSpecHead(project)).toMatchObject({
        activeRevisionId: aliceRevision.id,
        activeRevisionSequence: 1,
        activeRevisionHash: aliceRevision.contentHash,
      });
      expect((await getActiveProjectSpec(project))?.content).toBe(DEFAULT_PROJECT_SPEC.content);
    }
    as('alice', 'a-race');
    expect((await specDocs(project)).find(doc => doc.metadata.type === 'project_spec')?.metadata.origin_user).toBe('bob');
    expect([...backend.rows.values()].filter(doc => doc.collection === project && doc.metadata.type === 'project_spec')).toHaveLength(1);
    expect([...backend.rows.values()].filter(doc => doc.collection === project && doc.metadata.type === 'project_spec_revision')).toHaveLength(1);
  });
});
