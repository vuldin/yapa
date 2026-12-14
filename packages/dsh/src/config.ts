/**
 * Plugin configuration and resolution into a core `YapaConfig`.
 *
 * Resolution order (lowest to highest precedence):
 *   1. environment (`YAPA_*` / bare env vars, via `createConfig`)
 *   2. the `yapa` row's `config:` (profile patch; the native Plugins form
 *      edits it, and an ordinary field change restarts the plugin)
 *
 * @module yapa/config
 */
import z from '@deepseek-ai/schemastery';
import { createConfig, importLegacyScope, type YapaConfig } from '@yapa/core';

/** User-facing plugin configuration (the `yapa` cordis row's config). */
export interface Config {
  /** Storage backend: 'chroma' (ChromaDB server) or 'local' (embedded JSON store, no server). */
  storage?: 'chroma' | 'local';
  /** Root directory for the embedded store (default: ~/.local/share/yapa/store). */
  localStorePath?: string;
  /** ChromaDB base URL. */
  chromaUrl?: string;
  /** Username used for task ID prefixes. */
  username?: string;
  /** Embedding provider selection (chromadb = in-process MiniLM, zero-config). */
  embeddingProvider?: 'chromadb' | 'fireworks' | 'openai' | 'voyage' | 'ollama';
  embeddingModel?: string;
  fireworksApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  voyageApiKey?: string;
  ollamaUrl?: string;
  /** Remote sync (PostgreSQL + pgvector). */
  syncEnabled?: boolean;
  syncDatabaseUrl?: string;
  /** Sync API served as an MCP tool (wins over syncDatabaseUrl), and the command printing its bearer token. */
  syncMcpUrl?: string;
  syncMcpTokenCmd?: string;
  syncMcpTool?: string;
  syncIntervalMs?: number;
  /** Optional name for the team's sync remote (sets REMOTE_NAME); when absent the Session panel shows "configured". */
  remoteName?: string;
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  projectRoots?: string[];
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  customers?: string[];
  /** @deprecated Moved into the scope file once, then ignored (yapa_scope). */
  collectionMap?: string[];
  /** Inject semantic recall into prompt assembly on new human prompts. */
  injectRecall?: boolean;
  /** Inject open tasks into prompt assembly once per scope per session. */
  injectTasks?: boolean;
  /** Number of memories recalled per injection. */
  recallResults?: number;
  /** Hard cap on injected context size. */
  maxContextBytes?: number;
  /** Consolidate journal drafts when a session is disposed. */
  autoJournalConsolidate?: boolean;
  /** Run the salience decay sweep on plugin activation (if due). */
  decayOnStartup?: boolean;
  /** Provider route for auxiliary LLM calls (curation/synthesis/judge). Default: harness default model. */
  auxProvider?: string;
  /** Model for auxiliary LLM calls. Default: harness default model. */
  auxModel?: string;
  /**
   * Reasoning effort for auxiliary LLM calls. Default `off`: extraction,
   * follow-through and curation need JSON, not deliberation, and a reasoning
   * budget can consume the whole output cap and return no text. Set a route
   * value (`low`, `high`, `max`) if the aux model rejects `off`.
   */
  auxReasoningEffort?: 'default' | 'off' | 'low' | 'high' | 'max';
  /** Bridge due-dated tasks into schedule_create reminders (when the schedule plugin is loaded). */
  scheduleBridge?: boolean;
  /** Store harness compaction summaries as memories before history is replaced. */
  captureCompaction?: boolean;
  /** Run the aux-LLM extractor over each completed turn and auto-store durable findings. */
  captureResponses?: boolean;
  /** Minimum combined user+assistant characters in a turn before extraction runs. */
  captureMinChars?: number;
  /** Hard cap on memories auto-stored per turn. */
  captureMaxMemories?: number;
  /** Salience ceiling for auto-captured memories (agent-stored memories are uncapped). */
  captureMaxSalience?: number;
  /** Below this cosine distance, an extracted candidate goes to the conflict resolver. */
  captureDedupeDistance?: number;
  /** Run the daily contradiction sweep over existing memories (conservative resolver). */
  janitorEnabled?: boolean;
  /** Expose the 18 ML-ops tools (curation/buckets/system-prompt/training/eval/adapter). Default off — operator workflow, not daily agent surface. */
  trainingPipeline?: boolean;
  /** Max duplicate pairs judged per janitor sweep. */
  janitorMaxPairs?: number;
  /** Run the conservative findings sweep daily (progress notes/superseded only). */
  findingsSweepEnabled?: boolean;
  /** Run automatic memory compaction daily when a collection is over the threshold. */
  autoCompaction?: boolean;
  /** Create tasks from concrete follow-up items seen by turn capture. */
  captureTasksEnabled?: boolean;
  /** Max tasks created from one captured turn (overflow is kept as a note). */
  captureMaxTasks?: number;
  /** Track the session's work automatically: create/claim tasks, close completed work, record a ledger. */
  taskSupervisor?: boolean;
  /** Schedule an unattended weekly task-backlog reconciliation session per project workspace (when the schedule service is available). */
  taskReconcileSchedule?: boolean;
  /** Harvest each session summary's durable facts into memories (YAPA_SUMMARY_HARVEST_ENABLED). */
  summaryHarvestEnabled?: boolean;
  /** Summaries from before harvesting: 'review' (default) or 'auto' (YAPA_SUMMARY_HARVEST_BACKLOG). */
  summaryHarvestBacklog?: 'review' | 'auto';
  /** Push raw session summaries to the sync remote (YAPA_SYNC_SESSION_SUMMARIES). */
  syncSessionSummaries?: boolean;
  /** Render promoted system-prompt memories as a live prompt section. */
  promotedSection?: boolean;
  /** Register the `yapa-standup`, `yapa-work` and `yapa-reconcile` skills. */
  standupSkill?: boolean;
  /** Gate destructive/costly yapa_* tools behind the harness approval prompt (ask-mode sessions). */
  approvalGate?: boolean;
}

export const Config: z<Config> = z.object({
  storage: z.union([z.const('chroma'), z.const('local')]),
  localStorePath: z.string(),
  chromaUrl: z.string(),
  username: z.string(),
  embeddingProvider: z.union([
    z.const('chromadb'), z.const('fireworks'), z.const('openai'),
    z.const('voyage'), z.const('ollama'),
  ]),
  embeddingModel: z.string(),
  fireworksApiKey: z.string().role('secret'),
  openaiApiKey: z.string().role('secret'),
  anthropicApiKey: z.string().role('secret'),
  voyageApiKey: z.string().role('secret'),
  ollamaUrl: z.string(),
  syncEnabled: z.boolean(),
  syncDatabaseUrl: z.string().role('secret'),
  syncMcpUrl: z.string(),
  syncMcpTokenCmd: z.string(),
  syncMcpTool: z.string(),
  syncIntervalMs: z.number(),
  remoteName: z.string(),
  projectRoots: z.array(z.string()),
  customers: z.array(z.string()),
  collectionMap: z.array(z.string()),
  injectRecall: z.boolean(),
  injectTasks: z.boolean(),
  recallResults: z.number(),
  maxContextBytes: z.number(),
  autoJournalConsolidate: z.boolean(),
  decayOnStartup: z.boolean(),
  auxProvider: z.string(),
  auxModel: z.string(),
  auxReasoningEffort: z.union([z.const('default'), z.const('off'), z.const('low'), z.const('high'), z.const('max')]),
  scheduleBridge: z.boolean(),
  captureCompaction: z.boolean(),
  captureResponses: z.boolean(),
  captureMinChars: z.number(),
  captureMaxMemories: z.number(),
  captureMaxSalience: z.number(),
  captureDedupeDistance: z.number(),
  janitorEnabled: z.boolean(),
  trainingPipeline: z.boolean(),
  janitorMaxPairs: z.number(),
  findingsSweepEnabled: z.boolean(),
  autoCompaction: z.boolean(),
  captureTasksEnabled: z.boolean(),
  captureMaxTasks: z.number(),
  taskSupervisor: z.boolean(),
  taskReconcileSchedule: z.boolean(),
  summaryHarvestEnabled: z.boolean(),
  summaryHarvestBacklog: z.union([z.const('review'), z.const('auto')]),
  syncSessionSummaries: z.boolean(),
  promotedSection: z.boolean(),
  standupSkill: z.boolean(),
  approvalGate: z.boolean(),
});

/** Defaults for the plugin's own (non-core) knobs. */
export const PLUGIN_DEFAULTS = {
  injectRecall: true,
  injectTasks: true,
  recallResults: 3,
  maxContextBytes: 6000,
  autoJournalConsolidate: true,
  decayOnStartup: true,
  scheduleBridge: true,
  captureCompaction: true,
  captureResponses: true,
  captureMinChars: 280,
  captureMaxMemories: 3,
  captureMaxSalience: 2.0,
  captureDedupeDistance: 0.25,
  auxReasoningEffort: 'off',
  janitorEnabled: true,
  trainingPipeline: false,
  janitorMaxPairs: 20,
  findingsSweepEnabled: true,
  autoCompaction: true,
  captureTasksEnabled: true,
  captureMaxTasks: 5,
  taskSupervisor: true,
  taskReconcileSchedule: true,
  promotedSection: true,
  standupSkill: true,
  approvalGate: true,
};

/** Resolved runtime view: the core config plus plugin-only knobs. */
export interface ResolvedConfig {
  core: YapaConfig;
  injectRecall: boolean;
  injectTasks: boolean;
  recallResults: number;
  maxContextBytes: number;
  autoJournalConsolidate: boolean;
  decayOnStartup: boolean;
  scheduleBridge: boolean;
  captureCompaction: boolean;
  captureResponses: boolean;
  captureMinChars: number;
  captureMaxMemories: number;
  captureMaxSalience: number;
  captureDedupeDistance: number;
  auxReasoningEffort: string;
  janitorEnabled: boolean;
  janitorMaxPairs: number;
  findingsSweepEnabled: boolean;
  autoCompaction: boolean;
  captureTasksEnabled: boolean;
  captureMaxTasks: number;
  taskSupervisor: boolean;
  taskReconcileSchedule: boolean;
  trainingPipeline: boolean;
  promotedSection: boolean;
  standupSkill: boolean;
  approvalGate: boolean;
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
  const envBase = createConfig();
  // The old folder settings move into the scope file once, then are ignored.
  if (merged.projectRoots || merged.customers || merged.collectionMap) {
    importLegacyScope({ project_roots: merged.projectRoots, customers: merged.customers, collection_map: merged.collectionMap }, envBase.SCOPE_FILE);
  }
  const core: YapaConfig = {
    ...envBase,
    // The plugin's default store is the embedded one (no server). An explicit
    // YAPA_STORAGE env var still wins over the built-in default; the cordis
    // row / settings beat both via the merge above.
    STORAGE: merged.storage ?? (process.env.YAPA_STORAGE ? envBase.STORAGE : 'local'),
    ...(merged.localStorePath !== undefined && { LOCAL_STORE_PATH: merged.localStorePath }),
    ...(merged.chromaUrl !== undefined && { CHROMA_URL: merged.chromaUrl }),
    ...(merged.username !== undefined && { USERNAME: merged.username }),
    ...(merged.embeddingProvider !== undefined && { EMBEDDING_PROVIDER: merged.embeddingProvider }),
    ...(merged.embeddingModel !== undefined && { EMBEDDING_MODEL: merged.embeddingModel }),
    ...(merged.fireworksApiKey !== undefined && { FIREWORKS_API_KEY: merged.fireworksApiKey }),
    ...(merged.openaiApiKey !== undefined && { OPENAI_API_KEY: merged.openaiApiKey }),
    ...(merged.anthropicApiKey !== undefined && { ANTHROPIC_API_KEY: merged.anthropicApiKey }),
    ...(merged.voyageApiKey !== undefined && { VOYAGE_API_KEY: merged.voyageApiKey }),
    ...(merged.ollamaUrl !== undefined && { OLLAMA_URL: merged.ollamaUrl }),
    ...(merged.syncEnabled !== undefined && { SYNC_ENABLED: merged.syncEnabled }),
    ...(merged.syncDatabaseUrl !== undefined && { SYNC_DATABASE_URL: merged.syncDatabaseUrl }),
    ...(merged.syncMcpUrl !== undefined && { SYNC_MCP_URL: merged.syncMcpUrl.trim() }),
    ...(merged.syncMcpTokenCmd !== undefined && { SYNC_MCP_TOKEN_CMD: merged.syncMcpTokenCmd }),
    ...(merged.syncMcpTool !== undefined && { SYNC_MCP_TOOL: merged.syncMcpTool.trim() }),
    ...(merged.syncIntervalMs !== undefined && { SYNC_INTERVAL_MS: merged.syncIntervalMs }),
    ...(merged.remoteName !== undefined && { REMOTE_NAME: merged.remoteName.trim() }),
    ...(merged.trainingPipeline !== undefined && { TRAINING_PIPELINE: merged.trainingPipeline }),
    ...(merged.summaryHarvestEnabled !== undefined && { SUMMARY_HARVEST_ENABLED: merged.summaryHarvestEnabled }),
    ...(merged.summaryHarvestBacklog !== undefined && { SUMMARY_HARVEST_BACKLOG: merged.summaryHarvestBacklog === 'auto' ? 'auto' as const : 'review' as const }),
    ...(merged.syncSessionSummaries !== undefined && { SYNC_SESSION_SUMMARIES: merged.syncSessionSummaries }),
  };
  return {
    core,
    injectRecall: merged.injectRecall ?? PLUGIN_DEFAULTS.injectRecall,
    injectTasks: merged.injectTasks ?? PLUGIN_DEFAULTS.injectTasks,
    recallResults: merged.recallResults ?? PLUGIN_DEFAULTS.recallResults,
    maxContextBytes: merged.maxContextBytes ?? PLUGIN_DEFAULTS.maxContextBytes,
    autoJournalConsolidate: merged.autoJournalConsolidate ?? PLUGIN_DEFAULTS.autoJournalConsolidate,
    decayOnStartup: merged.decayOnStartup ?? PLUGIN_DEFAULTS.decayOnStartup,
    scheduleBridge: merged.scheduleBridge ?? PLUGIN_DEFAULTS.scheduleBridge,
    captureCompaction: merged.captureCompaction ?? PLUGIN_DEFAULTS.captureCompaction,
    captureResponses: merged.captureResponses ?? PLUGIN_DEFAULTS.captureResponses,
    captureMinChars: merged.captureMinChars ?? PLUGIN_DEFAULTS.captureMinChars,
    captureMaxMemories: merged.captureMaxMemories ?? PLUGIN_DEFAULTS.captureMaxMemories,
    captureMaxSalience: merged.captureMaxSalience ?? PLUGIN_DEFAULTS.captureMaxSalience,
    captureDedupeDistance: merged.captureDedupeDistance ?? PLUGIN_DEFAULTS.captureDedupeDistance,
    auxReasoningEffort: merged.auxReasoningEffort ?? PLUGIN_DEFAULTS.auxReasoningEffort,
    janitorEnabled: merged.janitorEnabled ?? PLUGIN_DEFAULTS.janitorEnabled,
    trainingPipeline: merged.trainingPipeline ?? PLUGIN_DEFAULTS.trainingPipeline,
    janitorMaxPairs: merged.janitorMaxPairs ?? PLUGIN_DEFAULTS.janitorMaxPairs,
    findingsSweepEnabled: merged.findingsSweepEnabled ?? envBase.FINDINGS_SWEEP_ENABLED,
    autoCompaction: merged.autoCompaction ?? envBase.COMPACTION_AUTO_ENABLED,
    captureTasksEnabled: merged.captureTasksEnabled ?? envBase.CAPTURE_TASKS_ENABLED,
    captureMaxTasks: merged.captureMaxTasks ?? envBase.CAPTURE_MAX_TASKS,
    taskSupervisor: merged.taskSupervisor ?? PLUGIN_DEFAULTS.taskSupervisor,
    taskReconcileSchedule: merged.taskReconcileSchedule ?? PLUGIN_DEFAULTS.taskReconcileSchedule,
    promotedSection: merged.promotedSection ?? PLUGIN_DEFAULTS.promotedSection,
    standupSkill: merged.standupSkill ?? PLUGIN_DEFAULTS.standupSkill,
    approvalGate: merged.approvalGate ?? PLUGIN_DEFAULTS.approvalGate,
  };
}
