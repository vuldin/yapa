/**
 * Maintenance and diagnosis tools that bring the DSH tool surface to parity
 * with the Claude Code plugin's CLI: capture health, age expiry, session
 * summary harvest review, janitor status, and the sync repush action.
 *
 * The heavy lifting lives in @yapa/core; these tools are thin, model-facing
 * wrappers with the same wording as the CLI so both frontends report the same
 * thing. Every tool is fail-open: a store or model error is reported, never
 * thrown out of the agent loop.
 *
 * @module yapa/tools-maintenance
 */
import { fenceTool } from './tool-fence.js';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { withSyncOnWrite } from './sync-on-write.js';
import {
  demotionLine,
  HOOK_GRACE_SECONDS,
  SUMMARY_HARVEST_JOB,
  applyHarvestPlan,
  applySweep,
  captureHealthFile,
  dedupePlan,
  getConfig,
  harvestBacklog,
  harvestBacklogLine,
  harvestKeptLines,
  harvestReviewLine,
  harvestSummary,
  harvestableHere,
  readCaptureHealth,
  readCompactionRecord,
  readFindingsSweepRecord,
  readJanitorRecord,
  readSummaryHarvestRecord,
  refreshJobLock,
  summarizeCapture,
  summariesAwaitingHarvest,
  sweepFindings,
  sweepExpiredMemories,
  tryAcquireJob,
  buildImpactDigest,
  renderImpactDigestMarkdown,
  renderImpactDigestText,
  type HarvestBacklog,
  type HarvestPlanFile,
  type HarvestResult,
  type SummaryGroup,
  type SweepItem,
  type SweepResult,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

/** "just now", "12 min ago", "3 h ago", or a UTC day for older timestamps. */
function when(ms: number | undefined, now = Date.now()): string {
  if (!ms) return 'never';
  const min = Math.round((now - ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 120) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

function harvestLines(backlog: HarvestBacklog | undefined, now = Date.now()): string[] {
  if (!backlog) return [];
  const review = harvestReviewLine(backlog);
  const line = harvestBacklogLine(backlog, Math.floor(now / 1000));
  const kept = harvestKeptLines(backlog);
  if (!line) return [...(review ? [review] : []), ...kept];
  const job = readSummaryHarvestRecord();
  return [
    ...(review ? [review] : []),
    ...kept,
    `${line}: \`yapa_memory_harvest_summaries\` with \`apply: true\` harvests them now`,
    ...(job?.result
      ? [`Last harvest job: ${when(job.finished_at, now)}, ${job.result.harvested} of ${job.result.attempted} harvested${job.result.errors[0] ? `, last error: ${job.result.errors[0].error}` : ''}`]
      : []),
  ];
}

function harvestLine(r: HarvestResult): string {
  if (r.error) return `${r.summary_id}: failed — ${r.error}`;
  if (r.state === 'done') {
    return `${r.summary_id}: harvested ${r.stored} memor${r.stored === 1 ? 'y' : 'ies'}${r.superseded ? ` (${r.superseded} superseding)` : ''}${r.skipped ? `, ${r.skipped} already known` : ''}`;
  }
  return `${r.summary_id}: ${r.state} (${r.windows} window${r.windows === 1 ? '' : 's'})`;
}

function curationLines(now: number): string[] {
  const config = getConfig();
  const sweep = readFindingsSweepRecord();
  const compaction = readCompactionRecord();
  return [
    `Findings sweep: ${config.FINDINGS_SWEEP_ENABLED ? 'on' : 'off'} (every ${Math.round(config.FINDINGS_SWEEP_INTERVAL_MS / 3_600_000)} h), `
      + (sweep?.result
        ? `last ${when(sweep.finished_at, now)}: ${sweep.result.closed} closed, ${sweep.result.kept} kept (${sweep.result.considered} judged)`
        : 'last run: never'),
    `Auto-compaction: ${config.COMPACTION_AUTO_ENABLED ? 'on' : 'off'} (every ${Math.round(config.COMPACTION_AUTO_INTERVAL_MS / 3_600_000)} h, max ${config.COMPACTION_AUTO_MAX_GROUPS} group/run), `
      + (compaction?.result
        ? `last ${when(compaction.finished_at, now)}: ${compaction.result.compacted} compacted, ${compaction.result.archived} memories archived`
        : 'last run: never'),
  ];
}

export function registerMaintenanceTools(
  ctx: Context,
  _getResolved: () => ResolvedConfig,
  onRegister?: (name: string) => void,
): void {
  const reg = (def: Parameters<Context['tools']['register']>[0]): void => {
    onRegister?.(def.name);
    ctx.tools.register(withSyncOnWrite(fenceTool(def)));
  };

  // --- Capture health ---------------------------------------------------------

  reg(defineTool({
    name: 'yapa_capture_status',
    description:
      'Show how the per-turn capture and compaction capture have fared: turns judged, memories stored, '
      + 'items settled, failures by stage, the last error, and session summaries not harvested yet. '
      + 'Also reports the daily findings sweep and auto-compaction. Use this when capture seems to be missing '
      + 'findings, or when the injected context warns that capture is failing.',
    parameters: {
      days: { type: 'number', description: 'Window in days, 1-14 (default 7)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const requested = args.days ?? 7;
      const days = Number.isFinite(requested) ? Math.max(1, Math.min(14, Math.floor(requested))) : 7;
      const now = Date.now();
      const file = captureHealthFile();
      const s = summarizeCapture(readCaptureHealth(file), now, days);
      const backlog = await harvestBacklog().catch(() => undefined);
      const lines = [
        `Capture over the last ${days} day(s): ${s.turns} turn(s) judged, ${s.stored} stored, ${s.skipped} skipped as known, ${s.settled} settled of ${s.judged} open item(s) judged`,
        `Failures in the last ${days} day(s) (cumulative; Last success/Last error is the current health signal): ${s.failed} extraction, ${s.store_failed} store, ${s.follow_through_failed} follow-through, ${s.compactions_failed} of ${s.compactions} compaction capture(s)`,
        `Last success: ${when(s.last_ok_at, now)}`,
        ...(s.last_error ? [`Last error (${s.last_error.stage}, ${when(s.last_error.at, now)}): ${s.last_error.message}`] : []),
        `Status: ${s.failing ? 'FAILING' : 'OK'}`,
        ...harvestLines(backlog, now),
        ...curationLines(now),
        ...(file ? [] : ['(no health file: SYNC_HEALTH_FILE or the health path is off)']),
      ];
      return { text: lines.join('\n') };
    },
    presentCall: () => ({ card: 'generic', title: 'Check YAPA capture', kind: 'read' }),
  }));

  // --- Age expiry -------------------------------------------------------------

  reg(defineTool({
    name: 'yapa_memory_expire',
    description:
      'Preview or apply age-based expiry: archive your own ordinary notes that nobody recalled or changed for '
      + 'YAPA_MEMORY_EXPIRY_DAYS (default 180) and whose salience fell below the configured ceiling. Typed, pinned, '
      + 'read-only, published, teammate-owned and task-linked memories are kept, as are session summaries. '
      + 'Without `apply` it only lists what the next sweep would archive. Archived memories are recoverable with '
      + 'yapa_memory_update restore: true.',
    parameters: {
      collection: { type: 'string', description: 'Only this collection (default: all collections)' },
      apply: { type: 'boolean', description: 'Archive the listed memories now (default false: preview only)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    async execute(args) {
      const r = await sweepExpiredMemories(undefined, {
        ...(args.collection ? { collection: args.collection } : {}),
        dryRun: !args.apply,
      });
      const n = r.candidates.length;
      const lines = r.candidates.map(c =>
        `${c.id} [${c.collection}] salience ${c.salience.toFixed(2)}, last active ${new Date(c.last_active * 1000).toISOString().slice(0, 10)}: ${c.preview.replace(/\s+/g, ' ')}`);
      return { text: [`${n} memor${n === 1 ? 'y' : 'ies'} ${args.apply ? 'archived' : 'would be archived'}`, ...lines].join('\n') };
    },
    presentCall: args => ({ card: 'generic', title: args.apply ? 'Archive expired memories' : 'Preview expired memories', kind: args.apply ? 'execute' : 'read' }),
  }));

  // --- Session-summary harvest ------------------------------------------------

  reg(defineTool({
    name: 'yapa_memory_harvest_summaries',
    description:
      'Pull durable facts out of session summaries not harvested yet, exactly as the background job does. '
      + 'Without `apply` it is a dry run: it lists what would be stored and writes the plan only when `save` is given. '
      + '`apply: true` harvests directly; `from` applies a saved dry run instead (the file is authoritative, so '
      + 'deleted entries are not stored); `ids` picks summaries, including ones held for another machine or purged upstream. '
      + 'A summary stored in the last 15 minutes is left to the compaction hook unless `force` is set. '
      + 'With a `plan`/`save`/`from` file, the usual flow is: dry run with save, review, then apply from the file.',
    parameters: {
      collection: { type: 'string', description: 'Only this collection (default: all)' },
      ids: { type: 'array', items: { type: 'string' }, description: 'Harvest only these summary (or chunk) ids' },
      limit: { type: 'number', description: 'Max summaries this run' },
      apply: { type: 'boolean', description: 'Write the memories (default false: dry run)' },
      force: { type: 'boolean', description: 'Also harvest a summary stored in the last 15 minutes, or one already harvested' },
      save: { type: 'string', description: 'Write the dry-run plan to this path for review' },
      from: { type: 'string', description: 'Apply a dry-run plan saved at this path (requires apply; no model call)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    timeoutMs: 300_000,
    async execute(args) {
      if (args.from && !args.apply) return { text: '`from` applies a saved dry run: add `apply: true`.' };
      if (args.save && args.apply) return { text: '`save` keeps a dry run: drop `apply`.' };
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) return { text: '`limit` must be a positive integer.' };

      // Writing harvests: one at a time with the hourly job (its lock).
      const release = args.apply ? tryAcquireJob(SUMMARY_HARVEST_JOB, 2 * 3600_000) : undefined;
      if (args.apply && !release) {
        return { text: 'Another session is harvesting summaries now; try again in a few minutes.' };
      }
      try {
        if (args.from) {
          let plan: HarvestPlanFile;
          try {
            plan = JSON.parse(readFileSync(args.from, 'utf8')) as HarvestPlanFile;
          } catch (e) {
            return { text: `Cannot read ${args.from}: ${e instanceof Error ? e.message : e}` };
          }
          if (!Array.isArray(plan?.summaries) || !Array.isArray(plan?.candidates)) {
            return { text: `${args.from} is not a saved harvest dry run.` };
          }
          if (args.collection) {
            plan = {
              ...plan,
              summaries: plan.summaries.filter(x => x.collection === args.collection),
              candidates: plan.candidates.filter(x => x.collection === args.collection),
            };
          }
          // No model call: the reviewed file is authoritative.
          const r = await applyHarvestPlan(plan, {}, { onSummary: () => refreshJobLock(SUMMARY_HARVEST_JOB) });
          return {
            text: [
              `${r.done.length} summar${r.done.length === 1 ? 'y' : 'ies'} marked harvested, ${r.stored} memor${r.stored === 1 ? 'y' : 'ies'} stored (${r.superseded} superseding)${r.duplicates ? `, ${r.duplicates} already known` : ''}`,
              ...r.skipped.map(x => `- ${x.id} not applied: ${x.reason}`),
              ...r.errors.map(e => `- failed: ${e}`),
            ].join('\n'),
          };
        }

        const nowS = Math.floor(Date.now() / 1000);
        const fresh = (g: SummaryGroup) =>
          g.state === 'pending' && !g.attempts && g.attempted_at === undefined && nowS - g.created_at < HOOK_GRACE_SECONDS;
        const ids = new Set(args.ids ?? []);
        const all = await summariesAwaitingHarvest({ ...(args.collection ? { collection: args.collection } : {}) });
        const groups = (ids.size
          ? all.filter(g => ids.has(g.id) || g.docs.some(x => ids.has(x.id)))
          : all.filter(harvestableHere))
          .filter(g => !args.apply || args.force || ids.size || !fresh(g))
          .slice(0, args.limit);
        const kept = ids.size ? [] : harvestKeptLines(await harvestBacklog({ ...(args.collection ? { collection: args.collection } : {}) }));
        const results: HarvestResult[] = [];
        for (const g of groups) {
          if (args.apply) refreshJobLock(SUMMARY_HARVEST_JOB);
          results.push(await harvestSummary(g.collection, g.id, { dryRun: !args.apply, ...(args.force ? { force: true } : {}) }));
        }
        const plan: HarvestPlanFile = {
          version: 1,
          created_at: nowS,
          summaries: results.map(r => ({
            collection: r.collection,
            id: r.summary_id,
            windows: r.windows,
            ...(r.error ? { error: r.error } : {}),
          })),
          // The same fact from several summaries is listed (and stored) once.
          candidates: dedupePlan(results.flatMap(r => r.plan ?? [])),
        };
        if (!args.apply && args.save) writeFileSync(args.save, JSON.stringify(plan, null, 2));
        const done = results.filter(r => r.state === 'done').length;
        const head = args.apply
          ? `${done} of ${results.length} session summar${results.length === 1 ? 'y' : 'ies'} harvested, ${results.reduce((n, r) => n + r.stored, 0)} memories stored`
          : `${results.length} session summar${results.length === 1 ? 'y' : 'ies'} not harvested yet, ${plan.candidates.length} candidate(s) (dry run${args.save ? `, saved to ${args.save}; review it, then apply with from: ${args.save}` : ': pass save to review, or apply: true'})`;
        return { text: [head, ...results.map(r => `- ${harvestLine(r)}`), ...kept].join('\n') };
      } finally {
        release?.();
      }
    },
    presentCall: args => ({ card: 'generic', title: args.apply ? 'Harvest session summaries' : 'Preview session summary harvest', kind: args.apply ? 'execute' : 'read' }),
  }));

  // --- Janitor status ---------------------------------------------------------

  reg(defineTool({
    name: 'yapa_janitor_status',
    description:
      'Show the duplicate janitor state: enabled or not, how often it runs, how many pairs it judges, '
      + 'the last run and what it did, and when the next run is due. Use yapa_janitor_now to run it immediately.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    isConcurrencySafe: () => true,
    async execute() {
      const config = getConfig();
      const now = Date.now();
      const r = readJanitorRecord();
      const next = r ? r.finished_at + config.JANITOR_INTERVAL_MS : now;
      const day = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
      const lines = [
        `Janitor: ${config.JANITOR_ENABLED ? 'on' : 'off'} (every ${Math.round(config.JANITOR_INTERVAL_MS / 3_600_000)} h, up to ${config.JANITOR_MAX_PAIRS} pairs)`,
        r
          ? `Last run: ${day(r.finished_at)} UTC, ${r.result
            ? `${r.result.stats.pairsConsidered} pair(s) judged: ${r.result.stats.skippedDuplicates} duplicate(s) archived, ${r.result.stats.superseded} superseded, ${r.result.stats.keptDistinct} kept distinct, ${r.result.stats.skippedNotOwned} left as teammates', ${r.result.stats.errors} error(s)`
            : 'no result recorded'}`
          : 'Last run: never',
        ...(r?.result?.demotion ? [`Demotion: ${demotionLine(r.result.demotion.stats)}`] : []),
        ...(config.JANITOR_ENABLED ? [`Next due: ${next <= now ? 'now (runs at the next hourly check)' : `${day(next)} UTC`}`] : []),
      ];
      return { text: lines.join('\n') };
    },
    presentCall: () => ({ card: 'generic', title: 'Janitor status', kind: 'read' }),
  }));

  // --- Findings sweep ---------------------------------------------------------

  reg(defineTool({
    name: 'yapa_memory_sweep_findings',
    description:
      'Ask the curation model which of your open findings in a collection are only progress notes or '
      + 'superseded by a newer note, and close the ones it agrees with. Without `apply` it lists its verdicts '
      + 'and changes nothing; `save` writes the list, `from` applies a reviewed list instead (the file is '
      + 'authoritative), and `ids` picks items from a saved list. This is the native form of '
      + '`yapa memory sweep-findings` used by the yapa-work skill\'s cleanup:findings step.',
    parameters: {
      collection: { type: 'string', required: true, description: 'Collection to sweep' },
      apply: { type: 'boolean', description: 'Resolve the findings it flags (default false: list verdicts only)' },
      from: { type: 'string', description: 'Apply a saved dry-run JSON at this path (requires apply)' },
      save: { type: 'string', description: 'Write the dry-run list to this path for review' },
      ids: { type: 'array', items: { type: 'string' }, description: 'Only these finding ids from a saved list' },
      limit: { type: 'number', description: 'Max findings to judge' },
      min_age_days: { type: 'number', description: 'Only findings older than this many days (default 2)' },
      all_owners: { type: 'boolean', description: 'Judge everyone\'s findings, not only yours' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    timeoutMs: 300_000,
    async execute(args) {
      if (!args.collection) return { text: '`collection` is required.' };
      if (args.from && !args.apply) return { text: '`from` applies a saved dry run: add `apply: true`.' };
      if (args.ids?.length && !args.from) return { text: '`ids` picks items of a saved dry run: add `from`.' };
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 0)) return { text: '`limit` must be a non-negative integer.' };

      let r: SweepResult;
      if (args.from) {
        let saved: { collection?: string; items?: SweepItem[] };
        try {
          saved = JSON.parse(readFileSync(args.from, 'utf8')) as { collection?: string; items?: SweepItem[] };
        } catch (e) {
          return { text: `Cannot read ${args.from}: ${e instanceof Error ? e.message : e}` };
        }
        if (saved.collection !== args.collection || !Array.isArray(saved.items)) {
          return { text: `${args.from} is not a dry run of ${args.collection}.` };
        }
        const ids = new Set(args.ids ?? []);
        const items = saved.items
          .filter(i => i.verdict !== 'keep' && (!ids.size || ids.has(i.id)))
          .map(({ applied: _a, skipped: _s, error: _e, ...i }) => i as SweepItem);
        await applySweep(args.collection, items, args.all_owners ? { allOwners: true } : {});
        r = { collection: args.collection, considered: items.length, items, applied: true };
      } else {
        r = await sweepFindings({
          collection: args.collection,
          apply: args.apply,
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.min_age_days !== undefined ? { minAgeDays: args.min_age_days } : {}),
          ...(args.all_owners ? { allOwners: true } : {}),
        });
        if (args.save) writeFileSync(args.save, JSON.stringify(r, null, 2));
      }
      const count = (v: string) => r.items.filter(i => i.verdict === v).length;
      const closed = r.items.filter(i => i.applied).length;
      const head = args.from
        ? `${closed} of ${r.items.length} reviewed finding(s) in ${args.collection} resolved as no-action`
        : `${r.considered} of your open finding(s) in ${args.collection}${args.all_owners ? ' (everyone\'s)' : ''}: ${count('progress')} progress note(s), ${count('superseded')} superseded, ${count('keep')} kept`
          + (args.apply ? `; ${closed} resolved as no-action` : ` (dry run${args.save ? `, saved to ${args.save}; apply it with apply: true, from: ${args.save}` : ': pass save to review, or apply: true'})`);
      const lines = r.items.filter(i => i.verdict !== 'keep').map(i =>
        `- ${i.id} [${i.verdict}${i.superseded_by ? ` by ${i.superseded_by}` : ''}${i.skipped ? `, left open: ${i.skipped}` : ''}${i.error ? `, failed: ${i.error}` : ''}] ${i.reason} | ${i.content.replace(/\s+/g, ' ').slice(0, 120)}`);
      return { text: [head, ...lines].join('\n') };
    },
    presentCall: args => ({ card: 'generic', title: args.apply ? 'Sweep findings' : 'Preview findings sweep', kind: args.apply ? 'execute' : 'read' }),
  }));

  // --- Impact digest ---------------------------------------------------------

  reg(defineTool({
    name: 'yapa_impact_digest',
    description:
      'Compare the last N days of the local impact ledger with the previous equal window, flag regressions '
      + '(cost share up, recall reuse down, capture yield down, task closures down), group metrics by YAPA '
      + 'version and host, and propose tuning changes that require human approval. Estimates only, never '
      + 'measured dollars; read-only.',
    parameters: {
      days: { type: 'number', description: 'Window in days, 1-90 (default 7)' },
      format: { type: 'string', enum: ['text', 'markdown', 'json'], description: 'Output format (default text)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_a, v) => text(v.text),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const days = args.days ?? 7;
      if (!Number.isFinite(days) || days < 1 || days > 90) return { text: '`days` must be between 1 and 90.' };
      const format = args.format ?? 'text';
      if (!['text', 'markdown', 'json'].includes(format)) return { text: '`format` must be text, markdown or json.' };
      const now = Math.floor(Date.now() / 1000);
      const digest = buildImpactDigest({ since: now - Math.round(days * 86_400), until: now, now });
      return {
        text: format === 'json'
          ? JSON.stringify(digest, null, 2)
          : format === 'markdown'
            ? renderImpactDigestMarkdown(digest)
            : renderImpactDigestText(digest),
      };
    },
    presentCall: args => ({ card: 'generic', title: `Impact digest (${args.days ?? 7}d)`, kind: 'read' }),
  }));
}
