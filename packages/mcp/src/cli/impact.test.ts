import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, recordImpact, resetConfig, setConfig, setImpactContext } from '@yapa/core';
import { parseImpactTime, runImpact } from './impact.js';

let dir: string;
const NOW = 1_800_000_000; // unix seconds

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-impact-cli-'));
  setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
  setImpactContext({ host: 'cli', version: '9.9.9' });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetConfig();
  setImpactContext(undefined);
});

describe('parseImpactTime', () => {
  it('parses relative spans, all, and UTC dates', () => {
    expect(parseImpactTime('30d', NOW)).toBe(NOW - 30 * 86_400);
    expect(parseImpactTime('24h', NOW)).toBe(NOW - 24 * 3_600);
    expect(parseImpactTime('2w', NOW)).toBe(NOW - 2 * 604_800);
    expect(parseImpactTime('all', NOW)).toBe(0);
    expect(parseImpactTime('2026-12-14', NOW)).toBe(Date.UTC(2026, 11, 14) / 1000);
    expect(parseImpactTime('2026-12-14', NOW, true)).toBe(Date.UTC(2026, 11, 14) / 1000 + 86_399);
  });

  it('rejects nonsense and impossible dates', () => {
    expect(parseImpactTime('yesterday', NOW)).toBeUndefined();
    expect(parseImpactTime('3m', NOW)).toBeUndefined();
    expect(parseImpactTime('2026-02-30', NOW)).toBeUndefined();
    expect(parseImpactTime('', NOW)).toBeUndefined();
  });
});

describe('runImpact', () => {
  it('reports the last 30 days by default and respects --since', () => {
    recordImpact({ kind: 'memory.created', source: 'capture', collection: 'c' }, NOW - 86_400);
    recordImpact({ kind: 'memory.created', source: 'agent', collection: 'c' }, NOW - 40 * 86_400);

    const recent = runImpact([], NOW * 1000);
    expect(recent.exit).toBe(0);
    expect((recent.json as any).events.total).toBe(1);
    expect((recent.json as any).memories.created).toBe(1);
    expect(recent.text).toContain('YAPA impact');
    expect(recent.text).toContain('Memories');

    const wide = runImpact(['--since', '90d'], NOW * 1000);
    expect((wide.json as any).events.total).toBe(2);
    expect((wide.json as any).memories.created_by_source).toEqual({ capture: 1, agent: 1 });

    const all = runImpact(['--since', 'all'], NOW * 1000);
    expect((all.json as any).events.total).toBe(2);
  });

  it('renders markdown with --md and accepts --json', () => {
    recordImpact({ kind: 'task.created', source: 'agent', collection: 'c' }, NOW - 60);
    const md = runImpact(['--md'], NOW * 1000);
    expect(md.exit).toBe(0);
    expect(md.text).toContain('# YAPA impact:');
    expect(md.text).toContain('## Tasks');
    const json = runImpact(['--json'], NOW * 1000);
    expect(json.exit).toBe(0);
    expect((json.json as any).tasks.created).toBe(1);
  });

  it('renders feature usage with --features and --md', () => {
    recordImpact({ kind: 'settings.available', keys: ['syncEnabled', 'tasksEnabled'], source: 'dsh' }, NOW - 300);
    recordImpact({ kind: 'settings.changed', key: 'syncEnabled', source: 'settings-page' }, NOW - 200);
    recordImpact({ kind: 'tools.available', tools: ['yapa_task_create', 'yapa_memory_store'], source: 'dsh' }, NOW - 150);
    recordImpact({ kind: 'tool.called', tool: 'yapa_memory_store' }, NOW - 100);
    const text = runImpact(['--features'], NOW * 1000);
    expect(text.exit).toBe(0);
    expect(text.text).toContain('YAPA feature usage');
    expect(text.text).toContain('syncEnabled: 0 active, 1 changed');
    expect(text.text).toContain('tasksEnabled; last never');
    expect(text.text).toContain('yapa_memory_store: 1 call');
    const md = runImpact(['--features', '--md'], NOW * 1000);
    expect(md.text).toContain('# YAPA feature usage:');
    const json = runImpact(['--features', '--json'], NOW * 1000);
    expect((json.json as any).features.never_used).toEqual({ settings: ['tasksEnabled'], tools: ['yapa_task_create'] });
  });

  it('treats a date-only --until as the end of that UTC day', () => {
    const day = Date.UTC(2026, 11, 14) / 1000;
    recordImpact({ kind: 'task.created' }, day + 3_600);
    const r = runImpact(['--since', '2026-12-14', '--until', '2026-12-14'], (day + 10_000) * 1000);
    expect(r.exit).toBe(0);
    expect((r.json as any).tasks.created).toBe(1);
  });

  it('fails clearly on bad arguments', () => {
    const bad = runImpact(['--since', 'nonsense'], NOW * 1000);
    expect(bad.exit).toBe(2);
    expect((bad.json as any).ok).toBe(false);
    expect(bad.text).toContain('could not parse --since');
    const unknown = runImpact(['--wat'], NOW * 1000);
    expect(unknown.exit).toBe(2);
    expect(unknown.text).toContain('unknown argument: --wat');
    const backwards = runImpact(['--since', '7d', '--until', '14d'], NOW * 1000);
    expect(backwards.exit).toBe(2);
    expect(backwards.text).toContain('--since is after --until');
  });
});
