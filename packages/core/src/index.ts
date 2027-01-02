/**
 * @yapa/core — everything a host (MCP server, DSH plugin, CLI) needs:
 * memory, tasks, collections, journal, compaction, capture/curation,
 * sync, config.
 *
 * @module @yapa/core
 */

// Config: YapaConfig, createConfig, getConfig/setConfig/resetConfig, helpers,
// static lifecycle constants.
export * from './config.js';

// Document store port (embedded local store) + in-process embeddings.
export * from './store/index.js';
export * from './embeddings.js';
export * from './chunking.js';
export * from './lifecycle.js';
export * from './scope.js';
export * from './scope-file.js';
export * from './workspace-access.js';
export * from './workspace-grants.js';
export * from './metadata-adapter.js';
export * from './impact/index.js';

// Memory subsystem.
export * from './memory/store.js';
export * from './memory/recall.js';
export * from './memory/session-fence.js';
export * from './memory/reuse.js';
export * from './memory/forget.js';
export * from './memory/list.js';
export * from './memory/decay.js';
export * from './memory/compact.js';
export * from './memory/journal.js';
export * from './memory/filters.js';
export { SUMMARY_HEADER, HARVEST_DEVICE_KEY, normalizeSummaries, normalizeAllSummaries, harvestIsMine, pushMark, withoutSessionSummaries } from './memory/summaries.js';
export * from './sync/repush-hold.js';

// Tasks.
export * from './tasks/create.js';
export * from './tasks/ready-fields.js';
export * from './tasks/status.js';
export * from './tasks/migrate.js';
export * from './tasks/duplicates.js';
export * from './tasks/supervise.js';
export * from './tasks/claim-gate.js';
export * from './tasks/rule-gate.js';
export * from './tasks/release-gate.js';
export * from './tasks/list.js';
export * from './tasks/audit.js';
export * from './tasks/update.js';
export * from './tasks/claim.js';
export * from './tasks/claim-meta.js';
export * from './tasks/wip.js';
export * from './tasks/next.js';
export * from './tasks/person-gate.js';
export * from './tasks/person-blocked.js';
export * from './tasks/parent.js';
export * from './tasks/search.js';
export * from './tasks/delete.js';
export * from './tasks/dependencies.js';
export * from './tasks/dates.js';
export * from './tasks/recurrence.js';

// Project specs: built-in baseline, immutable revisions, active revision.
export * from './specs/index.js';

// Collections.
export * from './collections/manage.js';
export * from './collections/move.js';

// Capture/curation: response extractor (turn → memory candidates) + conflict
// resolver (candidate/pair → skip/add/supersede) + janitor sweep.
export * from './curation/extractor.js';
export * from './curation/resolver.js';
export * from './curation/janitor.js';
export * from './curation/demote.js';
export * from './curation/janitor-schedule.js';
export * from './curation/findings-sweep-schedule.js';
export * from './curation/compaction-schedule.js';
export * from './jobs.js';
export * from './curation/capture.js';
export * from './curation/candidates.js';
export * from './curation/harvest.js';
export * from './curation/harvest-schedule.js';
export * from './curation/provider.js';

// Remote sync (the remote PostgreSQL database, or a direct Postgres+pgvector database).
export * from './sync/index.js';
export * from './sync/on-write.js';
export * from './sync/backend.js';
export * from './sync/remotes.js';
export * from './sync/coordination.js';
export { createLocalCoordination, LocalCoordinationError, TASK_COUNTER_COLLECTION } from './sync/local-coordination.js';
export { LOCK_HOST, LockTimeoutError, lockFileFor, sweepLockDebris, withFileLock, withFileLockSync, writeJsonAtomic, type LockHolder, type LockOptions } from './fs-lock.js';
export * from './sync/shared-cycle.js';
export { PostgresBackend } from './sync/postgres-backend.js';
export * from './sync/pull.js';
export { isSyncableCollection, isReadOnlyDoc, assertWritable, looksPrivateButShared } from './sync/syncable.js';
export * from './sync/push.js';
export * from './sync/repush.js';
export * from './sync/deletes.js';
export * from './sync/sentinel.js';
export * from './sync/health.js';
export * from './sync/device.js';

export * from './memory/kinds.js';
export * from './memory/sweep.js';
export * from './memory/summary-retention.js';
export * from './memory/summary-state.js';
export * from './memory/expiry.js';
export * from './memory/owners.js';
export * from './memory/known-users.js';
export * from './memory/update.js';
export * from './memory/outdated.js';
export * from './memory/curatable.js';
export * from './memory/external.js';
export * from './memory/records-elsewhere.js';
export * from './memory/links.js';
export * from './tasks/waiting.js';
export * from './tasks/close.js';
export * from './tasks/integration-state.js';
export * from './tasks/integration.js';
export * from './tasks/restart.js';
export * from './tasks/completion-steps.js';
export * from './tasks/actions.js';
export * from './worktrees/git.js';
export * from './worktrees/registry.js';
export * from './worktrees/integration.js';
export * from './flows/workstream.js';
export * from './flows/change.js';
export * from './flows/classify.js';
export * from './flows/brief.js';
export * from './curation/follow-through.js';
export * from './curation/health.js';
export * from './update-check.js';
export * from './last-write.js';
export { withDocLock } from './doc-lock.js';
export * from './session-record.js';
export * from './memory/trash.js';
