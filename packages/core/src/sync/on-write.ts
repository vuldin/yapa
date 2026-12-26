/**
 * Tools whose successful call changes syncable state. Hosts schedule the
 * debounced remote push after one of these resolves, so a write reaches the
 * remote within seconds instead of on the next background sync tick.
 *
 * Names are the bare MCP names; DSH tools carry a `yapa_` prefix and match
 * after it is stripped.
 */
export const SYNC_ON_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Memories and curation.
  'memory_store', 'memory_update', 'memory_forget', 'compaction_apply', 'journal_consolidate',
  'janitor_now', 'memory_expire', 'memory_harvest_summaries', 'memory_sweep_findings',
  // Tasks and the state-dependent action surface.
  'task_create', 'task_update', 'task_complete', 'task_close', 'task_delete',
  'task_add_dependency', 'task_remove_dependency', 'task_next', 'act',
  // Collections, trash and project specs.
  'collection_merge', 'trash', 'spec_propose', 'spec_publish', 'spec_request',
]);

/** True when a tool (bare MCP name or DSH `yapa_` name) mutates syncable state. */
export function isSyncOnWriteTool(name: string): boolean {
  return SYNC_ON_WRITE_TOOL_NAMES.has(name.startsWith('yapa_') ? name.slice('yapa_'.length) : name);
}
