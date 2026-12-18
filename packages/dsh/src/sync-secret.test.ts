import { describe, expect, it } from 'vitest';
import { migratePlaintextSyncUrl, resolveSyncUrl, SYNC_URL_REF, type CredentialsLike } from './sync-secret.js';

function store(opts: { writable?: boolean; failSet?: boolean } = {}) {
  const refs: Record<string, string> = {};
  const svc: CredentialsLike & { refs: Record<string, string> } = {
    refs,
    resolve: async ref => (refs[ref] ? { value: refs[ref], source: 'store' } : undefined),
    describe: async ref => ({ configured: !!refs[ref], writable: opts.writable !== false }),
    set: async (ref, value) => { if (opts.failSet) throw new Error('disk full'); refs[ref] = value; },
    unset: async ref => { delete refs[ref]; },
  };
  return svc;
}

describe('moving a plaintext sync URL out of the profile (vuldin-752)', () => {
  const quiet = () => {};

  it('stores the URL, then removes it from the row', async () => {
    const s = store();
    let removed = false;
    expect(await migratePlaintextSyncUrl(' postgres://u:pw@home/yapa ', s, async () => { removed = true; }, quiet)).toBe('migrated');
    expect(s.refs[SYNC_URL_REF]).toBe('postgres://u:pw@home/yapa');
    expect(removed).toBe(true);
    expect(await resolveSyncUrl(s)).toBe('postgres://u:pw@home/yapa');
  });

  it('does nothing without a URL in the row', async () => {
    expect(await migratePlaintextSyncUrl(undefined, store(), async () => { throw new Error('no'); }, quiet)).toBe('none');
    expect(await migratePlaintextSyncUrl('  ', store(), async () => { throw new Error('no'); }, quiet)).toBe('none');
  });

  it('keeps the row as it is when the URL cannot be stored: nothing is lost', async () => {
    let removed = false;
    const lines: string[] = [];
    const remove = async () => { removed = true; };
    expect(await migratePlaintextSyncUrl('postgres://u:pw@h/db', undefined, remove, l => lines.push(l))).toBe('kept');
    expect(await migratePlaintextSyncUrl('postgres://u:pw@h/db', store({ writable: false }), remove, l => lines.push(l))).toBe('kept');
    expect(await migratePlaintextSyncUrl('postgres://u:pw@h/db', store({ failSet: true }), remove, l => lines.push(l))).toBe('kept');
    expect(removed).toBe(false);
    expect(lines.join('\n')).not.toContain('pw@h');
  });

  it('reports a row it could not edit, with the URL already stored', async () => {
    const s = store();
    const lines: string[] = [];
    expect(await migratePlaintextSyncUrl('postgres://u:pw@h/db', s, async () => { throw new Error('read-only profile'); }, l => lines.push(l))).toBe('kept');
    expect(s.refs[SYNC_URL_REF]).toBe('postgres://u:pw@h/db');
    expect(lines.join('\n')).toMatch(/remove syncDatabaseUrl from the yapa row by hand/);
  });

  it('falls back to the environment without a credential store', async () => {
    const prev = process.env[SYNC_URL_REF];
    process.env[SYNC_URL_REF] = 'postgres://env/db';
    try {
      expect(await resolveSyncUrl(undefined)).toBe('postgres://env/db');
    } finally {
      if (prev === undefined) delete process.env[SYNC_URL_REF];
      else process.env[SYNC_URL_REF] = prev;
    }
  });
});
