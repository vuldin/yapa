/**
 * Plugin configuration and resolution into a core `YapaConfig`.
 *
 * Resolution order (lowest to highest precedence):
 *   1. environment (`YAPA_*` / bare env vars, via `createConfig`)
 *   2. the `yapa` row's `config:` (profile patch; the Configuration section on
 *      the YAPA Plugins page edits it, and an ordinary field change restarts the plugin)
 *
 * @module yapa/config
 */
import z from '@deepseek-ai/schemastery';
import { createConfig, importLegacyScope, recordImpact, type YapaConfig } from '@yapa/core';
import { SETTING_FIELDS } from './client/settings-model.js';

/** Row options removed when the local store became the only storage path. */
const RETIRED_STORAGE_KEYS = [
  'storage', 'localStorePath', 'chromaUrl', 'embeddingProvider', 'embeddingModel',
  'ollamaUrl', 'fireworksApiKey', 'openaiApiKey', 'voyageApiKey',
] as const;

/** Environment options from the same removed storage/embedding configuration. */
const RETIRED_STORAGE_ENV = [
  'YAPA_STORAGE', 'YAPA_CHROMA_URL', 'YAPA_EMBEDDING_PROVIDER', 'YAPA_EMBEDDING_MODEL',
  'YAPA_VOYAGE_API_KEY',
] as const;

/** Row options removed when capture, recall and the approval gate became always-on. */
const RETIRED_ALWAYS_ON_KEYS = [
  'captureResponses', 'captureCompaction', 'captureMaxSalience', 'captureDedupeDistance',
  'injectRecall', 'approvalGate',
] as const;

/** Row options removed when maintenance became always-on. */
const RETIRED_MAINTENANCE_KEYS = [
  'janitorEnabled', 'janitorMaxPairs', 'findingsSweepEnabled', 'autoCompaction',
  'autoJournalConsolidate', 'decayOnStartup', 'summaryHarvestEnabled', 'summaryHarvestBacklog',
] as const;

/** Row options removed when auxiliary LLM calls moved fully to the harness route. */
const RETIRED_ADVANCED_KEYS = [
  'auxProvider', 'auxModel', 'auxReasoningEffort', 'anthropicApiKey',
] as const;

/** Row options removed in favor of the single tasksEnabled master switch. */
const RETIRED_TASK_KEYS = [
  'injectTasks', 'scheduleBridge', 'captureTasksEnabled', 'captureMaxTasks',
  'taskSupervisor', 'taskReconcileSchedule', 'standupSkill',
] as const;

/** Row options removed with the sync-over-MCP transport. */
const RETIRED_SYNC_MCP_KEYS = ['syncMcpUrl', 'syncMcpTokenCmd', 'syncMcpTool'] as const;

/** User-facing plugin configuration (the `yapa` cordis row's config). */
export interface Config {
  /** Username used for task ID prefixes. */
  username?: string;
  /** Remote sync (PostgreSQL + pgvector). */
  syncEnabled?: boolean;
  syncDatabaseUrl?: string;
  syncIntervalMs?: number;
  /** Optional name for the team's sync remote (sets REMOTE_NAME) for YAPA's other status surfaces. */
  remoteName?: string;
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  projectRoots?: string[];
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  customers?: string[];
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  collectionMap?: string[];
  /** Enable YAPA durable tasks: tools, skills, waiting, supervisor, schedules, routes and task rules. */
  tasksEnabled?: boolean;
  /** Require the verifying lane and acceptance evidence before a done completion (YAPA_TASK_VERIFICATION_STRICT; default true). */
  taskVerificationStrict?: boolean;
  /** Number of memories recalled per injection. */
  recallResults?: number;
  /** Hard cap on injected context size. */
  maxContextBytes?: number;
  /** Minimum combined user+assistant characters in a turn before extraction runs. */
  captureMinChars?: number;
  /** Hard cap on memories auto-stored per turn. */
  captureMaxMemories?: number;
  /** Push raw session summaries to the sync remote (YAPA_SYNC_SESSION_SUMMARIES). */
  syncSessionSummaries?: boolean;
}

export const Config: z<Config> = z.object({
  username: z.string(),
  syncEnabled: z.boolean(),
  syncDatabaseUrl: z.string().role('secret'),
  syncIntervalMs: z.number(),
  remoteName: z.string(),
  projectRoots: z.array(z.string()),
  customers: z.array(z.string()),
  collectionMap: z.array(z.string()),
  tasksEnabled: z.boolean(),
  taskVerificationStrict: z.boolean(),
  recallResults: z.number(),
  maxContextBytes: z.number(),
  captureMinChars: z.number(),
  captureMaxMemories: z.number(),
  syncSessionSummaries: z.boolean(),
});

/** Defaults for the plugin's own (non-core) knobs. */
export const PLUGIN_DEFAULTS = {
  tasksEnabled: true,
  recallResults: 3,
  maxContextBytes: 6000,
  captureMinChars: 280,
  captureMaxMemories: 3,
};

const SETTING_FIELDS_BY_KEY = new Map(SETTING_FIELDS.map(field => [field.key, field]));
const TELEMETRY_SETTING_KEYS = new Set(SETTING_FIELDS.filter(field => field.kind !== 'secret').map(field => field.key));

/** Record which user-facing settings differ from their defaults (keys only, never values or secret fields). */
export function recordActiveSettings(plugin: Config, settings?: Partial<Config>): void {
  const sources = new Map<string, Set<string>>();
  for (const [source, layer] of [['row', plugin], ['settings', settings]] as const) {
    if (!layer) continue;
    for (const key of Object.keys(layer)) {
      if (!TELEMETRY_SETTING_KEYS.has(key)) continue;
      const value = (layer as Record<string, unknown>)[key];
      if (value === undefined) continue;
      const field = SETTING_FIELDS_BY_KEY.get(key);
      // Env-derived fields have no single built-in default; presence in the row is the override.
      if (field && !field.envDerived && field.defaultValue !== undefined && value === field.defaultValue) continue;
      const set = sources.get(key) ?? new Set<string>();
      set.add(source);
      sources.set(key, set);
    }
  }
  for (const [key, set] of sources) {
    recordImpact({ kind: 'settings.active', key, source: [...set].join('+') });
  }
}

/** Resolved runtime view: the core config plus plugin-only knobs. */
export interface ResolvedConfig {
  core: YapaConfig;
  tasksEnabled: boolean;
  recallResults: number;
  maxContextBytes: number;
  captureMinChars: number;
  captureMaxMemories: number;
}

/**
 * Merge env → plugin config → settings override into one resolved view.
 * Any field left undefined at every layer falls back to the env-derived
 * (or built-in) default.
 */
export function resolveConfig(plugin: Config, settings?: Partial<Config>): ResolvedConfig {
  const merged: Config = { ...plugin, ...Object.fromEntries(
    Object.entries(settings ?? {}).filter(([, v]) => v !== undefined),
  ) };
  const retired = new Set<string>();
  for (const layer of [plugin as Record<string, unknown>, (settings ?? {}) as Record<string, unknown>]) {
    for (const key of RETIRED_STORAGE_KEYS) {
      if (layer[key] !== undefined && layer[key] !== '') retired.add(key);
    }
  }
  for (const key of RETIRED_STORAGE_ENV) {
    if (process.env[key] !== undefined && process.env[key] !== '') retired.add(key);
  }
  if (retired.size) {
    process.stderr.write(
      `[yapa] ignoring removed storage/embedding options (${[...retired].join(', ')}): `
      + 'the embedded local store and in-process MiniLM are the only path; data in an old ChromaDB store is not read. '
      + 'Remove them from the yapa row and environment.\n',
    );
  }
  const alwaysOn = new Set<string>();
  for (const layer of [plugin as Record<string, unknown>, (settings ?? {}) as Record<string, unknown>]) {
    for (const key of RETIRED_ALWAYS_ON_KEYS) {
      if (layer[key] !== undefined) alwaysOn.add(key);
    }
  }
  if (alwaysOn.size) {
    process.stderr.write(
      `[yapa] ignoring removed always-on options (${[...alwaysOn].join(', ')}): `
      + 'capture, recall and the approval gate are always on; remove them from the yapa row.\n',
    );
  }
  const retiredMaintenance = new Set<string>();
  const retiredAdvanced = new Set<string>();
  for (const layer of [plugin as Record<string, unknown>, (settings ?? {}) as Record<string, unknown>]) {
    for (const key of RETIRED_MAINTENANCE_KEYS) {
      if (layer[key] !== undefined) retiredMaintenance.add(key);
    }
    for (const key of RETIRED_ADVANCED_KEYS) {
      if (layer[key] !== undefined) retiredAdvanced.add(key);
    }
  }
  if (retiredMaintenance.size) {
    process.stderr.write(
      `[yapa] ignoring removed maintenance options (${[...retiredMaintenance].join(', ')}): `
      + 'maintenance jobs are always on with their defaults; remove them from the yapa row.\n',
    );
  }
  if (retiredAdvanced.size) {
    process.stderr.write(
      `[yapa] ignoring removed advanced options (${[...retiredAdvanced].join(', ')}): `
      + 'auxiliary calls use the harness default model route; remove them from the yapa row.\n',
    );
  }
  const retiredTask = new Set<string>();
  for (const layer of [plugin as Record<string, unknown>, (settings ?? {}) as Record<string, unknown>]) {
    for (const key of RETIRED_TASK_KEYS) {
      if (layer[key] !== undefined) retiredTask.add(key);
    }
  }
  if (retiredTask.size) {
    process.stderr.write(
      `[yapa] ignoring removed task options (${[...retiredTask].join(', ')}): `
      + 'tasksEnabled is now the single switch for all task features. The old captureMaxTasks value is not carried over: set YAPA_CAPTURE_MAX_TASKS to keep a custom limit (default 5). Remove the retired fields from the yapa row.\n',
    );
  }
  const retiredSyncMcp = new Set<string>();
  for (const layer of [plugin as Record<string, unknown>, (settings ?? {}) as Record<string, unknown>]) {
    for (const key of RETIRED_SYNC_MCP_KEYS) {
      if (layer[key] !== undefined) retiredSyncMcp.add(key);
    }
  }
  if (retiredSyncMcp.size) {
    process.stderr.write(
      `[yapa] ignoring removed sync-over-MCP options (${[...retiredSyncMcp].join(', ')}): `
      + 'sync uses the HTTP service or direct PostgreSQL; remove them from the yapa row.\n',
    );
  }
  const envBase = createConfig();
  // The old folder settings move into the scope file once, then are ignored.
  if (merged.projectRoots || merged.customers || merged.collectionMap) {
    importLegacyScope({ project_roots: merged.projectRoots, customers: merged.customers, collection_map: merged.collectionMap }, envBase.SCOPE_FILE);
  }
  const core: YapaConfig = {
    ...envBase,
    ...(merged.username !== undefined && { USERNAME: merged.username }),
    ...(merged.syncEnabled !== undefined && { SYNC_ENABLED: merged.syncEnabled }),
    ...(merged.syncDatabaseUrl !== undefined && { SYNC_DATABASE_URL: merged.syncDatabaseUrl }),
    ...(merged.syncIntervalMs !== undefined && { SYNC_INTERVAL_MS: merged.syncIntervalMs }),
    ...(merged.remoteName !== undefined && { REMOTE_NAME: merged.remoteName.trim() }),
    ...(merged.syncSessionSummaries !== undefined && { SYNC_SESSION_SUMMARIES: merged.syncSessionSummaries }),
    ...(merged.taskVerificationStrict !== undefined && { TASK_VERIFICATION_STRICT: merged.taskVerificationStrict }),
  };
  return {
    core,
    tasksEnabled: merged.tasksEnabled ?? PLUGIN_DEFAULTS.tasksEnabled,
    recallResults: merged.recallResults ?? PLUGIN_DEFAULTS.recallResults,
    maxContextBytes: merged.maxContextBytes ?? PLUGIN_DEFAULTS.maxContextBytes,
    captureMinChars: merged.captureMinChars ?? PLUGIN_DEFAULTS.captureMinChars,
    captureMaxMemories: merged.captureMaxMemories ?? PLUGIN_DEFAULTS.captureMaxMemories,
  };
}
