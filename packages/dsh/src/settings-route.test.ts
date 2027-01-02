import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, readImpactEvents, resetConfig, setConfig } from '@yapa/core';
import {
  SETTINGS_PATH,
  applyConfigOps,
  publicConfig,
  publicEffective,
  publicUser,
  registerSettingsRoute,
} from './settings-route.js';

/** A fake Host credential store: values by reference name. */
function store(initial: Record<string, string> = {}) {
  const refs: Record<string, string> = { ...initial };
  return {
    refs,
    resolve: async (ref: string) => (refs[ref] ? { value: refs[ref], source: 'store' } : undefined),
    describe: async (ref: string) => ({ configured: !!refs[ref], ...(refs[ref] ? { source: 'store' } : {}), writable: true }),
    set: async (ref: string, value: string) => { refs[ref] = value; },
    unset: async (ref: string) => { delete refs[ref]; },
  };
}

function harness(
  config: Record<string, unknown>,
  override: Record<string, unknown> = {},
  credentials = store(),
  options: { failEdit?: boolean } = {},
) {
  const entry = { id: 'include:yapa' };
  let current = { ...config };
  let user = { ...override };
  let routes: Record<string, any> = {};
  let editCalled = 0;
  const editor = {
    configuration: () => [{ entry, override: user }],
    edit: async (_entry: unknown, change: (value: unknown) => unknown) => {
      editCalled += 1;
      if (options.failEdit) throw new Error('config write failed');
      current = change(current) as Record<string, unknown>;
      user = { ...current };
    },
  };
  const ctx: any = {
    connection: { fetch: { register: (route: any) => { routes[route.path] = route; } } },
    inject: (_deps: string[], callback: (child: any) => void) => callback(ctx),
    fiber: { entry },
    get: (name: string) => name === 'configEditor' ? editor : undefined,
  };
  let changes = 0;
  registerSettingsRoute(ctx, () => current, { credentials, secretChanged: () => { changes += 1; } });
  return {
    route: routes[SETTINGS_PATH],
    current: () => current,
    edits: () => editCalled,
    credentials,
    secretChanges: () => changes,
  };
}

/** Event fields without the unix timestamp, which can contain the test's setting value. */
function fieldsWithoutTimestamp(events: any[]): any[] {
  return events.map(event => Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'ts')));
}

function expectSettingChangeKeysOnly(events: any[]): void {
  expect(events.map(e => e.key).sort()).toEqual(['captureMinChars']);
  const raw = JSON.stringify(fieldsWithoutTimestamp(events));
  expect(raw).not.toContain('postgres://user:secret');
  expect(raw).not.toContain('500');
}

async function submitSettingChange(route: any, clock?: number): Promise<void> {
  if (clock !== undefined) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock * 1000);
  }
  try {
    const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { op: 'set', path: ['syncDatabaseUrl'], value: 'postgres://user:secret@host/db' },
          { op: 'set', path: ['captureMinChars'], value: 500 },
        ],
      }),
    }));
    expect(response.status).toBe(200);
  } finally {
    if (clock !== undefined) vi.useRealTimers();
  }
}

describe('YAPA settings route', () => {
  it('publishes the row config without secrets or deprecated fields', () => {
    const values = publicConfig({
      syncEnabled: true,
      syncDatabaseUrl: 'postgres://user:secret@host/db',
      captureMinChars: 400,
      projectRoots: ['/root'],
      unknown: 'ignored',
    });
    expect(values).toEqual({ syncEnabled: true, captureMinChars: 400 });
    expect(publicUser({ syncDatabaseUrl: 'postgres://secret', captureMinChars: 400 }))
      .toEqual({ syncDatabaseUrl: null, captureMinChars: 400 });
  });

  it('applies only known scalar operations', () => {
    expect(applyConfigOps({ syncEnabled: false, syncDatabaseUrl: 'secret' }, [
      { op: 'set', path: ['syncEnabled'], value: true },
      { op: 'unset', path: ['syncDatabaseUrl'] },
    ])).toEqual({ syncEnabled: true });
    expect(() => applyConfigOps({}, [{ op: 'set', path: ['projectRoots'], value: ['x'] }]))
      .toThrow();
    expect(() => applyConfigOps({}, [{ op: 'set', path: ['syncEnabled'], value: 'yes' }]))
      .toThrow();
    expect(() => applyConfigOps({}, [{ op: 'set', path: ['captureMinChars'], value: 400 }]))
      .not.toThrow();
    expect(() => applyConfigOps({}, [{ op: 'set', path: ['injectRecall'], value: true }]))
      .toThrow();
  });

  it('serves GET with writability and a redacted user layer', async () => {
    const { route } = harness(
      { syncEnabled: true, syncDatabaseUrl: 'postgres://secret', captureMinChars: 400 },
      { syncDatabaseUrl: 'postgres://secret' },
    );
    const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`));
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({
      values: { syncEnabled: true, captureMinChars: 400 },
      user: { syncDatabaseUrl: null },
      writable: true,
      effective: { syncEnabled: true, captureMinChars: 400, tasksEnabled: true },
      sources: { syncEnabled: 'row', captureMinChars: 'row', syncDatabaseUrl: 'override', tasksEnabled: 'default' },
      configured: { syncDatabaseUrl: true },
    });
    expect(JSON.stringify(body)).not.toContain('postgres://secret');
  });

  it('reports env-sourced effective values without exposing secrets', () => {
    const prev = process.env.YAPA_SYNC_INTERVAL_MS;
    process.env.YAPA_SYNC_INTERVAL_MS = '60000';
    try {
      const result = publicEffective(
        { syncDatabaseUrl: 'postgres://row-secret' },
        { syncEnabled: true },
      );
      expect(result.effective.syncIntervalMs).toBe(60000);
      expect(result.effective.syncEnabled).toBe(true);
      expect(result.sources.syncEnabled).toBe('override');
      expect(result.sources.syncIntervalMs).toBe('env');
      expect(result.configured.syncDatabaseUrl).toBe(true);
      expect(JSON.stringify(result)).not.toContain('postgres://row-secret');
    } finally {
      if (prev === undefined) delete process.env.YAPA_SYNC_INTERVAL_MS;
      else process.env.YAPA_SYNC_INTERVAL_MS = prev;
    }
  });

  it('does not report an env-only secret as configured', async () => {
    const prev = process.env.YAPA_SYNC_DATABASE_URL;
    process.env.YAPA_SYNC_DATABASE_URL = 'postgres://env-secret@host/db';
    try {
      const result = publicEffective({}, {});
      expect(result.sources.syncDatabaseUrl).toBe('env');
      expect(result.configured.syncDatabaseUrl).toBe(false);
      expect(JSON.stringify(result)).not.toContain('postgres://env-secret');

      const { route } = harness({});
      const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`));
      const body = await response.json() as any;
      expect(body.configured.syncDatabaseUrl).toBe(false);
      expect(JSON.stringify(body)).not.toContain('postgres://env-secret');
    } finally {
      if (prev === undefined) delete process.env.YAPA_SYNC_DATABASE_URL;
      else process.env.YAPA_SYNC_DATABASE_URL = prev;
    }
  });

  it('marks a row or override secret configured without exposing it', () => {
    const row = publicEffective({ syncDatabaseUrl: 'postgres://row-secret@host/db' }, {});
    expect(row.configured.syncDatabaseUrl).toBe(true);
    expect(JSON.stringify(row)).not.toContain('postgres://row-secret');

    const override = publicEffective({}, { syncDatabaseUrl: 'postgres://override-secret@host/db' });
    expect(override.configured.syncDatabaseUrl).toBe(true);
    expect(JSON.stringify(override)).not.toContain('postgres://override-secret');
  });

  it('reports an explicit empty override as the effective source', () => {
    const prev = process.env.YAPA_STATUS_LABEL;
    process.env.YAPA_STATUS_LABEL = 'Team';
    try {
      const result = publicEffective({ remoteName: 'row-name' }, { remoteName: '' });
      expect(result.effective.remoteName).toBe('');
      expect(result.sources.remoteName).toBe('override');
    } finally {
      if (prev === undefined) delete process.env.YAPA_STATUS_LABEL;
      else process.env.YAPA_STATUS_LABEL = prev;
    }
  });

  it('saves through the ConfigEditor and returns the new values', async () => {
    const { route, current, edits } = harness(
      { syncEnabled: true, syncDatabaseUrl: 'postgres://secret', captureMinChars: 400 },
    );
    const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { op: 'set', path: ['syncEnabled'], value: false },
          { op: 'set', path: ['captureMinChars'], value: 500 },
        ],
      }),
    }));
    expect(response.status).toBe(200);
    expect(edits()).toBe(1);
    expect(current()).toMatchObject({ syncEnabled: false, captureMinChars: 500 });
    const body = await response.json() as any;
    expect(body.values).toMatchObject({ syncEnabled: false, captureMinChars: 500 });
    expect(JSON.stringify(body)).not.toContain('postgres://secret');
  });

  it('records setting change keys only, never values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-settings-impact-'));
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      const { route } = harness({ syncEnabled: true, captureMinChars: 400 });
      await submitSettingChange(route);
      const events = readImpactEvents({ dir }).filter(e => e.kind === 'settings.changed') as any[];
      expectSettingChangeKeysOnly(events);
    } finally {
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records setting change keys only when the ledger timestamp contains the setting value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-settings-impact-'));
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      const { route } = harness({ syncEnabled: true, captureMinChars: 400 });
      await submitSettingChange(route, 1797550050);
      const events = readImpactEvents({ dir }).filter(e => e.kind === 'settings.changed') as any[];
      expect(events.map(e => e.ts)).toEqual([1797550050]);
      expectSettingChangeKeysOnly(events);
    } finally {
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed operations without writing', async () => {
    const { route, current } = harness({ syncEnabled: true });
    const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [{ op: 'set', path: ['nope'], value: true }] }),
    }));
    expect(response.status).toBe(400);
    expect(current()).toEqual({ syncEnabled: true });
  });

  it('does not report saved values when the row edit fails', async () => {
    const { route, current } = harness({ syncEnabled: true }, {}, store(), { failEdit: true });
    const response = await route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [{ op: 'set', path: ['syncEnabled'], value: false }] }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Could not save YAPA settings' });
    expect(current()).toEqual({ syncEnabled: true });
  });

  it('reports read-only when the profile has no ConfigEditor', async () => {
    const { route } = harness({});
    // Replace the fake context's editor lookup by constructing a route without one.
    const ctx: any = {
      connection: { fetch: { register: (value: any) => { (ctx as any).route = value; } } },
      inject: (_deps: string[], callback: (child: any) => void) => callback(ctx),
      fiber: { entry: { id: 'include:yapa' } },
      get: () => undefined,
    };
    registerSettingsRoute(ctx, () => ({}));
    const read = await ctx.route.fetch(new Request(`http://localhost${SETTINGS_PATH}`));
    expect((await read.json() as any).writable).toBe(false);
    const write = await ctx.route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [] }),
    }));
    expect(write.status).toBe(503);
    expect(route).toBeDefined();
  });

  describe('the sync URL lives in the credential store (vuldin-752)', () => {
    const post = (route: any, ops: unknown[]) => route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops }),
    }));

    it('stores a URL entered on the page and leaves the row alone', async () => {
      const h = harness({ syncEnabled: true });
      const response = await post(h.route, [{ op: 'set', path: ['syncDatabaseUrl'], value: 'postgres://u:pw@home:5433/yapa' }]);
      expect(response.status).toBe(200);
      expect(h.credentials.refs.YAPA_SYNC_DATABASE_URL).toBe('postgres://u:pw@home:5433/yapa');
      expect(h.edits()).toBe(0);
      expect(h.current()).toEqual({ syncEnabled: true });
      expect(h.secretChanges()).toBe(1);
      const body = await response.json() as any;
      expect(body.configured.syncDatabaseUrl).toBe(true);
      expect(body.sources.syncDatabaseUrl).toBe('store');
      expect(JSON.stringify(body)).not.toContain('pw@home');
    });

    it('a URL saved alongside other fields edits the row without the URL', async () => {
      const h = harness({ syncEnabled: false, syncDatabaseUrl: 'postgres://old:pw@host/db' });
      await post(h.route, [
        { op: 'set', path: ['syncEnabled'], value: true },
        { op: 'set', path: ['syncDatabaseUrl'], value: 'postgres://new:pw@host/db' },
      ]);
      expect(h.edits()).toBe(1);
      expect(h.current()).toEqual({ syncEnabled: true });
      expect(h.credentials.refs.YAPA_SYNC_DATABASE_URL).toBe('postgres://new:pw@host/db');
    });

    it('clearing removes the stored URL', async () => {
      const h = harness({}, {}, store({ YAPA_SYNC_DATABASE_URL: 'postgres://u:pw@h/db' }));
      const read = await (await h.route.fetch(new Request(`http://localhost${SETTINGS_PATH}`))).json() as any;
      expect(read.configured.syncDatabaseUrl).toBe(true);
      expect(JSON.stringify(read)).not.toContain('pw@h');
      await post(h.route, [{ op: 'unset', path: ['syncDatabaseUrl'] }]);
      expect(h.credentials.refs.YAPA_SYNC_DATABASE_URL).toBeUndefined();
      expect(h.secretChanges()).toBe(1);
    });

    it('refuses to save the URL when there is no credential store, without writing the row', async () => {
      const entry = { id: 'include:yapa' };
      let edited = false;
      const ctx: any = {
        connection: { fetch: { register: (value: any) => { ctx.route = value; } } },
        inject: (_d: string[], cb: (c: any) => void) => cb(ctx),
        fiber: { entry },
        get: (n: string) => n === 'configEditor' ? { configuration: () => [], edit: async () => { edited = true; } } : undefined,
      };
      registerSettingsRoute(ctx, () => ({}));
      const response = await post(ctx.route, [{ op: 'set', path: ['syncDatabaseUrl'], value: 'postgres://u:pw@h/db' }]);
      expect(response.status).toBe(400);
      expect(edited).toBe(false);
    });
  });

  it('lists named remotes with a write-only URL field each, kept in the credential store (vuldin-862)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-settings-remotes-'));
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }] }));
    setConfig(createConfig({ YAPA_USERNAME: 'alex', YAPA_SCOPE_FILE: join(dir, 'scope.json') }));
    try {
      const h = harness({}, {}, store({ YAPA_REMOTE_HOME_DATABASE_URL: 'postgres://u:pw@home/yapa' }));
      const read = await (await h.route.fetch(new Request(`http://localhost${SETTINGS_PATH}`))).json() as any;
      expect(read.remotes).toEqual([{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }]);
      expect(read.configured['remote:home']).toBe(true);
      expect(read.sources['remote:home']).toBe('store');
      expect(read.configured['remote:work']).toBe(false);
      expect(JSON.stringify(read)).not.toContain('pw@home');
      const post = (ops: unknown[]) => h.route.fetch(new Request(`http://localhost${SETTINGS_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops }),
      }));
      expect((await post([{ op: 'set', path: ['remote:work'], value: 'postgres://u:pw@work/yapa' }])).status).toBe(200);
      expect(h.credentials.refs.YAPA_REMOTE_WORK_DATABASE_URL).toBe('postgres://u:pw@work/yapa');
      expect(h.edits()).toBe(0);
      expect(h.secretChanges()).toBe(1);
      expect((await post([{ op: 'set', path: ['remote:nope'], value: 'postgres://x' }])).status).toBe(400);
      await post([{ op: 'unset', path: ['remote:home'] }]);
      expect(h.credentials.refs.YAPA_REMOTE_HOME_DATABASE_URL).toBeUndefined();
    } finally {
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
