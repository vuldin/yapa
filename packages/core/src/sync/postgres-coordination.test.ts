import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createConfig, setConfig } from '../config.js';
import { LocalCoordinationError } from './local-coordination.js';

const state = vi.hoisted(() => ({ pool: undefined as any }));

vi.mock('./postgres.js', () => ({
  getPool: () => state.pool,
}));

import { createPostgresCoordination, ensureCoordinationSchema } from './postgres-coordination.js';

interface Query { sql: string; params: any[] }

function leaseRow(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    collection: 'project-x',
    key: 'k1',
    holder_user: 'tester',
    holder_device: 'dev',
    holder_session: 'sess-a',
    title: 'work',
    scope: ['key:k1'],
    ttl_seconds: 7200,
    acquired_at: '100',
    heartbeat_at: '100',
    expires_at: '7300',
    expired: false,
    took_over_from: null,
    ...overrides,
  };
}

function fakePool(
  handler: (sql: string, params: any[]) => any,
  options: { tablesExist?: boolean } = {},
): { pool: any; queries: Query[] } {
  const queries: Query[] = [];
  const query = async (sql: string, params: any[] = []) => {
    queries.push({ sql, params });
    if (sql.includes("to_regclass('public.leases')")) {
      const exists = options.tablesExist ?? true;
      return { rows: [{ leases: exists, lease_log: exists, counters: exists }], rowCount: 1 };
    }
    return handler(sql, params) ?? { rows: [], rowCount: 0 };
  };
  const client = { query, release: () => {} };
  const pool = {
    query,
    connect: async () => client,
  };
  return { pool, queries };
}

beforeEach(() => {
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_DEVICE_ID: 'dev',
    YAPA_SYNC_ENABLED: 'true',
    YAPA_SYNC_DATABASE_URL: 'postgres://localhost/yapa',
  }));
});

describe('direct Postgres coordination', () => {
  it('creates the lease, log and counter tables when they are missing', async () => {
    const { pool, queries } = fakePool(() => ({ rows: [] }), { tablesExist: false });
    state.pool = pool;
    await ensureCoordinationSchema();
    const ddl = queries.filter(query => query.sql.includes('CREATE TABLE IF NOT EXISTS')).map(query => query.sql).join('\n');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS leases');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS lease_log');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS counters');
  });

  it('rejects malformed coordination input before touching the database', async () => {
    const { pool, queries } = fakePool(() => ({ rows: [] }));
    state.pool = pool;
    const coord = createPostgresCoordination();
    await expect(coord.leaseAcquire({
      collection: 'project-x', key: 'not a key', session: 'sess-a',
    })).rejects.toBeInstanceOf(LocalCoordinationError);
    expect(queries).toHaveLength(0);
  });

  it('maps lease rows from the list query', async () => {
    const { pool } = fakePool((sql) => {
      if (sql.includes('FROM leases WHERE collection = $1') && !sql.includes('FOR UPDATE')) {
        return { rows: [leaseRow()], rowCount: 1 };
      }
      if (sql.includes('AS now')) return { rows: [{ now: '1000' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const result = await createPostgresCoordination().leaseList('project-x');
    expect(result.now).toBe(1000);
    expect(result.leases[0]).toMatchObject({
      key: 'k1',
      holder: { user: 'tester', session: 'sess-a', device: 'dev' },
      scope: ['key:k1'],
      acquired_at: 100,
      expires_at: 7300,
    });
  });

  it('maps the Postgres expired flag and filters expired rows unless includeExpired', async () => {
    const { pool, queries } = fakePool((sql) => {
      if (sql.includes('FROM leases WHERE collection = $1') && !sql.includes('FOR UPDATE')) {
        return { rows: [leaseRow({ expired: true })], rowCount: 1 };
      }
      if (sql.includes('AS now')) return { rows: [{ now: '1000' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const coord = createPostgresCoordination();

    const filtered = await coord.leaseList('project-x');
    expect(filtered.leases[0].expired).toBe(true);
    const filteredQuery = queries.find(q =>
      q.sql.includes('FROM leases WHERE collection = $1') && !q.sql.includes('FOR UPDATE'))!;
    expect(filteredQuery.sql).toContain('AND expires_at > clock_timestamp()');

    queries.length = 0;
    const all = await coord.leaseList('project-x', true);
    expect(all.leases[0].expired).toBe(true);
    const allQuery = queries.find(q =>
      q.sql.includes('FROM leases WHERE collection = $1') && !q.sql.includes('FOR UPDATE'))!;
    expect(allQuery.sql).not.toContain('AND expires_at > clock_timestamp()');
    expect(allQuery.sql).toContain('(expires_at <= clock_timestamp()) AS expired');
  });

  it('acquires a lease and refuses a conflicting one with the holder', async () => {
    let live: Record<string, any>[] = [];
    const { pool, queries } = fakePool((sql) => {
      if (sql.startsWith('INSERT INTO leases')) return { rows: [leaseRow()], rowCount: 1 };
      if (sql.includes('FROM leases') && sql.includes('scope &&')) return { rows: live, rowCount: live.length };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const coord = createPostgresCoordination();

    const granted = await coord.leaseAcquire({ collection: 'project-x', key: 'k1', session: 'sess-a', title: 'work' });
    expect(granted).toMatchObject({ granted: true, renewed: false, lease: { holder: { user: 'tester', session: 'sess-a' } } });
    expect(queries.some(q => q.sql.startsWith('INSERT INTO lease_log'))).toBe(true);

    live = [leaseRow({ holder_user: 'other', holder_session: 'sess-x' })];
    const refused = await coord.leaseAcquire({ collection: 'project-x', key: 'k1', session: 'sess-b' });
    expect(refused).toMatchObject({ granted: false, conflicts: [{ lease: { holder: { user: 'other', session: 'sess-x' } } }] });
  });

  it('refuses a live lease from this user\'s other session unless it is reclaimed', async () => {
    const prev = leaseRow({ holder_session: 'sess-a' });
    const { pool } = fakePool((sql) => {
      if (sql.startsWith('INSERT INTO leases')) return { rows: [leaseRow({ holder_session: 'sess-b' })], rowCount: 1 };
      if (sql.includes('FROM leases') && sql.includes('scope &&')) return { rows: [prev], rowCount: 1 };
      if (sql.includes('FROM leases') && sql.includes('FOR UPDATE')) return { rows: [prev], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const coord = createPostgresCoordination();
    const refused = await coord.leaseAcquire({ collection: 'project-x', key: 'k1', session: 'sess-b' });
    expect(refused.granted).toBe(false);
    const reclaimed = await coord.leaseAcquire({ collection: 'project-x', key: 'k1', session: 'sess-b', reclaim: true });
    expect(reclaimed).toMatchObject({
      granted: true,
      lease: { holder: { user: 'tester', session: 'sess-b' } },
      took_over_from: { session: 'sess-a', reclaim: true },
    });
  });

  it('reports the overlapping scope when another key conflicts', async () => {
    const { pool } = fakePool((sql) => {
      if (sql.includes('FROM leases') && sql.includes('scope &&')) {
        return { rows: [leaseRow({ key: 'other', holder_user: 'other', holder_session: 'sess-x', scope: ['doc:x', 'key:other'] })], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const refused = await createPostgresCoordination().leaseAcquire({
      collection: 'project-x', key: 'k1', session: 'sess-a', scope: ['doc:x'],
    });
    expect(refused).toMatchObject({ granted: false, conflicts: [{ overlap: ['doc:x'] }] });
  });

  it('renews this session only and reports keys that were lost', async () => {
    const { pool } = fakePool((sql) => {
      if (sql.startsWith('UPDATE leases')) return { rows: [leaseRow({ key: 'k1' })], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const result = await createPostgresCoordination().leaseHeartbeat('project-x', 'sess-a', ['k1', 'k2']);
    expect(result.renewed.map(lease => lease.key)).toEqual(['k1']);
    expect(result.lost).toEqual(['k2']);
  });

  it('never releases a lease held by another session', async () => {
    const { pool } = fakePool((sql) => {
      if (sql.includes('FROM leases') && sql.includes('FOR UPDATE')) {
        return { rows: [leaseRow({ holder_session: 'sess-a' })], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const result = await createPostgresCoordination().leaseRelease('project-x', 'k1', 'sess-b', 'done');
    expect(result).toMatchObject({ released: false, reason: 'held_by_other', lease: { holder: { session: 'sess-a' } } });
  });

  it('allocates counters and next task ids atomically', async () => {
    let value = 0;
    const { pool } = fakePool((sql, params) => {
      if (sql.includes('FROM documents')) return { rows: [{ n: '4' }], rowCount: 1 };
      if (sql.includes('INSERT INTO counters')) {
        value = Math.max(value, Number(params[2])) + 1;
        return { rows: [{ value: String(value) }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    const coord = createPostgresCoordination();
    expect(await coord.counterNext('project-x', 'counter-x', 5)).toBe(6);
    expect(await coord.nextTaskId(0)).toBe('tester-7');
  });

  it('floors next task ids by the exact configured username', async () => {
    setConfig(createConfig({
      YAPA_USERNAME: 'bob.x',
      YAPA_DEVICE_ID: 'dev',
      YAPA_SYNC_ENABLED: 'true',
      YAPA_SYNC_DATABASE_URL: 'postgres://localhost/yapa',
    }));
    const { pool, queries } = fakePool((sql) => {
      if (sql.includes('FROM documents')) return { rows: [{ n: '4' }], rowCount: 1 };
      if (sql.includes('INSERT INTO counters')) return { rows: [{ value: '5' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    state.pool = pool;
    expect(await createPostgresCoordination().nextTaskId(0)).toBe('bob.x-5');
    const query = queries.find(q => q.sql.includes('FROM documents'));
    expect(query?.params).toEqual(['bob.x']);
    expect(query?.sql).toContain("left(id, char_length($1) + 1) = $1 || '-'");
  });
});
