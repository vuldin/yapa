import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';

const core = vi.hoisted(() => ({
  runJanitorIfDue: vi.fn(async () => ({ superseded: 0, skippedDuplicates: 0, pairsConsidered: 0 })),
  runFindingsSweepIfDue: vi.fn(async () => undefined),
  runCompactionIfDue: vi.fn(async () => undefined),
  runSummaryHarvestIfDue: vi.fn(async () => undefined),
  normalizeAllSummaries: vi.fn(async () => []),
  journalConsolidate: vi.fn(async () => undefined),
  markDecayRun: vi.fn(async () => undefined),
  runDecaySweep: vi.fn(async () => 0),
  shouldRunDecay: vi.fn(async () => false),
  startSync: vi.fn(async () => undefined),
  isSyncConfigured: vi.fn(() => false),
  stopSync: vi.fn(),
  startUpdateChecks: vi.fn(),
  stopUpdateChecks: vi.fn(),
}));

vi.mock('@yapa/core', async importOriginal => ({
  ...(await importOriginal<typeof import('@yapa/core')>()),
  ...core,
}));

import { registerLifecycle } from './lifecycle.js';
import { resolveConfig } from './config.js';

function setup(resolved = resolveConfig({})) {
  const on: Record<string, any> = {};
  const disposers: Array<() => void> = [];
  const ctx = {
    on: (name: string, fn: any) => { on[name] = fn; },
    effect: (fn: () => unknown) => {
      const result = fn();
      if (typeof result === 'function') disposers.push(result as () => void);
    },
  };
  registerLifecycle(ctx as any, () => resolved);
  return {
    on,
    dispose: () => {
      for (const dispose of disposers.splice(0).reverse()) dispose();
    },
  };
}

describe('DSH maintenance lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    core.shouldRunDecay.mockResolvedValue(false);
    core.isSyncConfigured.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs maintenance and journal/decay jobs even when old off switches are present', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const resolved = resolveConfig({
        janitorEnabled: false,
        findingsSweepEnabled: false,
        autoCompaction: false,
        summaryHarvestEnabled: false,
        autoJournalConsolidate: false,
        decayOnStartup: false,
      } as any);
      const { on, dispose } = setup(resolved);
      try {
        await Promise.resolve();
        expect(core.shouldRunDecay).toHaveBeenCalled();

        (on['session/disposed'] as any)({ id: 'sess-1' });
        expect(core.journalConsolidate).toHaveBeenCalledWith({ sessionId: 'sess-1' });

        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(core.runJanitorIfDue).toHaveBeenCalled();
        expect(core.runJanitorIfDue.mock.calls[0][0]).toMatchObject({
          maxPairs: resolved.core.JANITOR_MAX_PAIRS,
        });
        expect(core.runFindingsSweepIfDue).toHaveBeenCalled();
        expect(core.runCompactionIfDue).toHaveBeenCalled();
        expect(core.runSummaryHarvestIfDue).toHaveBeenCalled();
      } finally {
        dispose();
      }
    } finally {
      err.mockRestore();
    }
  });

  it('honors the core environment kill switches for maintenance jobs', async () => {
    const keys = [
      'YAPA_JANITOR_ENABLED', 'YAPA_FINDINGS_SWEEP_ENABLED',
      'YAPA_COMPACTION_AUTO_ENABLED', 'YAPA_SUMMARY_HARVEST_ENABLED',
    ] as const;
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) process.env[key] = 'false';
    try {
      const resolved = resolveConfig({});
      expect(resolved.core.JANITOR_ENABLED).toBe(false);
      expect(resolved.core.FINDINGS_SWEEP_ENABLED).toBe(false);
      expect(resolved.core.COMPACTION_AUTO_ENABLED).toBe(false);
      expect(resolved.core.SUMMARY_HARVEST_ENABLED).toBe(false);
      const { dispose } = setup(resolved);
      try {
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(core.runJanitorIfDue).not.toHaveBeenCalled();
        expect(core.runFindingsSweepIfDue).not.toHaveBeenCalled();
        expect(core.runCompactionIfDue).not.toHaveBeenCalled();
        expect(core.runSummaryHarvestIfDue).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    } finally {
      for (const key of keys) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('clears background timers when the plugin is disposed', async () => {
    const { dispose } = setup(resolveConfig({}));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const calls = core.runJanitorIfDue.mock.calls.length;
    expect(calls).toBeGreaterThan(0);

    dispose();
    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
    expect(core.runJanitorIfDue).toHaveBeenCalledTimes(calls);
  });

  it('clears background timers when the real Cordis fiber is disposed', async () => {
    const root = new Context();
    registerLifecycle(root, () => resolveConfig({}));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const calls = core.runJanitorIfDue.mock.calls.length;
    expect(calls).toBeGreaterThan(0);

    await root.fiber.dispose();
    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
    expect(core.runJanitorIfDue).toHaveBeenCalledTimes(calls);
  });
});
