import { readFileSync } from 'node:fs';
import { getConfig } from '../config.js';
import { redactSyncError } from './health.js';
import pg from 'pg';
import type { RemoteDocument } from './backend.js';


const { Pool } = pg;

/** One pool per remote target (URL + CA): several remotes may be open at once, and a query must never reach another remote's database. */
const pools = new Map<string, { pool: pg.Pool; tls: SyncTls }>();

export type SyncTls = 'off' | 'unverified' | 'verify-ca';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

/*
 * Direct PostgreSQL access: used only by PostgresBackend (postgres-backend.ts),
 * the advanced/self-host sync target. Everything else goes through backend.ts.
 */

/**
 * Connection settings for the sync database. Remote connections always use
 * TLS: verified against `caCertPath` when given (verify-ca: Cloud SQL server
 * certs name the instance, not the IP, so hostname checks would fail),
 * otherwise encrypted but unverified. Only localhost defaults to plaintext
 * (a local Docker Postgres usually has no TLS). An explicit `sslmode` in the
 * URL wins; it is stripped from the URL because node-postgres would let it
 * override the ssl options built here.
 */
export function buildPoolConfig(databaseUrl: string, caCertPath: string): { connectionString: string; ssl: pg.PoolConfig['ssl']; tls: SyncTls } {
  let url: URL | undefined;
  try { url = new URL(databaseUrl); } catch { /* e.g. user:pass@ with an empty host */ }
  if (!url) {
    // Unparseable here but maybe not for pg (`postgres://u:p@/db?host=...`).
    // Fail safe: encrypted, unless it names a unix socket.
    const host = /[?&]host=([^&]*)/.exec(databaseUrl)?.[1];
    if (host && decodeURIComponent(host).startsWith('/')) return { connectionString: databaseUrl, ssl: false, tls: 'off' };
    if (caCertPath) {
      return { connectionString: databaseUrl, ssl: { ca: readFileSync(caCertPath, 'utf-8'), rejectUnauthorized: true, checkServerIdentity: () => undefined }, tls: 'verify-ca' };
    }
    return { connectionString: databaseUrl, ssl: { rejectUnauthorized: false }, tls: 'unverified' };
  }

  const sslmode = url.searchParams.get('sslmode');
  for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(k);
  const connectionString = url.toString();

  const verified = () => ({
    connectionString,
    ssl: { ca: readFileSync(caCertPath, 'utf-8'), rejectUnauthorized: true, checkServerIdentity: () => undefined },
    tls: 'verify-ca' as const,
  });
  const unverified = { connectionString, ssl: { rejectUnauthorized: false }, tls: 'unverified' as const };

  if (sslmode === 'disable') return { connectionString, ssl: false, tls: 'off' };
  if (caCertPath) return verified();
  if (sslmode === 'verify-ca' || sslmode === 'verify-full') {
    throw new Error(`sslmode=${sslmode} needs the server CA: set YAPA_SYNC_CA_CERT (plugin option sync_ca_cert)`);
  }
  if (sslmode) return unverified; // require / prefer / allow
  // node-postgres also honors ?host=; a leading '/' there is a unix socket.
  const hostParam = url.searchParams.get('host');
  const local = hostParam ? hostParam.startsWith('/') || LOCAL_HOSTS.has(hostParam) : LOCAL_HOSTS.has(url.hostname);
  if (local) return { connectionString, ssl: false, tls: 'off' };
  return unverified;
}

const poolKey = () => {
  const cfg = getConfig();
  return JSON.stringify([cfg.SYNC_DATABASE_URL, cfg.SYNC_CA_CERT]);
};

/** TLS mode of the current remote's pool (for sync status). */
export function getSyncTlsMode(): SyncTls {
  return pools.get(poolKey())?.tls ?? 'off';
}

/** The pool for the remote the current config names (core config withConfig scopes it per remote). */
export function getPool(): pg.Pool {
  const key = poolKey();
  const open = pools.get(key);
  if (open) return open.pool;
  const cfg = getConfig();
  const { connectionString, ssl, tls } = buildPoolConfig(cfg.SYNC_DATABASE_URL, cfg.SYNC_CA_CERT);
  if (tls === 'unverified') {
    process.stderr.write('[yapa-sync] TLS without server verification: set YAPA_SYNC_CA_CERT (plugin option sync_ca_cert) to the server CA\n');
  }
  const pool = new Pool({ connectionString, ssl, max: 5 });
  pools.set(key, { pool, tls });
  return pool;
}

/** Close every open pool. */
export async function closePool(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map(p => p.pool.end()));
}

export type { RemoteDocument };

/** Insert or update a document in the remote database. */
export async function upsertRemoteDocument(doc: {
  id: string;
  collection: string;
  content: string;
  embedding: number[];
  metadata: Record<string, any>;
  origin_user: string;
  created_at: number;
  updated_at: number;
}): Promise<void> {
  const p = getPool();
  const embeddingStr = `[${doc.embedding.join(',')}]`;

  await p.query(
    `INSERT INTO documents (id, collection, content, embedding, metadata, origin_user, created_at, updated_at)
     VALUES ($1, $2, $3, $4::vector, $5::jsonb, $6, to_timestamp($7), to_timestamp($8))
     ON CONFLICT (id) DO UPDATE SET
       collection = EXCLUDED.collection,
       content = EXCLUDED.content,
       embedding = EXCLUDED.embedding,
       metadata = EXCLUDED.metadata,
       updated_at = EXCLUDED.updated_at,
       synced_at = now()`,
    [doc.id, doc.collection, doc.content, embeddingStr, JSON.stringify(doc.metadata), doc.origin_user, doc.created_at, doc.updated_at],
  );
}

/** created_at (unix seconds) of the remote row with this id, or undefined if none. */
export async function getRemoteCreatedAt(id: string): Promise<number | undefined> {
  const p = getPool();
  const result = await p.query('SELECT extract(epoch from created_at)::bigint AS c FROM documents WHERE id = $1', [id]);
  return result.rows[0] ? Number(result.rows[0].c) : undefined;
}

/** Owner and creation time (unix s) of each id that exists remotely; missing ids are absent. */
export async function getRemoteOwnersByIds(ids: string[]): Promise<Map<string, { owner: string; createdAt: number }>> {
  if (ids.length === 0) return new Map();
  const p = getPool();
  const result = await p.query('SELECT id, origin_user, extract(epoch from created_at)::bigint AS c FROM documents WHERE id = ANY($1::text[])', [ids]);
  return new Map(result.rows.map(r => [r.id as string, { owner: r.origin_user as string, createdAt: Number(r.c) }]));
}

/** Remote collection currently holding each of these ids (ids absent remotely are omitted). */
export async function getRemoteCollectionsByIds(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const p = getPool();
  const result = await p.query('SELECT id, collection FROM documents WHERE id = ANY($1::text[])', [ids]);
  return new Map(result.rows.map(r => [r.id as string, r.collection as string]));
}

/** Highest `<user>-<n>` task number on the remote for this user (0 if none). */
export async function getRemoteMaxTaskNumber(user: string): Promise<number> {
  const p = getPool();
  const result = await p.query(
    `SELECT COALESCE(MAX(substring(id from char_length($1) + 2)::bigint), 0) AS n
       FROM documents
      WHERE left(id, char_length($1) + 1) = $1 || '-'
        AND substring(id from char_length($1) + 2) ~ '^[0-9]+$'`,
    [user],
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** Find documents similar to the given embedding in a collection. */
export async function findSimilarRemote(
  collection: string,
  embedding: number[],
  threshold: number = getConfig().SYNC_SIMILARITY_THRESHOLD,
  /** Only match this user's rows (personal collections: never link to, or learn ids of, a teammate's `global`). */
  owner?: string,
): Promise<Array<{ id: string; similarity: number }>> {
  const p = getPool();
  const embeddingStr = `[${embedding.join(',')}]`;

  const result = await p.query(
    `SELECT id, 1 - (embedding <=> $1::vector) AS similarity
     FROM documents
     WHERE collection = $2
       AND 1 - (embedding <=> $1::vector) > $3${owner ? '\n       AND origin_user = $4' : ''}
     ORDER BY similarity DESC
     LIMIT 5`,
    owner ? [embeddingStr, collection, threshold, owner] : [embeddingStr, collection, threshold],
  );

  return result.rows.map(r => ({ id: r.id, similarity: parseFloat(r.similarity) }));
}

/** Add related_ids to a remote document. */
export async function addRemoteRelatedIds(id: string, newRelatedIds: string[]): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE documents
     SET related_ids = ARRAY(SELECT DISTINCT unnest(array_cat(related_ids, $1::text[]))),
         synced_at = now()
     WHERE id = $2`,
    [newRelatedIds, id],
  );
}

/** Who is pulling: rows last written by this user+device are this device's own echoes. */
export interface PullIdentity {
  user: string;
  device: string;
}

export interface RemoteDocsQuery {
  /** Only rows originally written by this user (personal collections, e.g. `global`). */
  onlyOwnRows?: boolean;
  /**
   * Also return rows this device wrote (normally skipped as echoes). Used once,
   * by a store's first-ever pull, to rebuild a wiped or brand-new store.
   */
  includeOwnDevice?: boolean;
}

/**
 * Build the pull query. Skips this device's own writes (`origin_device` is the
 * LAST writer's device) and legacy rows from this user that predate device
 * stamping (they came from this install before the upgrade). Everything else,
 * including this user's rows from other devices, is returned.
 */
export function buildRemoteDocsSinceQuery(
  collection: string,
  sinceTimestamp: number,
  self: PullIdentity,
  opts: RemoteDocsQuery = {},
): { text: string; values: unknown[] } {
  // Bind only the parameters the final SQL references: Postgres rejects a
  // query whose bind count differs from its placeholders.
  const values: unknown[] = [collection, sinceTimestamp];
  const param = (v: unknown) => { values.push(v); return `$${values.length}`; };
  let text = `SELECT id, collection, content, embedding::text, metadata, origin_user, related_ids, synced_at, created_at, updated_at
     FROM documents
     WHERE collection = $1
       AND synced_at > to_timestamp($2)`;
  let userParam: string | undefined;
  if (!opts.includeOwnDevice) {
    userParam = param(self.user);
    const deviceParam = param(self.device);
    text += `
       AND COALESCE(metadata->>'origin_device', '') <> ${deviceParam}
       AND NOT (origin_user = ${userParam} AND metadata->>'origin_device' IS NULL)`;
  }
  if (opts.onlyOwnRows) text += `\n       AND origin_user = ${userParam ?? param(self.user)}`;
  text += `\n     ORDER BY synced_at ASC`;
  return { text, values };
}

/** Get remote documents synced after a timestamp, minus this device's own writes. */
export async function getRemoteDocsSince(
  collection: string,
  sinceTimestamp: number,
  self: PullIdentity,
  opts: RemoteDocsQuery = {},
): Promise<RemoteDocument[]> {
  const p = getPool();
  const query = buildRemoteDocsSinceQuery(collection, sinceTimestamp, self, opts);
  const result = await p.query(query.text, query.values);

  return result.rows.map(r => ({
    id: r.id,
    collection: r.collection,
    content: r.content,
    embedding: parseEmbedding(r.embedding),
    metadata: r.metadata,
    origin_user: r.origin_user,
    related_ids: r.related_ids ?? [],
    synced_at: r.synced_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

/**
 * Delete documents from remote by IDs — only rows `owner` originally wrote.
 * Forgetting a teammate's memory is a local decision (see deletes.ts
 * tombstones); it must never remove the shared row for everyone.
 */
export async function deleteRemoteDocuments(ids: string[], owner: string): Promise<number> {
  if (ids.length === 0) return 0;
  const p = getPool();
  const result = await p.query(
    'DELETE FROM documents WHERE id = ANY($1::text[]) AND origin_user = $2',
    [ids, owner],
  );
  return result.rowCount ?? 0;
}

/** Remote collections holding rows this user wrote (recovery: what to re-subscribe). */
export async function getRemoteCollectionsForUser(user: string): Promise<string[]> {
  const p = getPool();
  const result = await p.query('SELECT DISTINCT collection FROM documents WHERE origin_user = $1 ORDER BY collection', [user]);
  return result.rows.map(r => r.collection);
}

/** Get distinct collection names (with doc counts) from the remote database. */
export async function getRemoteCollections(): Promise<Array<{ name: string; count: number }>> {
  const p = getPool();
  const result = await p.query(
    'SELECT collection, COUNT(*) AS count FROM documents GROUP BY collection ORDER BY collection',
  );
  return result.rows.map(r => ({ name: r.collection, count: parseInt(r.count, 10) }));
}

/** Check if the remote database is reachable and has the correct schema. */
export async function checkRemoteHealth(): Promise<{ ok: boolean; error?: string }> {
  try {
    const p = getPool();
    const result = await p.query('SELECT 1 FROM schema_version LIMIT 1');
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: redactSyncError(e instanceof Error ? e.message : String(e)) };
  }
}

function parseEmbedding(embeddingStr: string): number[] {
  // pgvector returns embeddings as "[0.1,0.2,...]"
  return JSON.parse(embeddingStr);
}

/**
 * The collection home registry (several remotes, multi-remote design
 * vuldin-845): a remote records which collections are its own, so a machine
 * that also knows another remote never pushes one of them there. A remote
 * stores only its own collections' names, never another remote's.
 */
const HOMES_SCHEMA = `
CREATE TABLE IF NOT EXISTS yapa_remote_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  remote_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_home (
  collection text PRIMARY KEY,
  claimed_by text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now()
);`;

const homesReady = new Map<string, Promise<string>>();

/** This remote's id, creating the registry tables and the id on first use. */
export function remoteHomeId(): Promise<string> {
  const key = poolKey();
  let ready = homesReady.get(key);
  if (!ready) {
    ready = (async () => {
      const p = getPool();
      await p.query(HOMES_SCHEMA);
      await p.query(`INSERT INTO yapa_remote_identity (singleton, remote_id) VALUES (true, md5(random()::text || clock_timestamp()::text)) ON CONFLICT (singleton) DO NOTHING`);
      const r = await p.query('SELECT remote_id FROM yapa_remote_identity WHERE singleton');
      return String(r.rows[0].remote_id);
    })().catch(e => {
      homesReady.delete(key);
      throw e;
    });
    homesReady.set(key, ready);
  }
  return ready;
}

/** Which of `collections` this remote is home to. */
export async function remoteHomesHere(collections: string[]): Promise<Set<string>> {
  if (!collections.length) return new Set();
  await remoteHomeId();
  const r = await getPool().query('SELECT collection FROM collection_home WHERE collection = ANY($1::text[])', [collections]);
  return new Set(r.rows.map((row: { collection: string }) => row.collection));
}

/** Record `collections` as this remote's own (first claim wins). */
export async function claimRemoteHomes(collections: string[], by: string): Promise<void> {
  if (!collections.length) return;
  await remoteHomeId();
  await getPool().query(
    `INSERT INTO collection_home (collection, claimed_by) SELECT unnest($1::text[]), $2 ON CONFLICT (collection) DO NOTHING`,
    [collections, by],
  );
}
