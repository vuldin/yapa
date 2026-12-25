/**
 * Whether a task is blocked on a person: the shared rule the session panel
 * and the agent queues use to decide who must act next.
 *
 * The view-shaped subject is deliberately structural so both a DSH task view
 * and the queue's metadata adapter can feed the same function.
 */
export interface PersonGateSubject {
  id: string;
  paused?: boolean;
  blockedNextActor?: string;
  tags?: readonly string[];
  specGate?: {
    kind?: string;
    nextActor?: string;
    target?: string;
  };
  specChangeRequest?: {
    publishedRevisionId?: string;
  };
  waitsOn?: readonly string[];
  dependsOn?: readonly string[];
}

/**
 * True when a person must move this task, directly or through an open
 * dependency or spec-change target. `openWaitIds` are the decision/question
 * ids that are still open; dependency graphs are looked up in `byId`.
 */
export function taskNeedsPerson(
  subject: PersonGateSubject,
  openWaitIds: ReadonlySet<string>,
  byId?: ReadonlyMap<string, PersonGateSubject>,
  seen: Set<string> = new Set(),
): boolean {
  if (seen.has(subject.id)) return false;
  seen.add(subject.id);
  if (subject.paused && subject.blockedNextActor !== 'agent') return true;
  const tags = subject.tags ?? [];
  if (tags.includes('needs-human') || tags.some(tag => tag.startsWith('needs:'))) return true;
  if (subject.specGate?.nextActor === 'human') return true;
  // A spec change is published only with a person's approval, so a task
  // sitting behind one needs a person even when the next drafting step is an
  // agent's (YAPA-QUALITY-1, YAPA-TASK-STATE-1).
  if (subject.specGate?.kind === 'spec-change') return true;
  if (subject.specChangeRequest && !subject.specChangeRequest.publishedRevisionId) return true;
  if ((subject.waitsOn ?? []).some(id => openWaitIds.has(id))) return true;
  for (const id of subject.dependsOn ?? []) {
    const dependency = byId?.get(id);
    if (dependency && taskNeedsPerson(dependency, openWaitIds, byId, seen)) return true;
  }
  return false;
}
