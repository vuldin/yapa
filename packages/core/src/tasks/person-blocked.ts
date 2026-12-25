/**
 * The shared human-gate classification for a collection's open tasks.
 *
 * The session panel, the ready queue and the panel's Start route all ask
 * whether a person must move a task before an agent may. This helper builds
 * the same person-gate subjects the queue builds and returns the blocked ids,
 * so a card action or a direct start cannot bypass the classification.
 */
import type { ProjectSpecRevision } from '../specs/store.js';
import { getActiveProjectSpec, getProjectSpecHead } from '../specs/store.js';
import { taskSpecSurfaceView } from '../specs/surface.js';
import { getDocumentsByFilter } from '../store/index.js';
import { metadataList } from '../metadata-adapter.js';
import { openWaits } from './close.js';
import { isTaskClosed, isTaskPaused } from './status.js';
import { isUpcoming } from './recurrence.js';
import { taskNeedsPerson, type PersonGateSubject } from './person-gate.js';

/** Ids of the collection's open tasks whose next step belongs to a person. */
export async function personBlockedTaskIds(collection: string): Promise<Set<string>> {
  const docs = await getDocumentsByFilter(collection, { type: 'task' }, 5000);
  const nowS = Math.floor(Date.now() / 1000);
  const open = docs.filter(d => d.metadata?.archived !== true
    && !isTaskClosed(d.metadata)
    && !isUpcoming(d.metadata, nowS));

  let activeSpec: ProjectSpecRevision | null = null;
  let specHeadCreatedAt: number | undefined;
  try {
    activeSpec = await getActiveProjectSpec(collection);
    if (activeSpec) specHeadCreatedAt = (await getProjectSpecHead(collection))?.createdAt;
  } catch {
    activeSpec = null;
  }

  // An unreadable wait counts as open, the panel's own rule: never let an
  // unanswered decision look settled just because its read failed.
  const openWaitIds = new Set<string>();
  for (const d of open) {
    const listed = metadataList(d.metadata?.waits_on);
    if (!listed.length) continue;
    const waits = await openWaits(d.metadata ?? {}, collection).catch(() => null);
    if (!waits) {
      for (const id of listed) openWaitIds.add(id);
      continue;
    }
    for (const wait of waits) {
      openWaitIds.add(wait.id);
      if (!listed.includes(wait.id)) for (const id of listed) openWaitIds.add(id);
    }
  }

  const subjects = new Map<string, PersonGateSubject>();
  for (const d of open) {
    const specView = taskSpecSurfaceView(d.metadata, activeSpec, { headCreatedAt: specHeadCreatedAt });
    const rawRequest = d.metadata?.spec_change_request;
    const request = rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest)
      ? { publishedRevisionId: typeof rawRequest.publishedRevisionId === 'string' ? rawRequest.publishedRevisionId : undefined }
      : undefined;
    subjects.set(d.id, {
      id: d.id,
      paused: isTaskPaused(d.metadata),
      ...(typeof d.metadata?.blockedNextActor === 'string' ? { blockedNextActor: d.metadata.blockedNextActor } : {}),
      tags: metadataList(d.metadata?.tags),
      ...(specView.gate
        ? {
          specGate: {
            kind: specView.gate.kind,
            nextActor: specView.gate.next_actor,
            ...(specView.gate.target ? { target: specView.gate.target } : {}),
          },
        }
        : {}),
      ...(request ? { specChangeRequest: request } : {}),
      waitsOn: metadataList(d.metadata?.waits_on),
      dependsOn: metadataList(d.metadata?.depends_on),
    });
  }

  const blocked = new Set<string>();
  for (const d of open) {
    if (taskNeedsPerson(subjects.get(d.id)!, openWaitIds, subjects)) blocked.add(d.id);
  }
  return blocked;
}
