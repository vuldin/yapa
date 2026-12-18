import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir, tmpdir, userInfo } from 'os';
import { join as pathJoin } from 'path';

// ---------------------------------------------------------------------------
// Static constants (not env-driven)
// ---------------------------------------------------------------------------

// Lifecycle constants
export const SALIENCE_START = 1.0;
export const SALIENCE_BOOST_ON_ACCESS = 0.1;
export const SALIENCE_FLOOR = 0.05;
export const SALIENCE_MAX = 5.0;
export const DECAY_INTERVAL_MS = 86400000; // 24 hours

// Document chunking
export const CHUNK_SIZE = 2000;
export const CHUNK_OVERLAP = 200;

// ---------------------------------------------------------------------------
// Config-driven values
// ---------------------------------------------------------------------------

export type CurationLLMProvider = 'fireworks' | 'openai' | 'anthropic' | 'ollama' | 'claude-cli';

export type WipStage = 'in_progress' | 'verifying';
export type WipCapMode = 'warn' | 'hard';
/** Per-collection, per-stage WIP caps. An absent collection or stage has no cap. */
export type WipCaps = Record<string, Partial<Record<WipStage, number>>>;

/**
 * Every env-driven YAPA setting, resolved once into an immutable snapshot.
 * Field names keep their historic SCREAMING_SNAKE shape so call sites read
 * exactly like the env vars they replace.
 */
export interface YapaConfig {
  // Local store root directory (the only storage backend).
  LOCAL_STORE_PATH: string;

  // Embedding cache directory (the in-process MiniLM model is fixed).
  /** Where the local embedder caches model weights (empty = library default). */
  MODEL_CACHE_DIR: string;
  // Auxiliary LLM provider credentials (curation/capture in MCP and Claude Code;
  // DSH routes auxiliary calls through the harness model instead).
  FIREWORKS_API_KEY: string;
  OPENAI_API_KEY: string;
  ANTHROPIC_API_KEY: string;
  OLLAMA_URL: string;

  // Lifecycle
  /** Per-day salience multiplier for episodic memories (semantic decay at its square root). */
  SALIENCE_DECAY_RATE: number;
  /** Days a copy archived after its owner deleted it on the remote database is kept here (memory/trash.ts). */
  DELETED_RETENTION_DAYS: number;
  /** Days your own compaction summaries are kept before the decay sweep archives them; 0 keeps them forever. */
  SESSION_SUMMARY_RETENTION_DAYS: number;
  /** Archive your own ordinary notes inactive this many days (0: never). */
  MEMORY_EXPIRY_DAYS: number;
  /** ...and only once their salience is below this. */
  MEMORY_EXPIRY_MAX_SALIENCE: number;
  SALIENCE_RANKING_WEIGHT: number;
  /** Only recall hits closer than this cosine distance count as "use" and boost salience. */
  SALIENCE_BOOST_MAX_DISTANCE: number;
  /** Automatic (per-prompt) recall leaves out memories below this salience; explicit recall still finds them. */
  RECALL_MIN_SALIENCE: number;
  /** Cap on boosts per memory per UTC day, so one busy session can't pin a memory at the max. */
  SALIENCE_MAX_BOOSTS_PER_DAY: number;
  /** Extra recall hits drawn from OTHER collections (cross-customer answers); 0 disables. */
  CROSS_COLLECTION_RESULTS: number;
  /** Cross-collection hits must be at least this close (stricter than in-scope hits). */
  CROSS_COLLECTION_MAX_DISTANCE: number;

  // Task management
  USERNAME: string;

  /**
   * The folder rules file (project roots, customers, folder → collection
   * entries): the only place they're set. See scope-file.ts.
   */
  SCOPE_FILE: string;

  // Contradiction detection
  CONTRADICTION_DISTANCE_THRESHOLD: number;
  /** Run the duplicate janitor in the background (Claude Code's MCP server, DSH). */
  JANITOR_ENABLED: boolean;
  /** Resolver calls per janitor run. */
  JANITOR_MAX_PAIRS: number;
  /** Model judgements per janitor run for automatic demotion of outdated memories (0 turns it off). */
  JANITOR_MAX_DEMOTIONS: number;
  JANITOR_INTERVAL_MS: number;
  CONTRADICTION_MAX_RESULTS: number;

  // Compaction
  COMPACTION_THRESHOLD: number;
  /** Open findings older than two days with no disposition at which task_next offers cleanup:findings even when tasks are ready. */
  FINDINGS_CLEANUP_THRESHOLD: number;
  /** Open tasks whose last review is older than this (or never reviewed) are candidates for cleanup:reconcile. */
  TASK_RECONCILE_AGE_DAYS: number;
  /** Open tasks named in one cleanup:reconcile batch. */
  TASK_RECONCILE_BATCH: number;
  /** Require the verifying lane and acceptance evidence to complete a task; false warns instead. */
  TASK_VERIFICATION_STRICT: boolean;
  /** Refuse completing an ordinary task while its dependencies are open; false warns instead. Program parents always refuse. */
  TASK_DEPENDENCY_STRICT: boolean;
  /**
   * Claim before work (vuldin-780): in a project with an active spec, a
   * file-changing tool first claims the session's admissible task. `warn`
   * (default) lets the tool run with a visible warning when no task can be
   * claimed; `off` disables the gate.
   */
  CLAIM_GATE: 'warn' | 'off';
  /** Collections that opted into denying file changes without a claim (`*` for all); others warn. */
  CLAIM_GATE_DENY: string[];
  /** Opt-in WIP caps by collection and stage (in_progress, verifying); absent means no cap. */
  WIP_CAPS: WipCaps;
  /** What an explicit claim over a configured WIP cap does: warn (default) or refuse. task_next always omits work. */
  WIP_CAP_MODE: WipCapMode;
  COMPACTION_MIN_GROUP_SIZE: number;
  COMPACTION_SIMILARITY_DISTANCE: number;
  /** Run the conservative findings sweep in the background (progress notes/superseded only). */
  FINDINGS_SWEEP_ENABLED: boolean;
  FINDINGS_SWEEP_INTERVAL_MS: number;
  FINDINGS_SWEEP_MIN_AGE_DAYS: number;
  FINDINGS_SWEEP_MAX_FINDINGS: number;
  /** Run automatic memory compaction in the background. */
  COMPACTION_AUTO_ENABLED: boolean;
  COMPACTION_AUTO_INTERVAL_MS: number;
  COMPACTION_AUTO_MAX_GROUPS: number;

  // Auxiliary LLM calls (capture, compaction, janitor, findings sweep, harvest)
  CURATION_LLM_PROVIDER: CurationLLMProvider;
  CURATION_MODEL: string;

  // Remote sync
  SYNC_ENABLED: boolean;
  /** File recording sync health for status lines and hooks (0600); '' = not recorded. */
  SYNC_HEALTH_FILE: string;
  /** Name the status line shows for the sync (e.g. the remote's name); default `yapa`. */
  /** Legacy name for REMOTE_NAME (the old status line name option). */
  STATUS_LABEL: string;
  /** What the team's sync remote is called: the status line shows `yapa@vX <-> NAME`. Empty: none. */
  REMOTE_NAME: string;
  /**
   * Set on the config one named remote's sync runs under (sync/remotes.ts):
   * that remote's name. Empty for the implicit single remote and outside a
   * remote's scope.
   */
  SYNC_REMOTE: string;
  /**
   * True when this machine has several remotes and each shared collection
   * syncs only to the remote it is assigned to (scope.json collection_remotes).
   * False with one remote: every shared collection syncs to it.
   */
  SYNC_ROUTED: boolean;
  /** Add YAPA's status line to Claude Code settings at session start (until the user removes it). */
  STATUSLINE: boolean;
  /** Check daily for a newer YAPA release. */
  UPDATE_CHECK: boolean;
  /** Where the newest release's manifest is read from. */
  UPDATE_SOURCE: string;
  /** Direct PostgreSQL+pgvector URL for remote sync. */
  SYNC_DATABASE_URL: string;
  SYNC_INTERVAL_MS: number;
  SYNC_SIMILARITY_THRESHOLD: number;
  /**
   * Stable id for this machine's install. Lets one user sync between their own
   * machines: pull skips only rows written by this user ON THIS DEVICE.
   * Empty = derived and persisted under DEVICE_ID_PATH on first use.
   */
  DEVICE_ID: string;
  DEVICE_ID_PATH: string;
  /** Where this machine notes which sessions hold leases, so hooks heartbeat only when there is something to renew. */
  LEASE_STATE_DIR: string;
  /**
   * Leases and counters served on this machine (sync/local-coordination.ts):
   * local-only collections, and every collection when sync is off. Also the
   * locks of the local store's read-modify-write paths.
   */
  LOCAL_COORD_DIR: string;
  /** Seconds of overlap re-read on each pull so mid-pull pushes are never skipped. */
  SYNC_PULL_OVERLAP_SECONDS: number;
  /** Debounce before a write-triggered push (0 disables push-on-write). */
  SYNC_PUSH_DEBOUNCE_MS: number;
  /**
   * Share one sync cycle per interval among every YAPA server on this machine
   * (a record and a lock beside SYNC_HEALTH_FILE). Off: each server syncs on
   * its own timer.
   */
  SYNC_COORDINATE: boolean;
  /**
   * PEM file with the database server's CA. Set: TLS with the server cert
   * verified against it. Unset: TLS without verification (warned), except
   * for localhost, which stays plaintext. A `sslmode` in the URL overrides.
   */
  SYNC_CA_CERT: string;

  // Harness hooks (Claude Code)
  /** Cap on the hook's pre-recall pull of the active collection. */
  HOOK_PULL_TIMEOUT_MS: number;
  /** The prompt hook skips its pull when any session pulled that collection this recently (0: always pull). */
  HOOK_PULL_WINDOW_MS: number;
  /** Session start's context budget, in characters (Claude Code shows the model hook context only up to 10,000). */
  SESSION_START_MAX_CHARS: number;

  // Response capture (per-turn aux-LLM extraction of durable findings)
  RESPONSE_CAPTURE: boolean;
  CAPTURE_MIN_CHARS: number;
  CAPTURE_MAX_MEMORIES: number;
  CAPTURE_MAX_SALIENCE: number;
  CAPTURE_DEDUPE_DISTANCE: number;
  /** Create tasks from concrete follow-up items the capture extractor sees. */
  CAPTURE_TASKS_ENABLED: boolean;
  CAPTURE_MAX_TASKS: number;
  /** Below this cosine distance a new task counts as the same work as an existing open task, in every creation path. */
  CAPTURE_TASK_DEDUPE_DISTANCE: number;
  /** Store the harness's context-compaction summary as an episodic memory. */
  CAPTURE_COMPACTION: boolean;
  /** Harvest each session summary's durable facts into ordinary memories (curation/harvest.ts). */
  SUMMARY_HARVEST_ENABLED: boolean;
  /** Summaries the background harvest job retries per run. */
  SUMMARY_HARVEST_MAX_PER_RUN: number;
  /** Summaries from before harvesting existed: `review` waits for `yapa memory harvest-summaries`; `auto` lets the job harvest them. */
  SUMMARY_HARVEST_BACKLOG: 'review' | 'auto';
  /** Push raw session summaries to the sync remote (off: they stay on this machine). */
  SYNC_SESSION_SUMMARIES: boolean;

  // Impact measurement (local, content-free metrics)
  /** Record local impact events (tokens, memory/task usage) under IMPACT_DIR. */
  IMPACT_ENABLED: boolean;
  /** Where the local impact ledger lives (monthly JSONL files). */
  IMPACT_DIR: string;
}

/** Split a comma/colon separated list, dropping blanks. */
function list(value: string): string[] {
  return value.split(/[,:]/).map(v => v.trim()).filter(Boolean);
}

/** Parse YAPA_WIP_CAPS, ignoring malformed entries rather than breaking task claims. */
function wipCaps(raw: string): WipCaps {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: WipCaps = {};
    for (const [collection, stages] of Object.entries(parsed)) {
      if (!collection.trim() || !stages || typeof stages !== 'object' || Array.isArray(stages)) continue;
      const entry: Partial<Record<WipStage, number>> = {};
      for (const stage of ['in_progress', 'verifying'] as const) {
        const limit = (stages as Record<string, unknown>)[stage];
        if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 0) entry[stage] = limit;
      }
      if (Object.keys(entry).length) out[collection] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

/** The scope file's path (the folder rules; see scope-file.ts). */
function scopeFile(env: Record<string, string | undefined>): string {
  return get(env, 'SCOPE_FILE', process.env.VITEST ? pathJoin(tmpdir(), `yapa-test-scope-${process.pid}.json`) : pathJoin(homedir(), '.local', 'share', 'yapa', 'scope.json'));
}

/**
 * Read `YAPA_<key>` first, then bare `<key>`, then the fallback. Empty strings
 * count as unset: Claude Code substitutes "" for plugin options the user never
 * configured, which must not override the defaults.
 */
function get(env: Record<string, string | undefined>, key: string, fallback: string = ''): string {
  const pick = (v: string | undefined) => (v === undefined || v === '' ? undefined : v);
  return pick(env[`YAPA_${key}`]) ?? pick(env[key]) ?? fallback;
}

function osUsername(): string {
  try {
    return userInfo().username || 'user';
  } catch {
    return 'user';
  }
}

/**
 * Resolve a full config snapshot from an environment mapping (defaults to
 * `process.env`). Pure: no module state, safe to call for tests or to build
 * an explicit config for a host (e.g. the DSH plugin).
 */
export function createConfig(env: Record<string, string | undefined> = process.env): YapaConfig {
  return {
    LOCAL_STORE_PATH: get(env, 'LOCAL_STORE_PATH', pathJoin(homedir(), '.local', 'share', 'yapa', 'store')),

    MODEL_CACHE_DIR: get(env, 'MODEL_CACHE_DIR', ''),
    FIREWORKS_API_KEY: get(env, 'FIREWORKS_API_KEY'),
    OPENAI_API_KEY: get(env, 'OPENAI_API_KEY'),
    ANTHROPIC_API_KEY: get(env, 'ANTHROPIC_API_KEY'),
    OLLAMA_URL: get(env, 'OLLAMA_URL', 'http://localhost:11434'),

    SALIENCE_DECAY_RATE: parseFloat(get(env, 'SALIENCE_DECAY_RATE', '0.98')),
    DELETED_RETENTION_DAYS: Math.max(0, Number(get(env, 'DELETED_RETENTION_DAYS', '30')) || 30),
    SESSION_SUMMARY_RETENTION_DAYS: ((v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : 90))(get(env, 'SESSION_SUMMARY_RETENTION_DAYS', '90')),
    MEMORY_EXPIRY_DAYS: ((v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : 180))(get(env, 'MEMORY_EXPIRY_DAYS', '180')),
    MEMORY_EXPIRY_MAX_SALIENCE: ((v: number) => (Number.isFinite(v) ? v : 0.2))(parseFloat(get(env, 'MEMORY_EXPIRY_MAX_SALIENCE', '0.2'))),
    // 0.15 on cosine distances keeps the historic balance of 0.3 on the 2x
    // squared-L2 distances legacy Chroma collections reported.
    SALIENCE_RANKING_WEIGHT: parseFloat(get(env, 'SALIENCE_RANKING_WEIGHT', '0.15')),
    SALIENCE_BOOST_MAX_DISTANCE: parseFloat(get(env, 'SALIENCE_BOOST_MAX_DISTANCE', '0.5')),
    RECALL_MIN_SALIENCE: parseFloat(get(env, 'RECALL_MIN_SALIENCE', '0.1')),
    SALIENCE_MAX_BOOSTS_PER_DAY: parseInt(get(env, 'SALIENCE_MAX_BOOSTS_PER_DAY', '3'), 10),
    CROSS_COLLECTION_RESULTS: parseInt(get(env, 'CROSS_COLLECTION_RESULTS', '2'), 10),
    CROSS_COLLECTION_MAX_DISTANCE: parseFloat(get(env, 'CROSS_COLLECTION_MAX_DISTANCE', '0.45')),

    // Bare USERNAME is deliberately not consulted: on Windows it's the OS login
    // already, and elsewhere it's often unset. Default = the OS login name.
    USERNAME: env.YAPA_USERNAME || osUsername(),

    SCOPE_FILE: scopeFile(env),

    CONTRADICTION_DISTANCE_THRESHOLD: parseFloat(get(env, 'CONTRADICTION_DISTANCE_THRESHOLD', '0.25')),
    JANITOR_ENABLED: get(env, 'JANITOR_ENABLED', 'true') !== 'false',
    JANITOR_MAX_PAIRS: Math.max(1, parseInt(get(env, 'JANITOR_MAX_PAIRS', '20'), 10) || 20),
    JANITOR_MAX_DEMOTIONS: Math.max(0, parseInt(get(env, 'JANITOR_MAX_DEMOTIONS', '20'), 10) || 0),
    JANITOR_INTERVAL_MS: Math.max(3_600_000, parseInt(get(env, 'JANITOR_INTERVAL_MS', '86400000'), 10) || 86_400_000),
    CONTRADICTION_MAX_RESULTS: parseInt(get(env, 'CONTRADICTION_MAX_RESULTS', '3'), 10),

    COMPACTION_THRESHOLD: parseInt(get(env, 'COMPACTION_THRESHOLD', '50'), 10),
    FINDINGS_CLEANUP_THRESHOLD: parseInt(get(env, 'FINDINGS_CLEANUP_THRESHOLD', '20'), 10),
    TASK_RECONCILE_AGE_DAYS: (() => {
      const n = parseInt(get(env, 'TASK_RECONCILE_AGE_DAYS', '14'), 10);
      return Number.isFinite(n) ? Math.max(0, n) : 14;
    })(),
    TASK_RECONCILE_BATCH: Math.max(1, parseInt(get(env, 'TASK_RECONCILE_BATCH', '10'), 10) || 10),
    TASK_VERIFICATION_STRICT: get(env, 'TASK_VERIFICATION_STRICT', 'false') === 'true',
    TASK_DEPENDENCY_STRICT: get(env, 'TASK_DEPENDENCY_STRICT', 'false') === 'true',
    CLAIM_GATE: get(env, 'CLAIM_GATE', 'warn').trim().toLowerCase() === 'off' ? 'off' : 'warn',
    CLAIM_GATE_DENY: get(env, 'CLAIM_GATE_DENY', '').split(',').map(s => s.trim()).filter(Boolean),
    WIP_CAPS: wipCaps(get(env, 'WIP_CAPS', '')),
    WIP_CAP_MODE: get(env, 'WIP_CAP_MODE', 'warn').trim().toLowerCase() === 'hard' ? 'hard' : 'warn',
    COMPACTION_MIN_GROUP_SIZE: parseInt(get(env, 'COMPACTION_MIN_GROUP_SIZE', '3'), 10),
    COMPACTION_SIMILARITY_DISTANCE: parseFloat(get(env, 'COMPACTION_SIMILARITY_DISTANCE', '0.30')),
    FINDINGS_SWEEP_ENABLED: get(env, 'FINDINGS_SWEEP_ENABLED', 'true') !== 'false',
    FINDINGS_SWEEP_INTERVAL_MS: Math.max(3_600_000, parseInt(get(env, 'FINDINGS_SWEEP_INTERVAL_MS', '86400000'), 10) || 86_400_000),
    FINDINGS_SWEEP_MIN_AGE_DAYS: (() => {
      const n = parseInt(get(env, 'FINDINGS_SWEEP_MIN_AGE_DAYS', '2'), 10);
      return Number.isFinite(n) ? Math.max(0, n) : 2;
    })(),
    FINDINGS_SWEEP_MAX_FINDINGS: Math.max(1, parseInt(get(env, 'FINDINGS_SWEEP_MAX_FINDINGS', '20'), 10) || 20),
    COMPACTION_AUTO_ENABLED: get(env, 'COMPACTION_AUTO_ENABLED', 'true') !== 'false',
    COMPACTION_AUTO_INTERVAL_MS: Math.max(3_600_000, parseInt(get(env, 'COMPACTION_AUTO_INTERVAL_MS', '86400000'), 10) || 86_400_000),
    COMPACTION_AUTO_MAX_GROUPS: Math.max(1, parseInt(get(env, 'COMPACTION_AUTO_MAX_GROUPS', '1'), 10) || 1),

    CURATION_LLM_PROVIDER: get(env, 'CURATION_LLM_PROVIDER', 'anthropic') as CurationLLMProvider,
    CURATION_MODEL: get(env, 'CURATION_MODEL', ''),

    SYNC_ENABLED: get(env, 'SYNC_ENABLED', 'false') === 'true',
    // Not recorded under vitest unless a test names a file: suites that fail
    // sync on purpose must not paint the developer's own status line red.
    SYNC_HEALTH_FILE: ((v: string) => (v === 'off' ? '' : v))(get(env, 'SYNC_HEALTH_FILE', process.env.VITEST ? '' : pathJoin(homedir(), '.local', 'share', 'yapa', 'sync-health.json'))),
    STATUS_LABEL: get(env, 'STATUS_LABEL', 'yapa').trim().slice(0, 32) || 'yapa',
    // The old option replaced the word yapa; any name it set other than yapa is the remote's.
    SYNC_REMOTE: '',
    SYNC_ROUTED: false,
    REMOTE_NAME: (get(env, 'REMOTE_NAME', '').trim()
      || ((l: string) => (l && l !== 'yapa' ? l : ''))(get(env, 'STATUS_LABEL', '').trim())).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 32),
    STATUSLINE: get(env, 'STATUSLINE', process.env.VITEST ? 'false' : 'true') !== 'false',
    UPDATE_CHECK: get(env, 'UPDATE_CHECK', process.env.VITEST ? 'false' : 'true') !== 'false',
    UPDATE_SOURCE: get(env, 'UPDATE_SOURCE', 'https://raw.githubusercontent.com/vuldin/yapa/main/plugin/.claude-plugin/plugin.json'),
    SYNC_DATABASE_URL: get(env, 'SYNC_DATABASE_URL', ''),
    SYNC_INTERVAL_MS: parseInt(get(env, 'SYNC_INTERVAL_MS', '300000'), 10), // 5 minutes
    SYNC_SIMILARITY_THRESHOLD: parseFloat(get(env, 'SYNC_SIMILARITY_THRESHOLD', '0.95')),
    DEVICE_ID: get(env, 'DEVICE_ID', ''),
    DEVICE_ID_PATH: get(env, 'DEVICE_ID_PATH', pathJoin(homedir(), '.local', 'share', 'yapa', 'device-id')),
    // Under vitest, never the developer's real lease markers and claim notices.
    LEASE_STATE_DIR: get(env, 'LEASE_STATE_DIR', process.env.VITEST ? pathJoin(tmpdir(), `yapa-test-leases-${process.pid}`) : pathJoin(homedir(), '.local', 'share', 'yapa', 'leases')),
    LOCAL_COORD_DIR: get(env, 'LOCAL_COORD_DIR', process.env.VITEST ? pathJoin(tmpdir(), `yapa-test-coord-${process.pid}`) : pathJoin(homedir(), '.local', 'share', 'yapa', 'coord')),
    SYNC_PULL_OVERLAP_SECONDS: parseInt(get(env, 'SYNC_PULL_OVERLAP_SECONDS', '120'), 10),
    SYNC_PUSH_DEBOUNCE_MS: parseInt(get(env, 'SYNC_PUSH_DEBOUNCE_MS', '2000'), 10),
    SYNC_COORDINATE: get(env, 'SYNC_COORDINATE', 'true') !== 'false',
    SYNC_CA_CERT: get(env, 'SYNC_CA_CERT', ''),

    HOOK_PULL_TIMEOUT_MS: parseInt(get(env, 'HOOK_PULL_TIMEOUT_MS', '4000'), 10),
    HOOK_PULL_WINDOW_MS: parseInt(get(env, 'HOOK_PULL_WINDOW_MS', '30000'), 10),
    SESSION_START_MAX_CHARS: Math.min(10_000, Math.max(1_000, parseInt(get(env, 'SESSION_START_MAX_CHARS', '9000'), 10) || 9_000)),

    RESPONSE_CAPTURE: get(env, 'RESPONSE_CAPTURE', 'true') !== 'false',
    CAPTURE_MIN_CHARS: parseInt(get(env, 'CAPTURE_MIN_CHARS', '280'), 10),
    CAPTURE_MAX_MEMORIES: parseInt(get(env, 'CAPTURE_MAX_MEMORIES', '3'), 10),
    CAPTURE_MAX_SALIENCE: parseFloat(get(env, 'CAPTURE_MAX_SALIENCE', '2.0')),
    CAPTURE_DEDUPE_DISTANCE: parseFloat(get(env, 'CAPTURE_DEDUPE_DISTANCE', '0.25')),
    CAPTURE_TASKS_ENABLED: get(env, 'CAPTURE_TASKS_ENABLED', 'true') !== 'false',
    CAPTURE_MAX_TASKS: (() => {
      const n = parseInt(get(env, 'CAPTURE_MAX_TASKS', '5'), 10);
      return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 5;
    })(),
    CAPTURE_TASK_DEDUPE_DISTANCE: parseFloat(get(env, 'CAPTURE_TASK_DEDUPE_DISTANCE', '0.05')),
    CAPTURE_COMPACTION: get(env, 'CAPTURE_COMPACTION', 'true') === 'true',
    SUMMARY_HARVEST_ENABLED: get(env, 'SUMMARY_HARVEST_ENABLED', 'true') !== 'false',
    SUMMARY_HARVEST_MAX_PER_RUN: Math.max(1, parseInt(get(env, 'SUMMARY_HARVEST_MAX_PER_RUN', '5'), 10) || 5),
    SUMMARY_HARVEST_BACKLOG: get(env, 'SUMMARY_HARVEST_BACKLOG', 'review').trim() === 'auto' ? 'auto' : 'review',
    SYNC_SESSION_SUMMARIES: get(env, 'SYNC_SESSION_SUMMARIES', 'false') === 'true',

    IMPACT_ENABLED: get(env, 'IMPACT_ENABLED', process.env.VITEST ? 'false' : 'true') !== 'false',
    IMPACT_DIR: get(env, 'IMPACT_DIR', process.env.VITEST
      ? pathJoin(tmpdir(), `yapa-test-impact-${process.pid}`)
      : pathJoin(homedir(), '.local', 'share', 'yapa', 'impact')),
  };
}

// ---------------------------------------------------------------------------
// Active-config holder
//
// Library code reads `getConfig()` at call time (never at module scope), so a
// host can install a resolved config before use — or replace it later (e.g.
// the DSH plugin applying hot-reloaded settings). Default: lazy env snapshot,
// which preserves the historic process.env behavior of the MCP server.
// ---------------------------------------------------------------------------

let active: YapaConfig | undefined;
let transform: ((config: YapaConfig) => YapaConfig) | undefined;

/**
 * Derive the installed config once more as it is installed: sync/remotes.ts
 * applies the named remotes from the folder-rules file this way, so every
 * host gets the same effective sync settings. While the transform runs,
 * getConfig() returns the config as given, so the transform may read it.
 */
export function installConfigTransform(fn: (config: YapaConfig) => YapaConfig): void {
  transform = fn;
}

function install(config: YapaConfig): YapaConfig {
  active = config;
  if (transform) active = transform(config);
  return active;
}

const scoped = new AsyncLocalStorage<YapaConfig>();

export function getConfig(): YapaConfig {
  return scoped.getStore() ?? active ?? install(createConfig());
}

/**
 * Run `fn` (and everything it awaits) under `config` instead of the installed
 * one: how one remote's sync, or an operation on one collection, sees that
 * remote's URL, username and health record while the rest of the process
 * keeps its own. The installed config is unchanged.
 */
export function withConfig<T>(config: YapaConfig, fn: () => T): T {
  return scoped.run(config, fn);
}

export function setConfig(config: YapaConfig): void {
  install(config);
}

/** Test hook: drop the installed config so the next read re-resolves env. */
export function resetConfig(): void {
  active = undefined;
}

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

export function getCurationModel(config: YapaConfig = getConfig()): string {
  if (config.CURATION_MODEL) return config.CURATION_MODEL;
  switch (config.CURATION_LLM_PROVIDER) {
    case 'fireworks': return 'accounts/fireworks/models/qwen3-30b-a3b-instruct';
    case 'openai': return 'gpt-4.1-mini';
    case 'anthropic': return 'claude-haiku-4-5-20251001';
    case 'ollama': return 'llama3.1';
    case 'claude-cli': return 'haiku';
    default: return '';
  }
}
