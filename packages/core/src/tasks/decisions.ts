/**
 * Human-decision tasks (YAPA-FLOW-1).
 *
 * A decision that blocks work is carried by a task, not by a memory alone:
 * the decision task records the question, options, recommendation and owner
 * (`decision_needed`), blocked tasks depend on it, and the typed decision
 * memory stays the audit record. This module creates or reuses that task,
 * links the blocked tasks, and removes the old memory-only wait.
 *
 * @module @yapa/core/tasks/decisions
 */
import { getDocumentsByFilter, getDocumentsByIds, listCollections, patchDocument } from '../store/index.js';
import { withDocLock } from '../doc-lock.js';
import { metadataList } from '../metadata-adapter.js';
import { isOpenTyped } from '../memory/kinds.js';
import { isDecisionTask } from '../specs/admission.js';
import { addDependency } from './dependencies.js';
import { createTaskWithMetadata, type TaskDecisionNeeded, type TaskOptions } from './create.js';
import { isTaskClosed } from './status.js';
import { completeTask, updateTask } from './update.js';

interface LocatedDoc {
  id: string;
  content: string;
  collection: string;
  metadata: Record<string, any>;
}

export interface DecisionGateResult {
  /** The current decision memory (after following a superseded chain), when still open. */
  memoryId?: string;
  decisionTaskId?: string;
  /** True when this call created the decision task (false when it reused one). */
  createdTask?: boolean;
  linked: string[];
  skipped: string[];
  removedWaits: string[];
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

function decisionKey(d: Partial<TaskDecisionNeeded> | undefined): string {
  if (!d) return '';
  const options = Array.isArray(d.options) ? d.options.map(norm).sort() : [];
  return `${norm(d.question)}\u0000${norm(d.owner)}\u0000${options.join('\u0000')}`;
}

function decisionFromMemory(memory: LocatedDoc): TaskDecisionNeeded {
  const content = memory.content.trim();
  const first = content.split('\n').find(line => line.trim()) ?? '';
  const question = first.replace(/^#+\s*/, '').trim() || String(memory.metadata.question ?? 'Decision needed');
  return {
    question,
    options: metadataList(memory.metadata.options),
    ...(memory.metadata.recommendation ? { recommendation: String(memory.metadata.recommendation) } : {}),
    ...(memory.metadata.owner ? { owner: String(memory.metadata.owner) } : {}),
    context: content,
  };
}

async function findDoc(id: string, prefer?: string): Promise<LocatedDoc | null> {
  let names: string[] = [];
  try {
    names = (await listCollections()).map(c => c.name);
  } catch {
    // A store read for the preferred collection below still gets a chance.
  }
  const order = prefer ? [prefer, ...names.filter(n => n !== prefer)] : names;
  for (const collection of order) {
    const [doc] = await getDocumentsByIds(collection, [id]).catch(() => []);
    if (doc) return { id: doc.id, content: doc.content, collection, metadata: doc.metadata };
  }
  return null;
}

/** Locate a memory by its base id, including the first chunk of a multi-chunk memory. */
async function findMemoryDoc(id: string, prefer?: string): Promise<LocatedDoc | null> {
  const direct = await findDoc(id, prefer);
  if (direct?.metadata.type === 'memory') {
    return direct.metadata.parent_id ? { ...direct, id: String(direct.metadata.parent_id) } : direct;
  }
  const chunk = await findDoc(`${id}-0`, prefer);
  if (chunk?.metadata.type === 'memory') return { ...chunk, id: String(chunk.metadata.parent_id ?? id) };
  return null;
}

async function currentOpenDecisionMemory(id: string, prefer?: string): Promise<LocatedDoc | null> {
  let found = await findMemoryDoc(id, prefer);
  const seen = new Set<string>();
  for (let hops = 0; found?.metadata.archived === true && found.metadata.superseded_by && hops < 5; hops++) {
    const next = String(found.metadata.superseded_by);
    if (seen.has(next) || next === id) return null;
    seen.add(next);
    found = await findMemoryDoc(next, found.collection);
  }
  if (!found || found.metadata.type !== 'memory' || found.metadata.kind !== 'decision') return null;
  if (found.metadata.archived === true || !isOpenTyped(found.metadata)) return null;
  return found;
}

async function taskDocs(collection: string): Promise<LocatedDoc[]> {
  const docs = await getDocumentsByFilter(collection, { type: 'task' }, 20_000).catch(() => []);
  return docs.map(d => ({ id: d.id, content: d.content, collection, metadata: d.metadata }));
}

/** Find an open human-decision task in `collection` by its audit memory or decision content. */
export async function findOpenDecisionTask(
  collection: string,
  query: { memoryId?: string; question?: string; options?: string[]; owner?: string },
): Promise<LocatedDoc | null> {
  const key = query.question ? decisionKey({ question: query.question, options: query.options ?? [], owner: query.owner }) : '';
  for (const doc of await taskDocs(collection)) {
    if (doc.metadata.archived === true || isTaskClosed(doc.metadata) || !isDecisionTask(doc.metadata)) continue;
    const decision = doc.metadata.decision_needed as TaskDecisionNeeded;
    if (query.memoryId && decision.memory_id === query.memoryId) return doc;
    if (key && decisionKey(decision) === key) return doc;
  }
  return null;
}

/** A spec-conflict or baseline-change memory is already an explicit human-decision gate on the blocked task. */
function explicitSpecDecision(memory: LocatedDoc): boolean {
  const tags = metadataList(memory.metadata.tags);
  return tags.includes('spec-conflict') || tags.includes('spec-baseline-change');
}

function gateTargetsMemory(metadata: Record<string, any>, memoryId: string): boolean {
  const gate = metadata.spec_gate;
  return !!gate && typeof gate === 'object' && gate.kind === 'human-decision' && gate.target === memoryId;
}

function decisionTaskOptions(memory: LocatedDoc, decision: TaskDecisionNeeded): TaskOptions {
  const owner = decision.owner?.trim();
  const tags = ['decision', 'needs-human'];
  if (owner) tags.push(`needs:${owner}`);
  const notes = [
    'A person must decide this; linked work waits on this task. The decision memory is the audit record.',
    owner ? `Owner: ${owner}` : '',
    decision.recommendation ? `Recommendation: ${decision.recommendation}` : '',
    decision.options.length ? `Options:\n${decision.options.map(o => `- ${o}`).join('\n')}` : '',
    decision.context ? `Context:\n${decision.context}` : '',
    `Audit record: ${memory.id}`,
  ].filter(Boolean).join('\n\n');
  return {
    status: 'pending',
    priority: 'medium',
    tags,
    notes,
    value: `A person decides: ${decision.question}`,
    acceptance: decision.recommendation
      ? `The person's choice is recorded (recommendation: ${decision.recommendation}); linked tasks can proceed.`
      : 'The person\'s choice is recorded; linked tasks can proceed.',
    size_hint: '<= 0.5 day',
    memory_ids: [memory.id],
    decision_needed: { ...decision, memory_id: memory.id },
    created_by_actor: 'agent',
  };
}

async function withdrawWaitAndLink(taskId: string, collection: string, waitIds: string[], memoryId: string): Promise<string[]> {
  return withDocLock(collection, taskId, async () => {
    const [doc] = await getDocumentsByIds(collection, [taskId]);
    if (!doc) return [];
    const waits = metadataList(doc.metadata.waits_on);
    const removed = waits.filter(id => waitIds.includes(id));
    const left = waits.filter(id => !waitIds.includes(id));
    const memories = metadataList(doc.metadata.memory_ids);
    const patch: Record<string, any> = {};
    if (removed.length) patch.waits_on = left.length ? left : null;
    if (!memories.includes(memoryId)) patch.memory_ids = [...memories, memoryId];
    if (Object.keys(patch).length) await patchDocument(collection, taskId, patch);
    return removed;
  });
}

/**
 * Ensure the open decision memory has a human-decision task, and make the
 * given tasks depend on it instead of waiting on the memory. Idempotent.
 */
export async function ensureDecisionTaskForMemory(
  memoryId: string,
  opts: { collection?: string; taskIds?: string[]; waitIds?: string[] } = {},
): Promise<DecisionGateResult> {
  const result: DecisionGateResult = { linked: [], skipped: [], removedWaits: [] };
  const memory = await currentOpenDecisionMemory(memoryId, opts.collection);
  if (!memory || explicitSpecDecision(memory)) return result;
  result.memoryId = memory.id;
  const decision = decisionFromMemory(memory);
  const taskIds = [...new Set(opts.taskIds ?? metadataList(memory.metadata.task_ids))];

  const decisionTask = await withDocLock(memory.collection, '__decision_task__', async () => {
    const existing = await findOpenDecisionTask(memory.collection, {
      memoryId: memory.id,
      ...decision,
    });
    if (existing) return { ...existing, created: false };
    const byContent = await findOpenDecisionTask(memory.collection, decision);
    if (byContent) return { ...byContent, created: false };
    const created = await createTaskWithMetadata(
      decision.question,
      decisionTaskOptions(memory, decision),
      memory.collection,
      { allowDuplicate: true },
    );
    return { id: created.id, content: decision.question, collection: created.collection, metadata: created.metadata, created: true };
  });
  result.decisionTaskId = decisionTask.id;
  result.createdTask = decisionTask.created;
  if (!metadataList(decisionTask.metadata.memory_ids).includes(memory.id)) {
    await withDocLock(decisionTask.collection, decisionTask.id, async () => {
      const [doc] = await getDocumentsByIds(decisionTask.collection, [decisionTask.id]);
      if (!doc) return;
      const ids = metadataList(doc.metadata.memory_ids);
      if (!ids.includes(memory.id)) await patchDocument(decisionTask.collection, decisionTask.id, { memory_ids: [...ids, memory.id] });
    });
    decisionTask.metadata.memory_ids = [...metadataList(decisionTask.metadata.memory_ids), memory.id];
  }

  const waitIds = new Set(opts.waitIds ?? [memoryId]);
  for (const taskId of taskIds) {
    if (taskId === decisionTask.id) continue;
    const task = await findDoc(taskId, memory.collection);
    if (!task || task.metadata.type !== 'task') {
      result.skipped.push(taskId);
      continue;
    }
    const blockedMetadata = task.metadata;
    if (blockedMetadata.archived === true || blockedMetadata.read_only === true || isTaskClosed(blockedMetadata)
        || gateTargetsMemory(blockedMetadata, memory.id) || gateTargetsMemory(blockedMetadata, memoryId)) {
      result.skipped.push(taskId);
      continue;
    }
    const deps = metadataList(blockedMetadata.depends_on);
    try {
      if (!deps.includes(decisionTask.id)) await addDependency(task.id, decisionTask.id);
    } catch {
      result.skipped.push(taskId);
      continue;
    }
    result.linked.push(taskId);
    const removed = await withdrawWaitAndLink(task.id, task.collection, [...waitIds], memory.id).catch(() => []);
    result.removedWaits.push(...removed);
  }
  return result;
}

/**
 * Turn waits on a decision memory into a dependency on its decision task.
 * Spec-conflict/human-decision gates keep their memory target.
 */
export async function migrateDecisionWaitsForTask(taskId: string, collection: string): Promise<boolean> {
  const task = await findDoc(taskId, collection);
  if (!task || task.metadata.type !== 'task' || isTaskClosed(task.metadata)) return false;
  let changed = false;
  for (const wait of metadataList(task.metadata.waits_on)) {
    const memory = await currentOpenDecisionMemory(wait, collection);
    if (!memory || explicitSpecDecision(memory)) continue;
    if (gateTargetsMemory(task.metadata, memory.id) || gateTargetsMemory(task.metadata, wait)) continue;
    const result = await ensureDecisionTaskForMemory(wait, {
      collection,
      taskIds: [taskId],
      waitIds: [wait],
    });
    if (result.decisionTaskId && result.linked.includes(taskId)) changed = true;
  }
  return changed;
}

/**
 * Close a human-decision task through the normal verification lane once a
 * person's choice has been recorded (for example from a chat answer that
 * follow-through judged). A no-op when the task is not a decision task or is
 * already closed.
 */
export async function settleDecisionTask(
  taskId: string,
  evidence: string,
  opts: { session?: string } = {},
): Promise<boolean> {
  const task = await findDoc(taskId);
  if (!task || task.metadata.type !== 'task' || !isDecisionTask(task.metadata) || isTaskClosed(task.metadata)) return false;
  const ctx = { actor: 'supervisor' as const, ...(opts.session ? { session: opts.session } : {}) };
  await updateTask(taskId, { status: 'verifying', evidence }, ctx);
  await completeTask(taskId, undefined, ctx, {}, { evidence });
  return true;
}

/** Settle the open decision task whose audit memory a turn just answered. */
export async function settleDecisionTaskForMemory(
  memoryId: string,
  evidence: string,
  prefer?: string,
  opts: { session?: string } = {},
): Promise<boolean> {
  let memory = await findMemoryDoc(memoryId, prefer);
  const collection = memory?.collection ?? prefer;
  if (!collection) return false;
  const candidates = new Set<string>([memoryId, ...(memory ? [memory.id] : [])]);
  for (let hops = 0; memory?.metadata.archived === true && memory.metadata.superseded_by && hops < 5; hops++) {
    const next = String(memory.metadata.superseded_by);
    candidates.add(next);
    memory = await findMemoryDoc(next, memory.collection);
    if (memory) candidates.add(memory.id);
    else break;
  }
  for (const id of candidates) {
    const task = await findOpenDecisionTask(collection, { memoryId: id });
    if (task) return settleDecisionTask(task.id, evidence, opts);
  }
  return false;
}
