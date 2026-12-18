/**
 * Leases and counters for the direct PostgreSQL backend.
 *
 * This is the same coordination contract as the remote PostgreSQL database
 * (shared leases, lease_log and counters tables),
 * implemented against the database the direct backend already connects to.
 * The direct PostgreSQL schema is its own v1 schema, so these tables are
 * created lazily with IF NOT EXISTS and are not stamped into schema_version;
 * the remote database's migration files remain the authority for a service-managed
 * database.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getConfig } from '../config.js';
import { getDeviceId } from './device.js';
import { getPool } from './postgres.js';
import { CoordinationUnavailableError } from './coordination.js';
import {
  EXPIRED_KEEP_SECONDS,
  LEASE_TTL_DEFAULT,
  LEASE_TTL_MAX,
  LEASE_TTL_MIN,
  MAX_SCOPE,
  TASK_COUNTER_COLLECTION,
  LocalCoordinationError,
  effectiveScope,
} from './local-coordination.js';
import type {
  Coordination,
  Lease,
  LeaseAcquireRequest,
  LeaseAcquireResult,
  LeaseReleaseResult,
} from './backend.js';

const COLLECTION_RE = /^[A-Za-z0-9._-]{1,200}$/;
const KEY_RE = /^[A-Za-z0-9._:@/-]{1,200}$/;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const COUNTER_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OUTCOME_RE = /^[A-Za-z0-9._ :-]{0,64}$/;

const COORDINATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  collection      TEXT NOT NULL,
  key             TEXT NOT NULL,
  holder_user     TEXT NOT NULL,
  holder_device   TEXT,
  holder_session  TEXT NOT NULL,
  title           TEXT,
  scope           TEXT[] NOT NULL,
  ttl_seconds     INTEGER NOT NULL CHECK (ttl_seconds > 0),
  acquired_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,
  took_over_from  JSONB,
  PRIMARY KEY (collection, key)
);
CREATE INDEX IF NOT EXISTS idx_leases_scope ON leases USING gin (scope);
CREATE INDEX IF NOT EXISTS idx_leases_holder ON leases (collection, holder_user, holder_session);

CREATE TABLE IF NOT EXISTS lease_log (
  seq             BIGSERIAL PRIMARY KEY,
  at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  collection      TEXT NOT NULL,
  key             TEXT NOT NULL,
  action          TEXT NOT NULL,
  actor           TEXT NOT NULL,
  device          TEXT,
  session         TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  detail          JSONB
);
CREATE INDEX IF NOT EXISTS idx_lease_log_key ON lease_log (collection, key, seq);

CREATE TABLE IF NOT EXISTS counters (
  collection  TEXT NOT NULL,
  name        TEXT NOT NULL,
  value       BIGINT NOT NULL CHECK (value >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT NOT NULL,
  PRIMARY KEY (collection, name)
);
`;

const LEASE_COLS = `collection, key, holder_user, holder_device, holder_session, title, scope, ttl_seconds,
  floor(extract(epoch from acquired_at))::bigint AS acquired_at,
  floor(extract(epoch from heartbeat_at))::bigint AS heartbeat_at,
  floor(extract(epoch from expires_at))::bigint AS expires_at,
  (expires_at <= clock_timestamp()) AS expired, took_over_from`;

const bad = (message: string) => new LocalCoordinationError('invalid_request', message);

function assertMatch(value: unknown, re: RegExp, what: string): string {
  if (typeof value !== 'string' || !re.test(value)) throw bad(`${what} must match ${re.source}`);
  return value;
}

function assertCollection(value: unknown): string {
  return assertMatch(value, COLLECTION_RE, 'collection');
}

function assertKey(value: unknown, what = 'key'): string {
  return assertMatch(value, KEY_RE, what);
}

function assertSession(value: unknown): string {
  return assertMatch(value, SESSION_RE, 'session');
}

function assertScope(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SCOPE) throw bad(`scope must be an array of at most ${MAX_SCOPE} strings`);
  return [...new Set(value.map(v => assertKey(v, 'scope entries')))].sort();
}

function assertTtl(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < LEASE_TTL_MIN || value > LEASE_TTL_MAX) {
    throw bad(`ttl_seconds must be an integer from ${LEASE_TTL_MIN} to ${LEASE_TTL_MAX}`);
  }
  return value;
}

function assertFloor(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw bad('floor must be a non-negative integer');
  return value;
}

function assertCounterName(value: unknown): string {
  return assertMatch(value, COUNTER_RE, 'name');
}

function assertOutcome(value: unknown): string {
  if (value === undefined) return 'done';
  return assertMatch(value, OUTCOME_RE, 'outcome');
}

function assertReclaim(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw bad('reclaim must be a boolean');
  return value;
}

function assertTitle(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 300) throw bad('title must be a string of at most 300 characters');
  return value;
}

function toLease(row: Record<string, any>): Lease {
  return {
    collection: row.collection,
    key: row.key,
    holder: { user: row.holder_user, session: row.holder_session, device: row.holder_device ?? null },
    title: row.title ?? null,
    scope: row.scope ?? [],
    ttl_seconds: Number(row.ttl_seconds),
    acquired_at: Number(row.acquired_at),
    heartbeat_at: Number(row.heartbeat_at),
    expires_at: Number(row.expires_at),
    expired: Boolean(row.expired),
    took_over_from: row.took_over_from ?? null,
  };
}

const isMine = (lease: Lease, me: string, session: string) =>
  lease.holder.user === me && lease.holder.session === session;

/** Per remote target: each remote database gets its own tables. */
const schemaReadyByTarget = new Map<string, Promise<void>>();

/** Create the coordination tables on a direct Postgres target, once per process and target. */
export function ensureCoordinationSchema(): Promise<void> {
  const target = JSON.stringify([getConfig().SYNC_DATABASE_URL, getConfig().SYNC_CA_CERT]);
  let schemaReady = schemaReadyByTarget.get(target);
  if (!schemaReady) {
    schemaReady = (async () => {
      const pool = getPool();
      const existing = await pool.query(
        `SELECT to_regclass('public.leases') IS NOT NULL AS leases,
                to_regclass('public.lease_log') IS NOT NULL AS lease_log,
                to_regclass('public.counters') IS NOT NULL AS counters`,
      );
      const row = existing.rows[0] ?? {};
      if (row.leases && row.lease_log && row.counters) return;
      await pool.query(COORDINATION_SCHEMA);
    })().catch(error => {
      schemaReadyByTarget.delete(target);
      throw error;
    });
    schemaReadyByTarget.set(target, schemaReady);
  }
  return schemaReady;
}

function unavailable(error: unknown): Error {
  if (error instanceof CoordinationUnavailableError || error instanceof LocalCoordinationError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CoordinationUnavailableError('unreachable', `direct Postgres coordination failed: ${message}`);
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    await ensureCoordinationSchema();
    return await work();
  } catch (error) {
    throw unavailable(error);
  }
}

async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* the connection may already be gone */ }
    throw error;
  } finally {
    client.release();
  }
}

async function lockCollection(client: pg.PoolClient, collection: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('yapa-lease:' || $1, 0))", [collection]);
}

async function logLease(
  client: pg.PoolClient,
  me: string,
  collection: string,
  key: string,
  action: string,
  session: string,
  detail: Record<string, unknown> | null,
): Promise<void> {
  await client.query(
    `INSERT INTO lease_log (collection, key, action, actor, device, session, request_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [collection, key, action, me, getDeviceId(), session, randomUUID(), detail ? JSON.stringify(detail) : null],
  );
}

async function bump(client: pg.PoolClient, collection: string, name: string, floor: number, me: string): Promise<number> {
  const result = await client.query(
    `INSERT INTO counters (collection, name, value, updated_by) VALUES ($1, $2, $3::bigint + 1, $4)
     ON CONFLICT (collection, name) DO UPDATE
       SET value = GREATEST(counters.value, $3::bigint) + 1, updated_at = clock_timestamp(), updated_by = $4
     RETURNING value::text`,
    [collection, name, floor, me],
  );
  return Number(result.rows[0].value);
}

async function maxTaskNumber(client: pg.PoolClient, user: string): Promise<number> {
  const result = await client.query(
    `SELECT COALESCE(MAX(substring(id from char_length($1) + 2)::bigint), 0) AS n
       FROM documents
      WHERE left(id, char_length($1) + 1) = $1 || '-'
        AND substring(id from char_length($1) + 2) ~ '^[0-9]+$'
        AND collection <> 'global'
        AND collection NOT LIKE 'private-%'
        AND collection NOT LIKE 'local-%'`,
    [user],
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** The Coordination face of the direct PostgreSQL backend. */
export function createPostgresCoordination(): Coordination {
  return {
    async leaseAcquire(req: LeaseAcquireRequest): Promise<LeaseAcquireResult> {
      assertCollection(req.collection);
      const key = assertKey(req.key);
      const session = assertSession(req.session);
      const requestedScope = assertScope(req.scope);
      const requestedTtl = assertTtl(req.ttlSeconds);
      const title = assertTitle(req.title);
      const reclaim = assertReclaim(req.reclaim);
      const me = getConfig().USERNAME;
      const device = getDeviceId();

      return run(() => transaction(async client => {
        await lockCollection(client, req.collection);
        await client.query(
          `DELETE FROM leases WHERE collection = $1 AND expires_at < clock_timestamp() - make_interval(secs => $2)`,
          [req.collection, EXPIRED_KEEP_SECONDS],
        );
        const prevRow = (await client.query(
          `SELECT ${LEASE_COLS} FROM leases WHERE collection = $1 AND key = $2 FOR UPDATE`,
          [req.collection, key],
        )).rows[0];
        const prev = prevRow ? toLease(prevRow) : undefined;
        const renewed = prev !== undefined && isMine(prev, me, session);
        const scope = requestedScope !== undefined
          ? effectiveScope(key, requestedScope)
          : renewed ? effectiveScope(key, prev.scope) : effectiveScope(key, []);
        const ttlSeconds = requestedTtl ?? (renewed ? prev.ttl_seconds : LEASE_TTL_DEFAULT);

        const live = (await client.query(
          `SELECT ${LEASE_COLS} FROM leases
            WHERE collection = $1 AND expires_at > clock_timestamp() AND (key = $2 OR scope && $3::text[])`,
          [req.collection, key, scope],
        )).rows.map(toLease);
        const conflicts = live
          .filter(lease => !isMine(lease, me, session) && !(reclaim && lease.holder.user === me))
          .map(lease => ({
            lease,
            overlap: lease.key === key ? [`key:${key}`] : lease.scope.filter(entry => scope.includes(entry)),
          }));
        if (conflicts.length) {
          await logLease(client, me, req.collection, key, 'refused', session, {
            conflicts: conflicts.map(x => ({ key: x.lease.key, holder: x.lease.holder, overlap: x.overlap })),
            ...(reclaim ? { reclaim: true } : {}),
          });
          return { granted: false as const, conflicts };
        }

        const reclaimed = !renewed && live.some(lease => lease.key === key);
        const takeover = prev !== undefined && !renewed
          ? {
            user: prev.holder.user,
            session: prev.holder.session,
            device: prev.holder.device,
            expired_at: prev.expires_at,
            acquired_at: prev.acquired_at,
            ...(reclaimed ? { reclaim: true } : {}),
          }
          : undefined;
        const result = await client.query(
          `INSERT INTO leases (collection, key, holder_user, holder_device, holder_session, title, scope, ttl_seconds,
                               acquired_at, heartbeat_at, expires_at, took_over_from)
           VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::int, clock_timestamp(), clock_timestamp(),
                   clock_timestamp() + make_interval(secs => $8::int), $9::jsonb)
           ON CONFLICT (collection, key) DO UPDATE SET
             holder_user = EXCLUDED.holder_user, holder_device = EXCLUDED.holder_device,
             holder_session = EXCLUDED.holder_session, title = COALESCE(EXCLUDED.title, leases.title),
             scope = EXCLUDED.scope, ttl_seconds = EXCLUDED.ttl_seconds,
             acquired_at = CASE WHEN $10::boolean THEN leases.acquired_at ELSE EXCLUDED.acquired_at END,
             heartbeat_at = EXCLUDED.heartbeat_at, expires_at = EXCLUDED.expires_at,
             took_over_from = CASE WHEN $10::boolean THEN leases.took_over_from ELSE EXCLUDED.took_over_from END
           RETURNING ${LEASE_COLS}`,
          [
            req.collection, key, me, device, session, title, scope, ttlSeconds,
            takeover ? JSON.stringify(takeover) : null, renewed,
          ],
        );
        const lease = toLease(result.rows[0]);
        await logLease(
          client,
          me,
          req.collection,
          key,
          renewed ? 'reacquire' : takeover ? 'takeover' : 'acquire',
          session,
          { scope, ttl_seconds: ttlSeconds, ...(takeover ? { took_over_from: takeover } : {}), ...(reclaimed ? { reclaim: true } : {}) },
        );
        return { granted: true as const, lease, renewed, ...(takeover ? { took_over_from: takeover } : {}) };
      }));
    },

    async leaseHeartbeat(collection, session, keys) {
      const sessionId = assertSession(session);
      if (keys && collection === undefined) throw bad('keys needs a collection');
      if (collection !== undefined) assertCollection(collection);
      const keyList = keys === undefined ? undefined : assertScope(keys);
      const me = getConfig().USERNAME;
      // Like the remote database and local coordination, an expired-but-untaken lease
      // of this session is renewed: any other session could take it, but until
      // it does the holder retains the lease.
      return run(() => transaction(async client => {
        const values: unknown[] = [me, sessionId];
        let where = 'holder_user = $1 AND holder_session = $2';
        if (collection !== undefined) {
          values.push(collection);
          where += ` AND collection = $${values.length}`;
        }
        if (keyList) {
          values.push(keyList);
          where += ` AND key = ANY($${values.length}::text[])`;
        }
        const result = await client.query(
          `UPDATE leases SET heartbeat_at = clock_timestamp(), expires_at = clock_timestamp() + make_interval(secs => ttl_seconds)
            WHERE ${where}
            RETURNING ${LEASE_COLS}`,
          values,
        );
        const renewed = result.rows.map(toLease);
        const lost = (keyList ?? []).filter(key => !renewed.some(lease => lease.key === key));
        return { renewed, lost };
      }));
    },

    async leaseRelease(collection, key, session, outcome): Promise<LeaseReleaseResult> {
      assertCollection(collection);
      const leaseKey = assertKey(key);
      const sessionId = assertSession(session);
      const releaseOutcome = assertOutcome(outcome);
      const me = getConfig().USERNAME;
      return run(() => transaction(async client => {
        await lockCollection(client, collection);
        const row = (await client.query(
          `SELECT ${LEASE_COLS} FROM leases WHERE collection = $1 AND key = $2 FOR UPDATE`,
          [collection, leaseKey],
        )).rows[0];
        if (!row) return { released: false as const, reason: 'not_held' as const };
        const lease = toLease(row);
        if (!isMine(lease, me, sessionId)) {
          return { released: false as const, reason: 'held_by_other' as const, lease };
        }
        await client.query('DELETE FROM leases WHERE collection = $1 AND key = $2', [collection, leaseKey]);
        await logLease(client, me, collection, leaseKey, 'release', sessionId, {
          outcome: releaseOutcome,
          held_seconds: Math.max(0, Math.floor(Date.now() / 1000) - lease.acquired_at),
        });
        return { released: true as const, lease };
      }));
    },

    async leaseList(collection, includeExpired = false) {
      assertCollection(collection);
      return run(() => transaction(async client => {
        const result = await client.query(
          `SELECT ${LEASE_COLS} FROM leases WHERE collection = $1
           ${includeExpired ? '' : 'AND expires_at > clock_timestamp()'}
           ORDER BY acquired_at, key`,
          [collection],
        );
        const now = await client.query(
          `SELECT floor(extract(epoch from clock_timestamp()))::bigint AS now`,
        );
        return {
          leases: result.rows.map(toLease),
          now: Number(now.rows[0]?.now ?? Math.floor(Date.now() / 1000)),
        };
      }));
    },

    async counterNext(collection, name, floor) {
      assertCollection(collection);
      const counter = assertCounterName(name);
      const lowerFloor = assertFloor(floor);
      const me = getConfig().USERNAME;
      return run(() => transaction(client => bump(client, collection, counter, lowerFloor, me)));
    },

    async nextTaskId(floor) {
      const lowerFloor = assertFloor(floor);
      const me = getConfig().USERNAME;
      return run(() => transaction(async client => {
        const serverMax = await maxTaskNumber(client, me);
        const number = await bump(client, TASK_COUNTER_COLLECTION, me, Math.max(lowerFloor, serverMax), me);
        return `${me}-${number}`;
      }));
    },
  };
}
