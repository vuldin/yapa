/**
 * Plugin-owned background lifecycle: journal consolidation on session
 * disposal, salience decay sweeps, and background remote sync — all
 * effect-scoped so plugin reload/disposal cleans them up (replaces the MCP
 * server's process-level setInterval loops).
 *
 * @module yapa/lifecycle
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  runJanitorIfDue,
  runFindingsSweepIfDue,
  runCompactionIfDue,
  runSummaryHarvestIfDue,
  normalizeAllSummaries,
  journalConsolidate,
  markDecayRun,
  runDecaySweep,
  shouldRunDecay,
  startSync,
  isSyncConfigured,
  isAnySyncConfigured,
  stopSync,
  startUpdateChecks,
  stopUpdateChecks,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { VERSION } from './version.js';

const DECAY_CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly due-check
const JANITOR_CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly due-check; one run a day across processes
const FINDINGS_SWEEP_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const COMPACTION_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SUMMARY_HARVEST_CHECK_INTERVAL_MS = 60 * 60 * 1000;

const log = (msg: string) => process.stderr.write(`[yapa] ${msg}\n`);

/**
 * Run a background job on a fixed interval for this plugin's lifetime.
 * Native timers keep the plugin independent of the harness's timer service,
 * whose key moved to `std:timer` in DSH 0.4. The timer is unref'd and cleared
 * when the plugin's Cordis effect is disposed.
 */
function every(ctx: Context, fn: () => void, ms: number, label: string): void {
  ctx.effect(() => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  }, label);
}

export interface LifecycleHandle {
  /** Re-apply sync start/stop against the current resolved config. */
  syncChanged(): void;
}

export function registerLifecycle(ctx: Context, getResolved: () => ResolvedConfig): LifecycleHandle {
  // --- Journal consolidation on session end ---------------------------------
  // The MCP install's SessionEnd hook only logged a line; here we actually
  // roll the disposed session's drafts into a journal memory, per collection
  // the session touched (drafts live in 'global' unless scoped otherwise, so
  // consolidate there; scoped collections are handled when the agent calls
  // yapa_journal_consolidate itself).
  ctx.on('session/disposed', session => {
    void journalConsolidate({ sessionId: session.id })
      .then(result => {
        if (result) log(`Session ${session.id} journal consolidated (${result.draft_count} drafts → ${result.memory_id})`);
      })
      .catch(e => log(`Journal consolidation failed for session ${session.id}: ${e}`));
  });

  // --- Salience decay ---------------------------------------------------------
  const runDecayIfDue = async () => {
    try {
      if (await shouldRunDecay()) {
        const count = await runDecaySweep();
        await markDecayRun();
        if (count > 0) log(`Decay sweep: ${count} documents updated`);
      }
    } catch (e) {
      log(`Decay sweep skipped: ${e}`);
    }
  };
  void runDecayIfDue();
  every(ctx, () => void runDecayIfDue(), DECAY_CHECK_INTERVAL_MS, 'yapa: decay sweep timer');

  // --- Contradiction janitor ----------------------------------------------------
  // Daily sweep for duplicate/contradictory pairs that predate (or bypass) the
  // capture-time resolver. Conservative, bounded, fail-open; manual trigger via
  // the `yapa_janitor_now` tool. Core keeps the record and lock, so restarts
  // don't reset the day and two processes never sweep at once.
  let janitorRunning = false;
  const runJanitor = async () => {
    const cfg = getResolved();
    if (!cfg.core.JANITOR_ENABLED || janitorRunning) return;
    janitorRunning = true;
    try {
      const stats = await runJanitorIfDue({ maxPairs: cfg.core.JANITOR_MAX_PAIRS });
      if (stats && (stats.superseded > 0 || stats.skippedDuplicates > 0)) {
        log(`Janitor: ${stats.skippedDuplicates} duplicates archived, ${stats.superseded} superseded (${stats.pairsConsidered} pairs judged)`);
      }
    } catch (e) {
      log(`Janitor sweep skipped: ${e}`);
    } finally {
      janitorRunning = false;
    }
  };
  every(ctx, () => void runJanitor(), JANITOR_CHECK_INTERVAL_MS, 'yapa: janitor timer');

  // --- Findings sweep -----------------------------------------------------------
  // Daily, conservative: only progress notes and findings superseded by a newer
  // memory are closed. The manual tool stays for review.
  let findingsSweepRunning = false;
  const runFindingsSweep = async () => {
    const cfg = getResolved();
    if (!cfg.core.FINDINGS_SWEEP_ENABLED || findingsSweepRunning) return;
    findingsSweepRunning = true;
    try {
      const r = await runFindingsSweepIfDue();
      if (r && r.closed > 0) log(`Findings sweep: ${r.closed} closed, ${r.kept} kept (${r.considered} judged)`);
    } catch (e) {
      log(`Findings sweep skipped: ${e}`);
    } finally {
      findingsSweepRunning = false;
    }
  };
  every(ctx, () => void runFindingsSweep(), FINDINGS_SWEEP_CHECK_INTERVAL_MS, 'yapa: findings sweep timer');

  // --- Automatic compaction -----------------------------------------------------
  // Daily, only above COMPACTION_THRESHOLD and only for groups the existing
  // rules found; the aux model writes the rolling summary. Typed/pinned/
  // unharvested memories are excluded; every archived member is restorable.
  let compactionRunning = false;
  const runCompaction = async () => {
    const cfg = getResolved();
    if (!cfg.core.COMPACTION_AUTO_ENABLED || compactionRunning) return;
    compactionRunning = true;
    try {
      const r = await runCompactionIfDue();
      if (r && r.compacted > 0) log(`Auto-compaction: ${r.compacted} group(s), ${r.archived} memories archived`);
    } catch (e) {
      log(`Auto-compaction skipped: ${e}`);
    } finally {
      compactionRunning = false;
    }
  };
  every(ctx, () => void runCompaction(), COMPACTION_CHECK_INTERVAL_MS, 'yapa: auto-compaction timer');

  // --- Session-summary harvest -------------------------------------------------
  // Retries summaries whose facts aren't harvested yet (compaction-capture
  // harvests each one as it's stored), a few per hourly run under core's lock.
  let harvestRunning = false;
  const runHarvest = async () => {
    const cfg = getResolved();
    if (!cfg.core.SUMMARY_HARVEST_ENABLED || harvestRunning) return;
    harvestRunning = true;
    try {
      const r = await runSummaryHarvestIfDue();
      if (r?.attempted) log(`Summary harvest: ${r.harvested} of ${r.attempted} summaries harvested, ${r.stored} memories stored, ${r.remaining} still pending`);
    } catch (e) {
      log(`Summary harvest skipped: ${e}`);
    } finally {
      harvestRunning = false;
    }
  };
  every(ctx, () => void runHarvest(), SUMMARY_HARVEST_CHECK_INTERVAL_MS, 'yapa: summary harvest timer');
  // Legacy summaries stamped in the background, soon after start.
  void normalizeAllSummaries().catch(e => log(`Summary normalization skipped: ${e}`));

  // --- Background sync ---------------------------------------------------------
  // Core's startSync/stopSync own the interval; we scope start/stop to this
  // plugin fiber so HMR or removal stops the loop. Hot-reloaded settings that
  // change sync fields restart the loop (see index.ts watch handler).
  const syncCtl = { active: false };
  const applySyncState = (cfg: ResolvedConfig['core']) => {
    if (isAnySyncConfigured(cfg) && !syncCtl.active) {
      startSync().catch(e => log(`Sync startup error: ${e}`));
      syncCtl.active = true;
    } else if (!isAnySyncConfigured(cfg) && syncCtl.active) {
      stopSync();
      syncCtl.active = false;
    }
  };
  ctx.effect(() => {
    applySyncState(getResolved().core);
    return () => {
      if (syncCtl.active) {
        stopSync();
        syncCtl.active = false;
      }
    };
  });

  // The daily release check behind the Session panel's "(vX available)" hint.
  ctx.effect(() => {
    startUpdateChecks(VERSION);
    return () => stopUpdateChecks();
  }, 'yapa: update check timer');

  return {
    syncChanged: () => applySyncState(getResolved().core),
  };
}
