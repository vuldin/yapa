/**
 * @yapa/core — everything a host (MCP server, DSH plugin, CLI) needs:
 * memory, tasks, collections, journal, compaction, curation, buckets,
 * training/eval, sync, config.
 *
 * @module @yapa/core
 */

// Config: YapaConfig, createConfig, getConfig/setConfig/resetConfig, helpers,
// static lifecycle constants, provider types.
export * from './config.js';

// Document store port (ChromaDB adapter by default; embedded local store when
// configured) + embeddings. Chroma-specific health detection stays explicit.
export * from './store/index.js';
export { detectChromaVersion } from './chroma.js';
export * from './embeddings.js';
export * from './chunking.js';
export * from './lifecycle.js';
export * from './scope.js';
export * from './scope-file.js';
export * from './metadata-adapter.js';

// Memory subsystem.
export * from './memory/store.js';
export * from './memory/recall.js';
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
export * from './tasks/status.js';
export * from './tasks/duplicates.js';
export * from './tasks/supervise.js';
export * from './tasks/list.js';
export * from './tasks/update.js';
export * from './tasks/claim.js';
export * from './tasks/claim-meta.js';
export * from './tasks/next.js';
export * from './tasks/search.js';
export * from './tasks/delete.js';
export * from './tasks/dependencies.js';
export * from './tasks/dates.js';
export * from './tasks/recurrence.js';

// Collections.
export * from './collections/manage.js';
export * from './collections/move.js';

// Curation (LLM classifier) + response extractor (turn → memory candidates)
// + conflict resolver (candidate/pair → skip/add/supersede) + janitor sweep.
export * from './curation/index.js';
export * from './curation/classifier.js';
export * from './curation/extractor.js';
export * from './curation/resolver.js';
export * from './curation/janitor.js';
export * from './curation/janitor-schedule.js';
export * from './curation/findings-sweep-schedule.js';
export * from './curation/compaction-schedule.js';
export * from './jobs.js';
export * from './curation/capture.js';
export * from './curation/candidates.js';
export * from './curation/harvest.js';
export * from './curation/harvest-schedule.js';
export * from './curation/provider.js';
export * from './curation/prompts.js';

// Bucket routing (system-prompt companion + training manifest).
export * from './buckets/index.js';
export * from './buckets/artifacts.js';
export * from './buckets/router.js';
export * from './buckets/system-prompt.js';
export * from './buckets/training-manifest.js';

// Remote sync (the YAPA sync service, or a direct Postgres+pgvector database).
export * from './sync/index.js';
export * from './sync/backend.js';
export * from './sync/coordination.js';
export { createLocalCoordination, LocalCoordinationError, TASK_COUNTER_COLLECTION } from './sync/local-coordination.js';
export { LockTimeoutError, lockFileFor, sweepLockDebris, withFileLock, withFileLockSync, writeJsonAtomic, type LockHolder, type LockOptions } from './fs-lock.js';
export * from './sync/shared-cycle.js';
export { HttpBackend, IdTokenProvider, ServiceError } from './sync/http-backend.js';
export { PostgresBackend } from './sync/postgres-backend.js';
export * from './sync/pull.js';
export { isSyncableCollection, isReadOnlyDoc, assertWritable, looksPrivateButShared } from './sync/syncable.js';
export * from './sync/push.js';
export * from './sync/repush.js';
export * from './sync/deletes.js';
export * from './sync/sentinel.js';
export * from './sync/health.js';
export * from './sync/device.js';

// Training / eval / promotion.
export * from './training/index.js';
export * from './training/backend.js';
export * from './training/eval.js';
export * from './training/fireworks.js';
export * from './training/holdout.js';
export * from './training/inference.js';
export * from './training/judge.js';
export * from './training/promotion.js';
export * from './training/registry.js';
export * from './training/synthesis.js';
export * from './training/verification.js';
export * from './memory/kinds.js';
export * from './memory/sweep.js';
export * from './memory/summary-retention.js';
export * from './memory/summary-state.js';
export * from './memory/expiry.js';
export * from './memory/owners.js';
export * from './memory/known-users.js';
export * from './memory/update.js';
export * from './memory/curatable.js';
export * from './memory/external.js';
export * from './memory/records-elsewhere.js';
export * from './memory/links.js';
export * from './tasks/waiting.js';
export * from './tasks/close.js';
export * from './curation/follow-through.js';
export * from './curation/health.js';
export * from './update-check.js';
export * from './last-write.js';
export { withDocLock } from './doc-lock.js';
export * from './session-record.js';
export * from './memory/trash.js';
