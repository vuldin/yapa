import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { setupInstructions } from './instructions.js';
import { counterNext, EXIT, leaseAcquire, leaseHeartbeat, leaseList, leaseRelease } from './coord.js';

import {
  getConfig,
  DISPOSITIONS,
  KIND_STATUSES,
  MEMORY_KINDS,
  MemoryNotFoundError,
  TypedMemoryError,
  typedLabel,
  updateMemory,
  waitingOn,
  formatWaiting,
  recordForTask,
  requestDecision,
  validateLearned,
  claimNote,
  claimsFor,
  describeClaim,
  nextTasks,
  TaskClaimedError,
  TaskResolutionError,
  type Lease,
  adapterDemote,
  adapterPromote,
  addDependency,
  applyCompaction,
  bucketRouteNow,
  bucketRoutePreview,
  bucketStatus,
  formatSyncStats,
  getSyncBackend,
  listRejectedDocs,
  classifyMemories,
  completeTask,
  closeTask,
  closedTaskText,
  createNewCollection,
  createTaskWithMetadata,
  curationCycle,
  deleteTask,
  evalCompare,
  evalRun,
  forgetMemory,
  UnharvestedSummaryError,
  harvestBacklog,
  harvestBacklogLine,
  harvestReviewLine,
  harvestKeptLines,
  heldDocsLine,
  listHeldDocs,
  formatDuration,
  formatTaskDate,
  getAdapter,
  getCurationModel,
  getCurationState,
  getDocumentsByFilter,
  getDueTasks,
  getOrCreateCollection,
  getPendingDeletes,
  getSyncPullTimestamp,
  getSyncState,
  readSyncHealth,
  getSyncSubscriptions,
  addSyncSubscriptions,
  removeSyncSubscriptions,
  getTask,
  recordLastWrite,
  taskStatusText,
  janitorSweep,
  readJanitorRecord,
  useSubscriptionModelIfNoKey,
  journalAppend,
  journalConsolidate,
  listCollections,
  listCollectionsWithCounts,
  listMemories,
  listSessionDrafts,
  parseDuration,
  parseRelativeDate,
  pullCollection,
  scheduleSyncSoon,
  getDeviceId,
  recallMemory,
  mergeCollections,
  mergeReportLines,
  clearCollectionRedirect,
  clearLeftCollection,
  keepDeletedUpstream,
  listTrash,
  purgeDocuments,
  stillQueuedForPurge,
  remoteDataRules,
  describeDataRules,
  restoreDeleted,
  removeReport,
  resolveWriteCollection,
  assertMayCreateCollection,
  checkFollowUpCollections,
  sessionFolder,
  detectCollection,
  ensureAutoScope,
  runScopeAction,
  KEPT_AS_NOTE_REASON,
  RecordsElsewhereError,
  RecurrenceError,
  RECURRENCE_PATTERNS,
  closeText,
  completedText,
  hiddenUpcomingLine,
  listTasksCounted,
  releaseText,
  recurrenceLine,
  recurrenceNote,
  seriesChanged,
  seriesInfo,
  metadataList,
  upcomingNote,
  redirectNote,
  removeCollection,
  removeDependency,
  runDecaySweep,
  searchTasks,
  storeMemory,
  suggestCompaction,
  syncCycle,
  readCycleRecord,
  systemPromptActivate,
  systemPromptDeactivate,
  trainingCancel,
  trainingDatasetPreview,
  trainingGet,
  trainingStatus,
  trainingTrigger,
  updateAdapter,
  updateSyncSubscriptions,
  updateTask,
  verifyAdapterAgainstManifest,
} from '@yapa/core';

// Tools whose writes should reach the shared remote within seconds instead of
// on the next sync interval tick.
export const SYNC_ON_WRITE_TOOLS = new Set([
  'memory_store', 'memory_update', 'memory_forget', 'compaction_apply', 'journal_consolidate', 'janitor_now',
  'task_create', 'task_update', 'task_complete', 'task_close', 'task_delete', 'task_add_dependency', 'task_next',
  'task_remove_dependency', 'collection_merge', 'trash',
]);

/**
 * Wrap `server.tool` so every write tool schedules a debounced sync after its
 * handler resolves. One seam instead of a call in every handler's return paths.
 */
export function withSyncOnWrite(server: McpServer): McpServer {
  const register = server.tool.bind(server) as (...args: any[]) => any;
  (server as any).tool = (name: string, ...rest: any[]) => {
    if (SYNC_ON_WRITE_TOOLS.has(name)) {
      const handler = rest[rest.length - 1];
      rest[rest.length - 1] = async (...args: any[]) => {
        const result = await handler(...args);
        scheduleSyncSoon();
        return result;
      };
    }
    return register(name, ...rest);
  };
  return server;
}

/** Live claims for each shared collection among `collections` (unknown ones are left out). */
async function claimsByCollection(collections: string[]): Promise<Map<string, Map<string, Lease> | undefined>> {
  const out = new Map<string, Map<string, Lease> | undefined>();
  await Promise.all([...new Set(collections)].map(async c => { out.set(c, await claimsFor(c)); }));
  return out;
}

/** Typed-memory fields (core memory/kinds.ts), shared by memory_store and memory_update. */
const TYPED_PARAMS = {
  kind: z.enum(MEMORY_KINDS).optional().describe('What kind of knowledge this is: finding (a result, root cause, retraction or trap), decision (a choice made, or one a person must make), limitation (something that cannot be done yet), question (for a person or another team), idea. Omit for an ordinary note.'),
  status: z.string().optional().describe(`Where it stands. ${Object.entries(KIND_STATUSES).map(([k, v]) => `${k}: ${v.join('|')}`).join('; ')}. Default: finding open, decision proposed, question open. Use decision "needed" for a choice only a person can make: never leave that only in chat.`),
  owner: z.string().optional().describe('Who decides (decision) or is asked (question), as a YAPA user name. Omit for anyone.'),
  task_ids: z.array(z.string()).optional().describe('Tasks this came from or belongs to; each task lists it back.'),
  options: z.array(z.string()).optional().describe('decision: the options (at least two when status is needed)'),
  recommendation: z.string().optional().describe('decision: what you recommend, and why'),
  disposition: z.enum(DISPOSITIONS).optional().describe('finding: what became of it (required to resolve it)'),
  disposition_ids: z.array(z.string()).optional().describe('finding: the decision, task or limitation it led to'),
  disposition_reason: z.string().optional().describe('finding: why no action'),
  exit_criteria: z.string().optional().describe('limitation: what would close it'),
};

/** Capture-at-close parameters (core tasks/close.ts), shared by task_update and task_complete. */
const LEARNED_ITEM = z.object({
  content: z.string().min(1).describe('What was learned, in a few sentences'),
  tags: z.array(z.string()).optional(),
  ...TYPED_PARAMS,
});
const CLOSE_PARAMS = {
  learned: z.array(LEARNED_ITEM).optional().describe('What this task produced, stored as typed memories linked to it: findings (results, root causes, traps), decisions made, limitations, questions for others, ideas. Record these when closing work; do not leave them only in chat.'),
  follow_ups: z.array(z.object({
    title: z.string().min(1),
    priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
    tags: z.array(z.string()).optional(),
    notes: z.string().optional(),
    collection: z.string().optional().describe('Default: the task\'s collection'),
  })).optional().describe('Follow-up work, created as new tasks that say where they came from'),
};

/** Where a write from this session lands; a new shared collection only from a folder that may create one. */
const writeTarget = (name: string) => resolveWriteCollection(name, { folder: sessionFolder() });

const checkFollowUps = (followUps: Array<{ title: string; collection?: string }> | undefined) => checkFollowUpCollections(followUps, sessionFolder());

/** The collection this session works in, for a write that names none. */
async function sessionCollection(): Promise<string> {
  const folder = sessionFolder();
  await ensureAutoScope(folder).catch(() => undefined);
  return (await detectCollection(folder)).collection;
}

function typedError(e: unknown) {
  if (e instanceof TypedMemoryError || e instanceof MemoryNotFoundError || e instanceof RecordsElsewhereError || e instanceof RecurrenceError || e instanceof TaskResolutionError) {
    return { content: [{ type: 'text' as const, text: e.message }], isError: true };
  }
  throw e;
}

export function registerTools(server: McpServer): void {
  withSyncOnWrite(server);

  // --- Setup ---
  server.tool(
    'setup_instructions',
    'Auto-detect CLAUDE.md vs AGENTS.md and generate behavioral instructions for YAPA',
    {
      target: z.enum(['auto', 'claude', 'opencode']).optional().describe('Override target detection'),
      cwd: z.string().optional().describe('Working directory to check (defaults to process.cwd())'),
      scope: z.enum(['project', 'global']).optional().describe('project = cwd only, global = home dir (all sessions). Default: project'),
    },
    async ({ target, cwd, scope }) => {
      const result = setupInstructions(cwd ?? process.cwd(), target ?? 'auto', scope ?? 'project');
      return {
        content: [{
          type: 'text' as const,
          text: `Instructions ${result.action} at ${result.file} (target: ${result.target}, scope: ${scope ?? 'project'})\n\n${result.instructions}`,
        }],
      };
    },
  );

  // --- Memory ---
  server.tool(
    'memory_store',
    'Store a memory with content, tags, salience, sector, and collection. Also runs a contradiction check: if near-duplicate memories already exist in the same collection, they are returned as `potential_conflicts`. When conflicts are surfaced, decide whether to supersede (re-store with `supersedes: "<old ID>"` — archives the old memory, recoverable) or coexist (no action — the new memory has already been stored). Reserve `memory_forget` for memories that should never have existed.',
    {
      content: z.string().describe('The memory content to store'),
      tags: z.array(z.string()).optional().describe('Tags for categorization'),
      salience: z.number().optional().describe('Importance score (0.0-5.0, default 1.0)'),
      pinned: z.boolean().optional().describe('Pin it: it never decays, and compaction, the janitor and expiry leave it alone'),
      sector: z.enum(['semantic', 'episodic']).optional().describe('Memory type (auto-detected if omitted)'),
      supersedes: z.string().optional().describe('ID of an existing memory this one corrects/replaces — the old memory is archived (filtered from recall, recoverable), never hard-deleted'),
      collection: z.string().optional().describe('Collection name (default: this session\'s collection)'),
      ...TYPED_PARAMS,
    },
    async ({ content, tags, salience, pinned, sector, collection, supersedes, ...typedArgs }) => {
      const typed = Object.fromEntries(Object.entries(typedArgs).filter(([, v]) => v !== undefined));
      let result;
      const target = await writeTarget(collection ?? await sessionCollection());
      try {
        result = await storeMemory(content, { tags, salience, pinned, sector, collection: target.collection, supersedes, ...(Object.keys(typed).length ? { typed } : {}) });
        recordLastWrite(target.collection);
      } catch (e) {
        return typedError(e);
      }
      const label = typed.kind && !result.kept_as_note ? ` ${typedLabel({ status: undefined, ...typed })}` : '';
      const lines = [`Stored memory: ${result.ids.join(', ')}${label}`];
      if (result.kept_as_note) lines.push(`Kept as a note, without the kind ${typed.kind}: ${KEPT_AS_NOTE_REASON}. Record it in the project's own records if it matters there.`);
      if (target.redirectedFrom) lines.push(redirectNote(target));
      if (supersedes) lines.push(`Archived superseded memory: ${supersedes}`);
      if (result.potential_conflicts.length) {
        lines.push('', `⚠ Potential conflicts (${result.potential_conflicts.length}):`);
        for (const c of result.potential_conflicts) {
          lines.push(`- **${c.id}** (distance ${c.distance.toFixed(3)}, salience ${c.salience.toFixed(2)}): ${c.content}`);
        }
        lines.push('', 'Decide: supersede (re-store with `supersedes: "<old ID>"` — archives, recoverable), hard-delete (`memory_forget`), or coexist (do nothing — the new memory is already stored).');
      }
      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    },
  );

  server.tool(
    'memory_recall',
    'Semantic search for memories with optional collection/tag filters. Results are ranked by a combination of vector distance and salience. With `collection`, a few strongly relevant hits from OTHER collections are included too (labeled with their collection) — a fix found for one customer often applies to another. Omit `collection` to search everything. Promoted memories (already moved to the system-prompt companion or a trained adapter) and compaction summaries of past sessions are excluded by default.',
    {
      query: z.string().describe('Semantic search query'),
      collection: z.string().optional().describe('Primary collection to search (omit to search all collections equally)'),
      other_collections: z.number().optional().describe('With `collection`: max extra strongly-relevant hits from other collections (default from YAPA_CROSS_COLLECTION_RESULTS, 2; 0 = scope only)'),
      n_results: z.number().optional().describe('Max results (default 5)'),
      tags: z.array(z.string()).optional().describe('Filter by tags'),
      kind: z.enum(MEMORY_KINDS).optional().describe('Only typed memories of this kind'),
      status: z.string().optional().describe('Only typed memories with this status'),
      include_promoted: z.boolean().optional().describe('Include memories already promoted to system-prompt or training buckets. Default: false.'),
      include_sessions: z.boolean().optional().describe('Include compaction summaries of past sessions (for "what happened in the session where..."). Default: false.'),
      filters: z.object({
        trainable_min: z.number().min(0).max(1).optional().describe('Minimum trainable score (0-1)'),
        durability_min: z.number().min(0).max(1).optional().describe('Minimum durability score (0-1)'),
        generalizability_min: z.number().min(0).max(1).optional().describe('Minimum generalizability score (0-1)'),
        classified: z.boolean().optional().describe('If true, only classified memories. If false, only unclassified.'),
      }).optional().describe('Optional range filters on classifier scores'),
    },
    async ({ query, collection, other_collections, n_results, tags, kind, status, include_promoted, include_sessions, filters }) => {
      const results = await recallMemory(query, {
        collection,
        crossCollection: other_collections ?? getConfig().CROSS_COLLECTION_RESULTS,
        nResults: n_results,
        tags,
        kind,
        status,
        include_promoted,
        include_sessions,
        filters,
      });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No memories found.' }] };
      }
      const text = results.map(r =>
        `**${r.id}**${typedLabel(r.metadata) ? ` ${typedLabel(r.metadata)}` : ''} (${r.collection ?? 'unknown'}, salience: ${r.metadata.salience?.toFixed(2) ?? '?'}${r.metadata.pinned ? ', pinned' : ''}${r.metadata.archived ? ', archived' : ''}, distance: ${r.distance.toFixed(3)})\n${r.content}`
      ).join('\n\n---\n\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'memory_forget',
    'Delete a memory by ID (searches across all collections). One of yours in a shared collection is deleted for teammates too: the sync service keeps it restorable (`trash restore`) and teammates keep an archived copy, both for the retention period. To remove a leaked secret for good, use `trash purge`. A session summary whose facts are not harvested yet needs `force`.',
    {
      id: z.string().describe('Memory document ID to delete'),
      force: z.boolean().optional().describe('Also delete a session summary not yet harvested (its facts are lost)'),
    },
    async ({ id, force }) => {
      let collection: string;
      try {
        collection = await forgetMemory(id, { force });
      } catch (e) {
        if (e instanceof UnharvestedSummaryError) return { content: [{ type: 'text' as const, text: `Refused: ${e.message}` }], isError: true };
        throw e;
      }
      recordLastWrite(collection);
      return {
        content: [{ type: 'text' as const, text: `Deleted ${id} from collection "${collection}"` }],
      };
    },
  );

  server.tool(
    'memory_list',
    'List memories with optional metadata filters. Promoted memories are excluded by default.',
    {
      collection: z.string().optional().describe('Filter by collection'),
      tags: z.array(z.string()).optional().describe('Filter by tags'),
      sector: z.enum(['semantic', 'episodic']).optional().describe('Filter by sector'),
      kind: z.enum(MEMORY_KINDS).optional().describe('Only typed memories of this kind'),
      status: z.string().optional().describe('Only typed memories with this status'),
      owner: z.string().optional().describe('Only typed memories for this owner'),
      limit: z.number().optional().describe('Max results (default 50)'),
      include_promoted: z.boolean().optional().describe('Include memories already promoted to system-prompt or training buckets. Default: false.'),
      include_archived: z.boolean().optional().describe('Include archived memories (superseded, compacted, duplicates, expired); restore one with memory_update restore. Default: false.'),
      filters: z.object({
        trainable_min: z.number().min(0).max(1).optional().describe('Minimum trainable score (0-1)'),
        durability_min: z.number().min(0).max(1).optional().describe('Minimum durability score (0-1)'),
        generalizability_min: z.number().min(0).max(1).optional().describe('Minimum generalizability score (0-1)'),
        classified: z.boolean().optional().describe('If true, only classified memories. If false, only unclassified.'),
      }).optional().describe('Optional range filters on classifier scores'),
    },
    async ({ collection, tags, sector, kind, status, owner, limit, include_promoted, include_archived, filters }) => {
      const results = await listMemories({
        collection,
        tags,
        sector,
        kind,
        status,
        owner,
        limit,
        include_promoted,
        include_archived,
        filters,
      });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No memories found.' }] };
      }
      const text = results.map(r => {
        const promoted = r.metadata.promoted_to ? ` promoted: ${r.metadata.promoted_to}` : '';
        const selected = r.metadata.selected_for ? ` selected: ${r.metadata.selected_for}` : '';
        const label = typedLabel(r.metadata) ? ` ${typedLabel(r.metadata)}` : '';
        return `- **${r.id}**${label} [${r.collection}] (salience: ${r.metadata.salience?.toFixed(2) ?? '?'}${r.metadata.pinned ? ', pinned' : ''}${r.metadata.archived ? ', archived' : ''}, sector: ${r.metadata.sector ?? '?'}${selected}${promoted}): ${r.content.slice(0, 100)}${r.content.length > 100 ? '...' : ''}`;
      }).join('\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'memory_update',
    'Change a memory in place: its status, owner, links or other typed fields, and optionally a dated note appended to its text. Record a decision that was needed with status "accepted" (or "rejected") and the choice as the note; tasks waiting on it become ready again. Answer a question with status "answered". Resolve a finding with a disposition. Change its importance with salience, pin it so it never fades or gets curated away, or restore an archived one. The id stays the same, unlike supersedes.',
    {
      id: z.string().describe('Memory ID'),
      collection: z.string().optional().describe('Collection (default: searched)'),
      note: z.string().optional().describe('Appended as "<date> <user>: <note>", e.g. the choice made'),
      tags: z.array(z.string()).optional().describe('Replace the tags'),
      salience: z.number().min(0).max(5).optional().describe('New importance (0.05-5); decay counts from now'),
      pinned: z.boolean().optional().describe('true pins it (never decays; compaction, the janitor and expiry skip it), false unpins'),
      restore: z.boolean().optional().describe('true un-archives it, so recall and lists show it again'),
      ...TYPED_PARAMS,
    },
    async ({ id, collection, note, tags, salience, pinned, restore, ...typedArgs }) => {
      const typed = Object.fromEntries(Object.entries(typedArgs).filter(([, v]) => v !== undefined));
      try {
        const target = collection ? await writeTarget(collection) : undefined;
        const r = await updateMemory(id, { ...typed, ...(note !== undefined ? { note } : {}), ...(tags ? { tags } : {}), salience, pinned, restore }, target?.collection);
        recordLastWrite(r.collection);
        const label = typedLabel(r.metadata);
        const moved = target?.redirectedFrom ? ` (${redirectNote(target)})` : '';
        return { content: [{ type: 'text' as const, text: `Updated ${r.id} in ${r.collection}${label ? ` ${label}` : ''}${moved}` }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'waiting',
    'Everything waiting on a person: decisions to make, questions to answer, task steps only a person can take (tags needs-human, needs:<user>), and blocked tasks. Defaults to what waits on you (or on anyone) across every collection.',
    {
      collection: z.string().optional().describe('One collection (default: all)'),
      user: z.string().optional().describe('Whose items (default: you). Use "*" for everyone.'),
    },
    async ({ collection, user }) => {
      const who = user === '*' ? undefined : user ?? getConfig().USERNAME;
      const w = await waitingOn({ collection, user: who });
      return { content: [{ type: 'text' as const, text: formatWaiting(w, { collection: !collection }) }] };
    },
  );

  // --- Compaction ---
  server.tool(
    'compaction_suggest',
    'Suggest groups of similar non-archived memories that could be compacted into a rolling summary. Use this when SessionStart surfaces a "compaction candidate" collection (or anytime a collection feels crowded). Returns groups of ≥3 similar memories — for each group, write a one-paragraph rolling summary capturing the consolidated knowledge, then submit it via `compaction_apply`.',
    {
      collection: z.string().describe('Collection to scan for compaction candidates'),
    },
    async ({ collection }) => {
      const groups = await suggestCompaction(collection);
      if (groups.length === 0) {
        return { content: [{ type: 'text' as const, text: `No compaction candidates in "${collection}".` }] };
      }
      const lines: string[] = [`Found ${groups.length} group(s) in "${collection}":`];
      groups.forEach((g, i) => {
        lines.push('');
        lines.push(`## Group ${i + 1} — seed ${g.seed_id}`);
        lines.push(`Members (${g.member_ids.length}): ${g.member_ids.join(', ')}`);
        if (g.shared_tags.length) lines.push(`Shared tags: ${g.shared_tags.join(', ')}`);
        lines.push('Contents:');
        lines.push(`- ${g.seed_content.slice(0, 240)}${g.seed_content.length > 240 ? '…' : ''}`);
        g.similar_content.forEach(c => {
          lines.push(`- ${c.slice(0, 240)}${c.length > 240 ? '…' : ''}`);
        });
      });
      lines.push('', 'For each group, draft a rolling summary that captures the consolidated knowledge, then call `compaction_apply` with the member_ids and your summary.');
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'compaction_apply',
    'Apply a compaction: writes the provided rolling summary as a new memory at salience 2.0 (tagged `compacted`), then marks each member as archived with `compacted_into` pointing at the summary. Archived memories are filtered out of `memory_recall` and `memory_list` by default.',
    {
      collection: z.string().describe('Collection containing the members'),
      member_ids: z.array(z.string()).describe('Memory IDs to archive under the summary'),
      summary: z.string().describe('Rolling summary text — should consolidate the knowledge from all members'),
      tags: z.array(z.string()).optional().describe('Additional tags for the summary (the `compacted` tag is always added)'),
    },
    async ({ collection, member_ids, summary, tags }) => {
      const target = await writeTarget(collection);
      const result = await applyCompaction({ collection: target.collection, member_ids, summary, tags });
      recordLastWrite(target.collection);
      const moved = target.redirectedFrom ? `\n${redirectNote(target)}` : '';
      return {
        content: [{
          type: 'text' as const,
          text: `Compaction applied. Summary: ${result.summary_id}. Archived: ${result.archived_ids.length}/${member_ids.length}.${moved}`,
        }],
      };
    },
  );

  // --- Journal ---
  server.tool(
    'journal_append',
    'Append a one-line draft entry to the current session\'s journal. Call this whenever a meaningful step completes (decision made, finding confirmed, task closed). Drafts are consolidated into a single `journal`-tagged memory at session end via `journal_consolidate`.',
    {
      entry: z.string().describe('One-line summary of what just happened'),
      collection: z.string().optional().describe('Collection to scope the draft to. Defaults to this session\'s collection.'),
    },
    async ({ entry, collection }) => {
      const target = await writeTarget(collection ?? await sessionCollection());
      const id = await journalAppend(entry, target.collection);
      recordLastWrite(target.collection);
      const moved = target.redirectedFrom ? `\n${redirectNote(target)}` : '';
      return { content: [{ type: 'text' as const, text: `Journal draft saved: ${id}${moved}` }] };
    },
  );

  server.tool(
    'journal_consolidate',
    'Consolidate the current session\'s journal drafts into a single memory tagged `journal` (salience 1.5), then delete the drafts. Call this before the session ends so the next session\'s recall surfaces the summary.',
    {
      collection: z.string().optional().describe('Collection the drafts live in. Defaults to this session\'s collection.'),
      summary: z.string().optional().describe('Optional final summary text. If omitted, the consolidated content is the concatenation of all drafts in chronological order.'),
    },
    async ({ collection, summary }) => {
      const target = await writeTarget(collection ?? await sessionCollection());
      const result = await journalConsolidate({ collection: target.collection, summary });
      recordLastWrite(target.collection);
      if (!result) {
        return { content: [{ type: 'text' as const, text: 'No journal drafts found for this session — nothing to consolidate.' }] };
      }
      return {
        content: [{
          type: 'text' as const,
          text: `Journal consolidated. Memory: ${result.memory_id}. Merged ${result.draft_count} draft(s).`,
        }],
      };
    },
  );


  // --- Curation ---
  server.tool(
    'janitor_now',
    'Run the contradiction janitor now: scan for near-duplicate memory pairs and judge each with the conservative resolver — duplicates are archived (recoverable via include_archived), stale memories are superseded by merged updates, distinct facts are kept. Only your own memories change. Bounded by maxPairs per run. It also runs daily in the background unless turned off.',
    {
      collection: z.string().optional().describe('Restrict the sweep to this collection (default: all)'),
      maxPairs: z.number().optional().describe('Max pairs to judge this run (default 20)'),
    },
    async ({ collection, maxPairs }) => {
      try {
        useSubscriptionModelIfNoKey();
        const stats = await janitorSweep({
          ...(collection && { collection }),
          ...(maxPairs !== undefined && { maxPairs: Math.max(1, Math.min(200, maxPairs)) }),
        });
        const last = readJanitorRecord();
        const text = `Janitor sweep complete: ${stats.pairsConsidered} pairs judged across ${stats.collectionsScanned} collection(s) — ${stats.skippedDuplicates} duplicates archived, ${stats.superseded} superseded, ${stats.keptDistinct} kept distinct, ${stats.skippedNotOwned} left as teammates', ${stats.errors} error(s).`
          + (last ? `\nLast automatic run: ${new Date(last.finished_at).toISOString()}.` : getConfig().JANITOR_ENABLED ? '\nNo automatic run yet.' : '\nAutomatic runs are off.');
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Janitor error: ${e}` }] };
      }
    },
  );

  if (getConfig().TRAINING_PIPELINE) {
  // ML-ops surface (curation classifier / buckets / system-prompt companion /
  // training / eval / adapter promotion): operator workflows, gated on
  // YAPA_TRAINING_PIPELINE=true. 18 tools.
  server.tool(
    'curation_now',
    'Trigger an immediate curation cycle: classifies unscored memories with trainable/durability/generalizability scores.',
    {},
    async () => {
      const { CURATION_ENABLED } = getConfig();
      if (!CURATION_ENABLED) {
        return { content: [{ type: 'text' as const, text: 'Curation is disabled. Set YAPA_CURATION_ENABLED=true to enable.' }] };
      }
      try {
        
        const stats = await curationCycle();
        if (!stats) {
          return { content: [{ type: 'text' as const, text: 'Curation skipped — previous cycle still running.' }] };
        }
        const text = `Curation cycle complete. Scored ${stats.scored}/${stats.pending} pending, ${stats.batches} batch(es), ${stats.errors} error(s).`;
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Curation error: ${e}` }] };
      }
    },
  );

  server.tool(
    'curation_status',
    'Check curation status — enabled, provider, last run, cycle count, memories scored.',
    {},
    async () => {
      const { CURATION_ENABLED, CURATION_INTERVAL_MS, CURATION_LLM_PROVIDER } = getConfig();
      if (!CURATION_ENABLED) {
        return { content: [{ type: 'text' as const, text: 'Curation is disabled. Set YAPA_CURATION_ENABLED=true to enable.' }] };
      }
      
      const state = getCurationState();
      const lines = [
        `Curation: **enabled** (provider: ${CURATION_LLM_PROVIDER}, model: ${getCurationModel()}, interval: ${CURATION_INTERVAL_MS / 1000}s)`,
        `Background timer: ${state.timerActive ? 'active' : 'inactive'}`,
        `Cycles completed: ${state.cycleCount}`,
        `Memories scored this process: ${state.totalScored}`,
        state.lastRunAt ? `Last cycle: ${new Date(state.lastRunAt).toISOString()}` : 'Last cycle: never',
      ];
      if (state.lastError) lines.push(`Last error: ${state.lastError}`);
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'curation_preview',
    'Dry-run the classifier on a small sample without persisting. Useful for sanity-checking prompt output before running a full cycle.',
    {
      collection: z.string().optional().describe('Restrict sampling to this collection'),
      limit: z.number().optional().describe('Max memories to classify (default 5)'),
    },
    async ({ collection, limit }) => {
      const limitNum = Math.max(1, Math.min(50, limit ?? 5));
      
      

      const collectionNames = collection
        ? [collection]
        : (await listCollections()).map(c => c.name);

      const sample: Array<{ id: string; content: string }> = [];
      for (const name of collectionNames) {
        if (sample.length >= limitNum) break;
        try {
          const docs = await getDocumentsByFilter(name, { type: 'memory' }, limitNum);
          for (const d of docs) {
            if (sample.length >= limitNum) break;
            sample.push({ id: d.id, content: d.content });
          }
        } catch {
          continue;
        }
      }

      if (sample.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No memories found to preview.' }] };
      }

      try {
        const scored = await classifyMemories(sample);
        const blocks = scored.map(s => {
          const doc = sample.find(d => d.id === s.id);
          const preview = doc ? doc.content.slice(0, 140) + (doc.content.length > 140 ? '…' : '') : '';
          return `**${s.id}**\n  trainable: ${s.trainable.toFixed(2)} | durability: ${s.durability.toFixed(2)} | generalizability: ${s.generalizability.toFixed(2)}\n  rationale: ${s.rationale}\n  preview: ${preview}`;
        });
        return { content: [{ type: 'text' as const, text: blocks.join('\n\n---\n\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Curation preview error: ${e}` }] };
      }
    },
  );

  }

  if (getConfig().TRAINING_PIPELINE) {
  // --- Buckets ---
  server.tool(
    'bucket_route_preview',
    'Dry-run: show which memories would be routed to the system-prompt companion and training manifest, and why. No state change.',
    {},
    async () => {
      
      const preview = await bucketRoutePreview();
      const lines: string[] = [
        `System-prompt bucket (next version v${preview.systemPromptVersion}): ${preview.systemPromptCandidates.length} candidate(s)`,
        `  thresholds: trainable≥${preview.thresholds.systemPrompt.trainable}, durability≥${preview.thresholds.systemPrompt.durability}, generalizability≥${preview.thresholds.systemPrompt.generalizability}`,
        `Training bucket (next version v${preview.trainingVersion}): ${preview.trainingCandidates.length} candidate(s)`,
        `  thresholds: trainable≥${preview.thresholds.training.trainable}, durability≥${preview.thresholds.training.durability}, generalizability≥${preview.thresholds.training.generalizability}`,
      ];
      if (preview.systemPromptCandidates.length > 0) {
        lines.push('', '**System-prompt candidates:**');
        for (const c of preview.systemPromptCandidates.slice(0, 20)) {
          lines.push(`  - ${c.id} [${c.collection}]: ${c.reasons['system-prompt']}`);
        }
        if (preview.systemPromptCandidates.length > 20) {
          lines.push(`  ...and ${preview.systemPromptCandidates.length - 20} more`);
        }
      }
      if (preview.trainingCandidates.length > 0) {
        lines.push('', '**Training candidates:**');
        for (const c of preview.trainingCandidates.slice(0, 20)) {
          lines.push(`  - ${c.id} [${c.collection}]: ${c.reasons.training}`);
        }
        if (preview.trainingCandidates.length > 20) {
          lines.push(`  ...and ${preview.trainingCandidates.length - 20} more`);
        }
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'bucket_route_now',
    'Execute bucket routing: write the system-prompt companion file and training-manifest JSONL, then tag qualifying memories with `selected_for`. Memories remain visible in default RAG until a bucket-specific activation step runs (system_prompt_activate, or adapter_promote in Phase 4).',
    {},
    async () => {
      
      const result = await bucketRouteNow();
      const lines: string[] = [
        `System-prompt v${result.systemPromptVersion}: ${result.systemPromptCandidates.length} memory(ies)`,
        `Training v${result.trainingVersion}: ${result.trainingCandidates.length} memory(ies)`,
        `Tagged with selected_for: ${result.tagged}`,
        `Routing decisions: ${result.routingDecisionsPath}`,
      ];
      if (result.systemPromptArtifact) {
        lines.push(`System-prompt companion: ${result.systemPromptArtifact.companionPath}`);
      }
      if (result.trainingArtifact) {
        lines.push(`Training manifest: ${result.trainingArtifact.manifestPath}`);
      }
      lines.push('', 'Next steps:');
      if (result.systemPromptCandidates.length > 0) {
        lines.push(`  - Review the companion file, wire it into your workflow, then run \`system_prompt_activate --version ${result.systemPromptVersion}\` to hide those memories from default RAG.`);
      }
      if (result.trainingCandidates.length > 0) {
        lines.push(`  - Run \`training_dataset_preview --manifest v${result.trainingVersion}\` when Phase 3 is live.`);
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'bucket_status',
    'Show current bucket state: counts of memories in selected_for vs promoted_to for each bucket + version.',
    {},
    async () => {
      
      const status = await bucketStatus();
      const lines: string[] = [
        `Pending classification: ${status.pendingClassification}`,
        '',
        '**Selected (intermediate — still visible in RAG):**',
      ];
      const selKeys = Object.keys(status.bySelection).sort();
      if (selKeys.length === 0) {
        lines.push('  (none)');
      } else {
        for (const k of selKeys) lines.push(`  - ${k}: ${status.bySelection[k]}`);
      }
      lines.push('', '**Promoted (hidden from default RAG):**');
      const promKeys = Object.keys(status.byPromotion).sort();
      if (promKeys.length === 0) {
        lines.push('  (none)');
      } else {
        for (const k of promKeys) lines.push(`  - ${k}: ${status.byPromotion[k]}`);
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'system_prompt_activate',
    'Confirm that a system-prompt companion version is now being consumed by your workflow. Transitions its memories from selected_for → promoted_to so they no longer appear in default memory_recall results.',
    {
      version: z.number().int().positive().describe('Companion version to activate (from bucket_route_now output)'),
      confirm: z.literal(true).describe('Required safety flag — must be true'),
    },
    async ({ version, confirm }) => {
      if (confirm !== true) {
        return { content: [{ type: 'text' as const, text: 'Refused — `confirm: true` is required.' }] };
      }
      
      const { promoted } = await systemPromptActivate(version);
      const text = `Activated system-prompt-v${version}. ${promoted} memory(ies) promoted from selected_for → promoted_to and are now hidden from default RAG.`;
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'system_prompt_deactivate',
    'Rollback a previously-activated system-prompt companion version. Clears promoted_to on all affected memories so they reappear in default RAG.',
    {
      version: z.number().int().positive().describe('Companion version to deactivate'),
      confirm: z.literal(true).describe('Required safety flag — must be true'),
    },
    async ({ version, confirm }) => {
      if (confirm !== true) {
        return { content: [{ type: 'text' as const, text: 'Refused — `confirm: true` is required.' }] };
      }
      
      const { rolledBack } = await systemPromptDeactivate(version);
      const text = `Deactivated system-prompt-v${version}. ${rolledBack} memory(ies) rolled back — now visible in default RAG again.`;
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  // --- Training ---
  server.tool(
    'training_dataset_preview',
    'Read a training manifest, run synthesis (memory → chat-format training examples), and write a preview JSONL. Returns a SHA-256 reference you must pass back to training_trigger.',
    {
      manifest_version: z.number().int().positive().describe('Manifest version from bucket_route_now'),
    },
    async ({ manifest_version }) => {
      try {
        
        const result = await trainingDatasetPreview(manifest_version);
        const lines = [
          `Preview written: ${result.previewPath}`,
          `preview_ref (sha256): ${result.previewRef}`,
          `Examples: ${result.exampleCount}`,
          `Memories skipped (synthesis returned empty or errored): ${result.skippedMemories}`,
          '',
          `Next step: review the preview file, then call training_trigger with manifest_version=${result.manifestVersion}, preview_path=<path above>, preview_ref=<sha256 above>, confirm=true.`,
        ];
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Preview error: ${e}` }] };
      }
    },
  );

  server.tool(
    'training_trigger',
    'Submit a training job. Requires confirm=true AND a matching preview_ref from training_dataset_preview. The preview file on disk must hash to preview_ref — if it was modified, this refuses.',
    {
      manifest_version: z.number().int().positive(),
      preview_path: z.string().describe('Absolute path to the preview JSONL generated by training_dataset_preview'),
      preview_ref: z.string().describe('SHA-256 hex returned by training_dataset_preview'),
      confirm: z.literal(true).describe('Required safety flag — must be true'),
      adapter_id: z.string().optional().describe('Optional custom adapter id (auto-generated otherwise)'),
      hyperparameters: z.object({
        epochs: z.number().optional(),
        learningRate: z.number().optional(),
        loraRank: z.number().optional(),
        earlyStop: z.boolean().optional(),
      }).optional(),
    },
    async ({ manifest_version, preview_path, preview_ref, confirm, adapter_id, hyperparameters }) => {
      try {
        
        const result = await trainingTrigger({
          manifestVersion: manifest_version,
          previewPath: preview_path,
          previewRef: preview_ref,
          confirm,
          adapterId: adapter_id,
          hyperparameters,
        });
        return {
          content: [{
            type: 'text' as const,
            text: `Submitted training job. adapter_id=${result.adapterId} backend=${result.handle.backend} job_id=${result.handle.jobId}`,
          }],
        };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Trigger error: ${e}` }] };
      }
    },
  );

  server.tool(
    'training_status',
    'List all training runs in the adapter registry with their current status.',
    {},
    async () => {
      
      const { adapters } = await trainingStatus();
      if (adapters.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No training runs in the registry.' }] };
      }
      const text = adapters.map(a => {
        const parts = [
          `**${a.id}** [${a.status}]`,
          `  base: ${a.baseModel}`,
          `  backend: ${a.backend}${a.backendJobId ? ' / ' + a.backendJobId : ''}`,
          `  manifest: v${a.manifestVersion}`,
        ];
        if (a.outputModelRef) parts.push(`  output: ${a.outputModelRef}`);
        if (a.error) parts.push(`  error: ${a.error}`);
        return parts.join('\n');
      }).join('\n\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'training_get',
    'Get details on a single training run. Polls the backend for live status if the run is still pending/running.',
    {
      adapter_id: z.string(),
    },
    async ({ adapter_id }) => {
      
      const result = await trainingGet(adapter_id);
      if (!result) {
        return { content: [{ type: 'text' as const, text: `Adapter ${adapter_id} not found in registry.` }] };
      }
      const { entry, remoteStatus } = result;
      const lines = [
        `**${entry.id}** [${entry.status}]`,
        `  base: ${entry.baseModel}`,
        `  backend: ${entry.backend}${entry.backendJobId ? ' / ' + entry.backendJobId : ''}`,
        `  manifest: v${entry.manifestVersion}`,
        `  dataset: ${entry.datasetPath}`,
        `  preview_ref: ${entry.previewRef.slice(0, 12)}…`,
        `  created: ${new Date(entry.createdAt * 1000).toISOString()}`,
        `  updated: ${new Date(entry.updatedAt * 1000).toISOString()}`,
      ];
      if (entry.outputModelRef) lines.push(`  output: ${entry.outputModelRef}`);
      if (entry.error) lines.push(`  error: ${entry.error}`);
      if (remoteStatus) {
        lines.push('', `remote state: ${remoteStatus.state}`);
        if (remoteStatus.error) lines.push(`remote error: ${remoteStatus.error}`);
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'training_cancel',
    'Cancel an in-flight training run. Also clears selected_for on all memories routed into its manifest (they return to full RAG visibility).',
    {
      adapter_id: z.string(),
      confirm: z.literal(true).describe('Required safety flag — must be true'),
    },
    async ({ adapter_id, confirm }) => {
      if (confirm !== true) {
        return { content: [{ type: 'text' as const, text: 'Refused — `confirm: true` is required.' }] };
      }
      
      const entry = await trainingCancel(adapter_id);
      if (!entry) {
        return { content: [{ type: 'text' as const, text: `Adapter ${adapter_id} not found.` }] };
      }
      return { content: [{ type: 'text' as const, text: `Cancelled ${adapter_id}. Memories from manifest v${entry.manifestVersion} returned to default RAG visibility.` }] };
    },
  );

  // --- Eval + promotion ---
  server.tool(
    'eval_run',
    'Run aggregate eval on a trained adapter against the holdout slice of its training manifest. Returns an average 0-1 score and per-item detail. Incurs inference cost.',
    {
      adapter_id: z.string(),
    },
    async ({ adapter_id }) => {
      try {
        
        const entry = getAdapter(adapter_id);
        if (!entry) return { content: [{ type: 'text' as const, text: `Adapter ${adapter_id} not in registry.` }] };
        if (!entry.outputModelRef) {
          return { content: [{ type: 'text' as const, text: `Adapter ${adapter_id} has no outputModelRef yet. Poll training_get first.` }] };
        }
        
        const result = await evalRun({ adapterRef: entry.outputModelRef, manifestVersion: entry.manifestVersion });
        
        updateAdapter(adapter_id, { evalScore: result.averageScore });
        const lines = [
          `Eval for ${adapter_id}:`,
          `  items: ${result.itemCount}`,
          `  average score: ${result.averageScore.toFixed(3)}`,
          '',
          ...result.items.slice(0, 10).map(i =>
            `  - ${i.memoryId}: score=${i.score.toFixed(2)} winner=${i.winner} — ${i.rationale}`),
        ];
        if (result.items.length > 10) lines.push(`  ...and ${result.items.length - 10} more`);
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Eval error: ${e}` }] };
      }
    },
  );

  server.tool(
    'eval_compare',
    'Side-by-side eval comparison of two adapters on the same holdout. Use to decide whether a new adapter beats the incumbent before promoting.',
    {
      adapter_id_a: z.string(),
      adapter_id_b: z.string(),
    },
    async ({ adapter_id_a, adapter_id_b }) => {
      try {
        
        const a = getAdapter(adapter_id_a);
        const b = getAdapter(adapter_id_b);
        if (!a || !b) return { content: [{ type: 'text' as const, text: 'Both adapters must exist in the registry.' }] };
        if (a.manifestVersion !== b.manifestVersion) {
          return { content: [{ type: 'text' as const, text: `Refusing — adapters trained on different manifests (v${a.manifestVersion} vs v${b.manifestVersion}).` }] };
        }
        if (!a.outputModelRef || !b.outputModelRef) {
          return { content: [{ type: 'text' as const, text: 'Both adapters must have outputModelRef. Poll training_get.' }] };
        }
        
        const result = await evalCompare(a.outputModelRef, b.outputModelRef, a.manifestVersion);
        const lines = [
          `${adapter_id_a}: avg ${result.adapterA.averageScore.toFixed(3)}`,
          `${adapter_id_b}: avg ${result.adapterB.averageScore.toFixed(3)}`,
          `delta (B-A): ${result.delta.toFixed(3)}`,
          `winner: ${result.winner}`,
        ];
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Compare error: ${e}` }] };
      }
    },
  );

  server.tool(
    'eval_verify',
    'Per-memory verification: for every memory in the adapter\'s training manifest, query the adapter and judge whether the answer covers the memory. Writes verification_last_result back onto each memory. Requires YAPA_VERIFICATION_ENABLED=true (acknowledges inference cost).',
    {
      adapter_id: z.string(),
    },
    async ({ adapter_id }) => {
      try {
        
        const entry = getAdapter(adapter_id);
        if (!entry) return { content: [{ type: 'text' as const, text: `Adapter ${adapter_id} not in registry.` }] };
        if (!entry.outputModelRef) {
          return { content: [{ type: 'text' as const, text: `Adapter has no outputModelRef yet.` }] };
        }
        
        const result = await verifyAdapterAgainstManifest(entry.outputModelRef, entry.manifestVersion);
        const lines = [
          `Verification for ${adapter_id}:`,
          `  passed: ${result.passedCount}`,
          `  failed: ${result.failedCount}`,
          '',
          ...result.items.slice(0, 15).map(i =>
            `  - ${i.memoryId}: ${i.passed ? 'PASS' : 'FAIL'} (conf ${i.confidence.toFixed(2)}) — ${i.rationale}`),
        ];
        if (result.items.length > 15) lines.push(`  ...and ${result.items.length - 15} more`);
        lines.push('', 'Next: call adapter_promote to move verified memories out of default RAG.');
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Verify error: ${e}` }] };
      }
    },
  );

  server.tool(
    'adapter_promote',
    'Promote a trained adapter: transition verified memories from selected_for → promoted_to. Memories that failed verification have their selected_for cleared and return to default RAG. Requires the adapter to be in `completed` status and verification to have been run.',
    {
      adapter_id: z.string(),
      confirm: z.literal(true),
    },
    async ({ adapter_id, confirm }) => {
      if (confirm !== true) {
        return { content: [{ type: 'text' as const, text: 'Refused — confirm must be true.' }] };
      }
      try {
        
        const result = await adapterPromote({ adapterId: adapter_id, confirm: true });
        const lines = [
          `Promoted adapter ${result.adapterId} (manifest v${result.manifestVersion}).`,
          `  Memories promoted (hidden from default RAG): ${result.promoted}`,
          `  Memories rolled back (failed verification, back in RAG): ${result.rolledBackSelections}`,
        ];
        if (result.outputModelRef) lines.push(`  Adapter ref: ${result.outputModelRef}`);
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Promote error: ${e}` }] };
      }
    },
  );

  server.tool(
    'adapter_demote',
    'Rollback an adapter promotion. Clears promoted_to for every memory associated with the adapter\'s manifest. Restores full RAG visibility.',
    {
      adapter_id: z.string(),
      confirm: z.literal(true),
    },
    async ({ adapter_id, confirm }) => {
      if (confirm !== true) {
        return { content: [{ type: 'text' as const, text: 'Refused — confirm must be true.' }] };
      }
      try {
        
        const result = await adapterDemote(adapter_id);
        return { content: [{ type: 'text' as const, text: `Demoted ${result.adapterId}. ${result.rolledBack} memory(ies) returned to default RAG.` }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Demote error: ${e}` }] };
      }
    },
  );

  }

  // --- Tasks ---
  server.tool(
    'task_create',
    'Create a task with title, priority, due date, tags, and collection. If an open task already covers the same work (normalized title or very close wording), returns that task instead of making a duplicate; pass allow_duplicate for genuinely separate work.',
    {
      title: z.string().describe('Task title'),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional().describe('Priority level (default: medium)'),
      due: z.string().optional().describe('Due date: "today", "tomorrow", "next Monday", "in 3 days", "May 27"'),
      tags: z.array(z.string()).optional().describe('Tags for categorization'),
      notes: z.string().optional().describe('Additional notes'),
      customer: z.string().optional().describe('Customer name'),
      project: z.string().optional().describe('Project name'),
      collection: z.string().optional().describe('Collection (default: this session\'s collection)'),
      is_recurring: z.boolean().optional().describe('Whether task recurs (implied by recurrence_pattern)'),
      recurrence_pattern: z.enum(RECURRENCE_PATTERNS).optional().describe('Repeat on this period: completing an occurrence creates the next one in its calendar slot. Due defaults to today'),
      recurrence_interval: z.number().int().min(1).optional().describe('Every N periods, e.g. 2 with weekly for every two weeks (default 1)'),
      lead_days: z.number().int().min(0).optional().describe('Days before its due day an occurrence opens; until then task lists hide it (default: daily 0, weekly 2, monthly 7, quarterly 14, yearly 30)'),
      claim_scope: z.array(z.string()).optional().describe('Soft scope: what the task touches (e.g. "repo:infra"); task_next ranks tasks near live claims last'),
      allow_duplicate: z.boolean().optional().describe('Create a separate task even when an open task looks like the same work (the default returns that task instead of creating a near-copy)'),
    },
    async ({ title, priority, due, tags, notes, customer, project, collection, is_recurring, recurrence_pattern, recurrence_interval, lead_days, claim_scope, allow_duplicate }) => {
      const due_date = due ? parseRelativeDate(due) ?? undefined : undefined;
      const target = await writeTarget(collection ?? await sessionCollection());
      let made;
      try {
        made = await createTaskWithMetadata(title, {
          priority, due_date, tags, notes, customer, project, is_recurring, recurrence_pattern, recurrence_interval, lead_days, claim_scope,
          created_by_actor: 'agent',
        }, target.collection, { allowDuplicate: allow_duplicate === true });
      } catch (e) {
        return typedError(e);
      }
      if (made.created) recordLastWrite(made.collection);
      const { id, metadata: m, created, existing } = made;

      if (!created && existing) {
        return { content: [{ type: 'text' as const, text: `Task ${existing.id} already exists: "${existing.title}" (${existing.match} match). Use it instead of creating a duplicate; pass allow_duplicate: true only if this is genuinely separate work.` }] };
      }
      let text = `Created task ${id}: "${title}"`;
      if (m.due_date) text += ` (due: ${formatTaskDate(m.due_date)})`;
      if (recurrenceNote(m)) text += `\n${recurrenceLine(m)}`;
      if (target.redirectedFrom) text += `\n${redirectNote(target)}`;
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'task_list',
    'List tasks with optional filters (status, priority, collection, due) — or pass `id` to fetch one task with full detail (notes, dependencies)',
    {
      id: z.string().optional().describe('Fetch a single task by ID (e.g., user-1) with full detail instead of listing'),
      status: z.enum(['pending', 'in_progress', 'blocked', 'complete']).optional(),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
      customer: z.string().optional(),
      project: z.string().optional(),
      collection: z.string().optional(),
      include_complete: z.boolean().optional().describe('Include completed and closed tasks (done, cancelled, duplicate, superseded); default: false'),
      include_upcoming: z.boolean().optional().describe('Include recurring occurrences that have not opened yet (default: false)'),
    },
    async ({ id, status, priority, customer, project, collection, include_complete, include_upcoming }) => {
      if (id) {
        const task = await getTask(id);
        if (!task) {
          return { content: [{ type: 'text' as const, text: `Task ${id} not found.` }] };
        }
        const lines = [
          `**${task.id}**: ${task.title}`,
          `Status: ${taskStatusText(task.metadata.status, task.metadata.resolution)} | Priority: ${task.metadata.priority}`,
          `Collection: ${task.collection}`,
        ];
        if (task.metadata.due_date) lines.push(`Due: ${formatTaskDate(task.metadata.due_date)}`);
        if (task.metadata.closed_at) lines.push(`Closed: ${formatTaskDate(task.metadata.closed_at)}`);
        if (task.metadata.duplicate_of) lines.push(`Duplicate of: ${task.metadata.duplicate_of}`);
        if (task.metadata.superseded_by) lines.push(`Superseded by: ${task.metadata.superseded_by}`);
        if (task.metadata.close_reason) lines.push(`Close reason: ${task.metadata.close_reason}`);
        const series = seriesInfo(task.metadata, task.id);
        if (series) {
          const upcoming = upcomingNote(task.metadata);
          lines.push(`Recurrence: ${recurrenceNote(task.metadata)}${upcoming ? `; ${upcoming}` : ''}`);
          const links = [`series ${series.series}`, series.previous && `previous ${series.previous}`, series.next && `next ${series.next}`];
          lines.push(`Series: ${links.filter(Boolean).join(', ')}`);
        }
        if (task.metadata.completed_at) lines.push(`Completed: ${formatTaskDate(task.metadata.completed_at)}`);
        if (task.metadata.duration_minutes != null) lines.push(`Effort: ${formatDuration(task.metadata.duration_minutes)}`);
        if (task.metadata.origin_user && task.metadata.origin_user !== getConfig().USERNAME) lines.push(`Owner: ${task.metadata.origin_user}`);
        const held = claimNote(task, await claimsFor(task.collection));
        if (held) lines.push(`Claim: ${held}`);
        if (task.metadata.notes) lines.push(`Notes: ${task.metadata.notes}`);
        if (series && series.series_notes !== null && series.series_notes !== (task.metadata.notes ?? '')) {
          lines.push(`Series notes: ${series.series_notes || '(none)'}`);
        }
        const tags = metadataList(task.metadata.tags);
        if (tags.length) lines.push(`Tags: ${tags.join(', ')}`);
        const deps = metadataList(task.metadata.depends_on);
        if (deps.length) lines.push(`Depends on: ${deps.join(', ')}`);
        const blocks = metadataList(task.metadata.blocks);
        if (blocks.length) lines.push(`Blocks: ${blocks.join(', ')}`);
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      }
      const { tasks, upcomingHidden: hidden } = await listTasksCounted({
        status, priority, customer, project, collection,
        includeComplete: include_complete, includeUpcoming: include_upcoming,
      });
      const hiddenLine = hiddenUpcomingLine(hidden);
      if (tasks.length === 0) {
        return { content: [{ type: 'text' as const, text: hidden ? `No open tasks found.\n${hiddenLine}` : 'No tasks found.' }] };
      }
      const SHOWN = 100;
      const shown = tasks.slice(0, SHOWN);
      const claims = await claimsByCollection(shown.filter(t => t.metadata.status !== 'complete').map(t => t.collection));
      const lines = shown.map(t => {
        let line = `- **${t.id}** [${taskStatusText(t.metadata.status, t.metadata.resolution)}] ${t.metadata.priority} | ${t.title}`;
        const held = t.metadata.status === 'complete' ? '' : claimNote(t, claims.get(t.collection));
        if (held) line += ` (${held})`;
        const upcoming = upcomingNote(t.metadata);
        if (upcoming) line += ` (${upcoming})`;
        else if (t.metadata.due_date) line += ` (due: ${formatTaskDate(t.metadata.due_date)})`;
        if (t.metadata.duration_minutes != null) line += ` (effort: ${formatDuration(t.metadata.duration_minutes)})`;
        if (t.metadata.origin_user && t.metadata.origin_user !== getConfig().USERNAME) line += ` (by ${t.metadata.origin_user})`;
        line += ` [${t.collection}]`;
        return line;
      });
      if (tasks.length > SHOWN) lines.push(`- _…${tasks.length - SHOWN} more: narrow with status, priority or collection, or use task_next_`);
      if (hiddenLine) lines.push(hiddenLine);
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );


  server.tool(
    'task_update',
    'Update task fields (title, status, priority, notes, due, tags), or set, change or stop recurrence. status complete completes the task as task_complete does (a recurring one gets its next occurrence); setting status pending/in_progress/blocked on a closed task reopens it',
    {
      id: z.string().describe('Task ID'),
      title: z.string().trim().min(1).optional().describe('New task title (rename)'),
      status: z.enum(['pending', 'in_progress', 'blocked', 'complete']).optional(),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
      notes: z.string().optional().describe('Notes (on a recurring task, this occurrence only)'),
      due: z.string().optional().describe('Due date phrase, or "none"/"clear" to remove the due date (refused on a recurring task: stop the series first)'),
      recurrence_pattern: z.enum([...RECURRENCE_PATTERNS, 'none']).optional().describe('Make the task recurring or change its period, re-anchoring the series at its due date (today if none); "none" stops the series'),
      recurrence_interval: z.number().int().min(1).optional().describe('Every N periods (re-anchors the series at the due date)'),
      lead_days: z.number().int().min(0).optional().describe('Days before its due day an occurrence opens'),
      series_notes: z.string().optional().describe('Replace the notes each new occurrence starts with'),
      tags: z.array(z.string()).optional(),
      blocked_reason: z.string().optional(),
      duration: z.string().optional().describe('Revise hands-on effort to complete, e.g. "90m", "2h", "1.5d"'),
      reclaim: z.boolean().optional().describe('With status in_progress: take over a claim held by another session of your own user (e.g. after --resume). Confirm with the user first.'),
      claim_scope: z.array(z.string()).optional().describe('Soft scope: what the task touches (e.g. "repo:infra", "res:staging-cluster"); task_next ranks tasks near live claims last'),
      decision_needed: z.object({
        question: z.string().min(1).describe('The question, in a line the person can answer'),
        options: z.array(z.string()).min(2).describe('The options'),
        recommendation: z.string().optional().describe('What you recommend, and why'),
        owner: z.string().optional().describe('Who decides (YAPA user name); omit for anyone'),
        context: z.string().optional().describe('Background the person needs'),
      }).optional().describe('A choice only a person can make: records it as a decision that is needed, and the task waits on it (pending; task_next skips it until the decision is recorded with memory_update). Then take other work. Do not combine with a status other than pending.'),
      ...CLOSE_PARAMS,
    },
    async ({ id, title, status, priority, notes, due, recurrence_pattern, recurrence_interval, lead_days, series_notes, tags, blocked_reason, duration, reclaim, claim_scope, decision_needed, learned, follow_ups }) => {
      const changesSeries = seriesChanged({ recurrence_pattern, recurrence_interval, lead_days, series_notes });
      if (decision_needed && status && status !== 'pending') {
        return { content: [{ type: 'text' as const, text: 'decision_needed sets the task to pending (waiting on the decision); leave status out or pass pending.' }], isError: true };
      }
      await checkFollowUps(follow_ups);
      const updates: Record<string, any> = {};
      if (claim_scope) updates.claim_scope = claim_scope;
      if (title) updates.title = title;
      if (status) updates.status = status;
      if (priority) updates.priority = priority;
      if (notes !== undefined) updates.notes = notes;
      if (tags) updates.tags = tags;
      if (blocked_reason) updates.blockedReason = blocked_reason;
      if (recurrence_pattern) updates.recurrence_pattern = recurrence_pattern;
      if (recurrence_interval !== undefined) updates.recurrence_interval = recurrence_interval;
      if (lead_days !== undefined) updates.lead_days = lead_days;
      if (series_notes !== undefined) updates.series_notes = series_notes;
      if (due !== undefined) {
        const low = due.trim().toLowerCase();
        if (low === 'none' || low === 'clear' || low === '') {
          updates.due_date = 0; // sentinel for "no due date"; readers treat 0 as unset
        } else {
          const ts = parseRelativeDate(due);
          if (ts) updates.due_date = ts;
        }
      }
      if (duration) {
        const parsed = parseDuration(duration);
        if (parsed == null) {
          return { content: [{ type: 'text' as const, text: `Couldn't parse duration "${duration}". Try "90m", "2h", or "1.5d".` }] };
        }
        updates.duration_minutes = parsed;
      }

      try {
        validateLearned(learned);
        let decision: string | undefined;
        let r;
        if (decision_needed) {
          const { status: _s, ...rest } = updates;
          const d = await requestDecision(id, decision_needed, { reclaim, actor: 'agent' }, rest);
          decision = d.decision;
          r = d;
        } else if (status === 'complete') {
          // A completion, the other fields written with it: a recurring task's series goes on.
          const { status: _s, duration_minutes: minutes, ...rest } = updates;
          const c = await completeTask(id, minutes, { reclaim, actor: 'agent' }, { learned, follow_ups }, rest);
          recordLastWrite(c.collection);
          return { content: [{ type: 'text' as const, text: completedText(id, c, { durationMinutes: minutes, seriesChanged: changesSeries }) }] };
        } else {
          r = await updateTask(id, updates, { reclaim, actor: 'agent' });
        }
        const taskCollection = r.collection;
        recordLastWrite(taskCollection);
        const recorded = learned?.length || follow_ups?.length
          ? await recordForTask({ id: r.id, collection: taskCollection! }, { learned, follow_ups })
          : undefined;
        let text = r.id === id ? `Updated task ${id}` : `Updated task ${id} (now ${r.id}: the shared remote re-keyed it)`;
        if (r.metadata && changesSeries) text += `\n${recurrenceLine(r.metadata)}`;
        if (decision) text += `\nRecorded decision ${decision} (needed${decision_needed!.owner ? `, for ${decision_needed!.owner}` : ''}); ${r.id} is pending and waits on it. Tell the user, then take other work.`;
        const claim = r.claim ? describeClaim(r.claim) : '';
        if (claim) text += `\n${claim}`;
        const release = releaseText(r.release);
        if (release) text += `\n${release}`;
        const rec = closeText({ recorded });
        if (rec) text += `\n${rec}`;
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        if (e instanceof TaskClaimedError) return { content: [{ type: 'text' as const, text: e.message }], isError: true };
        return typedError(e);
      }
    },
  );

  server.tool(
    'task_complete',
    'Mark a task as done, and record what it produced in the same call: learned (findings, decisions made, limitations, questions, ideas, stored as typed memories linked to the task) and follow_ups (new tasks). Handles recurring task regeneration.',
    {
      id: z.string().describe('Task ID to complete'),
      duration: z.string().optional().describe('Hands-on effort to complete, e.g. "90m", "2h", "1.5d"'),
      ...CLOSE_PARAMS,
    },
    async ({ id, duration, learned, follow_ups }) => {
      await checkFollowUps(follow_ups);
      let durationMinutes: number | undefined;
      if (duration) {
        const parsed = parseDuration(duration);
        if (parsed == null) {
          return { content: [{ type: 'text' as const, text: `Couldn't parse duration "${duration}". Try "90m", "2h", or "1.5d".` }] };
        }
        durationMinutes = parsed;
      }
      let result;
      try {
        result = await completeTask(id, durationMinutes, { actor: 'agent' }, { learned, follow_ups });
        recordLastWrite(result.collection);
      } catch (e) {
        return typedError(e);
      }
      return { content: [{ type: 'text' as const, text: completedText(id, result, { durationMinutes }) }] };
    },
  );

  server.tool(
    'task_close',
    'Close a task without completing it: resolution cancelled, duplicate or superseded. The task stays in history (unlike task_delete) with its reason and, for duplicate/superseded, a link to the canonical task (duplicate_of/superseded_by). Closing releases the claim. Use this for redundant or abandoned work; use task_complete when the work was done.',
    {
      id: z.string().describe('Task ID to close'),
      resolution: z.enum(['cancelled', 'duplicate', 'superseded']).describe('How the task closed; done is task_complete'),
      duplicate_of: z.string().optional().describe('With resolution duplicate: the task that stays (must exist)'),
      superseded_by: z.string().optional().describe('With resolution superseded: the task that replaces this one (must exist)'),
      reason: z.string().optional().describe('Why it closed; required for cancelled, optional with a duplicate/superseded link'),
      ...CLOSE_PARAMS,
    },
    async ({ id, resolution, duplicate_of, superseded_by, reason, learned, follow_ups }) => {
      await checkFollowUps(follow_ups);
      try {
        const result = await closeTask(
          id,
          { resolution, reason, duplicate_of, superseded_by },
          { actor: 'agent' },
          { learned, follow_ups },
        );
        recordLastWrite(result.collection!);
        return { content: [{ type: 'text' as const, text: closedTaskText(id, result) }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'task_next',
    'The ready queue for a collection: pending tasks whose dependencies are complete, that wait on no open decision, need no person (needs-human) and that nobody has claimed, best first (priority, due date, how many tasks each unblocks, age; tasks near live claims last), with the reason each other open task was skipped. claim: true also claims the first ready task (moves it to in_progress), trying the next one if someone else got it first.',
    {
      collection: z.string().describe('Collection to pick from'),
      tags: z.array(z.string()).optional().describe('Only tasks carrying all of these tags'),
      exclude_tags: z.array(z.string()).optional().describe('Skip tasks carrying any of these tags'),
      claim: z.boolean().optional().describe('Claim the first ready task (or, with none ready, the first cleanup item)'),
      auto_only: z.boolean().optional().describe('Only tasks tagged auto (for unattended work)'),
      include_cleanup: z.boolean().optional().describe('List cleanup items even when tasks are ready'),
      limit: z.number().int().min(1).max(50).optional().describe('Ready tasks to show (default 5)'),
    },
    async ({ collection, tags, exclude_tags, claim, auto_only, include_cleanup, limit }) => {
      const r = await nextTasks({ collection, tags, excludeTags: exclude_tags, claim, autoOnly: auto_only, includeCleanup: include_cleanup });
      if (r.claimed) recordLastWrite(collection);
      const lines: string[] = [];
      if (!r.claimsKnown) lines.push('_Claims could not be read (offline or signed out): teammates may already be on some of these._');
      if (claim) {
        if (!r.claimed) lines.push('Nothing ready to claim.');
        else lines.push(describeClaim(r.claimed) || `Started ${r.claimed.id} (local collection: no claim needed).`);
      }
      const shown = r.ready.slice(0, limit ?? 5);
      if (shown.length) {
        lines.push('', '**Ready:**');
        for (const t of shown) {
          let line = `- **${t.id}** [${t.priority}] ${t.title}`;
          if (t.due_date) line += ` (due: ${formatTaskDate(t.due_date)})`;
          if (t.unblocks) line += ` (unblocks ${t.unblocks})`;
          if (t.lapsed) line += ' (was in_progress; its claim lapsed)';
          if (t.near.length) line += ` (near live work: ${t.near.join(', ')})`;
          lines.push(line);
        }
        if (r.ready.length > shown.length) lines.push(`- _…${r.ready.length - shown.length} more_`);
      } else if (!claim) {
        lines.push('No ready tasks.');
      }
      if (r.cleanup.length) {
        lines.push('', `**Cleanup** (claimed as a lease on its key; when done: lease action release, key <key>, collection ${collection}):`);
        for (const c of r.cleanup) lines.push(`- **${c.key}** ${c.title}${c.held_by ? ` (held by ${c.held_by})` : ''}`);
      }
      if (r.skipped.length) {
        lines.push('', '**Skipped:**');
        for (const s of r.skipped.slice(0, 15)) lines.push(`- ${s.id}: ${s.reason}`);
        if (r.skipped.length > 15) lines.push(`- _…${r.skipped.length - 15} more_`);
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n').trim() }] };
    },
  );

  server.tool(
    'task_delete',
    'Delete a task. One of yours in a shared collection is deleted for teammates too, restorable on the sync service (`trash restore`) for the retention period. Prefer task_close for redundant or abandoned work: deletion erases history.',
    {
      id: z.string().describe('Task ID to delete'),
    },
    async ({ id }) => {
      const collection = await deleteTask(id);
      recordLastWrite(collection);
      return {
        content: [{ type: 'text' as const, text: `Deleted task ${id} from collection "${collection}"` }],
      };
    },
  );

  server.tool(
    'task_search',
    'Semantic search across tasks',
    {
      query: z.string().describe('Search query'),
      customer: z.string().optional(),
      project: z.string().optional(),
      collection: z.string().optional(),
    },
    async ({ query, customer, project, collection }) => {
      const results = await searchTasks(query, { customer, project, collection });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No matching tasks found.' }] };
      }
      const text = results.map(r =>
        `- **${r.id}** [${taskStatusText(r.metadata.status, r.metadata.resolution)}] ${r.title} (similarity: ${r.similarity.toFixed(3)}) [${r.collection}]`
      ).join('\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'task_add_dependency',
    'Add a depends-on/blocks relationship between tasks',
    {
      task_id: z.string().describe('Task that depends on another'),
      depends_on_id: z.string().describe('Task that must complete first'),
    },
    async ({ task_id, depends_on_id }) => {
      await addDependency(task_id, depends_on_id);
      recordLastWrite((await getTask(task_id))?.collection);
      return {
        content: [{ type: 'text' as const, text: `${task_id} now depends on ${depends_on_id}` }],
      };
    },
  );

  server.tool(
    'task_remove_dependency',
    'Remove a depends-on/blocks relationship between tasks (both sides; also clears a dangling edge to a deleted task)',
    {
      task_id: z.string().describe('Task that depends on another'),
      depends_on_id: z.string().describe('Task it should no longer depend on'),
    },
    async ({ task_id, depends_on_id }) => {
      await removeDependency(task_id, depends_on_id);
      recordLastWrite((await getTask(task_id))?.collection);
      return {
        content: [{ type: 'text' as const, text: `${task_id} no longer depends on ${depends_on_id}` }],
      };
    },
  );

  // --- Coordination (leases and counters: the sync service, or this machine) ---
  server.tool(
    'lease',
    'Coordinate work between sessions and people: acquire, heartbeat, release or list leases in a collection. Shared collections are coordinated by the YAPA sync service; '
      + 'local-only ones (private-*, local-*, global), and every collection when sync is off, by this machine, with the same rules. '
      + 'acquire is granted only if no live lease (anyone else\'s, or this user\'s other sessions unless reclaim) has the same key or an overlapping scope; '
      + 're-acquiring your own lease renews it, keeping its scope and ttl_seconds unless you pass new ones; '
      + 'the answer is immediate, not a queued push. YAPA\'s hooks renew this session\'s leases while it is active, so explicit heartbeats are rarely needed; '
      + 'a lease lapses ttl_seconds after the session goes quiet, and an expired lease can be taken over (recorded). '
      + 'list doubles as presence (who is working on what). If the service is unreachable for a shared collection nothing is shared: say so and coordinate locally.',
    {
      action: z.enum(['acquire', 'heartbeat', 'release', 'list']),
      collection: z.string().optional().describe('Collection, e.g. project-acme or private-acme (this machine only); heartbeat without it renews the session\'s leases everywhere'),
      key: z.string().optional().describe('acquire/release: what is leased, e.g. a task id or record id'),
      session: z.string().optional().describe('Holder within your user; defaults to this Claude Code session (the hooks renew its leases automatically)'),
      scope: z.array(z.string()).optional().describe('acquire: what the work touches, e.g. ["doc:runbook","res:staging-cluster"]; key:<key> is always included. Omitted on a renewal: the stored scope is kept'),
      ttl_seconds: z.number().int().optional().describe('acquire: expiry without a heartbeat, 30..86400 (default 7200; omitted on a renewal: the stored ttl is kept)'),
      reclaim: z.boolean().optional().describe('acquire: take over a live lease held by another session of your own user (e.g. after --resume); confirm with the user first'),
      title: z.string().optional().describe('acquire: short description shown in list'),
      keys: z.array(z.string()).optional().describe('heartbeat: only these keys (default: every lease of the session)'),
      outcome: z.string().optional().describe('release: done | blocked | pending | ... (logged)'),
      include_expired: z.boolean().optional().describe('list: also show expired leases'),
    },
    async ({ action, collection, key, session, scope, ttl_seconds, title, reclaim, keys, outcome, include_expired }) => {
      const need = (v: string | undefined, what: string) => {
        if (!v) throw new Error(`lease ${action} needs ${what}`);
        return v;
      };
      const r = action === 'acquire' ? await leaseAcquire({ collection: need(collection, 'collection'), key: need(key, 'key'), session, scope, ttlSeconds: ttl_seconds, title, reclaim })
        : action === 'heartbeat' ? await leaseHeartbeat(collection, session, keys)
          : action === 'release' ? await leaseRelease(need(collection, 'collection'), need(key, 'key'), session, outcome)
            : await leaseList(need(collection, 'collection'), include_expired ?? false);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.exit === EXIT.error || r.exit === EXIT.usage ? { isError: true } : {}) };
    },
  );

  server.tool(
    'counter_next',
    'Take the next value of an atomic counter in a collection (e.g. numbered record ids): on the YAPA sync service for a shared collection, on this machine for a local-only one (private-*, local-*, global) or with sync off. '
      + 'Never hands out a value twice, and never one at or below floor (pass the highest id you already have).',
    {
      collection: z.string().describe('Collection, e.g. project-acme or private-acme'),
      name: z.string().describe('Counter name, e.g. RFC, INCIDENT-2026'),
      floor: z.number().int().min(0).optional().describe('Highest value already in use locally'),
    },
    async ({ collection, name, floor }) => {
      const r = await counterNext(collection, name, floor);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.exit === EXIT.ok ? {} : { isError: true }) };
    },
  );

  // --- Collections ---
  server.tool(
    'collection_list',
    'List all collections with document counts',
    {},
    async () => {
      const collections = await listCollectionsWithCounts();
      if (collections.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No collections found.' }] };
      }
      const text = collections.map(c =>
        `- **${c.name}**: ${c.documentCount} documents`
      ).join('\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'scope',
    'This machine\'s folder rules, kept in one file in YAPA\'s state folder: project roots (folders whose subfolders are projects, with project-/customer- collections, and the only folders a session may create a NEW shared collection from), customer folder names, folder → collection mappings (checked first; how a folder gets a private-* collection), and collections that keep their records elsewhere (the project\'s own files hold its findings, decisions and questions: there only what it publishes with an external ref is typed, and the rest is stored as notes). `show` lists them and what they mean for this session\'s folder. Change them ONLY when the user explicitly asks (for example "allow ~/work to hold shared projects"); never to get past a refused write. Changes apply right away.',
    {
      action: z.enum(['show', 'add_root', 'remove_root', 'add_customer', 'remove_customer', 'map', 'unmap', 'add_records_elsewhere', 'remove_records_elsewhere']),
      dir: z.string().optional().describe('Folder for add_root/remove_root/map/unmap (absolute, ~, or relative to this session\'s folder)'),
      name: z.string().optional().describe('Customer folder name for add_customer/remove_customer'),
      collection: z.string().optional().describe('Collection for map, add_records_elsewhere and remove_records_elsewhere'),
    },
    async (args) => {
      const r = await runScopeAction(args, sessionFolder());
      return { content: [{ type: 'text' as const, text: r.text }] };
    },
  );

  server.tool(
    'collection_create',
    'Create a new collection',
    {
      name: z.string().describe('Collection name (e.g., customer-acme, project-api)'),
    },
    async ({ name }) => {
      await assertMayCreateCollection(name, sessionFolder());
      await createNewCollection(name);
      return { content: [{ type: 'text' as const, text: `Created collection "${name}"` }] };
    },
  );

  server.tool(
    'collection_merge',
    'Merge collection `from` into existing collection `into`: moves EVERY document (memories, tasks, journals) with ids and metadata intact, then removes the emptied `from`. Shared -> shared: the move syncs to teammates and nothing is deleted remotely. Shared -> private (private-*/local-*): the next push removes (retracts) YOUR shared copies of the moved docs; teammates\' docs stay shared in `from`. Afterwards `from` redirects to `into` on this machine only (its folder scopes to `into`, writes naming `from` land in `into`, sync does not bring it back; `sync subscribe` follows it again); run the same merge on the user\'s other devices too. Use this, never collection_delete, to combine or rename collections. Create `into` first (after confirming the name with the user). Refuses private (private-*/local-*/global) -> shared merges, and refuses `global` as the source. Pass dry_run to see counts first.',
    {
      from: z.string().describe('Collection to merge (removed afterwards)'),
      into: z.string().describe('Existing collection that receives every document'),
      dry_run: z.boolean().optional().describe('Report what would move without changing anything'),
    },
    async ({ from, into, dry_run }) => {
      const r = await mergeCollections(from, into, { dryRun: dry_run });
      if (!r.dryRun) recordLastWrite(into);
      return { content: [{ type: 'text' as const, text: mergeReportLines(r).join('\n') }] };
    },
  );

  server.tool(
    'collection_delete',
    'Delete a collection. Not a merge; to combine or rename collections use collection_merge. '
      + 'scope `local` (default) removes it from THIS machine only: a shared collection stays on the sync service for teammates (your unpushed documents are pushed first) and this machine stops following it; `sync subscribe` brings it back. '
      + 'scope `everyone` also deletes your documents in it from the sync service and every teammate\'s machine: use it only when the user explicitly asks to remove it for the team, with `confirm` set to the exact name. '
      + 'A collection with no other copy (private-*, local-*, global, or any collection while sync is off) is gone for good, so a non-empty one needs `confirm` too.',
    {
      name: z.string().describe('Collection name to delete'),
      scope: z.enum(['local', 'everyone']).optional().describe('local (default): this machine only; everyone: also delete your documents in it for every teammate'),
      confirm: z.string().optional().describe('Exact collection name; required when the delete loses data (scope everyone, or no other copy exists)'),
    },
    async ({ name, scope, confirm }) => {
      // Refusals (it would lose data, unconfirmed) throw with the reason for the model.
      const r = await removeCollection(name, { scope, confirm });
      return { content: [{ type: 'text' as const, text: removeReport(r) }] };
    },
  );

  // --- Trash: what deletions left behind, restore and purge ---
  server.tool(
    'trash',
    'Deleted documents. `list`: copies kept here after their owner deleted them on the sync service (hidden, never pushed, removed after the retention period), and your own deleted documents on the sync service (restorable within its retention). '
      + '`restore` (ids): bring your own deleted documents back on the sync service; every machine, teammates\' included, gets them on its next pull. '
      + '`keep` (id, collection): keep a copy someone else deleted as a new document of yours. '
      + '`purge` (ids): remove documents of yours for good, only for mistakes such as a leaked secret: no restorable copy remains, teammates\' copies are dropped even with local edits, and the id can never be written again. Confirm with the user before purging.',
    {
      action: z.enum(['list', 'restore', 'keep', 'purge']),
      collection: z.string().optional().describe('list: only this collection; keep: the copy\'s collection'),
      ids: z.array(z.string()).optional().describe('restore / purge: document ids'),
      id: z.string().optional().describe('keep: the copy to keep'),
      force: z.boolean().optional().describe('purge: also a session summary not yet harvested'),
    },
    async ({ action, collection, ids, id, force }) => {
      const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) });
      const when = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
      try {
        if (action === 'list') {
          const t = await listTrash(collection);
          const lines: string[] = [];
          const copyLine = (c: (typeof t.upstream)[number]) => `- ${c.id} [${c.collection}] ${c.type}, deleted ${c.by_you ? '' : `by ${c.deleted_by} `}${when(c.deleted_at)}, removed here after ${when(c.expires_at)}: ${c.content.slice(0, 100).replace(/\s+/g, ' ')}`;
          const theirs = t.upstream.filter(c => !c.by_you);
          const mine = t.upstream.filter(c => c.by_you);
          lines.push(theirs.length ? `**Deleted by their owners, kept here** (${theirs.length}):` : 'No copies of documents deleted by their owners are kept here.');
          for (const c of theirs.slice(0, 50)) lines.push(copyLine(c));
          if (mine.length) {
            lines.push('', `**Deleted by you on another machine, kept here** (${mine.length}):`);
            for (const c of mine.slice(0, 50)) lines.push(copyLine(c));
          }
          lines.push('');
          if (t.remoteUnavailable) lines.push(`Your deleted documents on the sync service: unknown (${t.remoteUnavailable}).`);
          else {
            lines.push(t.remote.length ? `**Your deleted documents on the sync service** (${t.remote.length}, restorable):` : 'You have no deleted documents on the sync service.');
            if (t.rules) lines.push(`The sync service's rules: ${describeDataRules(t.rules)}.`);
            for (const d of t.remote.slice(0, 50)) lines.push(`- ${d.id} [${d.collection}] ${d.reason === 'retract' ? 'moved into a private collection' : 'deleted'} ${when(d.deleted_at)}: ${d.content.slice(0, 100).replace(/\s+/g, ' ')}`);
          }
          return text(lines.join('\n').trim());
        }
        if (action === 'keep') {
          if (!id || !collection) return text('trash keep needs id and collection', true);
          const r = await keepDeletedUpstream(id, collection);
          recordLastWrite(collection);
          return text(`Kept ${id} as your ${r.type} ${r.id} in ${collection}; the deleted copy is gone.`);
        }
        if (!ids?.length) return text(`trash ${action} needs ids`, true);
        if (action === 'restore') {
          const results = await restoreDeleted(ids);
          const by = (s: string) => results.filter(r => r.status === s).map(r => r.id);
          const parts = [
            by('restored').length ? `Restored on the sync service: ${by('restored').join(', ')} (back here and on teammates' machines with the next pull).` : '',
            by('not_found').length ? `Not found among your deleted documents (past retention, or not yours): ${by('not_found').join(', ')}.` : '',
            by('id_taken').length ? `Not restored, the id is in use again: ${by('id_taken').join(', ')}.` : '',
          ].filter(Boolean);
          await syncCycle().catch(() => undefined);
          return text(parts.join('\n'));
        }
        const r = await purgeDocuments(ids, { force });
        // Purge on the service now rather than at the next timed sync.
        if (r.queued.length) await syncCycle().catch(() => undefined);
        const waiting = r.queued.length ? await stillQueuedForPurge(r.queued) : [];
        const sent = r.queued.filter(x => !waiting.includes(x));
        const keepsContent = sent.length ? (await remoteDataRules())?.erasure === 'none' : false;
        const parts = [
          sent.length && keepsContent ? `Removed here and deleted on the sync service: ${sent.join(', ')}. That service can't erase, so the content stays on it, hidden from everyone; ask its administrators to remove it for good.` : '',
          sent.length && !keepsContent ? `Purged here and on the sync service: ${sent.join(', ')}. Teammates' copies are dropped on their next pull, and these ids can't be written again. (A sync service without purge deletes them instead, restorable there for its retention period.)` : '',
          waiting.length ? `Purged here; the sync service couldn't purge yet: ${waiting.join(', ')}. It stays queued and is retried on every sync.` : '',
          r.local.length ? `Removed for good (it never left this machine): ${r.local.join(', ')}.` : '',
          r.refused.length ? `Not yours, not purged: ${r.refused.map(x => `${x.id} (${x.owner})`).join(', ')}. Ask the owner to purge it.` : '',
          r.unharvested.length ? `Not purged, session summaries whose facts are not harvested yet: ${r.unharvested.map(x => x.id).join(', ')}. Harvest them first (\`yapa memory harvest-summaries --apply\`), or pass force.` : '',
        ].filter(Boolean);
        return text(parts.join('\n'));
      } catch (e) {
        return text(`trash ${action}: ${(e as Error).message}`, true);
      }
    },
  );

  // --- Sync (consolidated: one tool, action-dispatched) ---
  server.tool(
    'sync',
    'Team sync control (through the YAPA sync service, or a self-hosted database). Actions: `status` (health, last sync, pending), `now` (run a push+pull cycle immediately), `collections` (list remote collections with subscription status), `subscribe` / `unsubscribe` (manage pull subscriptions; pass `collections`; unsubscribe keeps local data).',
    {
      action: z.enum(['status', 'now', 'collections', 'subscribe', 'unsubscribe']).describe('Sync operation to perform'),
      collections: z.array(z.string()).optional().describe('Collection names (required for subscribe/unsubscribe)'),
    },
    async ({ action, collections }) => {
      const { SYNC_ENABLED, SYNC_INTERVAL_MS } = getConfig();
      if (!SYNC_ENABLED) {
        return { content: [{ type: 'text' as const, text: 'Remote sync is disabled. Set YAPA_SYNC_ENABLED=true to enable.' }] };
      }
      const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      let backend: Awaited<ReturnType<typeof getSyncBackend>>;
      try {
        backend = await getSyncBackend();
      } catch (e) {
        return text(`Sync is misconfigured: ${e instanceof Error ? e.message : e}`);
      }
      if (!backend) return text('Remote sync is enabled but has no target. Set the `sync_service_url` option (YAPA_SYNC_SERVICE_URL) and run `gcloud auth login`, or set `sync_mcp_url` and `sync_mcp_token_cmd` for a remote served over MCP.');
      const remoteCollections = () => backend.collections();

      switch (action) {
        case 'status': {
          const lines = [`Sync: **enabled** (interval: ${SYNC_INTERVAL_MS / 1000}s)`];
          try {
            lines.push(...await backend.describe());
          } catch (e) {
            lines.push(`Connection: error - ${e}`);
          }
          lines.push(`Identity: user \`${getConfig().USERNAME}\`, device \`${getDeviceId()}\``);
          if (backend.kind !== 'service' && !process.env.YAPA_USERNAME) lines.push(`Warning: username defaults to the OS login; set the \`username\` option to a name unique on your team (task ids and ownership use it)`);
          lines.push('global: local only (never synced; like private-/local- collections)');
          try {
            const lastPull = await getSyncPullTimestamp();
            lines.push(`Last pull: ${lastPull ? new Date(lastPull * 1000).toISOString() : 'never'}`);
          } catch {
            lines.push('Last pull: unknown');
          }
          const health = readSyncHealth();
          if (health) {
            const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : 'never');
            let line = `Health (status line): ${health.status}`;
            if (health.since) line += ` since ${iso(health.since)}`;
            if (health.code) line += ` [${health.code}]`;
            line += `; last ok ${iso(health.last_ok_at)}; checked ${iso(health.at)}`;
            if (health.unpushed !== undefined) line += `; ${health.unpushed} to push`;
            lines.push(line);
          }
          try {
            const pending = await getPendingDeletes();
            if (pending.length > 0) lines.push(`Pending deletes: ${pending.length}`);
          } catch {
            // ignore
          }
          try {
            const b = await harvestBacklog();
            const review = harvestReviewLine(b);
            if (review) lines.push(review);
            lines.push(...harvestKeptLines(b));
            const held = heldDocsLine(await listHeldDocs());
            if (held) lines.push(held);
            const backlog = harvestBacklogLine(b);
            if (backlog) lines.push(`${backlog}; raw summaries stay on this machine${getConfig().SYNC_SESSION_SUMMARIES ? ' unless SYNC_SESSION_SUMMARIES (on here)' : ''}, only their harvested facts sync`);
          } catch {
            // ignore
          }
          try {
            const rejected = await listRejectedDocs();
            if (rejected.length > 0) {
              const byCode = new Map<string, number>();
              for (const r of rejected) byCode.set(r.code, (byCode.get(r.code) ?? 0) + 1);
              lines.push(`Refused by the remote (kept local, retried after an edit): ${rejected.length} (${[...byCode].map(([c, n]) => `${c}: ${n}`).join(', ')}): ${rejected.slice(0, 10).map(r => `${r.collection}/${r.id}`).join(', ')}${rejected.length > 10 ? ', ...' : ''}`);
            }
          } catch {
            // ignore
          }
          try {
            const state = getSyncState();
            lines.push(`Background timer: ${state.timerActive ? 'active' : 'inactive'}`);
            lines.push(`Cycles completed: ${state.cycleCount}${state.skippedCount ? ` (skipped ${state.skippedCount}: another server on this machine synced)` : ''}`);
            const shared = readCycleRecord();
            if (shared) lines.push(`Shared sync (all servers on this machine): last cycle ${new Date(shared.finished_at).toISOString()} by pid ${shared.pid}${shared.version ? ` (v${shared.version})` : ''}${shared.pid === process.pid ? ', this server' : ''}; ${shared.cycles} cycles recorded`);
            if (state.lastCycleAt) lines.push(`Last cycle: ${new Date(state.lastCycleAt).toISOString()}`);
            if (state.lastStats) lines.push(`Last cycle result: ${formatSyncStats(state.lastStats)}`);
            if (state.lastCycleError) lines.push(`Last cycle error: ${state.lastCycleError}`);
            if (state.lastError) lines.push(`Last error: ${state.lastError.message} (${new Date(state.lastError.at).toISOString()})`);
          } catch {
            lines.push('Background state: unavailable');
          }
          return text(lines.join('\n'));
        }

        case 'now': {
          try {
            const stats = await syncCycle();
            if (!stats) return text('Sync skipped — previous cycle still running.');
            const errors = stats.push.errors + stats.pull.errors;
            const last = getSyncState().lastError;
            return text(`Sync cycle completed. ${formatSyncStats(stats)}${errors && last ? `\nLast error: ${last.message}` : ''}`);
          } catch (e) {
            return text(`Sync error: ${e}`);
          }
        }

        case 'collections': {
          try {
            const [remote, subscriptions] = await Promise.all([remoteCollections(), getSyncSubscriptions()]);
            const subSet = new Set(subscriptions);
            if (remote.length === 0) return text('No collections found on remote.');
            return text(remote.map(r => `- **${r.name}**: ${r.count} docs ${subSet.has(r.name) ? '(subscribed)' : ''}`).join('\n'));
          } catch (e) {
            return text(`Error querying remote: ${e}`);
          }
        }

        case 'subscribe': {
          if (!collections?.length) return text('Refused — `collections` is required for subscribe.');
          try {
            const remote = await remoteCollections();
            const remoteNames = new Set(remote.map(r => r.name));
            const valid: string[] = [];
            const invalid: string[] = [];
            for (const name of collections) {
              if (remoteNames.has(name)) valid.push(name);
              else invalid.push(name);
            }
            if (valid.length === 0) {
              return text(`None of the requested collections exist on remote. Available: ${[...remoteNames].join(', ')}`);
            }
            await addSyncSubscriptions(valid);
            // Asked for by name: a collection merged away or left here is followed again.
            for (const name of valid) {
              await clearCollectionRedirect(name);
              await clearLeftCollection(name);
            }
            for (const name of valid) await getOrCreateCollection(name);
            // Backfill full history: a regular cycle only pulls docs newer than
            // the shared last-pull timestamp, so a new subscription would start empty.
            let backfilled = 0;
            for (const name of valid) backfilled += (await pullCollection(name, 0)).pulled;
            await syncCycle();
            const lines = [`Subscribed to: ${valid.join(', ')} (backfilled ${backfilled} docs)`];
            if (invalid.length > 0) lines.push(`Not found on remote: ${invalid.join(', ')}`);
            return text(lines.join('\n'));
          } catch (e) {
            return text(`Error: ${e}`);
          }
        }

        case 'unsubscribe': {
          if (!collections?.length) return text('Refused — `collections` is required for unsubscribe.');
          try {
            const { before: existing } = await removeSyncSubscriptions(collections);
            const removed = collections.filter(c => existing.includes(c));
            const notFound = collections.filter(c => !existing.includes(c));
            const lines: string[] = [];
            if (removed.length > 0) lines.push(`Unsubscribed from: ${removed.join(', ')}`);
            if (notFound.length > 0) lines.push(`Not subscribed: ${notFound.join(', ')}`);
            lines.push('Local data has been kept.');
            return text(lines.join('\n'));
          } catch (e) {
            return text(`Error: ${e}`);
          }
        }
      }
    },
  );

  // --- Maintenance ---
  server.tool(
    'decay_sweep',
    'Manually trigger salience decay across all memories',
    {},
    async () => {
      const count = await runDecaySweep();
      return {
        content: [{ type: 'text' as const, text: `Decay sweep complete. ${count} documents updated.` }],
      };
    },
  );

  // --- Uninstall ---
  server.tool(
    'uninstall',
    'Uninstall YAPA. Returns steps for the agent to execute.',
    {
      delete_collections: z.boolean().optional().describe('Also delete all ChromaDB collections? Default: false (preserve data)'),
    },
    async ({ delete_collections }) => {
      const repoDir = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
      let step = 1;
      const steps: string[] = [
        'Execute these steps now to uninstall YAPA. Do not summarize — run them.',
        '',
        `${step++}. Remove the YAPA MCP server registration:`,
        '   - Claude Code: run `claude mcp remove yapa`',
        '   - Cursor: remove the `"yapa"` entry from `~/.cursor/mcp.json`',
        '   - OpenCode: remove the `"yapa"` entry from `.opencode/config.json`',
        '',
        `${step++}. Remove the \`## YAPA — Memory & Task Assistant\` block (and everything below it until the next \`##\` heading or end of file) from ALL of these files. Check each one and remove the block if present:`,
        '   - `./CLAUDE.md` (current project)',
        '   - `./AGENTS.md` (current project)',
        '   - `~/.claude/CLAUDE.md` (global)',
        '   - `~/.config/opencode/AGENTS.md` (global)',
        '',
        `${step++}. Clean up the YAPA repo build artifacts: \`rm -rf ${repoDir}/dist ${repoDir}/node_modules\``,
      ];

      if (delete_collections) {
        steps.push(
          '',
          `${step++}. Delete all YAPA collections from ChromaDB:`,
          '   Run `collection_list` to see all collections, then run `collection_delete` for each one, passing `confirm` set to that collection\'s name (the user already chose to delete everything).',
        );
      }

      steps.push(
        '',
        `${step++}. Tell the user to restart their editor to complete removal.`,
      );

      if (!delete_collections) {
        steps.push(
          '',
          'Note: ChromaDB collections (memories and tasks) have been preserved. To also delete them, run `uninstall` again with `delete_collections: true`.',
        );
      }

      return {
        content: [{ type: 'text' as const, text: steps.join('\n') }],
      };
    },
  );
}
