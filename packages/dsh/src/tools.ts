/**
 * YAPA tool registrations for the DeepSeek Harness.
 *
 * Same tool logic as the MCP server, reshaped to the harness contract:
 * canonical structured values (validated against `output.schema`) with a pure
 * `render()` projection that preserves the MCP server's model-facing markdown,
 * plus GUI presentation hints (`presentCall`).
 *
 * @module yapa/tools
 */
import { fenceTool, readScope } from './tool-fence.js';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { detectCollection, ensureSessionScope } from './scope.js';
import { sessionParent } from './parent-scope.js';
import { withSyncOnWrite } from './sync-on-write.js';
import { liveWorkspaceGrants } from './workspace-access-gate.js';
import { runTaskIntegration } from '@yapa/core';
import {
  addDependency,
  attachImplementationChild,
  applyCompaction,
  collectionSize,
  completeTask,
  createNewCollection,
  createTaskWithMetadata,
  findDuplicateTask,
  findOpenTaskCandidates,
  deleteTask,
  forgetMemory,
  getStore,
  getSpecRevalidation,
  ensureProjectSpec,
  formatTaskDate,
  type RecurrencePattern,
  isRecurring,
  RECURRENCE_PATTERNS,
  recurrenceLine,
  recurrenceNote,
  seriesChanged,
  seriesInfo,
  metadataList,
  upcomingInfo,
  closeText,
  closedTaskText,
  completedText,
  closeTask,
  taskStatusLabel,
  taskStageOf,
  taskStageFromInput,
  storedStatusForStage,
  isTaskPaused,
  hiddenUpcomingLine,
  listTasksCounted,
  type CompleteResult,
  getTask,
  getActiveProjectSpec,
  readProjectSpecForDisplay,
  projectSpecReadView,
  describeProjectRule,
  recordedSpecChangeTarget,
  specChangeTargetPlainText,
  specRevalidationHoldMessage,
  SpecRevalidationHoldError,
  taskSpecSurfaceView,
  taskSpecOutcomeLabel,
  taskSpecClausesText,
  type TaskSpecSurfaceView,
  type ProjectSpecDisplayRead,
  journalAppend,
  journalConsolidate,
  listCollections,
  listCollectionsWithCounts,
  listSpecRevalidations,
  listMemories,
  mergeCollections,
  mergeReportLines,
  resolveWriteCollection,
  assertMayCreateCollection,
  sessionFolder,
  runScopeAction,
  KEPT_AS_NOTE_REASON,
  redirectNote,
  parseRelativeDate,
  recallMemory,
  removeCollection,
  removeReport,
  keepDeletedUpstream,
  listTrash,
  purgeDocuments,
  restoreDeleted,
  removeDependency,
  runDecaySweep,
  searchTasks,
  storeMemory,
  suggestCompaction,
  updateTask,
  auditTaskBacklog,
  formatTaskAudit,
  isProgramTask,
  isWorkstreamFlowParent,
  describeChildClosure,
  outdatedLabelFor,
  describeClaim,
  getConfig,
  DISPOSITIONS,
  MEMORY_KINDS,
  KIND_STATUSES,
  typedLabel,
  updateMemory,
  waitingOn,
  waitingCount,
  formatWaiting,
  nextTasks,
  listTaskActions,
  runTaskAction,
  recordForTask,
  requestDecision,
  validateLearned,
  type MergeResult,
  type TaskResolution,
  assertSessionMayRead,
  sessionReadable,
  sessionMayAccessTaskWorkspace,
  routeTaskWorkspace,
  TaskWorkspaceRoutingError,
} from '@yapa/core';

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

/** Typed-memory parameters (core memory/kinds.ts), shared by store and update. */
const typedParams = {
  kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'finding (a result, root cause, retraction or trap), decision (a choice made, or one a person must make), limitation, question (for a person or another team), idea. Omit for an ordinary note.' },
  status: { type: 'string', description: `Where it stands. ${Object.entries(KIND_STATUSES).map(([k, v]) => `${k}: ${v.join('|')}`).join('; ')}. Use decision "needed" for a choice only a person can make: never leave it only in chat.` },
  owner: { type: 'string', description: 'Who decides (decision) or is asked (question). Omit for anyone.' },
  task_ids: { type: 'array', items: { type: 'string' }, description: 'Tasks this came from; each lists it back' },
  options: { type: 'array', items: { type: 'string' }, description: 'decision: the options (at least two when needed)' },
  recommendation: { type: 'string', description: 'decision: what you recommend' },
  disposition: { type: 'string', enum: [...DISPOSITIONS], description: 'finding: what became of it' },
  disposition_ids: { type: 'array', items: { type: 'string' }, description: 'finding: what it led to' },
  disposition_reason: { type: 'string', description: 'finding: why no action' },
  exit_criteria: { type: 'string', description: 'limitation: what would close it' },
} as const;

const TYPED_KEYS = Object.keys(typedParams);

/** Capture-at-close parameters (core tasks/close.ts). */
const closeParams = {
  evidence: {
    type: 'string',
    description: 'Definition of done: the acceptance evidence (commit/PR, test output, review note). Required for strict completion; in warn mode missing it warns.',
  },
  outcome: {
    type: 'string',
    enum: ['adopt', 'reject', 'learned'],
    description: 'Experiment/spike outcome; required when completing an experiment task.',
  },
  learned: {
    type: 'array',
    description:
      'What this task produced, stored as typed memories linked to it (findings, decisions made, limitations, questions, ideas). '
      + 'A finding with status "resolved" must also set disposition (and disposition_ids or disposition_reason); '
      + 'never set disposition on a decision — answer a decision with status.',
    items: { type: 'object', additionalProperties: true, properties: { content: { type: 'string', required: true }, ...typedParams } },
  },
  follow_ups: {
    type: 'array',
    description: 'Follow-up work, created as new tasks that say where they came from',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        title: { type: 'string', required: true },
        priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
        tags: { type: 'array', items: { type: 'string' } },
        notes: { type: 'string' },
      },
    },
  },
} as const;

type ExecLike = { agent?: { id?: string; session: { header: { cwd?: string } } } } | undefined;
/** The session's folder, for the new-shared-collection rule. */
const folderOf = (exec: ExecLike) => exec?.agent?.session.header.cwd || sessionFolder();
const writeTarget = (name: string, exec: ExecLike) => resolveWriteCollection(name, { folder: folderOf(exec) });
/** The collection this session works in, for a write that names none. */
const sessionCollection = async (exec: ExecLike): Promise<string> => {
  const folder = exec?.agent?.session.header.cwd;
  if (folder) await ensureSessionScope(folder).catch(() => undefined);
  const detection = await detectCollection(folder);
  if (!detection.ambiguous?.length) await ensureProjectSpec(detection.collection);
  return detection.collection;
};


/** Compact spec facts for a task row in the ready queue/list output. */
function taskSpecBriefText(view: TaskSpecSurfaceView | undefined): string {
  if (!view) return '';
  if (view.unavailable) {
    const source = view.unavailable.source === 'spec-head' ? 'spec head' : 'active spec';
    const reason = view.unavailable.reason.length > 160 ? `${view.unavailable.reason.slice(0, 159)}…` : view.unavailable.reason;
    return ` [spec unavailable (${source}): ${reason}]`;
  }
  const parts: string[] = [];
  if (view.check) parts.push(`spec check ${taskSpecOutcomeLabel(view.check.outcome)} @ ${view.check.revision} (${taskSpecClausesText(view.check.clauses, view.overrides)})`);
  else if (view.applicable && !view.ready) parts.push('spec check missing');
  else if (view.applicable) parts.push('spec check none');
  if (view.gate) {
    const reason = view.gate.reason.length > 160 ? `${view.gate.reason.slice(0, 159)}…` : view.gate.reason;
    parts.push(`gate ${view.gate.kind}→${view.gate.next_actor}${view.gate.target ? ` ${view.gate.target}` : ''}: ${reason}`);
  }
  if (view.legacy) parts.push('legacy pre-spec task');
  return parts.length ? ` [${parts.join('; ')}]` : '';
}

/** Full spec facts for a single task detail. */
function taskSpecDetailTextLines(view: TaskSpecSurfaceView | undefined): string[] {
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

function taskSpecRequestTextLines(metadata: Record<string, any>, collection: string): string[] {
  const request = metadata.spec_change_request;
  if (!request || typeof request !== 'object' || Array.isArray(request)) return [];
  const clauses = Array.isArray(request.clauses) ? request.clauses.filter((id: unknown) => typeof id === 'string') : [];
  const target = specChangeTargetPlainText(collection, recordedSpecChangeTarget(request, collection));
  const lines = [`Spec change request — target: ${target}; clauses ${clauses.join(', ') || '(none)'} against revision ${typeof request.revisionId === 'string' ? request.revisionId : '(unknown)'}`];
  if (typeof request.publishedRevisionId === 'string') lines.push(`Published as revision: ${request.publishedRevisionId}`);
  return lines;
}

function projectSpecToolText(spec: ReturnType<typeof projectSpecReadView>): string {
  return [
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
  ].join('\n');
}

const pickTyped = (args: Record<string, any>) =>
  Object.fromEntries(TYPED_KEYS.filter(k => args[k] !== undefined).map(k => [k, args[k]]));

/** Loose object node for freeform metadata passthrough. */
const openObject = { type: 'object', additionalProperties: true } as const;

const memoryItem = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    content: { type: 'string', required: true },
    collection: { type: 'string' },
    distance: { type: 'number' },
    salience: { type: 'number' },
    label: { type: 'string' },
  },
} as const;

const specCheckSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    revision: { type: 'string' },
    outcome: { type: 'string' },
    clauses: { type: 'array', items: { type: 'string' } },
    revise: { type: 'array', items: { type: 'string' } },
    rationale: { type: 'string' },
    assessor: { type: 'string' },
    assessed_at: { type: 'number' },
  },
} as const;

const specGateSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string' },
    reason: { type: 'string' },
    next_actor: { type: 'string' },
    target: { type: 'string' },
  },
} as const;

const specAdmissionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    applicable: { type: 'boolean' },
    ready: { type: 'boolean' },
    legacy: { type: 'boolean' },
    revision: { type: 'string' },
    reason: { type: 'string' },
    overrides: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          clause: { type: 'string' },
          by: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

const specUnavailableSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    source: { type: 'string', enum: ['spec-head', 'active-spec'] },
    reason: { type: 'string' },
  },
} as const;

const specChangeRequestSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    revisionId: { type: 'string' },
    clauses: { type: 'array', items: { type: 'string' } },
    proposedChange: { type: 'string' },
    target: { type: 'string' },
    publishedRevisionId: { type: 'string' },
    publishedAt: { type: 'number' },
    approvalInProgressAt: { type: 'number' },
    approvalOwner: { type: 'string' },
    approvalOwnerPid: { type: 'number' },
    approvalOwnerHost: { type: 'string' },
  },
} as const;

const taskItem = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    status: { type: 'string', required: true },
    paused: { type: 'boolean' },
    blocked_reason: { type: 'string' },
    blocked_next_actor: { type: 'string', enum: ['agent', 'human'] },
    priority: { type: 'string' },
    due_date: { type: 'number' },
    collection: { type: 'string', required: true },
    notes: { type: 'string' },
    value: { type: 'string' },
    acceptance: { type: 'string' },
    non_goals: { type: 'string' },
    size_hint: { type: 'string' },
    task_type: { type: 'string' },
    program: { type: 'boolean' },
    hypothesis: { type: 'string' },
    discard_criteria: { type: 'string' },
    outcome: { type: 'string' },
    evidence: { type: 'string' },
    verifying_at: { type: 'number' },
    verified_at: { type: 'number' },
    verified_by_actor: { type: 'string' },
    verified_by_session: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    depends_on: { type: 'array', items: { type: 'string' } },
    blocks: { type: 'array', items: { type: 'string' } },
    repeats: { type: 'string' },
    upcoming: { type: 'string' },
    opens_at: { type: 'number' },
    series: { type: 'string' },
    previous_occurrence: { type: 'string' },
    next_occurrence: { type: 'string' },
    series_notes: { type: 'string' },
    resolution: { type: 'string' },
    closed_at: { type: 'number' },
    closed_by_session: { type: 'string' },
    closed_by_actor: { type: 'string' },
    close_reason: { type: 'string' },
    duplicate_of: { type: 'string' },
    superseded_by: { type: 'string' },
    spec_check: specCheckSchema,
    spec_gate: specGateSchema,
    spec_admission: specAdmissionSchema,
    spec_unavailable: specUnavailableSchema,
    spec_change_request: specChangeRequestSchema,
    required_steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          label: { type: 'string', required: true },
          required: { type: 'boolean', required: true },
          status: { type: 'string', required: true },
          source: { type: 'string' },
          evidence: { type: 'string' },
          completed_at: { type: 'number' },
          completed_by: { type: 'string' },
        },
      },
    },
  },
} as const;


/** Full-detail projection (notes/dependencies) for single-task fetches. */
function toTaskDetail(t: { id: string; title: string; collection: string; metadata: Record<string, any> }, specView?: TaskSpecSurfaceView) {
  const series = seriesInfo(t.metadata, t.id);
  return {
    ...toTaskItem(t, specView),
    ...(t.metadata.notes !== undefined && { notes: t.metadata.notes }),
    ...(metadataList(t.metadata.tags).length && { tags: metadataList(t.metadata.tags) }),
    ...(metadataList(t.metadata.depends_on).length && { depends_on: metadataList(t.metadata.depends_on) }),
    ...(metadataList(t.metadata.blocks).length && { blocks: metadataList(t.metadata.blocks) }),
    ...(series && { series: series.series }),
    ...(series?.previous && { previous_occurrence: series.previous }),
    ...(series?.next && { next_occurrence: series.next }),
    ...(series && series.series_notes !== null && { series_notes: series.series_notes }),
  };
}

/** Project a core task record onto the canonical task item. */
function toTaskItem(t: { id: string; title: string; collection: string; metadata: Record<string, any> }, specView?: TaskSpecSurfaceView) {
  return {
    id: t.id,
    title: t.title,
    status: taskStageOf(t.metadata),
    ...(isTaskPaused(t.metadata) && { paused: true }),
    ...(typeof t.metadata.blockedReason === 'string' && t.metadata.blockedReason && { blocked_reason: t.metadata.blockedReason }),
    ...(typeof t.metadata.blockedNextActor === 'string' && { blocked_next_actor: t.metadata.blockedNextActor }),
    ...(t.metadata.priority !== undefined && { priority: t.metadata.priority }),
    ...(t.metadata.due_date !== undefined && { due_date: t.metadata.due_date }),
    collection: t.collection,
    ...(t.metadata.value !== undefined && { value: t.metadata.value }),
    ...(t.metadata.acceptance !== undefined && { acceptance: t.metadata.acceptance }),
    ...(t.metadata.non_goals !== undefined && { non_goals: t.metadata.non_goals }),
    ...(t.metadata.size_hint !== undefined && { size_hint: t.metadata.size_hint }),
    ...(t.metadata.task_type !== undefined && { task_type: t.metadata.task_type }),
    ...(isProgramTask(t.metadata) && { program: true }),
    ...(t.metadata.hypothesis !== undefined && { hypothesis: t.metadata.hypothesis }),
    ...(t.metadata.discard_criteria !== undefined && { discard_criteria: t.metadata.discard_criteria }),
    ...(t.metadata.outcome !== undefined && { outcome: t.metadata.outcome }),
    ...(t.metadata.evidence !== undefined && { evidence: t.metadata.evidence }),
    ...(typeof t.metadata.verifying_at === 'number' && t.metadata.verifying_at > 0 && { verifying_at: t.metadata.verifying_at }),
    ...(typeof t.metadata.verified_at === 'number' && t.metadata.verified_at > 0 && { verified_at: t.metadata.verified_at }),
    ...(t.metadata.verified_by_actor && { verified_by_actor: t.metadata.verified_by_actor }),
    ...(t.metadata.verified_by_session && { verified_by_session: t.metadata.verified_by_session }),
    ...(isRecurring(t.metadata) && { repeats: recurrenceNote(t.metadata) }),
    ...upcomingFields(t.metadata),
    ...(t.metadata.resolution !== undefined && { resolution: t.metadata.resolution }),
    ...(typeof t.metadata.closed_at === 'number' && { closed_at: t.metadata.closed_at }),
    ...(t.metadata.closed_by_session && { closed_by_session: t.metadata.closed_by_session }),
    ...(t.metadata.closed_by_actor && { closed_by_actor: t.metadata.closed_by_actor }),
    ...(t.metadata.close_reason && { close_reason: t.metadata.close_reason }),
    ...(t.metadata.duplicate_of && { duplicate_of: t.metadata.duplicate_of }),
    ...(t.metadata.superseded_by && { superseded_by: t.metadata.superseded_by }),
    ...(specView ? {
      ...(specView.unavailable ? { spec_unavailable: specView.unavailable } : {}),
      ...(specView.check ? { spec_check: specView.check } : {}),
      ...(specView.gate ? { spec_gate: specView.gate } : {}),
      spec_admission: {
        applicable: specView.applicable,
        ready: specView.ready,
        ...(specView.legacy ? { legacy: true } : {}),
        ...(specView.revision ? { revision: specView.revision } : {}),
        ...(specView.reason ? { reason: specView.reason } : {}),
        ...(specView.overrides ? { overrides: specView.overrides } : {}),
      },
    } : {}),
    ...(t.metadata.spec_change_request && typeof t.metadata.spec_change_request === 'object'
      ? { spec_change_request: t.metadata.spec_change_request }
      : {}),
    ...(Array.isArray(t.metadata.required_steps) && t.metadata.required_steps.length
      ? { required_steps: t.metadata.required_steps }
      : {}),
  };
}

function upcomingFields(m: Record<string, any>) {
  const up = upcomingInfo(m);
  return up ? { upcoming: up.note, opens_at: up.opens_at } : {};
}

/** Completion fields, shared by yapa_task_complete and yapa_task_update (status complete); `summary` is core's reply text. */
const completionProps = {
  regenerated_id: { type: 'string' },
  /** An open next occurrence that already existed (reopened and completed again). */
  existing_next: { type: 'string' },
  next_due: { type: 'number' },
  opens_at: { type: 'number' },
  summary: { type: 'string' },
} as const;

/** Append what a child's closure did to its parents, and this session's next step under them. */
async function withParentLines<T extends { summary: string }>(out: T, completions: CompleteResult['parentCompletions'], session?: string): Promise<T> {
  const lines = await describeChildClosure(completions, session).catch(() => [] as string[]);
  return lines.length ? { ...out, summary: `${out.summary}\n${lines.join('\n')}` } : out;
}

function completion(id: string, result: CompleteResult, seriesChanged = false) {
  return {
    ...(result.regeneratedId && { regenerated_id: result.regeneratedId }),
    ...(result.existingNext && { existing_next: result.existingNext }),
    ...(result.next && { next_due: result.next.due_date, opens_at: result.next.opens_at }),
    summary: completedText(id, result, { seriesChanged }),
  };
}

/** A memory's labels for recall and lists: its kind/status, and outdated with its reason and replacement. */
function memoryLabel(r: { metadata: Record<string, any>; content: string }): string {
  return [typedLabel(r.metadata), outdatedLabelFor(r.metadata, r.content)].filter(Boolean).join(' ');
}

export function registerTools(ctx: Context, tasksEnabled = true, onRegister?: (name: string) => void): void {
  const registerTool = (def: any) => {
    const toolName = String(def?.name ?? '');
    if (!tasksEnabled && (toolName.startsWith('yapa_task_') || toolName === 'yapa_project_spec' || toolName === 'yapa_act')) return;
    if (typeof def?.name === 'string') onRegister?.(def.name);
    ctx.tools.register(withSyncOnWrite(fenceTool(def)));
  };
  // --- Status -------------------------------------------------------------

  registerTool(defineTool({
    name: 'yapa_status',
    description:
      'Check YAPA health and configuration: embedded store path, username, sync state, and any spec-change batch currently revalidating with its progress. '
      + 'Use this first when any yapa_* tool fails with a storage error.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          healthy: { type: 'boolean', required: true },
          storePath: { type: 'string' },
          username: { type: 'string', required: true },
          syncEnabled: { type: 'boolean', required: true },
          revalidating: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                state: { type: 'string', required: true },
                collection: { type: 'string', required: true },
                batchId: { type: 'string', required: true },
                completed: { type: 'number', required: true },
                total: { type: 'number', required: true },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        const revalidating = Array.isArray(v.revalidating) ? v.revalidating : [];
        const progress = revalidating.length
          ? '\n' + revalidating.map((item: any) =>
            `Revalidating spec-change batch ${item.batchId} in ${item.collection}: ${item.completed}/${item.total} tasks revalidated.`).join('\n')
          : '';
        if (!v.healthy) {
          return text(
            `⚠ YAPA could not read the embedded local store at ${v.storePath} — check disk permissions, space, and the store files. `
            + `(user: ${v.username}, sync: ${v.syncEnabled ? 'enabled' : 'disabled'})${progress}`,
          );
        }
        return text(
          `✅ YAPA using the embedded local store at ${v.storePath} `
          + `(embeddings: in-process MiniLM, user: ${v.username}, sync: ${v.syncEnabled ? 'enabled' : 'disabled'})${progress}`,
        );
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      const cfg = getConfig();
      let healthy = true;
      try {
        await getStore().listCollections();
      } catch {
        healthy = false;
      }
      return {
        healthy,
        storePath: cfg.LOCAL_STORE_PATH,
        username: cfg.USERNAME,
        syncEnabled: cfg.SYNC_ENABLED,
        revalidating: listSpecRevalidations(),
      };
    },
    presentCall: () => ({ card: 'generic', title: 'Check YAPA status', kind: 'other' }),
  }));

  // --- Memory -------------------------------------------------------------

  registerTool(defineTool({
    name: 'yapa_memory_store',
    description:
      'Store a durable memory with content, tags, salience, sector, and collection. Runs a '
      + 'contradiction check: near-duplicates already in the collection are returned as '
      + '`conflicts` — decide supersede or coexist (no action; the new memory is already '
      + 'stored). Prefer the `supersedes` param when this memory replaces an existing one: '
      + 'it archives the old memory (recoverable) instead of hard-deleting it.',
    parameters: {
      content: { type: 'string', required: true, description: 'The memory content to store' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Tags for categorization' },
      salience: { type: 'number', description: 'Importance score (0.0-5.0, default 1.0)' },
      pinned: { type: 'boolean', description: 'Pin it: it never decays, and compaction, the janitor and expiry leave it alone' },
      supersedes: { type: 'string', description: 'ID of an existing memory this one corrects/replaces — the old memory is archived (filtered from recall, recoverable), never hard-deleted' },
      sector: { type: 'string', enum: ['semantic', 'episodic'], description: 'Memory type (auto-detected if omitted)' },
      collection: { type: 'string', description: 'Collection name (default: this session\'s collection)' },
      ...typedParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ids: { type: 'array', required: true, items: { type: 'string' } },
          label: { type: 'string' },
          redirect: { type: 'string' },
          kept_as_note: { type: 'string' },
          conflicts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                distance: { type: 'number', required: true },
                salience: { type: 'number', required: true },
                content: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        const lines = [`Stored memory: ${v.ids.join(', ')}${v.label ? ` ${v.label}` : ''}`];
        if (v.redirect) lines.push(v.redirect);
        if (v.kept_as_note) lines.push(v.kept_as_note);
        if (v.conflicts?.length) {
          lines.push('', `⚠ Potential conflicts (${v.conflicts.length}):`);
          for (const c of v.conflicts) {
            lines.push(`- **${c.id}** (distance ${c.distance.toFixed(3)}, salience ${c.salience.toFixed(2)}): ${c.content}`);
          }
          lines.push('', 'Decide: supersede (re-store with `supersedes: "<old ID>"` — archives, recoverable), hard-delete (`yapa_memory_forget`), or coexist (do nothing — the new memory is already stored).');
        }
        return text(lines.join('\n'));
      },
    },
    async execute(args, exec) {
      const typed = pickTyped(args);
      const target = await writeTarget(args.collection ?? await sessionCollection(exec), exec);
      const result = await storeMemory(args.content, {
        tags: args.tags,
        salience: args.salience,
        pinned: args.pinned,
        sector: args.sector,
        collection: target.collection,
        supersedes: args.supersedes,
        ...(Object.keys(typed).length ? { typed } : {}),
      });
      return {
        ids: result.ids,
        ...(typed.kind && !result.kept_as_note ? { label: typedLabel({ status: undefined, ...typed }) } : {}),
        ...(target.redirectedFrom ? { redirect: redirectNote(target) } : {}),
        ...(result.kept_as_note ? { kept_as_note: `Kept as a note, without the kind ${typed.kind}: ${KEPT_AS_NOTE_REASON}. Record it in the project's own records if it matters there.` } : {}),
        conflicts: result.potential_conflicts.map(c => ({
          id: c.id, distance: c.distance, salience: c.salience, content: c.content,
        })),
      };
    },
    presentCall: args => ({
      card: 'generic',
      title: `Store memory${args.collection ? ` in ${args.collection}` : ''}`,
      kind: 'other',
      rawInput: args.content.length > 200 ? `${args.content.slice(0, 200)}…` : args.content,
    }),
  }));

  registerTool(defineTool({
    name: 'yapa_memory_update',
    description:
      'Change a memory in place: status, owner, links or other typed fields, and optionally a dated note '
      + 'appended to its text. Record a needed decision with status "accepted" (or "rejected") and the choice '
      + 'as the note; tasks waiting on it become ready again. Answer a question with status "answered". '
      + 'Change its importance with salience, pin it so it never fades or gets curated away, or restore an archived one.',
    parameters: {
      id: { type: 'string', required: true, description: 'Memory ID' },
      collection: { type: 'string', description: 'Collection (default: searched)' },
      note: { type: 'string', description: 'Appended as "<date> <user>: <note>"' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Replace the tags' },
      salience: { type: 'number', description: 'New importance (0.05-5); decay counts from now' },
      pinned: { type: 'boolean', description: 'true pins it (never decays; compaction, the janitor and expiry skip it), false unpins' },
      restore: { type: 'boolean', description: 'true un-archives it and clears the outdated state, so recall and lists show it as current again' },
      outdated: { type: 'string', description: 'Mark it outdated (wrong or no longer true) with this reason: salience drops to the floor, recall stops boosting it and labels it; reversible with restore. Prefer this to deleting or rewriting it.' },
      replaced_by: { type: 'string', description: 'With outdated: the memory that replaces it' },
      ...typedParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          collection: { type: 'string', required: true },
          label: { type: 'string' },
        },
      },
      render: (_args, v) => text(`Updated ${v.id} in ${v.collection}${v.label ? ` ${v.label}` : ''}`),
    },
    async execute(args, exec) {
      if (args.replaced_by && !args.outdated) throw new Error('replaced_by goes with outdated: give the reason the memory is outdated');
      const session = exec.agent?.id;
      const r = await updateMemory(args.id, {
        ...pickTyped(args),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.tags ? { tags: args.tags } : {}),
        salience: args.salience,
        pinned: args.pinned,
        restore: args.restore,
        ...(args.outdated ? { outdated: { reason: args.outdated, ...(args.replaced_by ? { replaced_by: args.replaced_by } : {}), ...(session ? { by: `agent:${session}` } : {}) } } : {}),
      }, args.collection ? (await writeTarget(args.collection, exec)).collection : undefined);
      const label = [typedLabel(r.metadata), r.metadata.outdated === true ? '[outdated]' : ''].filter(Boolean).join(' ');
      return { id: r.id, collection: r.collection, ...(label ? { label } : {}) };
    },
    presentCall: args => ({ card: 'generic', title: `Update memory ${args.id}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_waiting',
    description: tasksEnabled
      ? 'Everything waiting on a person: decisions to make, questions to answer, task steps only a person '
        + 'can take (tags needs-human, needs:<user>), and paused/blocked tasks. Defaults to what waits on you (or anyone).'
      : 'Everything waiting on a person: decisions to make and questions to answer. Defaults to what waits on you (or anyone).',
    parameters: {
      collection: { type: 'string', description: 'One collection (default: all)' },
      user: { type: 'string', description: 'Whose items (default: you); "*" for everyone' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'number', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      const who = args.user === '*' ? undefined : args.user ?? getConfig().USERNAME;
      const w = await waitingOn({ collection: args.collection, user: who, includeTasks: tasksEnabled, within: await readScope(exec) });
      return { count: waitingCount(w), summary: formatWaiting(w, { collection: !args.collection }) };
    },
    presentCall: () => ({ card: 'generic', title: 'Waiting on people', kind: 'read' }),
  }));

  registerTool(defineTool({
    name: 'yapa_memory_recall',
    description:
      'Semantic search over durable memories with optional collection/tag filters, ranked by '
      + 'vector distance and salience. NOTE: the '
      + 'current prompt already ran an automatic recall (see injected YAPA context) — call this '
      + 'only for a different or more specific query.',
    parameters: {
      query: { type: 'string', required: true, description: 'Semantic search query' },
      collection: { type: 'string', description: 'Limit search to this collection' },
      n_results: { type: 'number', description: 'Max results (default 5)' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'Only typed memories of this kind' },
      status: { type: 'string', description: 'Only typed memories with this status' },
      include_sessions: { type: 'boolean', description: 'Include compaction summaries of past sessions (default false)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: { type: 'array', required: true, items: memoryItem },
        },
      },
      render: (_args, v) => {
        if (v.results.length === 0) return text('No memories found.');
        return text(v.results.map(r =>
          `**${r.id}**${r.label ? ` ${r.label}` : ''} (${r.collection ?? 'unknown'}, salience: ${r.salience?.toFixed(2) ?? '?'}, distance: ${r.distance?.toFixed(3) ?? '?'})\n${r.content}`,
        ).join('\n\n---\n\n'));
      },
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const results = await recallMemory(args.query, {
        collection: args.collection,
        within: await readScope(exec),
        nResults: args.n_results,
        tags: args.tags,
        kind: args.kind,
        status: args.status,
        include_sessions: args.include_sessions,
      });
      return {
        results: results.map(r => ({
          id: r.id,
          content: r.content,
          ...(r.collection !== undefined && { collection: r.collection }),
          distance: r.distance,
          ...(typeof r.metadata.salience === 'number' && { salience: r.metadata.salience }),
          ...(memoryLabel(r) && { label: memoryLabel(r) }),
        })),
      };
    },
    presentCall: args => ({ card: 'generic', title: `Recall: ${args.query}`, kind: 'search' }),
  }));

  registerTool(defineTool({
    name: 'yapa_memory_forget',
    description: 'Delete a memory by ID (searches across all collections). One of yours in a shared collection is deleted for teammates too, restorable (`yapa_trash` restore) for the retention period; to remove a leaked secret for good, use `yapa_trash` purge.',
    parameters: {
      id: { type: 'string', required: true, description: 'Memory document ID to delete' },
      force: { type: 'boolean', description: 'Also delete a session summary not yet harvested (its facts are lost)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          collection: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(`Deleted ${v.id} from collection "${v.collection}"`),
    },
    async execute(args) {
      const collection = await forgetMemory(args.id, { force: args.force === true });
      return { id: args.id, collection };
    },
    presentCall: args => ({ card: 'generic', title: `Forget memory ${args.id}`, kind: 'delete' }),
  }));

  registerTool(defineTool({
    name: 'yapa_trash',
    description: 'Deleted documents. list: copies kept here after their owner deleted them on the remote database, and your own deleted documents there (restorable). '
      + 'restore (ids): bring your own back on the remote database. keep (id, collection): keep a copy someone else deleted as your own. '
      + 'purge (ids): remove documents of yours for good (only for mistakes such as a leaked secret; teammates drop their copies, the ids can never be written again). Confirm with the user before purging.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'restore', 'keep', 'purge'] },
      collection: { type: 'string', description: 'list: only this collection; keep: the copy\'s collection' },
      ids: { type: 'array', items: { type: 'string' }, description: 'restore / purge: document ids' },
      id: { type: 'string', description: 'keep: the copy to keep' },
      force: { type: 'boolean', description: 'purge: also a session summary not yet harvested' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { report: { type: 'string', required: true } } },
      render: (_args, v) => text(v.report),
    },
    async execute(args) {
      const action = String(args.action);
      if (action === 'list') {
        const t = await listTrash(args.collection);
        const lines = [`Deleted by their owners, kept here: ${t.upstream.filter(c => !c.by_you).length}`];
        for (const c of t.upstream.slice(0, 50)) lines.push(`- ${c.id} [${c.collection}] deleted by ${c.by_you ? 'you on another machine' : c.deleted_by}: ${c.content.slice(0, 100).replace(/\s+/g, ' ')}`);
        lines.push(t.remoteUnavailable ? `Your deleted documents on the remote database: unknown (${t.remoteUnavailable})` : `Your deleted documents on the remote database: ${t.remote.length}`);
        for (const d of t.remote.slice(0, 50)) lines.push(`- ${d.id} [${d.collection}]: ${d.content.slice(0, 100).replace(/\s+/g, ' ')}`);
        return { report: lines.join('\n') };
      }
      if (action === 'keep') {
        if (!args.id || !args.collection) return { report: 'keep needs id and collection' };
        const r = await keepDeletedUpstream(args.id, args.collection);
        return { report: `Kept ${args.id} as your ${r.type} ${r.id} in ${args.collection}.` };
      }
      const ids: string[] = Array.isArray(args.ids) ? args.ids.map(String) : [];
      if (!ids.length) return { report: `${action} needs ids` };
      if (action === 'restore') {
        const results = await restoreDeleted(ids);
        return { report: results.map(r => `${r.id}: ${r.status}`).join('\n') };
      }
      const r = await purgeDocuments(ids, { force: args.force === true });
      return { report: [`queued for purge on the next sync (retried until the remote database purges them): ${r.queued.join(', ') || 'none'}`, `removed (local only): ${r.local.join(', ') || 'none'}`, `not yours: ${r.refused.map(x => x.id).join(', ') || 'none'}`, ...(r.unharvested.length ? [`not purged, session summaries not harvested yet (pass force): ${r.unharvested.map(x => x.id).join(', ')}`] : [])].join('\n') };
    },
    presentCall: args => ({ card: 'generic', title: `Trash ${args.action}${args.ids ? ` ${args.ids.join(', ')}` : ''}`, kind: args.action === 'purge' ? 'delete' : 'read' }),
  }));

  registerTool(defineTool({
    name: 'yapa_memory_list',
    description:
      'List memories with optional metadata filters (collection, tags, sector).',
    parameters: {
      collection: { type: 'string', description: 'Filter by collection' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
      sector: { type: 'string', enum: ['semantic', 'episodic'], description: 'Filter by sector' },
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'Only typed memories of this kind' },
      status: { type: 'string', description: 'Only typed memories with this status' },
      owner: { type: 'string', description: 'Only typed memories for this owner' },
      limit: { type: 'number', description: 'Max results (default 50)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: { type: 'array', required: true, items: memoryItem },
        },
      },
      render: (_args, v) => {
        if (v.results.length === 0) return text('No memories found.');
        return text(v.results.map(r =>
          `- **${r.id}**${r.label ? ` ${r.label}` : ''} [${r.collection}] (salience: ${r.salience?.toFixed(2) ?? '?'}): `
          + `${r.content.slice(0, 100)}${r.content.length > 100 ? '...' : ''}`,
        ).join('\n'));
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const results = await listMemories({
        collection: args.collection,
        within: await readScope(exec),
        tags: args.tags,
        sector: args.sector,
        kind: args.kind,
        status: args.status,
        owner: args.owner,
        limit: args.limit,
      });
      return {
        results: results.map(r => ({
          id: r.id,
          content: r.content,
          ...(r.collection !== undefined && { collection: r.collection }),
          ...(typeof r.metadata.salience === 'number' && { salience: r.metadata.salience }),
          ...(memoryLabel(r) && { label: memoryLabel(r) }),
        })),
      };
    },
    presentCall: args => ({
      card: 'generic',
      title: `List memories${args.collection ? ` in ${args.collection}` : ''}`,
      kind: 'search',
    }),
  }));

  // --- Memory compaction (long-term store — NOT context-window compaction) --

  registerTool(defineTool({
    name: 'yapa_compaction_suggest',
    description:
      'Suggest groups of similar non-archived MEMORIES that could be consolidated into rolling '
      + 'summaries (long-term store maintenance, unrelated to context-window compaction). For '
      + 'each group of ≥3 similar memories, write a one-paragraph rolling summary and submit it '
      + 'via yapa_compaction_apply.',
    parameters: {
      collection: { type: 'string', required: true, description: 'Collection to scan' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          collection: { type: 'string', required: true },
          groups: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seed_id: { type: 'string', required: true },
                member_ids: { type: 'array', required: true, items: { type: 'string' } },
                shared_tags: { type: 'array', required: true, items: { type: 'string' } },
                seed_content: { type: 'string', required: true },
                similar_content: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        if (v.groups.length === 0) return text(`No compaction candidates in "${v.collection}".`);
        const lines: string[] = [`Found ${v.groups.length} group(s) in "${v.collection}":`];
        v.groups.forEach((g, i) => {
          lines.push('', `## Group ${i + 1} — seed ${g.seed_id}`);
          lines.push(`Members (${g.member_ids.length}): ${g.member_ids.join(', ')}`);
          if (g.shared_tags.length) lines.push(`Shared tags: ${g.shared_tags.join(', ')}`);
          lines.push('Contents:');
          lines.push(`- ${g.seed_content.slice(0, 240)}${g.seed_content.length > 240 ? '…' : ''}`);
          for (const c of g.similar_content) lines.push(`- ${c.slice(0, 240)}${c.length > 240 ? '…' : ''}`);
        });
        lines.push('', 'For each group, draft a rolling summary, then call `yapa_compaction_apply` with the member_ids and your summary.');
        return text(lines.join('\n'));
      },
    },
    async execute(args) {
      const groups = await suggestCompaction(args.collection);
      return { collection: args.collection, groups };
    },
    presentCall: args => ({ card: 'generic', title: `Suggest memory compaction in ${args.collection}`, kind: 'search' }),
  }));

  registerTool(defineTool({
    name: 'yapa_compaction_apply',
    description:
      'Apply a memory compaction: writes the rolling summary as a new memory at salience 2.0 '
      + '(tagged `compacted`), then archives each member with `compacted_into` pointing at the '
      + 'summary. Archived memories are filtered from recall/list by default.',
    parameters: {
      collection: { type: 'string', required: true },
      member_ids: { type: 'array', required: true, items: { type: 'string' }, description: 'Memory IDs to archive under the summary' },
      summary: { type: 'string', required: true, description: 'Rolling summary consolidating the members' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Extra tags for the summary' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary_id: { type: 'string', required: true },
          archived: { type: 'integer', required: true },
          requested: { type: 'integer', required: true },
        },
      },
      render: (_args, v) => text(`Compaction applied. Summary: ${v.summary_id}. Archived: ${v.archived}/${v.requested}.`),
    },
    async execute(args, exec) {
      const result = await applyCompaction({
        collection: (await writeTarget(args.collection, exec)).collection,
        member_ids: args.member_ids,
        summary: args.summary,
        tags: args.tags,
      });
      return { summary_id: result.summary_id, archived: result.archived_ids.length, requested: args.member_ids.length };
    },
    presentCall: args => ({ card: 'generic', title: `Compact ${args.member_ids.length} memories in ${args.collection}`, kind: 'other' }),
  }));

  // --- Journal --------------------------------------------------------------

  registerTool(defineTool({
    name: 'yapa_journal_append',
    description:
      'Append a one-line draft entry to the current session\'s journal. Call when a meaningful '
      + 'step completes (decision made, finding confirmed, task closed). Drafts consolidate into '
      + 'a single journal memory when the session ends.',
    parameters: {
      entry: { type: 'string', required: true, description: 'One-line summary of what just happened' },
      collection: { type: 'string', description: 'Collection to scope the draft to (default: this session\'s collection)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', required: true }, redirect: { type: 'string' } },
      },
      render: (_args, v) => text(`Journal draft saved: ${v.id}${v.redirect ? `\n${v.redirect}` : ''}`),
    },
    async execute(args, exec) {
      const target = await writeTarget(args.collection ?? await sessionCollection(exec), exec);
      const id = await journalAppend(args.entry, target.collection, exec.agent?.id);
      return { id, ...(target.redirectedFrom ? { redirect: redirectNote(target) } : {}) };
    },
    presentCall: () => ({ card: 'generic', title: 'Append journal entry', kind: 'other' }),
  }));

  registerTool(defineTool({
    name: 'yapa_journal_consolidate',
    description:
      'Consolidate the current session\'s journal drafts into a single memory tagged `journal` '
      + '(salience 1.5), deleting the drafts. The DSH plugin also runs this automatically when '
      + 'the session ends.',
    parameters: {
      collection: { type: 'string', description: 'Collection the drafts live in (default: this session\'s collection)' },
      summary: { type: 'string', description: 'Optional final summary (default: concatenated drafts)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          consolidated: { type: 'boolean', required: true },
          memory_id: { type: 'string' },
          draft_count: { type: 'integer', required: true },
        },
      },
      render: (_args, v) => v.consolidated
        ? text(`Journal consolidated. Memory: ${v.memory_id}. Merged ${v.draft_count} draft(s).`)
        : text('No journal drafts found for this session — nothing to consolidate.'),
    },
    async execute(args, exec) {
      const target = await writeTarget(args.collection ?? await sessionCollection(exec), exec);
      const result = await journalConsolidate({
        collection: target.collection,
        summary: args.summary,
        sessionId: exec.agent?.id,
      });
      if (!result) return { consolidated: false, draft_count: 0 };
      return { consolidated: true, memory_id: result.memory_id, draft_count: result.draft_count };
    },
    presentCall: () => ({ card: 'generic', title: 'Consolidate session journal', kind: 'other' }),
  }));


  // --- Tasks (durable, cross-session — see the boundary rules in the rules
  //     section: todo_write is session-scoped, goals drive continuation,
  //     schedule wakes; yapa tasks persist and sync) -------------------------

  registerTool(defineTool({
    name: 'yapa_project_spec',
    description: 'Read the active project spec revision for a collection: revision identity and provenance, every clause with authority and body, the parsed yapa-rules (or a rules error), and the full content. This is the spec task admission is checked against. Read-only.',
    parameters: {
      collection: { type: 'string', description: 'Collection whose active spec to read (default: this session\'s collection)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          collection: { type: 'string' },
          spec: openObject,
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      const collection = args.collection ?? await sessionCollection(exec);
      const active = await getActiveProjectSpec(collection);
      if (!active) {
        return {
          summary: `No project spec is installed for ${collection}; task spec admission is inactive until one is provisioned.`,
          collection,
        };
      }
      const spec = projectSpecReadView(collection, active);
      return {
        summary: projectSpecToolText(spec),
        collection,
        spec: spec as unknown as Record<string, any>,
      };
    },
    presentCall: args => ({ card: 'generic', title: 'Read active project spec', kind: 'read' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_create',
    description:
      'Create a DURABLE task with title, priority, due date, tags, and collection. Survives '
      + 'sessions and syncs across machines — use for commitments that outlive this '
      + 'conversation (vs. todo_write, which is this session\'s ephemeral checklist). '
      + 'New tasks start in intake with suggested value, acceptance and size_hint filled when omitted; review them in the task card and accept the task before working it. '
      + 'Write notes so someone picking it up later understands why it exists and what done looks like. '
      + 'If an open task already covers the same work (normalized title or very close wording), returns that task with created: false '
      + 'instead of making a duplicate; pass allow_duplicate for genuinely separate work. '
      + 'When a reworded title may match existing open work, returns candidates with created: false and creates nothing; '
      + 'reuse one of those tasks or pass allow_duplicate only if this is genuinely separate work. '
      + 'Without an explicit collection, the target workspace is routed from the title/notes and referenced projects or repos, '
      + 'project names, task/memory references and project docs/spec paths — not the session folder; the chosen workspace is shown in the result, '
      + 'and an ambiguous or unknown-owner request asks the user which workspace to use. Cross-workspace creation is allowed; '
      + 'if the target workspace is not readable from this session and allow_duplicate is set, any surfaced likely overlap is recorded in the notes.',
    parameters: {
      title: { type: 'string', required: true, description: 'Task title' },
      status: { type: 'string', description: 'Lifecycle stage: intake (default) is awaiting acceptance; ready requires value, acceptance and size_hint. Legacy proposed/pending are accepted.' },
      priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'], description: 'Priority (default: medium)' },
      due: { type: 'string', description: 'Due date: "today", "tomorrow", "next Monday", "in 3 days", "May 27"' },
      tags: { type: 'array', items: { type: 'string' } },
      notes: { type: 'string', description: 'Why the task matters, the context that prompted it, and what done looks like. Do not merely restate the title.' },
      value: { type: 'string', description: 'Definition of ready: the problem or why this is worth doing' },
      acceptance: { type: 'string', description: 'Definition of ready: the check that proves the work is done' },
      non_goals: { type: 'string', description: 'Definition of ready: explicit exclusions; recommended, especially when refusing scope' },
      size_hint: { type: 'string', description: 'Definition of ready: a size hint, e.g. "<= 1 day"; split work that is larger' },
      task_type: { type: 'string', enum: ['task', 'experiment'], description: 'Ordinary delivery work (default) or a timeboxed experiment/spike; experiments need hypothesis and discard_criteria and record an outcome' },
      program: { type: 'boolean', description: 'Mark this as a program/flow parent tracker (not work; never offered by task_next). Flow tools create these automatically.' },
      hypothesis: { type: 'string', description: 'Experiment: what the spike tests' },
      discard_criteria: { type: 'string', description: 'Experiment: when to stop or reject it' },
      customer: { type: 'string' },
      project: { type: 'string' },
      collection: { type: 'string', description: 'Collection (default: this session\'s collection)' },
      is_recurring: { type: 'boolean', description: 'Whether the task recurs (implied by recurrence_pattern)' },
      recurrence_pattern: { type: 'string', enum: RECURRENCE_PATTERNS, description: 'Repeat on this period: completing an occurrence creates the next one in its calendar slot. Due defaults to today' },
      recurrence_interval: { type: 'integer', description: 'Every N periods (at least 1), e.g. 2 with weekly for every two weeks (default 1)' },
      lead_days: { type: 'integer', description: 'Days (0 or more) before its due day an occurrence opens; until then task lists hide it (default: daily 0, weekly 2, monthly 7, quarterly 14, yearly 30)' },
      allow_duplicate: { type: 'boolean', description: 'Create a separate task even when an open task looks like the same work (the default returns that task instead of creating a near-copy)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          status: { type: 'string' },
          due_date: { type: 'number' },
          recurrence: { type: 'string' },
          redirect: { type: 'string' },
          created: { type: 'boolean' },
          workspace: { type: 'string' },
          workspace_routed: { type: 'boolean' },
          workspace_unreadable: { type: 'boolean' },
          overlap_note: { type: 'string' },
          existing: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              title: { type: 'string', required: true },
              match: { type: 'string', required: true },
            },
          },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                distance: { type: 'number' },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        const workspace = v.workspace ? ` in workspace ${v.workspace}${v.workspace_routed ? ' (routed from the request)' : ''}` : '';
        const unreadable = v.workspace_unreadable
          ? ` Tasks in ${v.workspace} are not readable from this session (cross-workspace reads/claims stay permission-limited). If you cannot read that task and the requirement must not be lost, call yapa_task_create again with allow_duplicate: true to file a new task there noting the likely overlap.`
          : '';
        if (v.created === false && v.existing) {
          return text(`Task ${v.existing.id} already exists: "${v.existing.title}" (${v.existing.match} match)${workspace}. Use it instead of creating a duplicate; pass allow_duplicate: true only if this is genuinely separate work.${unreadable}`);
        }
        if (v.created === false && v.candidates?.length) {
          return text(`No task was created: possible existing task(s) already cover this work${workspace}:\n${v.candidates.map(c => `- ${c.id}: ${c.title}`).join('\n')}\nReuse one of them (for a flow, attach it with yapa_task_add_dependency) or call yapa_task_create again with allow_duplicate: true only if this is genuinely separate work.${unreadable}`);
        }
        return text(`Created task ${v.id}: "${v.title}"${v.status ? ` [${v.status}]` : ''}${workspace}${v.due_date ? ` (due: ${formatTaskDate(v.due_date)})` : ''}${v.recurrence ? `\n${v.recurrence}` : ''}${v.redirect ? `\n${v.redirect}` : ''}`
          + (v.overlap_note ? `\n${v.overlap_note}` : '')
          + (v.status === 'intake' ? '\nIntake: review the suggested value, acceptance and size_hint, then accept it into ready (status ready) before working it.' : ''));
      },
    },
    async execute(args, exec) {
      const createStage = taskStageFromInput(args.status ?? 'intake');
      if (!createStage || (createStage !== 'intake' && createStage !== 'ready')) {
        throw new Error('status must be intake or ready (legacy proposed/pending are accepted)');
      }
      const due_date = args.due ? parseRelativeDate(args.due) ?? undefined : undefined;
      let route: Awaited<ReturnType<typeof routeTaskWorkspace>> | undefined;
      let chosen = args.collection as string | undefined;
      const sessionColl = await sessionCollection(exec);
      if (!chosen) {
        route = await routeTaskWorkspace({
          text: [args.title, args.notes, args.value, args.acceptance, args.non_goals, ...(args.tags ?? [])]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join('\n'),
          sessionFolder: folderOf(exec),
          sessionCollection: sessionColl,
        });
        if (route.ambiguous?.length) throw new TaskWorkspaceRoutingError(route.ambiguous);
        if (route.unresolved?.length) {
          throw new TaskWorkspaceRoutingError(route.unresolved, (
            `The project named in the request (${route.unresolved.map(name => `\`${name}\``).join(', ')}) matches no known workspace. `
            + 'Ask the user which workspace this task belongs to (or confirm the project name), then create it again with `collection` set to that workspace.'
          ));
        }
        chosen = route.collection;
      }
      const target = await writeTarget(chosen, exec);
      if (createStage === 'ready') {
        const hold = getSpecRevalidation(target.collection);
        if (hold) {
          throw new SpecRevalidationHoldError(hold, specRevalidationHoldMessage(hold, 'task admission and task claims'));
        }
      }
      const allowDuplicate = args.allow_duplicate === true;
      const liveGrants = liveWorkspaceGrants(exec?.agent?.id, sessionColl);
      const workspaceUnreadable = target.collection !== sessionColl
        && !sessionMayAccessTaskWorkspace(sessionColl, target.collection, liveGrants.length ? { grants: liveGrants } : {});
      const checkDuplicates = !allowDuplicate || workspaceUnreadable;
      const strict = checkDuplicates
        ? await findDuplicateTask(target.collection, args.title).catch(() => undefined)
        : undefined;
      const candidates = checkDuplicates && !strict
        ? await findOpenTaskCandidates(target.collection, args.title, { text: args.notes }).catch(() => [])
        : [];
      if (!allowDuplicate && !strict && candidates.length) {
        return {
          id: candidates[0]!.id,
          title: args.title,
          created: false,
          workspace: target.collection,
          ...(route?.routed ? { workspace_routed: true } : {}),
          ...(workspaceUnreadable ? { workspace_unreadable: true } : {}),
          candidates: candidates.map(c => ({
            id: c.id,
            title: c.title,
            ...(typeof c.distance === 'number' ? { distance: c.distance } : {}),
          })),
        };
      }
      let overlapNote: string | undefined;
      if (allowDuplicate && workspaceUnreadable) {
        const overlap = strict
          ? [{ id: strict.id, title: strict.title }]
          : candidates.map(c => ({ id: c.id, title: c.title }));
        if (overlap.length) {
          overlapNote = `Likely overlap with existing task(s) in ${target.collection} (not readable/reused from this session; duplicate risk accepted for now): `
            + overlap.map(c => `${c.id} "${c.title}"`).join('; ') + '.';
        }
      }
      const { id, metadata: m, created, existing } = await createTaskWithMetadata(args.title, {
        status: createStage === 'intake' ? 'proposed' : 'pending',
        priority: args.priority,
        due_date,
        tags: args.tags,
        notes: [args.notes, overlapNote].filter(Boolean).join('\n\n') || undefined,
        value: args.value,
        acceptance: args.acceptance,
        non_goals: args.non_goals,
        size_hint: args.size_hint,
        task_type: args.task_type as 'task' | 'experiment' | undefined,
        program: args.program === true ? true : undefined,
        hypothesis: args.hypothesis,
        discard_criteria: args.discard_criteria,
        customer: args.customer,
        project: args.project,
        is_recurring: args.is_recurring,
        recurrence_pattern: args.recurrence_pattern as RecurrencePattern | undefined,
        recurrence_interval: args.recurrence_interval,
        lead_days: args.lead_days,
        created_by_session: exec.agent?.id,
        created_by_actor: 'agent',
      }, target.collection, { allowDuplicate });
      const due = m.due_date ?? due_date;
      return {
        id, title: existing?.title ?? args.title, created, status: taskStageOf(m),
        workspace: target.collection,
        ...(route?.routed ? { workspace_routed: true } : {}),
        ...(workspaceUnreadable ? { workspace_unreadable: true } : {}),
        ...(overlapNote ? { overlap_note: overlapNote } : {}),
        ...(existing && { existing: { id: existing.id, title: existing.title, match: existing.match } }),
        ...(due !== undefined && { due_date: due }), ...(isRecurring(m) && { recurrence: recurrenceLine(m) }),
        ...(target.redirectedFrom ? { redirect: redirectNote(target) } : {}),
      };
    },
    presentCall: args => ({ card: 'generic', title: `Create task: ${args.title}`, kind: 'other' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_audit',
    description:
      'Read-only task-accuracy audit for a collection: intake age, overdue review, tasks missing '
      + 'their definition of ready, duplicate open titles, missing dependency references, and decision-like task '
      + 'titles. Lists the ids that need reconciliation; it never changes a task.',
    parameters: {
      collection: { type: 'string', required: true, description: 'Collection to audit' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          needs_attention: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args) {
      const report = await auditTaskBacklog(args.collection);
      return { summary: formatTaskAudit(report, 'markdown'), needs_attention: report.needs_attention };
    },
    presentCall: args => ({ card: 'generic', title: `Audit task accuracy in ${args.collection}`, kind: 'read' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_list',
    description: 'List durable tasks with optional filters (status, priority, collection, customer, project) — or pass `id` to fetch one task with full detail (notes, dependencies, definition-of-ready fields).',
    parameters: {
      id: { type: 'string', description: 'Fetch a single task by ID (e.g., user-1) with full detail instead of listing' },
      status: { type: 'string', description: 'Only this lifecycle stage: intake, ready, in_progress, verifying or closed (legacy status names accepted; blocked is a pause attribute)' },
      priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
      customer: { type: 'string' },
      project: { type: 'string' },
      collection: { type: 'string' },
      include_complete: { type: 'boolean', description: 'Include completed and closed tasks (done, cancelled, duplicate, superseded); default: false. Closed tasks show their resolution' },
      include_upcoming: { type: 'boolean', description: 'Include recurring occurrences that have not opened yet (default: false)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { tasks: { type: 'array', required: true, items: taskItem }, upcoming_hidden: { type: 'integer' } },
      },
      render: (args, v) => {
        if (args.id) {
          const t = v.tasks[0] as Record<string, any> | undefined;
          if (!t) return text('Task not found.');
          const lines = [
            `**${t.id}**: ${t.title}`,
            `Status: ${taskStatusLabel({ status: t.status, resolution: t.resolution, paused: t.paused, blockedNextActor: t.blocked_next_actor })} | Priority: ${t.priority ?? 'medium'}`,
            `Collection: ${t.collection}`,
            ...(t.paused || t.blocked_reason || t.blocked_next_actor
              ? [`Paused/blocked${t.blocked_reason ? `: ${t.blocked_reason}` : ''}${t.blocked_next_actor ? `; next actor: ${t.blocked_next_actor}` : ''}`]
              : []),
            ...(t.spec_unavailable
              ? [`Spec unavailable (${t.spec_unavailable.source === 'spec-head' ? 'project spec head' : 'active spec revision'} could not be read): ${t.spec_unavailable.reason}`]
              : []),
            ...(t.spec_admission?.revision ? [`Spec revision: ${t.spec_admission.revision}`] : []),
            ...(t.spec_check
              ? [`Spec check: ${taskSpecOutcomeLabel(t.spec_check.outcome)} @ ${t.spec_check.revision}; clauses: ${taskSpecClausesText(t.spec_check.clauses, t.spec_admission?.overrides)}`
                + (Array.isArray(t.spec_check.revise) && t.spec_check.revise.length ? `; revise: ${taskSpecClausesText(t.spec_check.revise, t.spec_admission?.overrides)}` : '')
                + (t.spec_check.rationale ? ` — ${t.spec_check.rationale}` : '')]
              : t.spec_admission?.applicable && !t.spec_unavailable
                ? [`Spec check: none${t.spec_admission.reason ? ` — ${t.spec_admission.reason}` : ''}`]
                : []),
            ...(t.spec_gate
              ? [`Spec gate: ${t.spec_gate.kind} → ${t.spec_gate.next_actor}${t.spec_gate.target ? ` (${t.spec_gate.target})` : ''}: ${t.spec_gate.reason}`]
              : []),
            ...(t.spec_admission?.legacy
              ? ["Legacy: pending task created before the project's first spec copy; it needs a spec check before work starts."]
              : []),
            ...(t.spec_change_request
              ? [`Spec change request — target: ${specChangeTargetPlainText(t.collection, recordedSpecChangeTarget(t.spec_change_request, t.collection))}; clauses ${(t.spec_change_request.clauses ?? []).join(', ') || '(none)'} against revision ${t.spec_change_request.revisionId ?? '(unknown)'}`,
                ...(t.spec_change_request.publishedRevisionId ? [`Published as revision: ${t.spec_change_request.publishedRevisionId}`] : [])]
              : []),
          ];
          if (t.value) lines.push(`Value: ${t.value}`);
          if (t.acceptance) lines.push(`Acceptance: ${t.acceptance}`);
          if (t.non_goals) lines.push(`Non-goals: ${t.non_goals}`);
          if (t.size_hint) lines.push(`Size hint: ${t.size_hint}`);
          if (t.task_type === 'experiment') lines.push('Type: experiment');
          if (t.program) lines.push('Program: yes (tracker, not pullable work)');
          if (t.hypothesis) lines.push(`Hypothesis: ${t.hypothesis}`);
          if (t.discard_criteria) lines.push(`Discard criteria: ${t.discard_criteria}`);
          if (t.outcome) lines.push(`Outcome: ${t.outcome}`);
          if (t.due_date) lines.push(`Due: ${formatTaskDate(t.due_date)}`);
          if (t.closed_at) lines.push(`Closed: ${formatTaskDate(t.closed_at)}`);
          if (t.duplicate_of) lines.push(`Duplicate of: ${t.duplicate_of}`);
          if (t.superseded_by) lines.push(`Superseded by: ${t.superseded_by}`);
          if (t.close_reason) lines.push(`Close reason: ${t.close_reason}`);
          if (t.repeats) lines.push(`Recurrence: ${t.repeats}${t.upcoming ? `; ${t.upcoming}` : ''}`);
          if (t.series) lines.push(`Series: ${[`series ${t.series}`, t.previous_occurrence && `previous ${t.previous_occurrence}`, t.next_occurrence && `next ${t.next_occurrence}`].filter(Boolean).join(', ')}`);
          if (t.notes) lines.push(`Notes: ${t.notes}`);
          if (t.series_notes !== undefined && t.series_notes !== t.notes) lines.push(`Series notes: ${t.series_notes || '(none)'}`);
          if (t.tags?.length) lines.push(`Tags: ${t.tags.join(', ')}`);
          if (t.depends_on?.length) lines.push(`Depends on: ${t.depends_on.join(', ')}`);
          if (t.blocks?.length) lines.push(`Blocks: ${t.blocks.join(', ')}`);
          if (Array.isArray(t.required_steps) && t.required_steps.length) {
            lines.push('Completion steps:');
            for (const s of t.required_steps as Array<Record<string, any>>) {
              lines.push(`- [${s.status}] ${s.id}: ${s.label}${s.evidence ? ` — ${s.evidence}` : ''}`);
            }
          }
          return text(lines.join('\n'));
        }
        const hidden = hiddenUpcomingLine(v.upcoming_hidden ?? 0);
        if (v.tasks.length === 0) return text(hidden ? `No open tasks found.\n${hidden}` : 'No tasks found.');
        return text([...v.tasks.map(t => {
          let line = `- **${t.id}** [${taskStatusLabel({ status: t.status, resolution: t.resolution, paused: t.paused, blockedNextActor: t.blocked_next_actor })}] ${t.priority ?? 'medium'} | ${t.title}`;
          if (t.task_type === 'experiment') line += ' (experiment)';
          if (t.upcoming) line += ` (${t.upcoming})`;
          else if (t.due_date) line += ` (due: ${formatTaskDate(t.due_date)})`;
          const overrides = t.spec_admission?.overrides as Array<{ clause: string; by: string[] }> | undefined;
          if (t.spec_unavailable) line += ` [spec unavailable (${t.spec_unavailable.source === 'spec-head' ? 'spec head' : 'active spec'}): ${t.spec_unavailable.reason}]`;
          else if (t.spec_check) line += ` [spec check ${taskSpecOutcomeLabel(t.spec_check.outcome)} @ ${t.spec_check.revision} (${taskSpecClausesText(t.spec_check.clauses, overrides)})]`;
          else if (t.spec_admission?.applicable && t.spec_admission.ready === false) line += ' [spec check missing]';
          else if (t.spec_admission?.applicable) line += ' [spec check none]';
          if (t.spec_gate) line += ` [gate ${t.spec_gate.kind}→${t.spec_gate.next_actor}${t.spec_gate.target ? ` ${t.spec_gate.target}` : ''}]`;
          if (t.spec_admission?.legacy) line += ' [legacy pre-spec task]';
          return `${line} [${t.collection}]`;
        }), ...(hidden ? [hidden] : [])].join('\n'));
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const within = await readScope(exec);
      if (args.id) {
        const task = await getTask(args.id);
        if (!task) return { tasks: [] };
        assertSessionMayRead(within, task.collection);
        const specRead = await readProjectSpecForDisplay(task.collection);
        return {
          tasks: [toTaskDetail(task, taskSpecViewFor(task.metadata, specRead))],
        };
      }
      const statusStage = args.status !== undefined ? taskStageFromInput(args.status) : undefined;
      if (args.status !== undefined && !statusStage) throw new Error('status must be one of intake, ready, in_progress, verifying or closed (legacy status names accepted)');
      const { tasks, upcomingHidden: hidden } = await listTasksCounted({
        status: (statusStage ? storedStatusForStage(statusStage) : undefined) as any,
        priority: args.priority,
        customer: args.customer,
        project: args.project,
        collection: args.collection,
        includeComplete: args.include_complete,
        includeUpcoming: args.include_upcoming,
        within,
      });
      const specReads = new Map<string, ProjectSpecDisplayRead>();
      const specCollections = [...new Set(tasks.map(t => t.collection).filter((name): name is string => Boolean(name)))];
      await Promise.all(specCollections.map(async (name) => {
        specReads.set(name, await readProjectSpecForDisplay(name));
      }));
      return {
        tasks: tasks.map(t => toTaskItem(t, taskSpecViewFor(
          t.metadata,
          specReads.get(t.collection) ?? { activeSpec: null, head: null },
        ))),
        ...(hidden && { upcoming_hidden: hidden }),
      };
    },
    presentCall: args => ({
      card: 'generic',
      title: args.id ? `Get task ${args.id}` : `List tasks${args.collection ? ` in ${args.collection}` : ''}`,
      kind: 'search',
    }),
  }));


  registerTool(defineTool({
    name: 'yapa_task_update',
    description: 'Update durable task fields (title, lifecycle stage, priority, notes, definition-of-ready fields, due, tags, pause reason), or set, change or stop recurrence. '
      + 'Accept an intake task by setting status ready with value, acceptance and size_hint. Stages are intake, ready, in_progress, verifying and closed; pause a task with paused: true (a reason and blocked_next_actor, agent or human, default human) without changing its stage, and resume at that stage with paused: false. On a project with an active spec, claiming a ready task whose check is missing, stale or not admitting runs a fresh check first; the claim is refused when it cannot admit the task. status closed completes the task as yapa_task_complete does (a recurring one gets its next occurrence); reopening a closed task is allowed only into intake or ready and clears its closure.',
    parameters: {
      id: { type: 'string', required: true },
      title: { type: 'string', description: 'New task title (rename)' },
      status: { type: 'string', description: 'Lifecycle stage: intake, ready, in_progress, verifying or closed. Legacy status names accepted; pause with paused: true instead of a blocked status' },
      priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
      notes: { type: 'string', description: 'Notes (on a recurring task, this occurrence only)' },
      value: { type: 'string', description: 'Definition of ready: the problem or why this is worth doing' },
      acceptance: { type: 'string', description: 'Definition of ready: the check that proves the work is done' },
      non_goals: { type: 'string', description: 'Definition of ready: explicit exclusions' },
      size_hint: { type: 'string', description: 'Definition of ready: a size hint, e.g. "<= 1 day"' },
      task_type: { type: 'string', enum: ['task', 'experiment'], description: 'Ordinary delivery work (default) or a timeboxed experiment/spike' },
      program: { type: 'boolean', description: 'Mark/unmark this task as a program/flow parent tracker (not work; never offered by task_next)' },
      hypothesis: { type: 'string', description: 'Experiment: what the spike tests' },
      discard_criteria: { type: 'string', description: 'Experiment: when to stop or reject it' },
      due: { type: 'string', description: 'Due date phrase; on a recurring task it moves this occurrence, not its slot' },
      tags: { type: 'array', items: { type: 'string' } },
      paused: { type: 'boolean', description: 'Pause the task at its current stage (true) or resume there (false). A paused task keeps its stage and shows as blocked.' },
      blocked_reason: { type: 'string', description: 'Why the task is paused or blocked; a non-empty reason with no paused flag pauses it' },
      blocked_next_actor: { type: 'string', enum: ['agent', 'human'], description: 'Who resumes the paused task next (default: human)' },
      recurrence_pattern: { type: 'string', enum: [...RECURRENCE_PATTERNS, 'none'], description: 'Make the task recurring or change its period, re-anchoring the series at its due date (today if none); "none" stops the series' },
      recurrence_interval: { type: 'integer', description: 'Every N periods, at least 1 (re-anchors the series at the due date)' },
      lead_days: { type: 'integer', description: 'Days (0 or more) before its due day an occurrence opens' },
      series_notes: { type: 'string', description: 'Replace the notes each new occurrence starts with' },
      reclaim: { type: 'boolean', description: 'With status in_progress: take over a claim held by another session of your own user (e.g. after a resume or crash). Confirm with the user first.' },
      claim_scope: { type: 'array', items: { type: 'string' }, description: 'Soft scope: what the task touches (e.g. "repo:infra"); task_next ranks tasks near live claims last' },
      reviewed: { type: 'boolean', description: 'Mark the task reviewed just now after verifying it against the actual repository/tests (sets reviewed_at; used by cleanup:reconcile)' },
      verified_commit: { type: 'string', description: 'Commit/tree checked while reviewing; recorded with reviewed_at' },
      decision_needed: {
        type: 'object',
        additionalProperties: false,
        description: 'A choice only a person can make: creates or reuses a human-decision task the task then depends on; the task keeps its stage until that task is completed, and the needed decision memory is the audit record (a ready task is offered again once the decision task is completed). Then take other work.',
        properties: {
          question: { type: 'string', required: true },
          options: { type: 'array', items: { type: 'string' }, required: true },
          recommendation: { type: 'string' },
          owner: { type: 'string' },
          context: { type: 'string' },
        },
      },
      ...closeParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true }, completed: { type: 'boolean' }, ...completionProps,
          recurrence: { type: 'string' }, claim: { type: 'string' }, decision: { type: 'string' }, recorded: { type: 'string' },
        },
      },
      render: (_args, v) => text(v.completed && v.summary ? v.summary
        : `Updated task ${v.id}${v.recurrence ? `\n${v.recurrence}` : ''}${v.decision ? `\nRecorded decision task ${v.decision}; the task waits on it.` : ''}${v.claim ? `\n${v.claim}` : ''}${v.recorded ? `\n${v.recorded}` : ''}`),
    },
    async execute(args, exec) {
      const updates: Record<string, any> = {};
      const argsStage = args.status ? taskStageFromInput(args.status) : undefined;
      if (args.status !== undefined && !argsStage) throw new Error('status must be one of intake, ready, in_progress, verifying or closed (legacy status names accepted)');
      if (args.title?.trim()) updates.title = args.title.trim();
      if (args.status) updates.status = args.status;
      if (args.priority) updates.priority = args.priority;
      if (args.notes !== undefined) updates.notes = args.notes;
      if (args.value !== undefined) updates.value = args.value;
      if (args.acceptance !== undefined) updates.acceptance = args.acceptance;
      if (args.non_goals !== undefined) updates.non_goals = args.non_goals;
      if (args.size_hint !== undefined) updates.size_hint = args.size_hint;
      if (args.task_type !== undefined) updates.task_type = args.task_type;
      if (args.program !== undefined) updates.program = args.program === true;
      if (args.hypothesis !== undefined) updates.hypothesis = args.hypothesis;
      if (args.discard_criteria !== undefined) updates.discard_criteria = args.discard_criteria;
      if (args.outcome !== undefined) updates.outcome = args.outcome;
      if (args.evidence !== undefined) updates.evidence = args.evidence;
      if (args.tags) updates.tags = args.tags;
      if (args.paused !== undefined) updates.paused = args.paused;
      if (args.blocked_reason !== undefined) {
        updates.blockedReason = args.blocked_reason;
        if (args.paused === undefined && args.blocked_reason.trim()) updates.paused = true;
      }
      if (args.blocked_next_actor !== undefined) {
        updates.blockedNextActor = args.blocked_next_actor;
        if (args.paused === undefined && !args.blocked_reason?.trim()) updates.paused = true;
      }
      if (args.recurrence_pattern) updates.recurrence_pattern = args.recurrence_pattern;
      if (args.recurrence_interval !== undefined) updates.recurrence_interval = args.recurrence_interval;
      if (args.lead_days !== undefined) updates.lead_days = args.lead_days;
      if (args.series_notes !== undefined) updates.series_notes = args.series_notes;
      if (args.claim_scope) updates.claim_scope = args.claim_scope;
      if (args.reviewed) {
        updates.reviewed_at = Math.floor(Date.now() / 1000);
        if (args.verified_commit?.trim()) updates.verified_commit = args.verified_commit.trim();
      } else if (args.verified_commit !== undefined) {
        updates.verified_commit = args.verified_commit.trim();
      }
      if (args.due) {
        const ts = parseRelativeDate(args.due);
        if (ts) updates.due_date = ts;
      }
      validateLearned(args.learned);
      if (args.decision_needed && args.status) {
        throw new Error('decision_needed keeps the task at its current stage; leave status out and change the stage separately');
      }
      if (args.decision_needed && (args.paused !== undefined || args.blocked_reason !== undefined || args.blocked_next_actor !== undefined)) {
        throw new Error('decision_needed keeps the task at its stage and claim; leave pause fields out and pause it separately');
      }
      if (argsStage === 'closed' && (args.paused === true || Boolean(args.blocked_reason?.trim()) || args.blocked_next_actor !== undefined)) {
        throw new Error('A closing task cannot be paused; leave out paused, blocked_reason and blocked_next_actor');
      }
      // A move to in_progress claims the task; someone else's claim throws
      // TaskClaimedError, whose message names the holder.
      const changesSeries = seriesChanged(args);
      let decision: string | undefined;
      let r;
      const claimCtx = { session: exec.agent?.id, reclaim: args.reclaim, actor: 'agent' as const };
      if (args.decision_needed) {
        const { status: _s, ...rest } = updates;
        const d = await requestDecision(args.id, args.decision_needed, claimCtx, rest);
        decision = d.decision;
        r = d;
      } else if (argsStage === 'closed') {
        // A completion, the other fields written with it: a recurring task's series goes on.
        const { status: _s, paused: _paused, blockedReason: _blockedReason, blockedNextActor: _blockedNextActor, ...rest } = updates;
        const c = await completeTask(
          args.id,
          undefined,
          claimCtx,
          { learned: args.learned, follow_ups: args.follow_ups },
          rest,
        );
        return withParentLines({ id: args.id, completed: true, ...completion(args.id, c, changesSeries) }, c.parentCompletions, exec.agent?.id);
      } else {
        r = await updateTask(args.id, updates, claimCtx);
      }
      const recorded = args.learned?.length || args.follow_ups?.length
        ? await recordForTask({ id: r.id, collection: r.collection! }, { learned: args.learned, follow_ups: args.follow_ups })
        : undefined;
      const baseClaim = r.claim ? describeClaim(r.claim) : '';
      const claim = [
        baseClaim,
        r.claimedDependencies?.length
          ? `Also claimed direct blocking task(s): ${r.claimedDependencies.join(', ')}.`
          : '',
        r.dependencyClaimFailures?.length
          ? `Could not claim direct blocking task(s): ${r.dependencyClaimFailures.map(f => `${f.id} (${f.reason}: ${f.message})`).join('; ')}.`
          : '',
      ].filter(Boolean).join(' ');
      const rec = closeText({ recorded });
      const recurrence = changesSeries && r.metadata ? recurrenceLine(r.metadata) : '';
      return { id: r.id, ...(recurrence && { recurrence }), ...(claim && { claim }), ...(decision && { decision }), ...(rec && { recorded: rec }) };
    },
    presentCall: args => ({ card: 'generic', title: `Update task ${args.id}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_complete',
    description: 'Mark a durable task done, and record what it produced in the same call: learned (typed memories linked to the task) and follow_ups (new tasks). Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. Handles recurring task regeneration.',
    parameters: {
      id: { type: 'string', required: true },
      ...closeParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          ...completionProps,
        },
      },
      render: (_args, v) => text(v.summary ?? `Completed task ${v.id}`),
    },
    async execute(args, exec) {
      const result = await completeTask(
        args.id,
        undefined,
        { session: exec.agent?.id, actor: 'agent' as const },
        { learned: args.learned, follow_ups: args.follow_ups },
        {
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          ...(args.outcome !== undefined ? { outcome: args.outcome } : {}),
        },
      );
      return withParentLines({ id: args.id, ...completion(args.id, result) }, result.parentCompletions, exec.agent?.id);
    },
    presentCall: args => ({ card: 'generic', title: `Complete task ${args.id}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_integrate',
    description: 'Run the task worktree through the project integration lifecycle: commit the session worktree, push the branch, open a pull request, evaluate gates, merge when the project lifecycle policy allows, and verify the merged commit on the remote base branch. The spec-check gate is read from the task; agent-supplied test/review booleans are not accepted. Hosts with hooks refuse this direct path in favor of yapa_act finish. A merged result records merge evidence; a human-required, conflicted, or failed merge blocks the task and tags it needs-human. A task cannot be completed before a verified merge.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task ID to integrate' },
      base_branch: { type: 'string', description: 'Base branch for the pull request (default: the remote HEAD or main)' },
      remote: { type: 'string', description: 'Git remote (default: origin)' },
      body: { type: 'string', description: 'Pull-request body (default: "Task <id>: <title>"); include any project-rule-required sections such as a release-note entry' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          status: { type: 'string', required: true },
          summary: { type: 'string' },
        },
      },
      render: (_args, v) => text(v.summary ?? `Task ${v.id}: ${v.status}`),
    },
    async execute(args, exec) {
      const result = await runTaskIntegration({
        taskId: args.id,
        sessionId: exec.agent?.id ?? '',
        ...(args.base_branch ? { baseBranch: args.base_branch } : {}),
        ...(args.remote ? { remote: args.remote } : {}),
        ...(args.body ? { body: args.body } : {}),
      });
      const o = result.outcome;
      const status = o.status;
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
      const summary = o.status === 'merged'
        ? `Merged task ${args.id}: ${o.commit} -> ${o.mergeCommit} (${o.pullRequest.url})`
        : o.status === 'needs-human'
          ? `Task ${args.id} needs a human: ${o.reason}`
          : o.status === 'blocked'
            ? `Task ${args.id} integration blocked at ${o.stage}: ${o.reason}`
            : `Task ${args.id}: no code changes to integrate`;
      return { id: args.id, status, summary: `${summary}${warningText}${postMergeText}${restartText}` };
    },
    presentCall: args => ({ card: 'generic', title: `Integrate task ${args.id}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_close',
    description:
      'Close a task without completing it: resolution cancelled, duplicate or superseded. The task stays in history (unlike yapa_task_delete) '
      + 'with its reason and, for duplicate/superseded, a link to the canonical task (duplicate_of/superseded_by). Closing releases the claim. '
      + 'Use this for redundant or abandoned work; use yapa_task_complete when the work was done. Refuse an intake task by closing it as cancelled with a reason.',
    parameters: {
      id: { type: 'string', required: true },
      resolution: { type: 'string', enum: ['cancelled', 'duplicate', 'superseded'], required: true, description: 'How the task closed; done is yapa_task_complete' },
      duplicate_of: { type: 'string', description: 'With resolution duplicate: the task that stays (must exist)' },
      superseded_by: { type: 'string', description: 'With resolution superseded: the task that replaces this one (must exist)' },
      reason: { type: 'string', description: 'Why it closed; required for cancelled, optional with a duplicate/superseded link' },
      ...closeParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          resolution: { type: 'string', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      validateLearned(args.learned);
      const result = await closeTask(
        args.id,
        {
          resolution: args.resolution as TaskResolution,
          reason: args.reason,
          duplicate_of: args.duplicate_of,
          superseded_by: args.superseded_by,
        },
        { session: exec.agent?.id, actor: 'agent' },
        { learned: args.learned, follow_ups: args.follow_ups },
      );
      return withParentLines({ id: args.id, resolution: args.resolution, summary: closedTaskText(args.id, result) }, result.parentCompletions, exec.agent?.id);
    },
    presentCall: args => ({ card: 'generic', title: `Close task ${args.id} as ${args.resolution}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_next',
    description:
      'The ready queue for a collection: unclaimed tasks whose next step an agent may take — pending work, intake whose definition of ready is complete and admission permits acceptance, lapsed in-progress reclaims, and verifying work an agent may perform — best first, with why other open tasks were skipped and cleanup '
      + 'items when nothing is ready. A person-blocked task (needs-human, an open decision, a human gate, a spec change a person must approve) is never offered. A pending or intake task whose spec check is missing or stale is offered and the claim runs a fresh check; tasks behind any other unresolved spec gate are skipped. queue: "verification" reads only the verification queue of unclaimed verifying tasks. '
      + 'claim: true accepts an intake task first and then claims it; a verifying task is claimed in place, without leaving verifying; otherwise it claims the first task (or cleanup item). '
      + 'parent scopes the queue to one parent task: only its open, workable children that no other session holds. A session that selected a parent is scoped to it by default; pass parent: "" for the whole collection. Parents themselves are never claimed.',
    parameters: {
      collection: { type: 'string', required: true },
      parent: { type: 'string', description: 'Only this parent task\'s children (default: the parent this session selected, if any; "" for the whole collection)' },
      queue: { type: 'string', enum: ['ready', 'verification'], description: 'Queue to read: ready (default) or verification' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Only tasks carrying all of these tags' },
      exclude_tags: { type: 'array', items: { type: 'string' }, description: 'Skip tasks carrying any of these tags' },
      auto_only: { type: 'boolean', description: 'Only tasks tagged auto (for unattended work)' },
      include_cleanup: { type: 'boolean', description: 'List cleanup items even when tasks are ready' },
      cleanup_key: { type: 'string', description: 'Only offer/claim this cleanup item (for example cleanup:reconcile); ready tasks are not offered' },
      limit: { type: 'integer', description: 'Ready tasks to show (default 5)' },
      claim: { type: 'boolean', description: 'Claim the first ready task' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { summary: { type: 'string', required: true }, claimed: { type: 'string' } },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      const parent = args.parent !== undefined ? (args.parent.trim() || undefined) : sessionParent(exec.agent?.id, args.collection);
      const r = await nextTasks({
        collection: args.collection,
        ...(parent ? { parent } : {}),
        queue: args.queue as 'ready' | 'verification' | undefined,
        tags: args.tags,
        excludeTags: args.exclude_tags,
        autoOnly: args.auto_only,
        claim: args.claim,
        session: exec.agent?.id,
        includeCleanup: args.include_cleanup,
        cleanupKey: args.cleanup_key,
      });
      const lines: string[] = [];
      const verification = r.queue === 'verification';
      if (r.parent) lines.push(`_Scoped to parent ${r.parent.id} (${r.parent.title}): ${r.parent.open} of ${r.parent.children} child task(s) open. Other sessions may work its other children._`);
      if (r.wipCap) lines.push(`_WIP cap reached for ${r.wipCap.stage} in ${r.wipCap.collection}: ${r.wipCap.count}/${r.wipCap.limit} live claim(s) for ${r.wipCap.user} (${r.wipCap.mode} mode); work over the cap is omitted._`);
      if (args.claim) {
        lines.push(r.claimed
          ? (describeClaim(r.claimed) || `Claimed ${r.claimed.id}.`)
          : (verification ? 'Nothing to verify.' : 'Nothing ready to claim.'));
      }
      if (!args.cleanup_key) {
        if (r.ready.length) {
          const shown = r.ready.slice(0, args.limit ?? 5);
          lines.push('', verification ? '**Verification queue:**' : '**Ready:**', ...shown.map(t => `- **${t.id}** [${t.priority}] ${t.title}${t.unblocks ? ` (unblocks ${t.unblocks})` : ''}${taskSpecBriefText(t.spec)}`));
          if (r.ready.length > shown.length) lines.push(`- _…${r.ready.length - shown.length} more_`);
        } else if (!args.claim) lines.push(verification ? 'No verifying tasks.' : r.parent ? `No child of ${r.parent.id} is ready for this session.` : 'No ready tasks.');
      }
      if (r.cleanup.length) {
        lines.push('', '**Cleanup:**', ...r.cleanup.flatMap(c => [
          `- **${c.key}** ${c.title}${c.held_by ? ` (held by ${c.held_by})` : ''}`,
          ...(c.task_ids?.length ? [`  - batch: ${c.task_ids.join(', ')}`] : []),
        ]));
      }
      if (!args.cleanup_key && r.skipped.length) lines.push('', '**Skipped:**', ...r.skipped.slice(0, 15).map(x => `- ${x.id}: ${x.reason}${taskSpecBriefText(x.spec)}`));
      return { summary: lines.join('\n').trim(), ...(r.claimed ? { claimed: r.claimed.id } : {}) };
    },
    presentCall: args => ({ card: 'generic', title: `Next task in ${args.collection}`, kind: 'read' }),
  }));

  registerTool(defineTool({
    name: 'yapa_act',
    description: 'List or invoke YAPA\'s state-dependent actions for the current session or task. Omit `action` (or use "list") to see only the actions valid right now with their input schemas. `plan.workstream` creates a parented workstream from a plan; `finish` is the only path for completing or integrating code work (it runs the required checks, creates and requires the YAPA review task, integrates the session worktree, records evidence and completes the task). When the task\'s stored integration is needs-human with a pull request that a person has merged, calling finish again with no extra input verifies and records that merge and completes the task. Direct completion or integration of code work is refused with this required action.',
    parameters: {
      action: { type: 'string', description: 'Action name; omit or "list" to list valid actions.' },
      task: { type: 'string', description: 'Task id whose current state selects the valid actions.' },
      collection: { type: 'string', description: 'Workspace collection; defaults to this session\'s collection.' },
      inputs: { type: 'object', additionalProperties: true, description: 'Action inputs; the listed input_schema defines them.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          collection: { type: 'string', required: true },
          action: { type: 'string' },
          status: { type: 'string' },
          task_id: { type: 'string' },
          parent_id: { type: 'string' },
          review_task_id: { type: 'string' },
          required_action: { type: 'string' },
          task: openObject,
          actions: { type: 'array', items: openObject },
          integration: openObject,
          details: openObject,
        },
      },
      render: (_args, v) => text(v.actions
        ? [v.summary, '', 'Valid actions (JSON, with input schemas):', '```json', JSON.stringify(v.actions, null, 2), '```'].join('\n')
        : v.summary),
    },
    async execute(args, exec) {
      const sessionId = exec.agent?.id as string | undefined;
      let collection = args.collection;
      if (!collection) {
        const target = args.task ? await getTask(args.task).catch(() => null) : null;
        collection = target?.collection ?? await sessionCollection(exec);
      }
      if (!args.action || args.action === 'list') {
        const listed = await listTaskActions(collection, args.task, sessionId);
        const names = listed.actions.map(action => action.name);
        return {
          summary: listed.actions.length
            ? `${listed.task ? `Valid actions for ${listed.task.id} (${listed.task.stage})` : `Valid actions for ${collection}`}: ${names.join(', ')}.`
            : `No action is valid for ${listed.task?.id ?? 'this state'} in ${collection}; use the ordinary task tools appropriate to its stage.`,
          collection,
          ...(listed.task ? { task: listed.task } : {}),
          actions: listed.actions as any,
        };
      }
      const result = await runTaskAction({
        collection,
        action: args.action,
        ...(args.task ? { taskId: args.task } : {}),
        ...(args.inputs ? { inputs: args.inputs } : {}),
        ...(sessionId ? { sessionId } : {}),
        actor: 'agent',
      });
      return {
        summary: result.summary,
        collection: result.collection,
        action: result.action,
        status: result.status,
        ...(result.task_id ? { task_id: result.task_id } : {}),
        ...(result.parent_id ? { parent_id: result.parent_id } : {}),
        ...(result.review_task_id ? { review_task_id: result.review_task_id } : {}),
        ...(result.required_action ? { required_action: result.required_action } : {}),
        ...(result.integration ? { integration: result.integration as any } : {}),
        ...(result.result ? { details: result.result as any } : {}),
      };
    },
    presentCall: args => ({
      card: 'generic',
      title: args.action && args.action !== 'list' ? `YAPA action ${args.action}` : 'List YAPA actions',
      kind: 'other',
    }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_delete',
    description: 'Remove a durable task permanently. Prefer yapa_task_close for redundant or abandoned work: deletion erases history. Confirmation-gated in DSH.',
    parameters: {
      id: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          collection: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(`Deleted task ${v.id} from collection "${v.collection}"`),
    },
    async execute(args, exec) {
      const collection = await deleteTask(args.id, exec.agent?.id);
      return { id: args.id, collection };
    },
    presentCall: args => ({ card: 'generic', title: `Delete task ${args.id}`, kind: 'delete' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_search',
    description: 'Semantic search across durable tasks.',
    parameters: {
      query: { type: 'string', required: true },
      customer: { type: 'string' },
      project: { type: 'string' },
      collection: { type: 'string' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                status: { type: 'string', required: true },
                paused: { type: 'boolean' },
                blocked_reason: { type: 'string' },
                blocked_next_actor: { type: 'string' },
                resolution: { type: 'string' },
                collection: { type: 'string', required: true },
                similarity: { type: 'number', required: true },
              },
            },
          },
        },
      },
      render: (_args, v) => {
        if (v.results.length === 0) return text('No matching tasks found.');
        return text(v.results.map(r =>
          `- **${r.id}** [${taskStatusLabel({ status: r.status, resolution: r.resolution, paused: r.paused, blockedNextActor: r.blocked_next_actor })}] ${r.title} (similarity: ${r.similarity.toFixed(3)}) [${r.collection}]`,
        ).join('\n'));
      },
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      const results = await searchTasks(args.query, {
        customer: args.customer,
        project: args.project,
        collection: args.collection,
        within: await readScope(exec),
      });
      return {
        results: results.map(r => ({
          id: r.id,
          title: r.title,
          status: taskStageOf(r.metadata),
          ...(isTaskPaused(r.metadata) && { paused: true }),
          ...(typeof r.metadata.blockedReason === 'string' && r.metadata.blockedReason && { blocked_reason: r.metadata.blockedReason }),
          ...(typeof r.metadata.blockedNextActor === 'string' && { blocked_next_actor: r.metadata.blockedNextActor }),
          ...(r.metadata.resolution !== undefined && { resolution: r.metadata.resolution }),
          collection: r.collection,
          similarity: r.similarity,
        })),
      };
    },
    presentCall: args => ({ card: 'generic', title: `Search tasks: ${args.query}`, kind: 'search' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_add_dependency',
    description: 'Add a depends-on/blocks relationship between durable tasks.',
    parameters: {
      task_id: { type: 'string', required: true, description: 'Task that depends on another' },
      depends_on_id: { type: 'string', required: true, description: 'Task that must complete first' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_id: { type: 'string', required: true },
          depends_on_id: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(`${v.task_id} now depends on ${v.depends_on_id}`),
    },
    async execute(args) {
      const parent = await getTask(args.task_id).catch(() => null);
      if (parent && isWorkstreamFlowParent(parent.metadata)) {
        await attachImplementationChild(args.task_id, args.depends_on_id);
      } else {
        await addDependency(args.task_id, args.depends_on_id);
      }
      return { task_id: args.task_id, depends_on_id: args.depends_on_id };
    },
    presentCall: args => ({ card: 'generic', title: `${args.task_id} depends on ${args.depends_on_id}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_task_remove_dependency',
    description: 'Remove a depends-on/blocks relationship between durable tasks (both sides; also clears a dangling edge to a deleted task).',
    parameters: {
      task_id: { type: 'string', required: true, description: 'Task that depends on another' },
      depends_on_id: { type: 'string', required: true, description: 'Task it should no longer depend on' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_id: { type: 'string', required: true },
          depends_on_id: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(`${v.task_id} no longer depends on ${v.depends_on_id}`),
    },
    async execute(args) {
      await removeDependency(args.task_id, args.depends_on_id);
      return { task_id: args.task_id, depends_on_id: args.depends_on_id };
    },
    presentCall: args => ({ card: 'generic', title: `${args.task_id} no longer depends on ${args.depends_on_id}`, kind: 'edit' }),
  }));

  // --- Collections ----------------------------------------------------------

  registerTool(defineTool({
    name: 'yapa_collection_list',
    description: 'List all YAPA collections with document counts.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          collections: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                documentCount: { type: 'integer', required: true },
              },
            },
          },
          hidden: { type: 'integer' },
        },
      },
      render: (_args, v) => {
        const lines = v.collections.map(c => `- **${c.name}**: ${c.documentCount} documents`);
        if (v.hidden) lines.push(`- _${v.hidden} personal or local-only collection(s), not listed in this shared scope_`);
        return text(lines.length ? lines.join('\n') : 'No collections found.');
      },
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      // The tool's output schema exposes name + documentCount; the internal
      // collection id must not leak into the validated result.
      const all = await listCollectionsWithCounts();
      // A session linked to the remote does not see local-only collection names (YAPA-DATA-1).
      const shown = sessionReadable(await readScope(exec), all);
      return {
        collections: shown.map(({ name, documentCount }) => ({ name, documentCount })),
        ...(all.length > shown.length ? { hidden: all.length - shown.length } : {}),
      };
    },
    presentCall: () => ({ card: 'generic', title: 'List collections', kind: 'search' }),
  }));

  registerTool(defineTool({
    name: 'yapa_scope',
    description:
      'This machine\'s folder rules, kept in one file in YAPA\'s state folder: project roots (folders whose subfolders are '
      + 'projects, with project-/customer- collections, and the only folders a session may create a NEW shared collection from), '
      + 'customer folder names, folder → collection mappings (checked first; how a folder gets a private-* collection), and '
      + 'collections that keep their records elsewhere (the project\'s own files hold its findings, decisions and questions: there '
      + 'only what it publishes with an external ref is typed, and the rest is stored as notes). '
      + '`show` lists them and what they mean for this session\'s folder. Change them ONLY when the user explicitly asks; never '
      + 'to get past a refused write. Changes apply right away.',
    parameters: {
      action: { type: 'string', required: true, enum: ['show', 'add_root', 'remove_root', 'add_customer', 'remove_customer', 'map', 'unmap', 'add_records_elsewhere', 'remove_records_elsewhere', 'assign_remote', 'unassign_remote'] },
      dir: { type: 'string', description: 'Folder for add_root/remove_root/map/unmap (absolute, ~, or relative to this session\'s folder)' },
      name: { type: 'string', description: 'Customer folder name for add_customer/remove_customer' },
      collection: { type: 'string', description: 'Collection for map, add_records_elsewhere, remove_records_elsewhere, assign_remote and unassign_remote' },
      remote: { type: 'string', description: 'Remote name for assign_remote: the shared collection then syncs only to that remote' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, v) => text(v.text),
    },
    async execute(args, exec) {
      const r = await runScopeAction(args as Parameters<typeof runScopeAction>[0], folderOf(exec));
      return { text: r.text };
    },
    presentCall: args => ({ card: 'generic', title: `Folder rules: ${args.action}`, kind: 'other' }),
  }));

  registerTool(defineTool({
    name: 'yapa_collection_create',
    description:
      'Create a new collection. Confirm the name with the user first; remember that '
      + '`private-`/`local-` prefixed collections never sync to the remote database.',
    parameters: {
      name: { type: 'string', required: true, description: 'Collection name (e.g., customer-acme, project-api)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', required: true } },
      },
      render: (_args, v) => text(`Created collection "${v.name}"`),
    },
    async execute(args, exec) {
      await assertMayCreateCollection(args.name, folderOf(exec));
      await createNewCollection(args.name);
      return { name: args.name };
    },
    presentCall: args => ({ card: 'generic', title: `Create collection ${args.name}`, kind: 'other' }),
  }));

  registerTool(defineTool({
    name: 'yapa_collection_merge',
    description:
      'Merge collection `from` into existing collection `into`: moves EVERY document (memories, tasks, journals) '
      + 'with ids and metadata intact, then removes the emptied `from`. Shared -> shared: the move syncs to teammates '
      + 'and nothing is deleted remotely. Shared -> private (private-*/local-*): the next push removes (retracts) YOUR '
      + 'shared copies of the moved docs; teammates\' docs stay shared in `from`. Afterwards `from` redirects to `into` '
      + 'on this machine only (its folder scopes to `into`, writes naming `from` land in `into`, sync does not bring it '
      + 'back; `yapa_sync subscribe` follows it again); merge on the user\'s other devices too. Use this, never '
      + 'yapa_collection_delete, to combine or rename collections. Create `into` first (after confirming the name with '
      + 'the user). Refuses private (private-*/local-*/global) -> shared merges, and refuses `global` as the source. '
      + 'Pass dry_run to see counts first.',
    parameters: {
      from: { type: 'string', required: true, description: 'Collection to merge (removed afterwards)' },
      into: { type: 'string', required: true, description: 'Existing collection that receives every document' },
      dry_run: { type: 'boolean', description: 'Report what would move without changing anything' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          from: { type: 'string', required: true },
          into: { type: 'string', required: true },
          moved: { type: 'integer', required: true },
          byType: { ...openObject, required: true },
          dryRun: { type: 'boolean', required: true },
          sourceRemoved: { type: 'boolean', required: true },
          teammateRowsKept: { type: 'integer', required: true },
          ownRowsRetracted: { type: 'integer', required: true },
          remoteKeepsContent: { type: 'boolean' },
          remoteRulesUnknown: { type: 'boolean' },
        },
      },
      render: (_args, v) => text(mergeReportLines(v as MergeResult).join('\n')),
    },
    async execute(args) {
      return await mergeCollections(args.from, args.into, { dryRun: args.dry_run });
    },
    presentCall: args => ({ card: 'generic', title: `Merge collection ${args.from} into ${args.into}`, kind: 'edit' }),
  }));

  registerTool(defineTool({
    name: 'yapa_collection_delete',
    description:
      'Delete a collection. Not a merge; to combine or rename collections use yapa_collection_merge. '
      + 'scope `local` (default) removes it from THIS machine only: a shared collection stays on the remote database for teammates '
      + '(your unpushed documents are pushed first) and this machine stops following it. scope `everyone` also deletes your '
      + 'documents in it for every teammate: only when the user explicitly asks, with `confirm` set to the exact name. '
      + 'A collection with no other copy (private-*, local-*, global, or any while sync is off) needs `confirm` when non-empty.',
    parameters: {
      name: { type: 'string', required: true },
      scope: { type: 'string', enum: ['local', 'everyone'], description: 'local (default): this machine only; everyone: also for every teammate' },
      confirm: { type: 'string', description: 'Exact collection name; required when the delete loses data' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', required: true }, report: { type: 'string', required: true } },
      },
      render: (_args, v) => text(v.report),
    },
    async execute(args) {
      const r = await removeCollection(args.name, { scope: args.scope as 'local' | 'everyone' | undefined, confirm: args.confirm });
      return { name: args.name, report: removeReport(r) };
    },
    presentCall: args => ({ card: 'generic', title: `Delete collection ${args.name} (all contents)`, kind: 'delete' }),
  }));

  // --- Maintenance ------------------------------------------------------------

  registerTool(defineTool({
    name: 'yapa_decay_sweep',
    description: 'Manually trigger salience decay across all memories (normally runs automatically).',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { updated: { type: 'integer', required: true } },
      },
      render: (_args, v) => text(`Decay sweep complete. ${v.updated} documents updated.`),
    },
    async execute() {
      return { updated: await runDecaySweep() };
    },
    presentCall: () => ({ card: 'generic', title: 'Run salience decay sweep', kind: 'execute' }),
  }));
}
