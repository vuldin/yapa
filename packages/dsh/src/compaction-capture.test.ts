import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { storeMemory, harvestSummary, recordCapture, scheduleSyncSoon } = vi.hoisted(() => ({
  storeMemory: vi.fn(),
  harvestSummary: vi.fn(),
  recordCapture: vi.fn(),
  scheduleSyncSoon: vi.fn(),
}));

vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@yapa/core')>();
  return {
    ...actual,
    storeMemory,
    harvestSummary,
    recordCapture,
    scheduleSyncSoon,
    getDeviceId: vi.fn(() => 'test-device'),
    getConfig: vi.fn(() => actual.createConfig({})),
  };
});

import { registerCompactionCapture } from './compaction-capture.js';
import { resolveConfig, type ResolvedConfig } from './config.js';
import { getConfig } from '@yapa/core';

type Listener = (...args: any[]) => void;

const scopeDir = mkdtempSync(join(tmpdir(), 'yapa-dsh-compaction-'));
process.env.YAPA_SCOPE_FILE = join(scopeDir, 'scope.json');
writeFileSync(process.env.YAPA_SCOPE_FILE, JSON.stringify({ project_roots: ['/home/vuldin/projects'] }));
afterAll(() => {
  delete process.env.YAPA_SCOPE_FILE;
  rmSync(scopeDir, { recursive: true, force: true });
});

function setup(resolved: ResolvedConfig) {
  const listeners = new Map<string, Listener>();
  const ctx = {
    on: (event: string, listener: Listener) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  };
  registerCompactionCapture(ctx as any, () => resolved);
  return (event: unknown, session = { id: 's1', header: { cwd: '/home/vuldin/projects/acme' } }) =>
    listeners.get('session/event')?.(session, event);
}

describe('compaction capture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getConfig).mockReturnValue(resolveConfig({}).core);
    storeMemory.mockResolvedValue({ ids: ['mem-summary-1'], potential_conflicts: [] });
    harvestSummary.mockResolvedValue({ state: 'done', stored: 2, written: [] });
  });

  it('stores the compaction summary and harvests its durable facts', async () => {
    const fire = setup(resolveConfig({}));
    fire({
      type: 'compaction/summary',
      data: {
        summary: [{ type: 'text', text: 'Remember the build command.' }],
        shadowedTokenCount: 1200,
      },
    });
    await vi.waitFor(() => expect(storeMemory).toHaveBeenCalledOnce());
    const [content, opts] = storeMemory.mock.calls[0];
    expect(content).toContain('Remember the build command.');
    expect(opts).toMatchObject({
      collection: 'project-acme',
      tags: ['compaction', 'journal'],
      salience: 1.5,
      sector: 'episodic',
      metadata: { source: 'compaction', harvest: 'pending' },
    });
    await vi.waitFor(() => expect(harvestSummary).toHaveBeenCalledWith('project-acme', 'mem-summary-1'));
    expect(recordCapture).toHaveBeenCalledWith({ kind: 'compaction' });
    expect(recordCapture).toHaveBeenCalledTimes(1);
  });

  it('stores the summary without harvesting when summary harvest is disabled', async () => {
    vi.mocked(getConfig).mockReturnValue({ ...resolveConfig({}).core, SUMMARY_HARVEST_ENABLED: false });
    const fire = setup(resolveConfig({}));
    fire({
      type: 'compaction/summary',
      data: { summary: [{ type: 'text', text: 'Keep this locally.' }] },
    });
    await vi.waitFor(() => expect(storeMemory).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(harvestSummary).not.toHaveBeenCalled();
  });

  it('ignores summaries with no text', async () => {
    const fire = setup(resolveConfig({}));
    fire({ type: 'compaction/summary', data: { summary: [{ type: 'image' }] } });
    fire({ type: 'compaction/summary', data: { summary: [{ type: 'text', text: '   ' }] } });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(storeMemory).not.toHaveBeenCalled();
  });
});
