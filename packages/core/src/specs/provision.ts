import { installBaselineProjectSpec, type ProjectSpecRevision } from './store.js';

/**
 * Whether a collection is a project space that receives the project spec.
 * YAPA's current project unit is its project-scoped collection: every named
 * collection except the cross-cutting `global` scope (and internal `__*`
 * documents' collections). A future explicit project registry can narrow this
 * without changing callers.
 */
export function isProjectScopedCollection(collection: string | null | undefined): boolean {
  const name = collection?.trim();
  if (!name || name === 'global' || name.startsWith('__')) return false;
  return true;
}

/**
 * Make sure a project has its initial spec copy. This is the automatic
 * introduction path: safe for every project-resolution call, idempotent, and
 * skipped for global/unscoped work. It never refreshes an existing copy.
 * Returns null when the collection is not a project scope.
 */
export async function ensureProjectSpec(collection: string): Promise<ProjectSpecRevision | null> {
  if (!isProjectScopedCollection(collection)) return null;
  return (await installBaselineProjectSpec(collection)).revision;
}
