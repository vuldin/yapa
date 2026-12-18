import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  getDocumentsByFilter,
  getStore,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import { registerMaintenanceTools } from './tools-maintenance.js';
import { resolveConfig } from './config.js';

let dir: string;
const tools = new Map<string, any>();
const exec = { signal: new AbortController().signal } as any;
const run = async (name: string, args: Record<string, any> = {}) => {
  const def = tools.get(name);
  const value = await def.execute(args, exec);
  return { value, text: def.output.render(args, value)[0].text as string };
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-maint-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_MEMORY_EXPIRY_DAYS: '180',
    YAPA_MEMORY_EXPIRY_MAX_SALIENCE: '0.2',
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
  registerMaintenanceTools(
    { tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any,
    () => resolveConfig({}),
  );
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH maintenance tools', () => {
  it('registers the CLI-parity maintenance surface', () => {
    expect([...tools.keys()].sort()).toEqual([
      'yapa_capture_status',
      'yapa_impact_digest',
      'yapa_janitor_status',
      'yapa_memory_expire',
      'yapa_memory_harvest_summaries',
      'yapa_memory_sweep_findings',
    ]);
  });

  it('reports capture health and says when the health path is off', async () => {
    const { text } = await run('yapa_capture_status');
    expect(text).toContain('Capture over the last 7 day(s)');
    expect(text).toContain('Last success:');
    expect(text).toContain('cumulative');
    expect(text).toContain('Status: OK');
  });

  it('renders an impact digest and validates its arguments', async () => {
    const { text } = await run('yapa_impact_digest', { days: 7, format: 'json' });
    const digest = JSON.parse(text);
    expect(digest).toMatchObject({ requires_human_approval: true, regressions: [] });
    expect(digest.window.days).toBe(7);
    expect((await run('yapa_impact_digest', { days: 0 })).text).toContain('between 1 and 90');
    await expect(run('yapa_impact_digest', { format: 'xml' })).rejects.toThrow(/format/);
  });

  it('previews age expiry and archives only when asked', async () => {
    await getStore().addDocument('global', 'old-note', 'an ordinary note nobody touched', {
      type: 'memory',
      username: 'tester',
      created_at: 1,
      updated_at: 1,
      salience: 0.1,
      is_synced: false,
    });

    const preview = await run('yapa_memory_expire');
    expect(preview.text).toContain('1 memory would be archived');
    expect(preview.text).toContain('old-note');
    let [doc] = await getDocumentsByFilter('global', { type: 'memory' });
    expect(doc.metadata.archived).toBeUndefined();

    const applied = await run('yapa_memory_expire', { apply: true });
    expect(applied.text).toContain('1 memory archived');
    [doc] = await getDocumentsByFilter('global', { type: 'memory' });
    expect(doc.metadata.archived).toBe(true);
  });

  it('rejects an invalid harvest review combination before touching the store', async () => {
    expect((await run('yapa_memory_harvest_summaries', { from: '/tmp/plan.json' })).text)
      .toContain('add `apply: true`');
    expect((await run('yapa_memory_harvest_summaries', { save: '/tmp/plan.json', apply: true })).text)
      .toContain('drop `apply`');
  });

  it('validates the findings sweep before calling the model', async () => {
    expect((await run('yapa_memory_sweep_findings', { collection: 'global', from: '/tmp/plan.json' })).text)
      .toContain('add `apply: true`');
    expect((await run('yapa_memory_sweep_findings', { collection: 'global', ids: ['a'] })).text)
      .toContain('add `from`');
    expect((await run('yapa_memory_sweep_findings', { collection: 'global', limit: -1 })).text)
      .toContain('non-negative integer');
  });

  it('dry-runs the harvest when there are no summaries', async () => {
    const { text } = await run('yapa_memory_harvest_summaries');
    expect(text).toContain('0 session summaries not harvested yet');
  });

  it('shows the janitor state', async () => {
    const { text } = await run('yapa_janitor_status');
    expect(text).toContain('Janitor:');
    expect(text).toContain('Last run:');
  });
});
