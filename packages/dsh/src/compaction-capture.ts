/**
 * Pre-compaction capture: when the harness compacts conversation history,
 * the distillation work has already been done — `compaction/summary` carries
 * the summary content. Store it as a yapa memory so knowledge survives
 * context-window compaction in long-term memory too.
 *
 * Conservative by default: salience 1.5, tagged `compaction`, sector episodic,
 * in the session's detected collection. Capture is always on; the core
 * CAPTURE_COMPACTION environment override remains only as an internal
 * test/debug switch.
 * The raw summary never syncs (unless SYNC_SESSION_SUMMARIES); its durable
 * facts are harvested into ordinary memories (core curation/harvest.ts).
 *
 * @module yapa/compaction-capture
 */
import type { Context } from '@deepseek-ai/cordis';
// Loads the compaction event vocabulary into the session event map.
import type {} from '@deepseek-ai/dsh-compaction';
import { getConfig, getDeviceId, harvestSummary, HARVEST_DEVICE_KEY, recordCapture, scheduleSyncSoon, storeMemory, SUMMARY_HARVEST_BUDGET_MS } from '@yapa/core';
import { detectCollection } from './injector.js';
import type { ResolvedConfig } from './config.js';

const log = (msg: string) => process.stderr.write(`[yapa] ${msg}\n`);

export function registerCompactionCapture(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'compaction/summary') return;
    if (!getResolved().core.CAPTURE_COMPACTION) return;

    void (async () => {
      try {
        const data = event.data as {
          summary?: Array<{ type?: string; text?: string }>;
          shadowedTokenCount?: number;
          compactionId?: string;
        };
        const summaryText = (data.summary ?? [])
          .filter(b => b.type === 'text' && b.text)
          .map(b => b.text!)
          .join('\n')
          .trim();
        if (!summaryText) return;

        const { collection } = await detectCollection(session.header.cwd);
        const stored = await storeMemory(
          `# Conversation compaction summary\n\n${summaryText}`,
          {
            tags: ['compaction', 'journal'],
            salience: 1.5,
            sector: 'episodic',
            collection,
            metadata: { source: 'compaction', harvest: 'pending', harvest_attempts: 0, [HARVEST_DEVICE_KEY]: getDeviceId() },
          },
        );
        recordCapture({ kind: 'compaction' });
        log(`Captured compaction summary (${data.shadowedTokenCount ?? '?'} shadowed tokens) into ${collection}`);
        // The raw summary stays local: harvest its facts into memories that sync.
        // A failure leaves it pending for the lifecycle's hourly harvest job.
        if (getConfig().SUMMARY_HARVEST_ENABLED && stored.ids.length) {
          // Bounded like the Claude Code hook, so the job's grace window holds.
          const r = await Promise.race([
            harvestSummary(collection, stored.ids[0]),
            new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), SUMMARY_HARVEST_BUDGET_MS).unref()),
          ]);
          if (!r) log('Summary harvest ran out of time: left pending for the hourly job');
          else if (r.state === 'done') log(`Harvested ${r.stored} memories from the compaction summary into ${collection}`);
          if (r?.written.length) scheduleSyncSoon();
        }
      } catch (e) {
        recordCapture({ kind: 'compaction', error: e });
        log(`Compaction capture failed (non-fatal): ${e}`);
      }
    })();
  });
}
