import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { setupInstructions } from './instructions.js';
import { counterNext, EXIT, leaseAcquire, leaseHeartbeat, leaseList, leaseRelease } from './coord.js';

import {
  getConfig,
  CHARS_PER_TOKEN,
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
  listTaskActions,
  runTaskAction,
  taskRequiresFinishBeforeCompletion,
  taskRequiresFinishForIntegration,
  requestDecision,
  validateLearned,
  claimNote,
  currentSession,
  claimsFor,
  describeClaim,
  nextTasks,
  TaskClaimedError,
  TaskWipCapError,
  TaskDefinitionOfDoneError,
  TaskCompletionStepsError,
  TaskActionError,
  TaskIntegrationError,
  TaskDefinitionOfReadyError,
  TaskExperimentError,
  TaskDependencyError,
  TaskFlowError,
  TaskIntakeError,
  TaskPausedError,
  TaskReopenError,
  TaskStageError,
  TaskSpecAdmissionError,
  TaskResolutionError,
  type Lease,
  addDependency,
  attachImplementationChild,
  applyCompaction,
  formatSyncStats,
  getSyncBackend,
  listRejectedDocs,
  completeTask,
  runTaskIntegration,
  closeTask,
  closedTaskText,
  createNewCollection,
  createTaskWithMetadata,
  createSpecChangeRequest,
  readSpecClauseEdits,
  findDuplicateTask,
  findOpenTaskCandidates,
  deleteTask,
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
  getOrCreateCollection,
  getPendingDeletes,
  getSyncPullTimestamp,
  getSyncState,
  readSyncHealth,
  getSyncSubscriptions,
  addSyncSubscriptions,
  removeSyncSubscriptions,
  getTask,
  getActiveProjectSpec,
  readProjectSpecForDisplay,
  projectSpecReadView,
  describeProjectRule,
  SpecChangeBatchError,
  SpecChangeError,
  recordedSpecChangeTarget,
  specChangeTargetPlainText,
  taskSpecSurfaceView,
  taskSpecClausesText,
  taskSpecOutcomeLabel,
  type TaskSpecSurfaceView,
  type ProjectSpecDisplayRead,
  recordLastWrite,
  taskStatusLabel,
  isTaskPaused,
  taskStageOf,
  taskStageFromInput,
  storedStatusForStage,
  janitorSweep,
  readJanitorRecord,
  useSubscriptionModelIfNoKey,
  journalAppend,
  journalConsolidate,
  listCollectionsWithCounts,
  listMemories,
  parseDuration,
  parseRelativeDate,
  pullCollection,
  scheduleSyncSoon,
  isSyncOnWriteTool,
  SYNC_ON_WRITE_TOOL_NAMES,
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
  restoreDeleted,
  removeReport,
  resolveWriteCollection,
  assertMayCreateCollection,
  checkFollowUpCollections,
  sessionFolder,
  detectCollection,
  ensureAutoScope,
  ensureProjectSpec,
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
  recordImpact,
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
  updateTask,
  auditTaskBacklog,
  formatTaskAudit,
  isProgramTask,
  isWorkstreamFlowParent,
  SessionFenceError,
  assertSessionMayRead,
  assertToolMayTouch,
  assertTaskToolWorkspaceAccess,
  sessionMayAccessTaskWorkspace,
  routeTaskWorkspace,
  TaskWorkspaceRoutingError,
  WorkspaceAccessError,
  sessionReadable,
  describeChildClosure,
  demotionLine,
  demotionSweep,
  outdatedLabelFor,
  TaskParentClaimError,
  remoteStatusLines,
  isMe,
  unassignedLine,
} from '@yapa/core';

// Tools whose writes should reach the shared remote within seconds instead of
// on the next sync interval tick. Shared with the DSH plugin through core.
export const SYNC_ON_WRITE_TOOLS = SYNC_ON_WRITE_TOOL_NAMES;

function resultChars(result: unknown): number {
  if (typeof result === 'string') return result.length;
  if (!result || typeof result !== 'object') return 0;
  const content = (result as { content?: unknown }).content;
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
      chars += (block as { text: string }).text.length;
    }
  }
  return chars;
}

/**
 * Wrap `server.tool` so every write tool schedules a debounced sync after its
 * handler resolves. One seam instead of a call in every handler's return paths.
 */
async function codeActionBypass(name: string, input: Record<string, unknown> | undefined): Promise<string | undefined> {
  const id = typeof input?.id === 'string' ? input.id : undefined;
  if (!id) return undefined;
  let required = false;
  let verb: 'finish' | 'integrate' = 'finish';
  if (name === 'task_integrate') {
    required = await taskRequiresFinishForIntegration(id);
    verb = 'integrate';
  } else if (name === 'task_complete') {
    required = await taskRequiresFinishBeforeCompletion(id, currentSession());
  } else if (name === 'task_update' && typeof input?.status === 'string'
      && taskStageFromInput(input.status) === 'closed') {
    required = await taskRequiresFinishBeforeCompletion(id, currentSession());
  }
  if (!required) return undefined;
  return `Direct ${verb === 'integrate' ? 'integration' : 'completion'} of code task ${id} is refused because code work must go through the finish action. `
    + `Call act({ action: "finish", task: "${id}" }) instead; it runs the required checks, integrates, records evidence, and completes the task.`;
}

export function withSyncOnWrite(server: McpServer, onRegister?: (name: string) => void): McpServer {
  const register = server.tool.bind(server) as (...args: any[]) => any;
  (server as any).tool = (name: string, ...rest: any[]) => {
    onRegister?.(name);
    const handler = rest[rest.length - 1];
    if (typeof handler === 'function') {
      rest[rest.length - 1] = async (...args: any[]) => {
        // The session read fence (core memory/session-fence.ts): refused before the tool runs.
        const scope = await readScope();
        try {
          const input = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : undefined;
          await assertToolMayTouch(name, input, scope, currentSession());
          await assertTaskToolWorkspaceAccess(name, input, scope);
        } catch (e) {
          if (e instanceof SessionFenceError) return typedError(e);
          if (e instanceof WorkspaceAccessError) {
            return { content: [{ type: 'text' as const, text: e.message }], isError: true };
          }
          throw e;
        }
        const actionInput = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : undefined;
        const bypass = await codeActionBypass(name, actionInput).catch(() => undefined);
        if (bypass) return { content: [{ type: 'text' as const, text: bypass }], isError: true };
        const result = await handler(...args);
        recordImpact({ kind: 'tool.called', tool: name });
        const chars = resultChars(result);
        if (chars > 0) {
          const input = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : undefined;
          const collection = typeof input?.collection === 'string' ? input.collection : undefined;
          const session = currentSession();
          recordImpact({
            kind: 'context.injected',
            ...(session ? { session } : {}),
            ...(collection ? { collection } : {}),
            form: 'tool_result',
            chars,
            tokens_est: Math.round(chars / CHARS_PER_TOKEN),
          });
        }
        if (isSyncOnWriteTool(name)) scheduleSyncSoon();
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
  evidence: z.string().optional().describe('Definition of done: the acceptance evidence (commit/PR, test output, review note). Required for strict completion; in warn mode missing it warns.'),
  outcome: z.enum(['adopt', 'reject', 'learned']).optional().describe('Experiment/spike outcome; required when completing an experiment task.'),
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

/** Compact spec facts for one task in task-list/queue output. */
function taskSpecBrief(view: TaskSpecSurfaceView | undefined): string {
  if (!view) return '';
  if (view.unavailable) {
    const source = view.unavailable.source === 'spec-head' ? 'spec head' : 'active spec';
    const reason = view.unavailable.reason.length > 160 ? `${view.unavailable.reason.slice(0, 159)}…` : view.unavailable.reason;
    return ` [spec unavailable (${source}): ${reason}]`;
  }
  const parts: string[] = [];
  if (view.check) {
    parts.push(`spec check ${taskSpecOutcomeLabel(view.check.outcome)} @ ${view.check.revision} (${taskSpecClausesText(view.check.clauses, view.overrides)})`);
  } else if (view.applicable && !view.ready) {
    parts.push('spec check missing');
  } else if (view.applicable) {
    parts.push('spec check none');
  }
  if (view.gate) {
    const reason = view.gate.reason.length > 160 ? `${view.gate.reason.slice(0, 159)}…` : view.gate.reason;
    parts.push(`gate ${view.gate.kind}→${view.gate.next_actor}${view.gate.target ? ` ${view.gate.target}` : ''}: ${reason}`);
  }
  if (view.legacy) parts.push('legacy pre-spec task');
  return parts.length ? ` [${parts.join('; ')}]` : '';
}

/** Full, human-readable spec facts for a task detail. */
function taskSpecDetailLines(view: TaskSpecSurfaceView | undefined): string[] {
  if (!view) return [];
  const lines: string[] = [];
  if (view.unavailable) {
    const source = view.unavailable.source === 'spec-head' ? 'project spec head' : 'active spec revision';
    lines.push(`Spec unavailable (${source} could not be read): ${view.unavailable.reason}`);
  }
  if (view.revision) lines.push(`Spec revision: ${view.revision}`);
  if (view.check) {
    lines.push(`Spec check: ${taskSpecOutcomeLabel(view.check.outcome)} @ ${view.check.revision}; clauses: ${taskSpecClausesText(view.check.clauses, view.overrides)}`
      + (view.check.revise?.length ? `; revise: ${taskSpecClausesText(view.check.revise, view.overrides)}` : '')
      + (view.check.rationale ? ` — ${view.check.rationale}` : ''));
  } else if (view.applicable && !view.unavailable) {
    lines.push(`Spec check: none${view.reason ? ` — ${view.reason}` : ''}`);
  }
  if (view.gate) {
    lines.push(`Spec gate: ${view.gate.kind} → ${view.gate.next_actor}${view.gate.target ? ` (${view.gate.target})` : ''}: ${view.gate.reason}`);
  }
  if (view.legacy) {
    lines.push("Legacy: pending task created before the project's first spec copy; it needs a spec check before work starts.");
  }
  return lines;
}

function taskSpecViewFor(metadata: Record<string, any>, read: ProjectSpecDisplayRead): TaskSpecSurfaceView {
  return taskSpecSurfaceView(metadata, read.activeSpec, {
    ...(read.head ? { headCreatedAt: read.head.createdAt } : {}),
    ...(read.unavailable ? { unavailable: read.unavailable } : {}),
  });
}

function taskSpecChangeRequestLines(metadata: Record<string, any>, collection: string): string[] {
  const request = metadata.spec_change_request;
  if (!request || typeof request !== 'object' || Array.isArray(request)) return [];
  const clauses = Array.isArray(request.clauses) ? request.clauses.filter((id: unknown) => typeof id === 'string') : [];
  const target = specChangeTargetPlainText(collection, recordedSpecChangeTarget(request, collection));
  const lines = [`Spec change request — target: ${target}; clauses ${clauses.join(', ') || '(none)'} against revision ${typeof request.revisionId === 'string' ? request.revisionId : '(unknown)'}`];
  if (typeof request.publishedRevisionId === 'string') lines.push(`Published as revision: ${request.publishedRevisionId}`);
  return lines;
}


const checkFollowUps = (followUps: Array<{ title: string; collection?: string }> | undefined) => checkFollowUpCollections(followUps, sessionFolder());

/** The collection this session works in, for a write that names none. */
async function sessionCollection(): Promise<string> {
  const folder = sessionFolder();
  await ensureAutoScope(folder).catch(() => undefined);
  const detection = await detectCollection(folder);
  if (!detection.ambiguous?.length) await ensureProjectSpec(detection.collection);
  return detection.collection;
}

/**
 * The scope a read is fenced by (core memory/session-fence.ts): this session
 * folder's collection, detected without creating anything.
 */
async function readScope(): Promise<string | undefined> {
  return (await detectCollection(sessionFolder()).catch(() => undefined))?.collection;
}

/** A memory's labels for recall and lists: its kind/status, and outdated with its reason and replacement. */
function memoryLabel(r: { metadata: Record<string, any>; content: string }): string {
  return [typedLabel(r.metadata), outdatedLabelFor(r.metadata, r.content)].filter(Boolean).join(' ');
}

function typedError(e: unknown) {
  if (e instanceof SessionFenceError || e instanceof TaskWipCapError || e instanceof TypedMemoryError || e instanceof MemoryNotFoundError || e instanceof RecordsElsewhereError || e instanceof RecurrenceError || e instanceof TaskResolutionError || e instanceof TaskActionError || e instanceof TaskIntegrationError || e instanceof TaskDefinitionOfDoneError || e instanceof TaskCompletionStepsError || e instanceof TaskDefinitionOfReadyError || e instanceof TaskExperimentError || e instanceof TaskIntakeError || e instanceof TaskPausedError || e instanceof TaskReopenError || e instanceof TaskStageError || e instanceof TaskDependencyError || e instanceof TaskFlowError || e instanceof TaskSpecAdmissionError || e instanceof TaskParentClaimError || e instanceof SpecChangeError || e instanceof SpecChangeBatchError) {
    return { content: [{ type: 'text' as const, text: e.message }], isError: true };
  }
  throw e;
}

export function registerTools(server: McpServer): void {
  const toolNames: string[] = [];
  withSyncOnWrite(server, name => toolNames.push(name));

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
    'Semantic search for memories with optional collection/tag filters. Results are ranked by a combination of vector distance and salience. With `collection`, a few strongly relevant hits from OTHER collections are included too (labeled with their collection) — a fix found for one customer often applies to another. Omit `collection` to search everything. Compaction summaries of past sessions are excluded by default.',
    {
      query: z.string().describe('Semantic search query'),
      collection: z.string().optional().describe('Primary collection to search (omit to search all collections equally)'),
      other_collections: z.number().optional().describe('With `collection`: max extra strongly-relevant hits from other collections (default from YAPA_CROSS_COLLECTION_RESULTS, 2; 0 = scope only)'),
      n_results: z.number().optional().describe('Max results (default 5)'),
      tags: z.array(z.string()).optional().describe('Filter by tags'),
      kind: z.enum(MEMORY_KINDS).optional().describe('Only typed memories of this kind'),
      status: z.string().optional().describe('Only typed memories with this status'),
      include_sessions: z.boolean().optional().describe('Include compaction summaries of past sessions (for "what happened in the session where..."). Default: false.'),
    },
    async ({ query, collection, other_collections, n_results, tags, kind, status, include_sessions }) => {
      const results = await recallMemory(query, {
        collection,
        within: await readScope(),
        crossCollection: other_collections ?? getConfig().CROSS_COLLECTION_RESULTS,
        nResults: n_results,
        tags,
        kind,
        status,
        include_sessions,
      });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No memories found.' }] };
      }
      const text = results.map(r =>
        `**${r.id}**${memoryLabel(r) ? ` ${memoryLabel(r)}` : ''} (${r.collection ?? 'unknown'}, salience: ${r.metadata.salience?.toFixed(2) ?? '?'}${r.metadata.pinned ? ', pinned' : ''}${r.metadata.archived ? ', archived' : ''}, distance: ${r.distance.toFixed(3)})\n${r.content}`
      ).join('\n\n---\n\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'memory_forget',
    'Delete a memory by ID (searches across all collections). One of yours in a shared collection is deleted for teammates too: the remote database keeps it restorable (`trash restore`) and teammates keep an archived copy, both for the retention period. To remove a leaked secret for good, use `trash purge`. A session summary whose facts are not harvested yet needs `force`.',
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
    'List memories with optional metadata filters.',
    {
      collection: z.string().optional().describe('Filter by collection'),
      tags: z.array(z.string()).optional().describe('Filter by tags'),
      sector: z.enum(['semantic', 'episodic']).optional().describe('Filter by sector'),
      kind: z.enum(MEMORY_KINDS).optional().describe('Only typed memories of this kind'),
      status: z.string().optional().describe('Only typed memories with this status'),
      owner: z.string().optional().describe('Only typed memories for this owner'),
      limit: z.number().optional().describe('Max results (default 50)'),
      include_archived: z.boolean().optional().describe('Include archived memories (superseded, compacted, duplicates, expired); restore one with memory_update restore. Default: false.'),
    },
    async ({ collection, tags, sector, kind, status, owner, limit, include_archived }) => {
      const results = await listMemories({
        collection,
        within: await readScope(),
        tags,
        sector,
        kind,
        status,
        owner,
        limit,
        include_archived,
      });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No memories found.' }] };
      }
      const text = results.map(r => {
        const label = memoryLabel(r) ? ` ${memoryLabel(r)}` : '';
        return `- **${r.id}**${label} [${r.collection}] (salience: ${r.metadata.salience?.toFixed(2) ?? '?'}${r.metadata.pinned ? ', pinned' : ''}${r.metadata.archived ? ', archived' : ''}, sector: ${r.metadata.sector ?? '?'}): ${r.content.slice(0, 100)}${r.content.length > 100 ? '...' : ''}`;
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
      restore: z.boolean().optional().describe('true un-archives it and clears the outdated state, so recall and lists show it as current again'),
      outdated: z.string().optional().describe('Mark it outdated (wrong or no longer true) with this reason: salience drops to the floor, recall stops boosting it and labels it; reversible with restore. Prefer this to deleting or rewriting it.'),
      replaced_by: z.string().optional().describe('With outdated: the memory that replaces it'),
      ...TYPED_PARAMS,
    },
    async ({ id, collection, note, tags, salience, pinned, restore, outdated, replaced_by, ...typedArgs }) => {
      const typed = Object.fromEntries(Object.entries(typedArgs).filter(([, v]) => v !== undefined));
      try {
        if (replaced_by && !outdated) throw new TypedMemoryError('replaced_by goes with outdated: give the reason the memory is outdated');
        const target = collection ? await writeTarget(collection) : undefined;
        const session = currentSession();
        const mark = outdated ? { outdated: { reason: outdated, ...(replaced_by ? { replaced_by } : {}), ...(session ? { by: `agent:${session}` } : {}) } } : {};
        const r = await updateMemory(id, { ...typed, ...(note !== undefined ? { note } : {}), ...(tags ? { tags } : {}), salience, pinned, restore, ...mark }, target?.collection);
        recordLastWrite(r.collection);
        const label = [typedLabel(r.metadata), r.metadata.outdated === true ? '[outdated]' : ''].filter(Boolean).join(' ');
        const moved = target?.redirectedFrom ? ` (${redirectNote(target)})` : '';
        return { content: [{ type: 'text' as const, text: `Updated ${r.id} in ${r.collection}${label ? ` ${label}` : ''}${moved}` }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'waiting',
    'Everything waiting on a person: decisions to make, questions to answer, task steps only a person can take (tags needs-human, needs:<user>), and paused/blocked tasks. Defaults to what waits on you (or on anyone) across every collection.',
    {
      collection: z.string().optional().describe('One collection (default: all)'),
      user: z.string().optional().describe('Whose items (default: you). Use "*" for everyone.'),
    },
    async ({ collection, user }) => {
      const who = user === '*' ? undefined : user ?? getConfig().USERNAME;
      const w = await waitingOn({ collection, user: who, within: await readScope() });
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
        const maxDemotions = getConfig().JANITOR_MAX_DEMOTIONS;
        const demotion = maxDemotions > 0 ? await demotionSweep({ ...(collection && { collection }), maxJudgements: maxDemotions }) : undefined;
        const last = readJanitorRecord();
        const text = `Janitor sweep complete: ${stats.pairsConsidered} pairs judged across ${stats.collectionsScanned} collection(s) — ${stats.skippedDuplicates} duplicates archived, ${stats.superseded} superseded, ${stats.keptDistinct} kept distinct, ${stats.skippedNotOwned} left as teammates', ${stats.errors} error(s).`
          + (demotion ? `\nDemotion: ${demotionLine(demotion)}.` : '')
          + (last ? `\nLast automatic run: ${new Date(last.finished_at).toISOString()}.` : getConfig().JANITOR_ENABLED ? '\nNo automatic run yet.' : '\nAutomatic runs are off.');
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Janitor error: ${e}` }] };
      }
    },
  );

  server.tool(
    'project_spec',
    'Read the active project spec revision for a collection: its revision identity and provenance, every clause with authority and body, the parsed yapa-rules (or a rules error), and the full spec content. This is the spec task admission is checked against. Read-only.',
    {
      collection: z.string().optional().describe('Collection whose active spec to read (default: this session\'s collection)'),
    },
    async ({ collection }) => {
      try {
        const target = collection ?? await sessionCollection();
        const revision = await getActiveProjectSpec(target);
        if (!revision) {
          return { content: [{ type: 'text' as const, text: `No project spec is installed for ${target}; task spec admission is inactive until one is provisioned.` }] };
        }
        const spec = projectSpecReadView(target, revision);
        const lines = [
          `**Project spec for ${spec.project}**`,
          `Revision: ${spec.revision} (sequence ${spec.sequence})`,
          `Origin: ${spec.origin} | Authority: ${spec.authorityBasis}`,
          ...(spec.parentRevisionId ? [`Parent: ${spec.parentRevisionId}`] : []),
          ...(spec.evidence ? [`Evidence: ${spec.evidence}`] : []),
          ...(spec.requestId ? [`Resolved request: ${spec.requestId}`] : []),
          ...(spec.approvalId ? [`Human approval: ${spec.approvalId}`] : []),
          ...(spec.delegationClauses?.length ? [`Delegated clauses: ${spec.delegationClauses.join(', ')}`] : []),
          '',
          '**Clauses:**',
          ...spec.clauses.flatMap(clause => [
            `- **${clause.id}** ${clause.title} [${clause.authority}]${clause.overrides ? ` overrides ${clause.overrides}` : ''}`,
            ...(clause.body ? [`  ${clause.body.replace(/\n/g, '\n  ')}`] : []),
          ]),
          '',
          '**Rules:**',
          ...(spec.rules.length
            ? spec.rules.map(rule => `- ${describeProjectRule(rule)}`)
            : ['- (none)']),
          ...(spec.rulesError ? [`Rules error: ${spec.rulesError}`] : []),
          '',
          '**Content:**',
          '```markdown',
          spec.content,
          '```',
        ];
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'spec_request',
    'Open a spec-change need for a project: appends a change item to the collection\'s single open spec-change batch task (creating the batch when none is open) instead of creating a separate spec-change request task. Use it to ask proactively for a change to the project\'s own spec. Pass target clause ids — existing clauses, or proposed new clause ids a revision would add (they must carry the project prefix, e.g. YAPA-NEW-1) — the change goal, enough detail, and the exact generated clause edits (`clause_edits`, required, one per target clause) that View Diff will apply to the active revision with no agent run. Baseline-only clause needs create or join the separate baseline batch only when the collection is project-yapa; other collections are refused and keep the human-decision path. Duplicate needs from the same source merge into one change item. A person approves the batch\'s revision (a request from a tool or the CLI never approves it).',
    {
      collection: z.string().optional().describe('Collection (project) whose own spec should change (default: this session\'s collection)'),
      clauses: z.array(z.string()).describe('Target clause ids, including proposed new clause ids a revision would add'),
      title: z.string().describe('The change goal (short title)'),
      reason: z.string().describe('Why the change is needed and enough detail for an agent to generate it'),
      proposed_change: z.string().optional().describe('Optional review text for the batch review brief (goal plus generation detail; not a spec body or diff)'),
      clause_edits: z.array(z.object({
        clause_id: z.string(),
        action: z.enum(['replace', 'add', 'remove']),
        content: z.string().optional(),
      })).describe('Required exact generated clause edits, one per target clause: replace supplies its complete replacement body (no heading), add the full clause definition, remove no content; View Diff applies them with no agent run'),
      waiting_task_ids: z.array(z.string()).optional().describe('Existing intake/ready tasks that wait on this change; they are linked to the batch'),
      source: z.string().optional().describe('Dedupe key of the trigger (default: this session and the clauses); the same trigger merges into one item'),
    },
    async ({ collection, clauses, title, reason, proposed_change, clause_edits, waiting_task_ids, source }) => {
      try {
        const project = collection ?? await sessionCollection();
        const session = currentSession();
        const edits = readSpecClauseEdits(clause_edits);
        if (!edits.ok) throw new Error(edits.reason);
        if (!edits.edits.length) throw new Error('clause_edits must provide exactly one generated edit for every target clause');
        const created = await createSpecChangeRequest({
          project,
          clauses,
          title,
          reason,
          generatedEdits: edits.edits,
          ...(proposed_change ? { proposedChange: proposed_change } : {}),
          ...(waiting_task_ids?.length ? { waitingTaskIds: waiting_task_ids } : {}),
          ...(source ? { source } : session ? { source: `session:${session}:${title}:${clauses.join(',')}` } : {}),
        });
        recordLastWrite(project);
        return {
          content: [{
            type: 'text' as const,
            text: `Added a change item for clause(s) ${created.clauses.join(', ')} to spec-change batch ${created.batchId} `
              + `(target: ${specChangeTargetPlainText(project, created.target)}). The batch is the one open spec-change task for this `
              + 'project; review its brief there, and a person approves the revision. No separate request task was created.',
          }],
        };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  // --- Tasks ---
  server.tool(
    'task_create',
    'Create a task with title, priority, due date, tags, and collection. New tasks start in intake with suggested value, acceptance and size_hint filled when omitted; review them in the task card and accept the task before working it. If an open task already covers the same work (normalized title or very close wording), returns that task instead of making a duplicate; pass allow_duplicate for genuinely separate work. When a reworded title may match existing open work, returns candidates and creates nothing; reuse one of those tasks or pass allow_duplicate only if this is genuinely separate work. Without an explicit collection, routes to the workspace owning the work from project names, paths/repos, docs/spec and task/memory references, not just the session folder; cross-workspace creation is allowed, and an unreadable target keeps surfaced likely overlaps in the new task notes when allow_duplicate is used.',
    {
      title: z.string().describe('Task title'),
      status: z.string().optional().describe('Lifecycle stage: intake (default) is awaiting acceptance; ready requires value, acceptance and size_hint. Legacy proposed/pending are accepted'),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional().describe('Priority level (default: medium)'),
      due: z.string().optional().describe('Due date: "today", "tomorrow", "next Monday", "in 3 days", "May 27"'),
      tags: z.array(z.string()).optional().describe('Tags for categorization'),
      notes: z.string().optional().describe('Additional notes'),
      value: z.string().optional().describe('Definition of ready: the problem or why this is worth doing'),
      acceptance: z.string().optional().describe('Definition of ready: the check that proves the work is done'),
      non_goals: z.string().optional().describe('Definition of ready: explicit exclusions; recommended, especially when refusing scope'),
      size_hint: z.string().optional().describe('Definition of ready: a size hint, e.g. "<= 1 day"'),
      task_type: z.enum(['task', 'experiment']).optional().describe('Ordinary delivery work (default) or a timeboxed experiment/spike; experiments need hypothesis and discard_criteria and record an outcome'),
      program: z.boolean().optional().describe('Mark this as a program/flow parent tracker (not work; never offered by task_next)'),
      hypothesis: z.string().optional().describe('Experiment: what the spike tests'),
      discard_criteria: z.string().optional().describe('Experiment: when to stop or reject it'),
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
    async ({ title, status, priority, due, tags, notes, value, acceptance, non_goals, size_hint, task_type, program, hypothesis, discard_criteria, customer, project, collection, is_recurring, recurrence_pattern, recurrence_interval, lead_days, claim_scope, allow_duplicate }) => {
      const createStage = taskStageFromInput(status ?? 'intake');
      if (!createStage || (createStage !== 'intake' && createStage !== 'ready')) {
        return { content: [{ type: 'text' as const, text: 'status must be intake or ready (legacy proposed/pending are accepted).' }], isError: true };
      }
      const due_date = due ? parseRelativeDate(due) ?? undefined : undefined;
      let route: Awaited<ReturnType<typeof routeTaskWorkspace>> | undefined;
      let chosen = collection;
      const sessionColl = await sessionCollection();
      if (!chosen) {
        route = await routeTaskWorkspace({
          text: [title, notes, value, acceptance, non_goals, ...(tags ?? [])]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join('\n'),
          sessionFolder: sessionFolder(),
          sessionCollection: sessionColl,
        });
        if (route.ambiguous?.length) {
          return { content: [{ type: 'text' as const, text: new TaskWorkspaceRoutingError(route.ambiguous).message }], isError: true };
        }
        if (route.unresolved?.length) {
          const message = new TaskWorkspaceRoutingError(route.unresolved, (
            `The project named in the request (${route.unresolved.map(name => `\`${name}\``).join(', ')}) matches no known workspace. `
            + 'Ask the user which workspace this task belongs to (or confirm the project name), then create it again with `collection` set to that workspace.'
          )).message;
          return { content: [{ type: 'text' as const, text: message }], isError: true };
        }
        chosen = route.collection;
      }
      const target = await writeTarget(chosen);
      const session = currentSession();
      const workspaceUnreadable = target.collection !== sessionColl
        && !sessionMayAccessTaskWorkspace(sessionColl, target.collection);
      const checkDuplicates = allow_duplicate !== true || workspaceUnreadable;
      const strict = checkDuplicates
        ? await findDuplicateTask(target.collection, title).catch(() => undefined)
        : undefined;
      const candidates = checkDuplicates && !strict
        ? await findOpenTaskCandidates(target.collection, title, { text: notes }).catch(() => [])
        : [];
      if (allow_duplicate !== true && !strict && candidates.length) {
        const lines = [`No task was created: possible existing task(s) already cover this work in workspace ${target.collection}:`];
        for (const c of candidates) lines.push(`- ${c.id}: ${c.title}`);
        lines.push('Reuse one of them (for a flow, attach it) or pass allow_duplicate: true only if this is genuinely separate work.');
        if (workspaceUnreadable) {
          lines.push(`Tasks in ${target.collection} are not readable from this session (cross-workspace reads/claims stay permission-limited). If you cannot read that task and the requirement must not be lost, call task_create again with allow_duplicate: true to file a new task there noting the likely overlap.`);
        }
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      }
      let overlapNote: string | undefined;
      if (allow_duplicate === true && workspaceUnreadable) {
        const overlap = strict
          ? [{ id: strict.id, title: strict.title }]
          : candidates.map(c => ({ id: c.id, title: c.title }));
        if (overlap.length) {
          overlapNote = `Likely overlap with existing task(s) in ${target.collection} (not readable/reused from this session; duplicate risk accepted for now): `
            + overlap.map(c => `${c.id} "${c.title}"`).join('; ') + '.';
        }
      }
      let made;
      try {
        made = await createTaskWithMetadata(title, {
          status: (createStage === 'intake' ? 'proposed' : 'pending') as any,
          priority, due_date, tags, notes: [notes, overlapNote].filter(Boolean).join('\n\n') || undefined, value, acceptance, non_goals, size_hint, task_type, program, hypothesis, discard_criteria,
          customer, project, is_recurring, recurrence_pattern, recurrence_interval, lead_days, claim_scope,
          ...(session ? { created_by_session: session } : {}),
          created_by_actor: 'agent',
        }, target.collection, { allowDuplicate: allow_duplicate === true });
      } catch (e) {
        return typedError(e);
      }
      if (made.created) recordLastWrite(made.collection);
      const { id, metadata: m, created, existing } = made;

      if (!created && existing) {
        const unreadable = workspaceUnreadable
          ? ` Tasks in ${target.collection} are not readable from this session (cross-workspace reads/claims stay permission-limited). If you cannot read that task and the requirement must not be lost, call task_create again with allow_duplicate: true to file a new task there noting the likely overlap.`
          : '';
        return { content: [{ type: 'text' as const, text: `Task ${existing.id} already exists: "${existing.title}" (${existing.match} match) in workspace ${target.collection}. Use it instead of creating a duplicate; pass allow_duplicate: true only if this is genuinely separate work.${unreadable}` }] };
      }
      let text = `Created task ${id}: "${title}" [${taskStageOf(m)}] in workspace ${target.collection}${route?.routed ? ' (routed from the request)' : ''}`;
      if (m.due_date) text += ` (due: ${formatTaskDate(m.due_date)})`;
      if (recurrenceNote(m)) text += `\n${recurrenceLine(m)}`;
      if (target.redirectedFrom) text += `\n${redirectNote(target)}`;
      if (overlapNote) text += `\n${overlapNote}`;
      if (taskStageOf(m) === 'intake') text += '\nIntake: review the suggested value, acceptance and size_hint, then accept it into ready (status ready) before working it.';
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  server.tool(
    'task_list',
    'List tasks with optional filters (status, priority, collection, due) — or pass `id` to fetch one task with full detail (notes, dependencies)',
    {
      id: z.string().optional().describe('Fetch a single task by ID (e.g., user-1) with full detail instead of listing'),
      status: z.string().optional().describe('Only this lifecycle stage: intake, ready, in_progress, verifying or closed (legacy status names accepted; blocked is a pause attribute)'),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
      customer: z.string().optional(),
      project: z.string().optional(),
      collection: z.string().optional(),
      include_complete: z.boolean().optional().describe('Include completed and closed tasks (done, cancelled, duplicate, superseded); default: false'),
      include_upcoming: z.boolean().optional().describe('Include recurring occurrences that have not opened yet (default: false)'),
    },
    async ({ id, status, priority, customer, project, collection, include_complete, include_upcoming }) => {
      const within = await readScope();
      if (status !== undefined && !taskStageFromInput(status)) {
        return { content: [{ type: 'text' as const, text: 'status must be one of intake, ready, in_progress, verifying or closed (legacy status names accepted).' }], isError: true };
      }
      if (id) {
        const task = await getTask(id);
        if (!task) {
          return { content: [{ type: 'text' as const, text: `Task ${id} not found.` }] };
        }
        assertSessionMayRead(within, task.collection);
        const specView = taskSpecViewFor(task.metadata, await readProjectSpecForDisplay(task.collection));
        const lines = [
          `**${task.id}**: ${task.title}`,
          `Status: ${taskStatusLabel(task.metadata)} | Priority: ${task.metadata.priority}`,
          `Collection: ${task.collection}`,
          ...(isTaskPaused(task.metadata) || task.metadata.blockedReason || task.metadata.blockedNextActor
            ? [`Paused/blocked${task.metadata.blockedReason ? `: ${task.metadata.blockedReason}` : ''}${task.metadata.blockedNextActor ? `; next actor: ${task.metadata.blockedNextActor}` : ''}`]
            : []),
          ...taskSpecDetailLines(specView),
          ...taskSpecChangeRequestLines(task.metadata, task.collection),
        ];
        if (task.metadata.due_date) lines.push(`Due: ${formatTaskDate(task.metadata.due_date)}`);
        if (task.metadata.value) lines.push(`Value: ${task.metadata.value}`);
        if (task.metadata.acceptance) lines.push(`Acceptance: ${task.metadata.acceptance}`);
        if (task.metadata.non_goals) lines.push(`Non-goals: ${task.metadata.non_goals}`);
        if (task.metadata.size_hint) lines.push(`Size hint: ${task.metadata.size_hint}`);
        if (task.metadata.task_type === 'experiment') lines.push('Type: experiment');
        if (isProgramTask(task.metadata)) lines.push('Program: yes (tracker, not pullable work)');
        if (task.metadata.hypothesis) lines.push(`Hypothesis: ${task.metadata.hypothesis}`);
        if (task.metadata.discard_criteria) lines.push(`Discard criteria: ${task.metadata.discard_criteria}`);
        if (task.metadata.outcome) lines.push(`Outcome: ${task.metadata.outcome}`);
        if (task.metadata.evidence) lines.push(`Evidence: ${task.metadata.evidence}`);
        if (task.metadata.verifying_at) lines.push(`Verifying since: ${formatTaskDate(task.metadata.verifying_at)}`);
        if (task.metadata.verified_at) lines.push(`Verified: ${formatTaskDate(task.metadata.verified_at)}`);
        if (task.metadata.verified_by_actor) lines.push(`Verified by: ${task.metadata.verified_by_actor}`);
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
        if (task.metadata.origin_user && !isMe(task.metadata.origin_user)) lines.push(`Owner: ${task.metadata.origin_user}`);
        const held = claimNote(task, await claimsFor(task.collection));
        if (held) lines.push(`Claim: ${held}`);
        if (task.metadata.notes) lines.push(`Notes: ${task.metadata.notes}`);
        if (Array.isArray(task.metadata.required_steps) && task.metadata.required_steps.length) {
          lines.push('Completion steps:');
          for (const s of task.metadata.required_steps as Array<Record<string, any>>) {
            lines.push(`- [${s.status}] ${s.id}: ${s.label}${s.evidence ? ` — ${s.evidence}` : ''}`);
          }
        }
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
      const statusStage = status ? taskStageFromInput(status) : undefined;
      const { tasks, upcomingHidden: hidden } = await listTasksCounted({
        status: (statusStage ? storedStatusForStage(statusStage) : undefined) as any, priority, customer, project, collection,
        includeComplete: include_complete, includeUpcoming: include_upcoming, within,
      });
      const hiddenLine = hiddenUpcomingLine(hidden);
      if (tasks.length === 0) {
        return { content: [{ type: 'text' as const, text: hidden ? `No open tasks found.\n${hiddenLine}` : 'No tasks found.' }] };
      }
      const SHOWN = 100;
      const shown = tasks.slice(0, SHOWN);
      const claims = await claimsByCollection(shown.filter(t => t.metadata.status !== 'complete').map(t => t.collection));
      const specReadByCollection = new Map<string, ProjectSpecDisplayRead>();
      const specCollections = [...new Set(shown.map(t => t.collection).filter((name): name is string => Boolean(name)))];
      await Promise.all(specCollections.map(async (name) => {
        specReadByCollection.set(name, await readProjectSpecForDisplay(name));
      }));
      const lines = shown.map(t => {
        const specView = taskSpecViewFor(t.metadata, specReadByCollection.get(t.collection) ?? { activeSpec: null, head: null });
        let line = `- **${t.id}** [${taskStatusLabel(t.metadata)}] ${t.metadata.priority} | ${t.title}`;
        line += taskSpecBrief(specView);
        if (t.metadata.task_type === 'experiment') line += ' (experiment)';
        const held = t.metadata.status === 'complete' ? '' : claimNote(t, claims.get(t.collection));
        if (held) line += ` (${held})`;
        const upcoming = upcomingNote(t.metadata);
        if (upcoming) line += ` (${upcoming})`;
        else if (t.metadata.due_date) line += ` (due: ${formatTaskDate(t.metadata.due_date)})`;
        if (t.metadata.duration_minutes != null) line += ` (effort: ${formatDuration(t.metadata.duration_minutes)})`;
        if (t.metadata.origin_user && !isMe(t.metadata.origin_user)) line += ` (by ${t.metadata.origin_user})`;
        line += ` [${t.collection}]`;
        return line;
      });
      if (tasks.length > SHOWN) lines.push(`- _…${tasks.length - SHOWN} more: narrow with status, priority or collection, or use task_next_`);
      if (hiddenLine) lines.push(hiddenLine);
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'task_audit',
    'Read-only task-accuracy audit for a collection: intake age, overdue review, tasks missing definition-of-ready fields, duplicate open titles, missing dependency references, and decision-like task titles. Lists the ids that need reconciliation; it never changes a task.',
    {
      collection: z.string().describe('Collection to audit'),
    },
    async ({ collection }) => {
      const report = await auditTaskBacklog(collection);
      return { content: [{ type: 'text' as const, text: formatTaskAudit(report, 'markdown') }] };
    },
  );

  server.tool(
    'task_update',
    'Update task fields (title, lifecycle stage, priority, notes, definition-of-ready fields, due, tags, pause reason), or set, change or stop recurrence. Stages are intake, ready, in_progress, verifying and closed; pause a task with paused: true (a reason and blocked_next_actor, agent or human, default human) without changing its stage, and resume at that stage with paused: false. Accept an intake task by setting status ready with value, acceptance and size_hint. On a project with an active spec, accepting an intake task whose check is missing or stale (or whose content the call changes), and claiming a ready task whose check is missing, stale or not admitting, run a fresh check first; the update is refused when it cannot admit the task. Move finished work to status verifying (claims it and counts as WIP), then include evidence to complete. status closed completes the task as task_complete does (a recurring one gets its next occurrence); reopening a closed task is allowed only into intake or ready',
    {
      id: z.string().describe('Task ID'),
      title: z.string().trim().min(1).optional().describe('New task title (rename)'),
      status: z.string().optional().describe('Lifecycle stage: intake, ready, in_progress, verifying or closed. Legacy status names accepted; pause with paused: true instead of a blocked status'),
      priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
      notes: z.string().optional().describe('Notes (on a recurring task, this occurrence only)'),
      due: z.string().optional().describe('Due date phrase, or "none"/"clear" to remove the due date (refused on a recurring task: stop the series first)'),
      recurrence_pattern: z.enum([...RECURRENCE_PATTERNS, 'none']).optional().describe('Make the task recurring or change its period, re-anchoring the series at its due date (today if none); "none" stops the series'),
      recurrence_interval: z.number().int().min(1).optional().describe('Every N periods (re-anchors the series at the due date)'),
      lead_days: z.number().int().min(0).optional().describe('Days before its due day an occurrence opens'),
      series_notes: z.string().optional().describe('Replace the notes each new occurrence starts with'),
      tags: z.array(z.string()).optional(),
      value: z.string().optional().describe('Definition of ready: the problem or why this is worth doing'),
      acceptance: z.string().optional().describe('Definition of ready: the check that proves the work is done'),
      non_goals: z.string().optional().describe('Definition of ready: explicit exclusions'),
      size_hint: z.string().optional().describe('Definition of ready: a size hint, e.g. "<= 1 day"'),
      task_type: z.enum(['task', 'experiment']).optional().describe('Ordinary delivery work (default) or a timeboxed experiment/spike'),
      program: z.boolean().optional().describe('Mark/unmark this task as a program/flow parent tracker (not work; never offered by task_next)'),
      hypothesis: z.string().optional().describe('Experiment: what the spike tests'),
      discard_criteria: z.string().optional().describe('Experiment: when to stop or reject it'),
      paused: z.boolean().optional().describe('Pause the task at its current stage (true) or resume there (false). A paused task keeps its stage and shows as blocked'),
      blocked_reason: z.string().optional().describe('Why the task is paused or blocked; a non-empty reason with no paused flag pauses it'),
      blocked_next_actor: z.enum(['agent', 'human']).optional().describe('Who resumes the paused task next (default: human)'),
      duration: z.string().optional().describe('Revise hands-on effort to complete, e.g. "90m", "2h", "1.5d"'),
      reclaim: z.boolean().optional().describe('With status in_progress: take over a claim held by another session of your own user (e.g. after --resume). Confirm with the user first.'),
      claim_scope: z.array(z.string()).optional().describe('Soft scope: what the task touches (e.g. "repo:infra", "res:staging-cluster"); task_next ranks tasks near live claims last'),
      decision_needed: z.object({
        question: z.string().min(1).describe('The question, in a line the person can answer'),
        options: z.array(z.string()).min(2).describe('The options'),
        recommendation: z.string().optional().describe('What you recommend, and why'),
        owner: z.string().optional().describe('Who decides (YAPA user name); omit for anyone'),
        context: z.string().optional().describe('Background the person needs'),
      }).optional().describe('A choice only a person can make: creates or reuses a human-decision task the task then depends on; the task keeps its stage until that task is completed, and the needed decision memory is the audit record (a ready task is offered again once the decision task is completed). Do not combine with a status.'),
      ...CLOSE_PARAMS,
    },
    async ({ id, title, status, priority, notes, value, acceptance, non_goals, size_hint, task_type, program, hypothesis, discard_criteria, outcome, due, recurrence_pattern, recurrence_interval, lead_days, series_notes, tags, paused, blocked_reason, blocked_next_actor, duration, reclaim, claim_scope, decision_needed, evidence, learned, follow_ups }) => {
      const changesSeries = seriesChanged({ recurrence_pattern, recurrence_interval, lead_days, series_notes });
      const argsStage = status ? taskStageFromInput(status) : undefined;
      if (status !== undefined && !argsStage) {
        return { content: [{ type: 'text' as const, text: 'status must be one of intake, ready, in_progress, verifying or closed (legacy status names accepted).' }], isError: true };
      }
      if (decision_needed && argsStage) {
        return { content: [{ type: 'text' as const, text: 'decision_needed keeps the task at its current stage; leave status out and change the stage separately.' }], isError: true };
      }
      if (decision_needed && (paused !== undefined || blocked_reason !== undefined || blocked_next_actor !== undefined)) {
        return { content: [{ type: 'text' as const, text: 'decision_needed keeps the task at its stage and claim; leave pause fields out and pause it separately.' }], isError: true };
      }
      if (argsStage === 'closed' && (paused === true || Boolean(blocked_reason?.trim()) || blocked_next_actor !== undefined)) {
        return { content: [{ type: 'text' as const, text: 'A closing task cannot be paused; leave out paused, blocked_reason and blocked_next_actor.' }], isError: true };
      }
      await checkFollowUps(follow_ups);
      const updates: Record<string, any> = {};
      if (claim_scope) updates.claim_scope = claim_scope;
      if (title) updates.title = title;
      if (status) updates.status = status;
      if (priority) updates.priority = priority;
      if (notes !== undefined) updates.notes = notes;
      if (value !== undefined) updates.value = value;
      if (acceptance !== undefined) updates.acceptance = acceptance;
      if (non_goals !== undefined) updates.non_goals = non_goals;
      if (size_hint !== undefined) updates.size_hint = size_hint;
      if (task_type !== undefined) updates.task_type = task_type;
      if (program !== undefined) updates.program = program;
      if (hypothesis !== undefined) updates.hypothesis = hypothesis;
      if (discard_criteria !== undefined) updates.discard_criteria = discard_criteria;
      if (outcome !== undefined) updates.outcome = outcome;
      if (evidence !== undefined) updates.evidence = evidence;
      if (tags) updates.tags = tags;
      if (paused !== undefined) updates.paused = paused;
      if (blocked_reason !== undefined) {
        updates.blockedReason = blocked_reason;
        if (paused === undefined && blocked_reason.trim()) updates.paused = true;
      }
      if (blocked_next_actor !== undefined) {
        updates.blockedNextActor = blocked_next_actor;
        if (paused === undefined && !blocked_reason?.trim()) updates.paused = true;
      }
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
        const session = currentSession();
        const actionCtx = { reclaim, actor: 'agent' as const, ...(session ? { session } : {}) };
        if (decision_needed) {
          const { status: _s, ...rest } = updates;
          const d = await requestDecision(id, decision_needed, actionCtx, rest);
          decision = d.decision;
          r = d;
        } else if (argsStage === 'closed') {
          // A completion, the other fields written with it: a recurring task's series goes on.
          const { status: _s, duration_minutes: minutes, paused: _paused, blockedReason: _blockedReason, blockedNextActor: _blockedNextActor, ...rest } = updates;
          const c = await completeTask(id, minutes, actionCtx, { learned, follow_ups }, rest);
          recordLastWrite(c.collection);
          const parentLines = await describeChildClosure(c.parentCompletions, actionCtx.session).catch(() => [] as string[]);
          return { content: [{ type: 'text' as const, text: [completedText(id, c, { durationMinutes: minutes, seriesChanged: changesSeries }), ...parentLines].join('\n') }] };
        } else {
          r = await updateTask(id, updates, actionCtx);
        }
        const taskCollection = r.collection;
        recordLastWrite(taskCollection);
        const recorded = learned?.length || follow_ups?.length
          ? await recordForTask({ id: r.id, collection: taskCollection! }, { learned, follow_ups })
          : undefined;
        let text = r.id === id ? `Updated task ${id}` : `Updated task ${id} (now ${r.id}: the shared remote re-keyed it)`;
        if (r.metadata && changesSeries) text += `\n${recurrenceLine(r.metadata)}`;
        if (decision) text += `\nRecorded decision task ${decision} (needed${decision_needed!.owner ? `, for ${decision_needed!.owner}` : ''}); ${r.id} waits on it at its current stage. Tell the user, then take other work.`;
        const claim = r.claim ? describeClaim(r.claim) : '';
        if (claim) text += `\n${claim}`;
        for (const f of r.dependencyClaimFailures ?? []) {
          text += `\nCould not claim direct blocking task ${f.id} (${f.reason}): ${f.message}`;
        }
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
    'Mark a task as done, and record what it produced in the same call: learned (findings, decisions made, limitations, questions, ideas, stored as typed memories linked to the task) and follow_ups (new tasks). Move finished work through verifying (status verifying) and pass evidence for the definition of done; default warn mode warns without them and strict mode refuses. Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. Handles recurring task regeneration.',
    {
      id: z.string().describe('Task ID to complete'),
      duration: z.string().optional().describe('Hands-on effort to complete, e.g. "90m", "2h", "1.5d"'),
      ...CLOSE_PARAMS,
    },
    async ({ id, duration, evidence, outcome, learned, follow_ups }) => {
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
        const session = currentSession();
        result = await completeTask(id, durationMinutes, { actor: 'agent', ...(session ? { session } : {}) }, { learned, follow_ups }, {
          ...(evidence !== undefined ? { evidence } : {}),
          ...(outcome !== undefined ? { outcome } : {}),
        });
        recordLastWrite(result.collection);
      } catch (e) {
        return typedError(e);
      }
      const parentLines = await describeChildClosure(result.parentCompletions, currentSession()).catch(() => [] as string[]);
      return { content: [{ type: 'text' as const, text: [completedText(id, result, { durationMinutes }), ...parentLines].join('\n') }] };
    },
  );

  server.tool(
    'task_integrate',
    'Run the task worktree through the project integration lifecycle: commit the session worktree, push the branch, open a pull request, evaluate gates, merge when the project lifecycle policy allows, and verify the merged commit on the remote base branch. The spec-check gate is read from the task; pass tests_passed and review_passed. A merged result records merge evidence; a human-required, conflicted, or failed merge blocks the task and tags it needs-human. A task cannot be completed before a verified merge.',
    {
      id: z.string().describe('Task ID to integrate'),
      tests_passed: z.boolean().describe('Whether the required tests for this change passed'),
      review_passed: z.boolean().describe('Whether the independent review passed'),
      has_conflicts: z.boolean().optional().describe('Whether the branch conflicts with the base branch'),
      base_branch: z.string().optional().describe('Base branch for the pull request (default: the remote HEAD or main)'),
      remote: z.string().optional().describe('Git remote (default: origin)'),
      body: z.string().optional().describe('Pull-request body (default: "Task <id>: <title>"); include any project-rule-required sections such as a release-note entry'),
    },
    async ({ id, tests_passed, review_passed, has_conflicts, base_branch, remote, body }) => {
      try {
        const session = currentSession();
        if (!session) {
          return { content: [{ type: 'text' as const, text: 'Cancelled: no session id is available to locate the session worktree.' }] };
        }
        const result = await runTaskIntegration({
          taskId: id,
          sessionId: session,
          gates: {
            testsPassed: tests_passed,
            reviewPassed: review_passed,
            ...(has_conflicts !== undefined ? { hasConflicts: has_conflicts } : {}),
          },
          ...(base_branch ? { baseBranch: base_branch } : {}),
          ...(remote ? { remote } : {}),
          ...(body ? { body } : {}),
        });
        const o = result.outcome;
        const ruleResults = 'ruleResults' in o ? o.ruleResults ?? [] : [];
        const postMerge = ruleResults.filter(rule => rule.trigger === 'post_merge');
        const warnings = ruleResults.filter(rule => rule.trigger !== 'post_merge' && !rule.passed && rule.mode === 'warn');
        const warningText = warnings.length
          ? `\nProject rule warning${warnings.length === 1 ? '' : 's'}: ${warnings.map(rule => `${rule.id}: ${rule.reason ?? 'failed'}`).join('; ')}`
          : '';
        const postMergeText = postMerge.length
          ? `\nPost-merge rule result${postMerge.length === 1 ? '' : 's'}: ${postMerge.map(rule => `${rule.id}: ${rule.passed ? 'passed' : (rule.reason ?? 'failed')}${rule.output ? ` — ${rule.output}` : ''}`).join('; ')}`
          : '';
        const restartText = result.restart
          ? `\nRestart/verification child: ${result.restart.childId}${result.restart.parentIds.length ? ` (parent ${result.restart.parentIds.join(', ')})` : ''}`
          : '';
        const text = o.status === 'merged'
          ? `Merged task ${id}: ${o.commit} -> ${o.mergeCommit} (${o.pullRequest.url})`
          : o.status === 'needs-human'
            ? `Task ${id} needs a human: ${o.reason}`
            : o.status === 'blocked'
              ? `Task ${id} integration blocked at ${o.stage}: ${o.reason}`
              : `Task ${id}: no code changes to integrate`;
        return { content: [{ type: 'text' as const, text: `${text}${warningText}${postMergeText}${restartText}` }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'task_close',
    'Close a task without completing it: resolution cancelled, duplicate or superseded. The task stays in history (unlike task_delete) with its reason and, for duplicate/superseded, a link to the canonical task (duplicate_of/superseded_by). Closing releases the claim. Use this for redundant or abandoned work; use task_complete when the work was done. Refuse an intake task by closing it as cancelled with a reason.',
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
        const session = currentSession();
        const result = await closeTask(
          id,
          { resolution, reason, duplicate_of, superseded_by },
          { actor: 'agent', ...(session ? { session } : {}) },
          { learned, follow_ups },
        );
        recordLastWrite(result.collection!);
        const parentLines = await describeChildClosure(result.parentCompletions, session).catch(() => [] as string[]);
        return { content: [{ type: 'text' as const, text: [closedTaskText(id, result), ...parentLines].join('\n') }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'task_next',
    'The ready queue for a collection: unclaimed tasks whose next step an agent may take — pending work, intake whose definition of ready is complete and admission permits acceptance, lapsed in-progress reclaims, and verifying work an agent may perform — best first (priority, due date, how many tasks each unblocks, age; tasks near live claims last), with the reason each other open task was skipped. A person-blocked task (needs-human, an open decision, a human gate, a spec change a person must approve) is never offered. A pending or intake task whose spec check is missing or stale is offered and the claim runs a fresh check; tasks behind any other unresolved spec gate are skipped. A configured WIP cap omits work from a full stage and says why. queue: "verification" reads only the verification queue of unclaimed verifying tasks. claim: true accepts an intake task first and then claims it, claims a verifying task in place, and otherwise claims the first task, trying the next one if someone else got it first. parent scopes the queue to one parent task (a program or flow parent): only its open, workable children that no other session holds; parents themselves are never claimed, and several sessions may share one parent.',
    {
      collection: z.string().describe('Collection to pick from'),
      parent: z.string().optional().describe('Only this parent task\'s children: select a parent as the session\'s scope and claim its children one at a time'),
      queue: z.enum(['ready', 'verification']).optional().describe('Queue to read: ready (default) or verification'),
      tags: z.array(z.string()).optional().describe('Only tasks carrying all of these tags'),
      exclude_tags: z.array(z.string()).optional().describe('Skip tasks carrying any of these tags'),
      claim: z.boolean().optional().describe('Claim the first ready task (or, with none ready, the first cleanup item)'),
      auto_only: z.boolean().optional().describe('Only tasks tagged auto (for unattended work)'),
      include_cleanup: z.boolean().optional().describe('List cleanup items even when tasks are ready'),
      limit: z.number().int().min(1).max(50).optional().describe('Ready tasks to show (default 5). Display-only: the whole queue is evaluated (including claim selection and the remaining count), and this caps only the rendered ready rows.'),
    },
    async ({ collection, parent, queue, tags, exclude_tags, claim, auto_only, include_cleanup, limit }) => {
      let r;
      try {
        r = await nextTasks({ collection, ...(parent ? { parent } : {}), queue, tags, excludeTags: exclude_tags, claim, autoOnly: auto_only, includeCleanup: include_cleanup });
      } catch (e) {
        return typedError(e);
      }
      if (r.claimed) recordLastWrite(collection);
      const lines: string[] = [];
      const verification = r.queue === 'verification';
      if (r.parent) lines.push(`_Scoped to parent ${r.parent.id} (${r.parent.title}): ${r.parent.open} of ${r.parent.children} child task(s) open. Other sessions may work its other children._`);
      if (!r.claimsKnown) lines.push('_Claims could not be read (offline or unavailable): teammates may already be on some of these._');
      if (r.wipCap) lines.push(`_WIP cap reached for ${r.wipCap.stage} in ${r.wipCap.collection}: ${r.wipCap.count}/${r.wipCap.limit} live claim(s) for ${r.wipCap.user} (${r.wipCap.mode} mode); work over the cap is omitted._`);
      if (claim) {
        if (!r.claimed) lines.push(verification ? 'Nothing to verify.' : 'Nothing ready to claim.');
        else lines.push(describeClaim(r.claimed) || `Claimed ${r.claimed.id} (local collection: no claim needed).`);
      }
      const shown = r.ready.slice(0, limit ?? 5);
      if (shown.length) {
        lines.push('', verification ? '**Verification queue:**' : '**Ready:**');
        for (const t of shown) {
          let line = `- **${t.id}** [${t.priority}] ${t.title}`;
          if (t.due_date) line += ` (due: ${formatTaskDate(t.due_date)})`;
          if (t.unblocks) line += ` (unblocks ${t.unblocks})`;
          if (t.lapsed) line += ' (was in_progress; its claim lapsed)';
          if (t.near.length) line += ` (near live work: ${t.near.join(', ')})`;
          line += taskSpecBrief(t.spec);
          lines.push(line);
        }
        if (r.ready.length > shown.length) lines.push(`- _…${r.ready.length - shown.length} more_`);
      } else if (!claim) {
        lines.push(verification ? 'No verifying tasks.' : r.parent ? `No child of ${r.parent.id} is ready for this session.` : 'No ready tasks.');
      }
      if (r.cleanup.length) {
        lines.push('', `**Cleanup** (claimed as a lease on its key; when done: lease action release, key <key>, collection ${collection}):`);
        for (const c of r.cleanup) lines.push(`- **${c.key}** ${c.title}${c.held_by ? ` (held by ${c.held_by})` : ''}`);
      }
      if (r.skipped.length) {
        lines.push('', '**Skipped:**');
        for (const s of r.skipped.slice(0, 15)) lines.push(`- ${s.id}: ${s.reason}${taskSpecBrief(s.spec)}`);
        if (r.skipped.length > 15) lines.push(`- _…${r.skipped.length - 15} more_`);
      }
      return { content: [{ type: 'text' as const, text: lines.join('\n').trim() }] };
    },
  );

  server.tool(
    'act',
    'List or invoke YAPA state-dependent actions. Omit action (or pass "list") for the actions valid for the current session or for `task`, with input schemas. plan.workstream creates a parented workstream from a plan. finish is the only path for integrating and completing code work; it runs the required checks, integrates the session worktree, records evidence, and completes the task. Direct integration/completion of code work is refused with this required action.',
    {
      action: z.string().optional().describe('Action name; omit or "list" to list valid actions.'),
      task: z.string().optional().describe('Task id whose current state selects the valid actions.'),
      collection: z.string().optional().describe('Collection; defaults to this session\'s collection.'),
      inputs: z.record(z.string(), z.unknown()).optional().describe('Action inputs; the listed input_schema defines them.'),
    },
    async ({ action, task, collection, inputs }) => {
      try {
        const session = currentSession();
        const target = collection
          ?? (task ? (await getTask(task).catch(() => null))?.collection : undefined)
          ?? await sessionCollection();
        if (!action || action === 'list') {
          const listed = await listTaskActions(target, task, session);
          return { content: [{ type: 'text' as const, text: JSON.stringify(listed, null, 2) }] };
        }
        const result = await runTaskAction({
          collection: target,
          action,
          ...(task ? { taskId: task } : {}),
          ...(inputs ? { inputs: inputs as Record<string, unknown> } : {}),
          ...(session ? { sessionId: session } : {}),
          actor: 'agent',
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return typedError(e);
      }
    },
  );

  server.tool(
    'task_delete',
    'Delete a task. One of yours in a shared collection is deleted for teammates too, restorable on the remote database (`trash restore`) for the retention period. Prefer task_close for redundant or abandoned work: deletion erases history.',
    {
      id: z.string().describe('Task ID to delete'),
    },
    async ({ id }) => {
      const collection = await deleteTask(id, currentSession());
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
      const results = await searchTasks(query, { customer, project, collection, within: await readScope() });
      if (results.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No matching tasks found.' }] };
      }
      const text = results.map(r =>
        `- **${r.id}** [${taskStatusLabel(r.metadata)}] ${r.title} (similarity: ${r.similarity.toFixed(3)}) [${r.collection}]`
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
      try {
        const parent = await getTask(task_id).catch(() => null);
        if (parent && isWorkstreamFlowParent(parent.metadata)) {
          await attachImplementationChild(task_id, depends_on_id);
        } else {
          await addDependency(task_id, depends_on_id);
        }
        recordLastWrite((await getTask(task_id))?.collection);
        return {
          content: [{ type: 'text' as const, text: `${task_id} now depends on ${depends_on_id}` }],
        };
      } catch (e) {
        return typedError(e);
      }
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

  // --- Coordination (leases and counters: the remote database, or this machine) ---
  server.tool(
    'lease',
    'Coordinate work between sessions and people: acquire, heartbeat, release or list leases in a collection. Shared collections are coordinated by the remote PostgreSQL database; '
      + 'local-only ones (private-*, local-*, global), and every collection when sync is off, by this machine, with the same rules. '
      + 'acquire is granted only if no live lease (anyone else\'s, or this user\'s other sessions unless reclaim) has the same key or an overlapping scope; '
      + 're-acquiring your own lease renews it, keeping its scope and ttl_seconds unless you pass new ones; '
      + 'the answer is immediate, not a queued push. YAPA\'s hooks renew this session\'s leases while it is active, so explicit heartbeats are rarely needed; '
      + 'a lease lapses ttl_seconds after the session goes quiet, and an expired lease can be taken over (recorded). '
      + 'list doubles as presence (who is working on what). If the remote database is unreachable for a shared collection nothing is shared: say so and coordinate locally.',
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
    'Take the next value of an atomic counter in a collection (e.g. numbered record ids): on the remote PostgreSQL database for a shared collection, on this machine for a local-only one (private-*, local-*, global) or with sync off. '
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
      const all = await listCollectionsWithCounts();
      // A session linked to the remote does not see local-only collection names (YAPA-DATA-1).
      const collections = sessionReadable(await readScope(), all);
      const hidden = all.length - collections.length;
      if (collections.length === 0 && !hidden) {
        return { content: [{ type: 'text' as const, text: 'No collections found.' }] };
      }
      const lines = collections.map(c => `- **${c.name}**: ${c.documentCount} documents`);
      if (hidden) lines.push(`- _${hidden} personal or local-only collection(s), not listed in this shared scope_`);
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  server.tool(
    'scope',
    'This machine\'s folder rules, kept in one file in YAPA\'s state folder: project roots (folders whose subfolders are projects, with project-/customer- collections, and the only folders a session may create a NEW shared collection from), customer folder names, folder → collection mappings (checked first; how a folder gets a private-* collection), and collections that keep their records elsewhere (the project\'s own files hold its findings, decisions and questions: there only what it publishes with an external ref is typed, and the rest is stored as notes). `show` lists them and what they mean for this session\'s folder. Change them ONLY when the user explicitly asks (for example "allow ~/work to hold shared projects"); never to get past a refused write. Changes apply right away.',
    {
      action: z.enum(['show', 'add_root', 'remove_root', 'add_customer', 'remove_customer', 'map', 'unmap', 'add_records_elsewhere', 'remove_records_elsewhere', 'assign_remote', 'unassign_remote']),
      dir: z.string().optional().describe('Folder for add_root/remove_root/map/unmap (absolute, ~, or relative to this session\'s folder)'),
      name: z.string().optional().describe('Customer folder name for add_customer/remove_customer'),
      collection: z.string().optional().describe('Collection for map, add_records_elsewhere, remove_records_elsewhere, assign_remote and unassign_remote'),
      remote: z.string().optional().describe('Remote name for assign_remote: the shared collection then syncs only to that remote'),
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
      + 'scope `local` (default) removes it from THIS machine only: a shared collection stays on the remote database for teammates (your unpushed documents are pushed first) and this machine stops following it; `sync subscribe` brings it back. '
      + 'scope `everyone` also deletes your documents in it from the remote database and every teammate\'s machine: use it only when the user explicitly asks to remove it for the team, with `confirm` set to the exact name. '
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
    'Deleted documents. `list`: copies kept here after their owner deleted them on the remote database (hidden, never pushed, removed after the retention period), and your own deleted documents on the remote database (restorable within its retention). '
      + '`restore` (ids): bring your own deleted documents back on the remote database; every machine, teammates\' included, gets them on its next pull. '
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
          if (t.remoteUnavailable) lines.push(`Your deleted documents on the remote database: unknown (${t.remoteUnavailable}).`);
          else {
            lines.push(t.remote.length ? `**Your deleted documents on the remote database** (${t.remote.length}, restorable):` : 'You have no deleted documents on the remote database.');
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
            by('restored').length ? `Restored on the remote database: ${by('restored').join(', ')} (back here and on teammates' machines with the next pull).` : '',
            by('not_found').length ? `Not found among your deleted documents (past retention, or not yours): ${by('not_found').join(', ')}.` : '',
            by('id_taken').length ? `Not restored, the id is in use again: ${by('id_taken').join(', ')}.` : '',
          ].filter(Boolean);
          await syncCycle().catch(() => undefined);
          return text(parts.join('\n'));
        }
        const r = await purgeDocuments(ids, { force });
        // Purge on the remote database now rather than at the next timed sync.
        if (r.queued.length) await syncCycle().catch(() => undefined);
        const waiting = r.queued.length ? await stillQueuedForPurge(r.queued) : [];
        const sent = r.queued.filter(x => !waiting.includes(x));
        const parts = [
          sent.length ? `Purged here and on the remote database: ${sent.join(', ')}. Teammates' copies are dropped on their next pull, and these ids can't be written again.` : '',
          waiting.length ? `Purged here; the remote database couldn't purge yet: ${waiting.join(', ')}. It stays queued and is retried on every sync.` : '',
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
    'Team sync control (a direct PostgreSQL database). Actions: `status` (health, last sync, pending), `now` (run a push+pull cycle immediately), `collections` (list remote collections with subscription status), `subscribe` / `unsubscribe` (manage pull subscriptions; pass `collections`; unsubscribe keeps local data).',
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
      const remoteLines = remoteStatusLines(getConfig());
      const unassigned = await unassignedLine(getConfig()).catch(() => undefined);
      if (unassigned) remoteLines.push(unassigned);
      // Several remotes: the process has no backend of its own; a cycle runs each remote's.
      if (!backend && getConfig().SYNC_ROUTED && action === 'now') {
        const stats = await syncCycle().catch(() => null);
        return text(stats ? `Sync cycle completed on every remote. ${formatSyncStats(stats)}` : `Sync did not run.\n${remoteLines.join('\n')}`);
      }
      if (!backend) return text(remoteLines.length ? remoteLines.join('\n') : 'Remote sync is enabled but has no target. Set the `sync_database_url` option (YAPA_SYNC_DATABASE_URL).');
      const remoteCollections = () => backend.collections();

      switch (action) {
        case 'status': {
          const lines = [`Sync: **enabled** (interval: ${SYNC_INTERVAL_MS / 1000}s)`, ...remoteLines];
          try {
            lines.push(...await backend.describe());
          } catch (e) {
            lines.push(`Connection: error - ${e}`);
          }
          lines.push(`Identity: user \`${getConfig().USERNAME}\`, device \`${getDeviceId()}\``);
          if (!process.env.YAPA_USERNAME) lines.push(`Warning: username defaults to the OS login; set the \`username\` option to a name unique on your team (task ids and ownership use it)`);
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
      delete_collections: z.boolean().optional().describe('Also delete all YAPA collections? Default: false (preserve data)'),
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
          `${step++}. Delete all YAPA collections from the local store:`,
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
          'Note: YAPA collections (memories and tasks) have been preserved. To also delete them, run `uninstall` again with `delete_collections: true`.',
        );
      }

      return {
        content: [{ type: 'text' as const, text: steps.join('\n') }],
      };
    },
  );

  recordImpact({ kind: 'tools.available', tools: [...new Set(toolNames)].sort(), source: 'mcp' });
}
