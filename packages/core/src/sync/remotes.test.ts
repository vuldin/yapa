import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { readScopeSettings, ScopeFileError } from '../scope-file.js';
import { readSyncHealth } from './health.js';
import { isSyncConfigured } from './backend.js';
import { applyRemotes, remoteStatusLines, remoteUrlEnv, resolveRemotes } from './remotes.js';

let dir: string;
const scope = (o: Record<string, unknown>) => writeFileSync(join(dir, 'scope.json'), JSON.stringify(o));
const base = (env: Record<string, string> = {}) => createConfig({
  YAPA_USERNAME: 'alex',
  YAPA_SYNC_ENABLED: 'true',
  YAPA_SCOPE_FILE: join(dir, 'scope.json'),
  YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
  ...env,
});

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'yapa-remotes-')); });
afterAll(() => {
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('named remotes (vuldin-859)', () => {
  it('YAPA_SYNC_DATABASE_URL alone is one implicit remote, and the config is unchanged', () => {
    scope({ project_roots: [] });
    const cfg = base({ YAPA_SYNC_DATABASE_URL: 'postgres://u:pw@home/yapa', YAPA_REMOTE_NAME: 'home' });
    const { remotes, problems } = resolveRemotes(cfg);
    expect(problems).toEqual([]);
    expect(remotes).toMatchObject([{ name: 'home', username: 'alex', implicit: true, healthFile: join(dir, 'sync-health.json') }]);
    expect(applyRemotes(cfg, {})).toEqual(cfg);
    expect(remoteStatusLines(cfg, {})).toEqual([]);
    expect(resolveRemotes(base({ YAPA_SYNC_DATABASE_URL: 'postgres://x' })).remotes[0].name).toBe('default');
    expect(resolveRemotes(base()).remotes).toEqual([]);
  });

  it('one named remote: its URL variable, username, name and health record', () => {
    scope({ remotes: [{ name: 'home', username: 'alex' }] });
    expect(remoteUrlEnv('home')).toBe('YAPA_REMOTE_HOME_DATABASE_URL');
    const env = { YAPA_REMOTE_HOME_DATABASE_URL: 'postgres://u:pw@home/yapa' };
    const cfg = applyRemotes(base({ YAPA_USERNAME: 'osuser' }), env);
    expect(cfg).toMatchObject({
      SYNC_DATABASE_URL: 'postgres://u:pw@home/yapa', USERNAME: 'alex', REMOTE_NAME: 'home',
      SYNC_HEALTH_FILE: join(dir, 'sync-health-home.json'),
    });
    expect(isSyncConfigured(cfg)).toBe(true);
    // Applying again changes nothing.
    expect(applyRemotes(cfg, env)).toEqual(cfg);
    expect(JSON.parse(readFileSync(join(dir, 'sync-remotes.json'), 'utf-8'))).toEqual({ remotes: ['home'] });
    expect(remoteStatusLines(cfg, env)).toEqual(['Remote `home`: URL set']);
    expect(remoteStatusLines(cfg, env).join()).not.toContain('pw@home');
  });

  it('a single named remote falls back to YAPA_SYNC_DATABASE_URL (the DSH credential store)', () => {
    scope({ remotes: [{ name: 'home', username: 'alex' }] });
    const cfg = applyRemotes(base({ YAPA_SYNC_DATABASE_URL: 'postgres://u:pw@home/yapa' }), {});
    expect(cfg.SYNC_DATABASE_URL).toBe('postgres://u:pw@home/yapa');
    expect(cfg.REMOTE_NAME).toBe('home');
  });

  it('two remotes route: the process itself has no URL, and a route to an unknown remote is a problem', () => {
    scope({ remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }], collection_remotes: { 'project-x': 'home' } });
    const env = { YAPA_REMOTE_HOME_DATABASE_URL: 'postgres://a', YAPA_REMOTE_WORK_DATABASE_URL: 'postgres://b' };
    const cfg = applyRemotes(base(), env);
    expect(cfg).toMatchObject({ SYNC_ROUTED: true, SYNC_REMOTE: '', SYNC_DATABASE_URL: '' });
    expect(isSyncConfigured(cfg)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'sync-remotes.json'), 'utf-8'))).toEqual({ remotes: ['home', 'work'] });
    expect(remoteStatusLines(base(), env)).toEqual(['Remote `home`: URL set', 'Remote `work`: URL set']);
    scope({ remotes: [{ name: 'home', username: 'alex' }, { name: 'work', username: 'alexw' }], collection_remotes: { 'project-x': 'gone' } });
    const off = applyRemotes(base(), env);
    expect(off.SYNC_ROUTED).toBe(false);
    expect(readSyncHealth(join(dir, 'sync-health-home.json'))).toMatchObject({ status: 'error', code: 'remote_config' });
    expect(remoteStatusLines(base(), env).at(-1)).toMatch(/project-x is assigned to the remote "gone", which is not defined/);
  });

  it('two remotes may not share a username (task ids would collide)', () => {
    const { problems } = resolveRemotes(base(), [{ name: 'home', username: 'alexw' }, { name: 'work', username: 'Alexw' }], {});
    expect(problems.join()).toMatch(/both use the username/);
  });

  it('removing the remotes removes the index, and the scope file never holds a URL', () => {
    scope({ project_roots: [] });
    applyRemotes(base(), {});
    expect(existsSync(join(dir, 'sync-remotes.json'))).toBe(false);
    scope({ remotes: [{ name: 'home', username: 'alex', database_url: 'postgres://u:pw@h/db' }] });
    expect(() => readScopeSettings({ file: join(dir, 'scope.json'), strict: true })).toThrow(ScopeFileError);
    scope({ remotes: [{ name: 'bad name', username: 'x' }] });
    expect(() => readScopeSettings({ file: join(dir, 'scope.json'), strict: true })).toThrow(/letters, digits/);
  });

  it('setConfig installs the remote-derived config for every reader', async () => {
    await import('../index.js'); // registers the transform, as every host does
    scope({ remotes: [{ name: 'home', username: 'alex' }] });
    const prev = process.env.YAPA_REMOTE_HOME_DATABASE_URL;
    process.env.YAPA_REMOTE_HOME_DATABASE_URL = 'postgres://u:pw@home/yapa';
    try {
      setConfig(base({ YAPA_USERNAME: 'osuser' }));
      expect(getConfig()).toMatchObject({ USERNAME: 'alex', REMOTE_NAME: 'home', SYNC_DATABASE_URL: 'postgres://u:pw@home/yapa' });
    } finally {
      if (prev === undefined) delete process.env.YAPA_REMOTE_HOME_DATABASE_URL;
      else process.env.YAPA_REMOTE_HOME_DATABASE_URL = prev;
      scope({ project_roots: [] });
      resetConfig();
    }
  });
});
