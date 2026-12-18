/**
 * Advanced YAPA tool groups for the DeepSeek Harness: the contradiction
 * janitor and remote sync.
 *
 * Auxiliary LLM calls route through the harness (`installLlmBridge`); the
 * core legacy providers remain only for other hosts.
 *
 * @module yapa/tools-advanced
 */
import { fenceTool } from './tool-fence.js';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { withSyncOnWrite } from './sync-on-write.js';
import {
  demotionLine, demotionSweep,
  getSyncBackend,
  formatSyncStats,
  emptyPullStats,
  repush,
  RepushRefusedError,
  getConfig,
  getOrCreateCollection,
  getPendingDeletes,
  harvestBacklog,
  harvestBacklogLine,
  harvestReviewLine,
  harvestKeptLines,
  heldDocsLine,
  listHeldDocs,
  getSyncPullTimestamp,
  getSyncState,
  getSyncSubscriptions,
  addSyncSubscriptions,
  removeSyncSubscriptions,
  clearCollectionRedirect,
  clearLeftCollection,
  janitorSweep,
  syncCycle,
  readCycleRecord,
  remoteStatusLines,
  unassignedLine,
} from '@yapa/core';

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

/** Bulky structured payloads keep an open schema; render() owns the text. */
const openObject = { type: 'object', additionalProperties: true } as const;
/** Returns a disposer that unregisters everything registered here. */
export function registerAdvancedTools(ctx: Context, onRegister?: (name: string) => void): () => void {
  const disposers: Array<() => void> = [];
  const reg = (def: Parameters<Context['tools']['register']>[0]): void => {
    onRegister?.(def.name);
    disposers.push(ctx.tools.register(withSyncOnWrite(fenceTool(def))));
  };

  reg(defineTool({
    name: 'yapa_janitor_now',
    description:
      'Run the contradiction janitor now: scan for near-duplicate memory pairs and judge each '
      + 'with the conservative resolver — duplicates are archived (recoverable via '
      + 'include_archived), stale memories are superseded by merged updates, distinct facts are '
      + 'kept. Runs daily on a timer (always on); this tool is the manual '
      + 'trigger and works even when the timer is disabled.',
    parameters: {
      collection: { type: 'string', description: 'Restrict the sweep to this collection (default: all)' },
      maxPairs: { type: 'number', description: 'Max pairs to judge this run (default 20)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          message: { type: 'string', required: true },
          stats: { ...openObject },
        },
      },
      render: (_a, v) => text(v.message),
    },
    timeoutMs: 300_000,
    async execute(args) {
      try {
        const stats = await janitorSweep({
          ...(args.collection && { collection: args.collection }),
          ...(args.maxPairs !== undefined && { maxPairs: Math.max(1, Math.min(200, args.maxPairs)) }),
        });
        const maxDemotions = getConfig().JANITOR_MAX_DEMOTIONS;
        const demotion = maxDemotions > 0
          ? await demotionSweep({ ...(args.collection && { collection: args.collection }), maxJudgements: maxDemotions })
          : undefined;
        return {
          message: `Janitor sweep complete: ${stats.pairsConsidered} pairs judged across ${stats.collectionsScanned} collection(s) — `
            + `${stats.skippedDuplicates} duplicates archived, ${stats.superseded} superseded, `
            + `${stats.keptDistinct} kept distinct, ${stats.errors} error(s).`
            + (demotion ? `\nDemotion: ${demotionLine(demotion)}.` : ''),
          stats: JSON.parse(JSON.stringify(stats)),
        };
      } catch (e) {
        return { message: `Janitor error: ${e}`, stats: {} };
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Run contradiction janitor', kind: 'execute' }),
  }));

  // --- Sync (consolidated: one tool, action-dispatched) ------------------------

  reg(defineTool({
    name: 'yapa_sync',
    description:
      'Team sync control (remote PostgreSQL database, or a self-hosted database). Actions: `status` (health, last sync, pending), '
      + '`now` (run a push+pull cycle immediately), `collections` (list remote collections with '
      + 'subscription status), `subscribe` / `unsubscribe` (manage pull subscriptions — pass '
      + '`collections`; unsubscribe keeps local data), `repush` (send everything of yours in shared '
      + 'collections again after switching or resetting a remote; `collection` limits it, `dryRun` previews).',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'now', 'collections', 'subscribe', 'unsubscribe', 'repush'], description: 'Sync operation to perform' },
      collections: { type: 'array', items: { type: 'string' }, description: 'Collection names (required for subscribe/unsubscribe)' },
      collection: { type: 'string', description: 'repush: only this collection (resets only its pull point)' },
      dryRun: { type: 'boolean', description: 'repush: show what would be sent and change nothing' },
      allowUnharvested: { type: 'boolean', description: 'repush: push even while session summaries in shared collections are not harvested yet' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    isConcurrencySafe: args => args.action === 'status' || args.action === 'collections',
    timeoutMs: 300_000,
    async execute(args) {
      const cfg = getConfig();
      if (args.action === 'repush') {
        try {
          const r = await repush({
            ...(args.collection ? { collection: args.collection } : {}),
            ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
            ...(args.allowUnharvested !== undefined ? { allowUnharvested: args.allowUnharvested } : {}),
          });
          const lines = r.collections.map(c =>
            `- ${c.collection}: ${c.docs} of yours${c.others ? `, ${c.others} of teammates' left out` : ''}${c.summaries ? `, ${c.summaries} raw summary chunk(s) left out` : ''}${c.unharvested ? `, ${c.unharvested} summar${c.unharvested === 1 ? 'y' : 'ies'} not harvested yet` : ''}`);
          const total = r.collections.reduce((n, c) => n + c.docs, 0);
          const head = r.dry_run
            ? `Dry run: ${total} doc(s) in ${r.collections.length} shared collection(s) would be pushed again${r.unharvested ? `; refused until ${r.unharvested} session summar${r.unharvested === 1 ? 'y is' : 'ies are'} harvested (or allowUnharvested)` : ''}`
            : `Marked ${r.marked} doc(s) unsynced and reset the pull point.${r.push ? ` ${formatSyncStats({ push: r.push, pull: emptyPullStats() }).split(' | ')[0]}` : ''}${r.remaining ? `; ${r.remaining} still to push (the next sync retries)` : ''}`;
          const held = (r.held ?? []).map(h =>
            `- held: ${h.collection}/${h.id}, ${h.owner}'s doc you edited; it goes out once ${h.owner}'s copy is on this remote`);
          return { text: [head, ...lines, ...held].join('\n') };
        } catch (e) {
          if (e instanceof RepushRefusedError) return { text: `Refused: ${e.message}` };
          const hint = !cfg.SYNC_ENABLED ? ' (sync is disabled: set syncEnabled and a remote, or use the CLI)' : '';
          return { text: `Repush error: ${e instanceof Error ? e.message : e}${hint}` };
        }
      }
      if (!cfg.SYNC_ENABLED) return { text: 'Remote sync is disabled. Set syncEnabled in the plugin config or YAPA_SYNC_ENABLED=true to enable.' };
      let backend: Awaited<ReturnType<typeof getSyncBackend>>;
      try {
        backend = await getSyncBackend();
      } catch (e) {
        return { text: `Sync is misconfigured: ${e instanceof Error ? e.message : e}` };
      }
      const remoteLines = remoteStatusLines(cfg);
      const unassigned = await unassignedLine(cfg).catch(() => undefined);
      if (unassigned) remoteLines.push(unassigned);
      // Several remotes: the process has no backend of its own; a cycle runs each remote's.
      if (!backend && cfg.SYNC_ROUTED && args.action === 'now') {
        const stats = await syncCycle().catch(() => null);
        return { text: stats ? `Sync cycle completed on every remote. ${formatSyncStats(stats)}` : `Sync did not run.\n${remoteLines.join('\n')}` };
      }
      if (!backend) return { text: remoteLines.length ? remoteLines.join('\n') : 'Remote sync is enabled but has no target (set YAPA_SYNC_DATABASE_URL).' };
      const getRemoteCollections = () => backend.collections();

      switch (args.action) {
        case 'status': {
          const lines = [`Sync: **enabled** (interval: ${cfg.SYNC_INTERVAL_MS / 1000}s)`, ...remoteLines];
          try {
            lines.push(...await backend.describe());
          } catch (e) {
            lines.push(`Connection: error - ${e}`);
          }
          try {
            const lastPull = await getSyncPullTimestamp();
            lines.push(`Last pull: ${lastPull ? new Date(lastPull * 1000).toISOString() : 'never'}`);
          } catch { lines.push('Last pull: unknown'); }
          try {
            const pending = await getPendingDeletes();
            if (pending.length > 0) lines.push(`Pending deletes: ${pending.length}`);
          } catch { /* ignore */ }
          try {
            const b = await harvestBacklog();
            for (const line of [harvestReviewLine(b), harvestBacklogLine(b), ...harvestKeptLines(b), heldDocsLine(await listHeldDocs())]) if (line) lines.push(line);
          } catch { /* ignore */ }
          try {
            const state = getSyncState();
            lines.push(`Background timer: ${state.timerActive ? 'active' : 'inactive'}`);
            lines.push(`Cycles completed: ${state.cycleCount}${state.skippedCount ? ` (skipped ${state.skippedCount}: another server on this machine synced)` : ''}`);
            const shared = readCycleRecord();
            if (shared) lines.push(`Shared sync (all servers on this machine): last cycle ${new Date(shared.finished_at).toISOString()} by pid ${shared.pid}; ${shared.cycles} cycles recorded`);
            if (state.lastCycleAt) lines.push(`Last cycle: ${new Date(state.lastCycleAt).toISOString()}`);
            if (state.lastCycleError) lines.push(`Last cycle error: ${state.lastCycleError}`);
            if (state.lastError) lines.push(`Last error: ${state.lastError.message} (${new Date(state.lastError.at).toISOString()})`);
          } catch { lines.push('Background state: unavailable'); }
          return { text: lines.join('\n') };
        }

        case 'now': {
          try {
            const stats = await syncCycle();
            if (!stats) return { text: 'Sync skipped — previous cycle still running.' };
            return { text: `Sync cycle completed. ${formatSyncStats(stats)}` };
          } catch (e) {
            return { text: `Sync error: ${e}` };
          }
        }

        case 'collections': {
          try {
            const [remote, subscriptions] = await Promise.all([getRemoteCollections(), getSyncSubscriptions()]);
            const subSet = new Set(subscriptions);
            if (remote.length === 0) return { text: 'No collections found on remote.' };
            return { text: remote.map(r => `- **${r.name}**: ${r.count} docs ${subSet.has(r.name) ? '(subscribed)' : ''}`).join('\n') };
          } catch (e) {
            return { text: `Error querying remote: ${e}` };
          }
        }

        case 'subscribe': {
          if (!args.collections?.length) return { text: 'Refused — `collections` is required for subscribe.' };
          try {
            const remote = await getRemoteCollections();
            const remoteNames = new Set(remote.map(r => r.name));
            const valid: string[] = [];
            const invalid: string[] = [];
            for (const name of args.collections) {
              if (remoteNames.has(name)) valid.push(name);
              else invalid.push(name);
            }
            if (valid.length === 0) {
              return { text: `None of the requested collections exist on remote. Available: ${[...remoteNames].join(', ')}` };
            }
            await addSyncSubscriptions(valid);
            // Asked for by name: a collection merged away or left here is followed again.
            for (const name of valid) {
              await clearCollectionRedirect(name);
              await clearLeftCollection(name);
            }
            for (const name of valid) await getOrCreateCollection(name);
            await syncCycle();
            const lines = [`Subscribed to: ${valid.join(', ')}`];
            if (invalid.length > 0) lines.push(`Not found on remote: ${invalid.join(', ')}`);
            return { text: lines.join('\n') };
          } catch (e) {
            return { text: `Error: ${e}` };
          }
        }

        case 'unsubscribe': {
          if (!args.collections?.length) return { text: 'Refused — `collections` is required for unsubscribe.' };
          try {
            const { before: existing } = await removeSyncSubscriptions(args.collections);
            const removed = args.collections.filter(c => existing.includes(c));
            const notFound = args.collections.filter(c => !existing.includes(c));
            const lines: string[] = [];
            if (removed.length > 0) lines.push(`Unsubscribed from: ${removed.join(', ')}`);
            if (notFound.length > 0) lines.push(`Not subscribed: ${notFound.join(', ')}`);
            lines.push('Local data has been kept.');
            return { text: lines.join('\n') };
          } catch (e) {
            return { text: `Error: ${e}` };
          }
        }
      }
    },
    presentCall: args => ({ card: 'generic', title: `Sync: ${args.action}`, kind: args.action === 'status' || args.action === 'collections' ? 'read' : 'execute' }),
  }));

  return () => { for (const d of disposers) d(); };
}
