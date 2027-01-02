/**
 * YAPA — Memory & Task assistant as a native DeepSeek Harness plugin.
 *
 * Namespace plugin (named exports, no default export), matching the cordis
 * loader contract: `name` + `inject` + `Config` + `apply`. Lifecycle is
 * effect-scoped: disposal unregisters every tool, the prompt sections, the
 * pre-step injector, skills, and background timers.
 *
 * Install (see packages/dsh/install.md): the package declares a `dsh.bundle`
 * patch, so `dsh plugin add @vuldin/yapa` (or a local `link:`) inserts its own
 * `yapa` row. Configuration is that row's `config:`; the Configuration section
 * directly on the YAPA Plugins page edits it through an authenticated Host
 * route, and an ordinary field change restarts the plugin, re-running `apply`.
 * `YAPA_*` environment variables stay the lowest
 * configuration layer.
 *
 * @module yapa
 */
import type { Context } from '@deepseek-ai/cordis';
// Pull the cordis Context augmentations for the services this plugin uses.
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-user-approval';
import { getConfig, setConfig, readScopeSettings, remoteUrlEnv, setRemoteUrlSecret, setStore, createLocalStore, isSyncConfigured, recordImpact, refreshSyncHealthNames, migrateLegacyTaskStages } from '@yapa/core';
import { Config, recordActiveSettings, resolveConfig } from './config.js';
import { VERSION } from './version.js';
import { SETTING_FIELDS } from './client/settings-model.js';
import { registerTools } from './tools.js';
import { registerAdvancedTools } from './tools-advanced.js';
import { registerMaintenanceTools } from './tools-maintenance.js';
import { registerInjector } from './injector.js';
import { registerLifecycle } from './lifecycle.js';
import { installLlmBridge } from './llm-bridge.js';
import { registerSkills } from './skills.js';
import { registerScheduleBridge } from './schedule-bridge.js';
import { registerTaskReconcileSchedule } from './reconcile-schedule.js';
import { registerImpactDigestSchedule } from './impact-schedule.js';
import { registerCompactionCapture } from './compaction-capture.js';
import { registerResponseCapture } from './response-capture.js';
import { TaskSupervisor } from './task-supervisor.js';
import { FlowRouter } from './flow-router.js';
import { FlowEnforcer } from './flow-enforcement.js';
import { SessionWorktreeManager } from './session-worktree.js';
import { registerFlowGoalGate } from './flow-goal-gate.js';
import { registerApprovalGate } from './approval-gate.js';
import { registerWorkspaceAccessGate } from './workspace-access-gate.js';
import { registerStatusRoute } from './status.js';
import { registerSettingsRoute } from './settings-route.js';
import { credentialsOf, migratePlaintextSyncUrl, resolveSyncUrl, SYNC_URL_REF, type CredentialsLike } from './sync-secret.js';
import { registerTaskStartRoute } from './task-start-route.js';
import { registerTaskReviewRoute } from './task-review-route.js';
import { registerTaskSpecChangeRoute } from './task-spec-change-route.js';
import { registerSpecRoute } from './spec-route.js';
import { registerSpecPublish } from './spec-publish.js';
import { SpecRecovery } from './spec-recovery.js';
import { registerActionGate } from './action-gate.js';
import { registerImpact } from './impact.js';
import { verifyHostBuildOnStartup } from './host-verification.js';
import { RULES_SECTION_NAME, RULES_SECTION_ORDER, rulesText } from './rules.js';

export { Config } from './config.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'yapa';

/**
 * Services required by this plugin (all composed by dsh-base). Background
 * timers use effect-scoped native intervals, and the agents service is
 * optional lookup, so neither is a hard activation requirement.
 */
export const inject = ['tools', 'systemPrompt', 'settings', 'sessions', 'llm', 'skills', 'approval'];

/** The named remotes in the folder rules, or none when they can't be read. */
function safeRemotes(): Array<{ name: string; username: string }> {
  try {
    return readScopeSettings().remotes ?? [];
  } catch {
    return [];
  }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  // --- Config resolution: env → cordis row ------------------------------------
  // The row config is static for this activation; the native configuration
  // form restarts the plugin for ordinary fields, which re-runs apply.
  const resolved = resolveConfig(config);
  // The config as the row and environment give it; the installed one also
  // carries the named remotes from the folder rules (core sync/remotes.ts).
  let rawCore = resolved.core;
  setConfig(rawCore);
  resolved.core = getConfig();
  const toolNames = new Set<string>();
  // Keep the shared health record's remote name/disabled state current before
  // the Session panel or a status tool reads it (the Claude hooks do the same).
  refreshSyncHealthNames(isSyncConfigured(resolved.core), resolved.core.SYNC_HEALTH_FILE);
  const getResolved = () => resolved;
  const getConfigValues = () => config;

  // --- Storage: the embedded local store is the only path --------------------
  setStore(createLocalStore(resolved.core.LOCAL_STORE_PATH));
  // One-time compatibility conversion for pre-stage `blocked` rows. Idempotent;
  // paused rows keep their reason and stage, and nothing runs on a timer.
  if (resolved.tasksEnabled) {
    try {
      const migrated = await migrateLegacyTaskStages({ apply: true });
      if (migrated.entries.length) {
        (ctx as any).logger?.('yapa')?.info?.(`Migrated ${migrated.entries.length} legacy blocked task row(s) to stage + pause`);
      }
    } catch (error) {
      (ctx as any).logger?.('yapa')?.warn?.(`Legacy task migration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const verification = await verifyHostBuildOnStartup();
      if (verification.closed.length) {
        const verified = verification.comparison === 'dev-checkout' && verification.devCheckout
          ? `development checkout ${verification.devCheckout}`
            + `${verification.devCommit ? ` at HEAD ${verification.devCommit}` : ''}`
            + `${verification.devProfile ? ` (DSH profile ${verification.devProfile})` : ''}`
          : `installed build ${verification.installedCommit}`;
        (ctx as any).logger?.('yapa')?.info?.(
          `YAPA host startup verified the ${verified} and closed restart task(s) ${verification.closed.join(', ')}`,
        );
      }
      if (['loaded-build-mismatch', 'unverified', 'no-install-state'].includes(verification.status) && verification.open.length) {
        const details = verification.errors?.length
          ? `; ${verification.errors.map(error => `${error.taskId}: ${error.reason}`).join('; ')}`
          : '';
        const fallback = verification.comparison === 'dev-checkout'
          ? `the loaded development checkout ${verification.devCheckout ?? verification.loadedBuild ?? 'unknown'}`
            + `${verification.devCommit ? ` at HEAD ${verification.devCommit}` : ''}`
            + `${verification.devProfile ? ` (DSH profile ${verification.devProfile})` : ''}`
            + ' did not verify the open restart task(s)'
          : 'the loaded build does not match the installed release or the installed release does not contain the merge';
        (ctx as any).logger?.('yapa')?.warn?.(
          `YAPA host startup left restart task(s) open (${verification.open.join(', ') || 'none'}): `
          + `${verification.reason ?? fallback}${details}`,
        );
      }
    } catch (error) {
      (ctx as any).logger?.('yapa')?.warn?.(`YAPA host startup verification failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // --- Model-facing surface ---------------------------------------------------
  registerTools(ctx, resolved.tasksEnabled, name => toolNames.add(name));
  registerMaintenanceTools(ctx, getResolved, name => toolNames.add(name));
  registerAdvancedTools(ctx, name => toolNames.add(name));
  ctx.systemPrompt.section({
    name: RULES_SECTION_NAME,
    order: RULES_SECTION_ORDER,
    text: rulesText(resolved.tasksEnabled),
  });
  registerSkills(ctx, getResolved);

  // --- Harness integrations ---------------------------------------------------
  installLlmBridge(ctx);
  const sessionWorktrees = new SessionWorktreeManager(ctx);
  sessionWorktrees.register();
  const flowRouter = resolved.tasksEnabled ? new FlowRouter(ctx, getResolved) : undefined;
  flowRouter?.register();
  let supervisor: TaskSupervisor | undefined;
  const flowEnforcer = resolved.tasksEnabled && flowRouter
    ? new FlowEnforcer(ctx, getResolved, flowRouter, sessionId => supervisor?.activeTaskId(sessionId))
    : undefined;
  flowEnforcer?.register();
  if (resolved.tasksEnabled) registerFlowGoalGate(ctx, getResolved);
  if (resolved.tasksEnabled) registerActionGate(ctx, getResolved);
  if (resolved.tasksEnabled) {
    registerScheduleBridge(ctx, getResolved);
    registerTaskReconcileSchedule(ctx, getResolved);
    registerImpactDigestSchedule(ctx, getResolved);
  }
  registerCompactionCapture(ctx, getResolved);
  supervisor = resolved.tasksEnabled ? new TaskSupervisor(ctx, getResolved, flowRouter) : undefined;
  supervisor?.register();
  registerResponseCapture(ctx, getResolved, supervisor);
  registerApprovalGate(ctx);
  if (resolved.tasksEnabled) registerWorkspaceAccessGate(ctx, getResolved);
  registerStatusRoute(ctx, getResolved);
  // --- The sync URL is a secret: the Host credential store holds it -----------
  // The credentials service is not guaranteed to be up when apply runs (it
  // wasn't at the first restart: ctx.get found nothing), so it is taken when
  // the Host provides it (ctx.inject below); until then only the environment.
  let credentials: CredentialsLike | undefined = credentialsOf(ctx);
  // A URL still in the row (or a user override) is used as is until it moves
  // into the store; moving it edits the row, which restarts the plugin.
  const rowUrl = typeof config.syncDatabaseUrl === 'string' && config.syncDatabaseUrl.trim() ? config.syncDatabaseUrl : undefined;
  let refreshSyncUrl: () => Promise<void> = async () => {};
  let refreshRemoteSecrets: () => Promise<void> = async () => {};
  const secrets: { credentials?: CredentialsLike; secretChanged: () => Promise<void> } = {
    credentials,
    secretChanged: async () => { await refreshRemoteSecrets(); await refreshSyncUrl(); },
  };
  registerSettingsRoute(ctx, getConfigValues, secrets);
  if (resolved.tasksEnabled) {
    registerTaskStartRoute(ctx);
    registerTaskReviewRoute(ctx);
    registerTaskSpecChangeRoute(ctx);
    registerSpecRoute(ctx);
    const log = (message: string) => {
      const logger = (ctx as any).logger?.('yapa');
      if (typeof logger?.warn === 'function') logger.warn(message);
      else process.stderr.write(`[yapa-spec-recovery] ${message}\n`);
    };
    const specRecovery = new SpecRecovery(ctx, { log });
    registerSpecPublish(ctx, name => toolNames.add(name), undefined, undefined, undefined, { recovery: specRecovery });
    void specRecovery.resumeOnStartup().catch(error => {
      log(`startup recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  registerImpact(ctx);
  recordActiveSettings(config);
  recordImpact({ kind: 'settings.available', keys: SETTING_FIELDS.filter(field => field.kind !== 'secret').map(field => field.key), source: 'dsh' });
  recordImpact({ kind: 'tools.available', tools: [...toolNames].sort(), source: 'dsh' });

  // --- Always-on context injection + session lifecycle + timers ---------------
  registerInjector(ctx, getResolved, supervisor, flowRouter, sessionWorktrees);
  const lifecycle = registerLifecycle(ctx, getResolved);

  const install = (next: typeof rawCore) => {
    rawCore = next;
    setConfig(rawCore);
    resolved.core = getConfig();
    lifecycle.syncChanged();
  };
  refreshSyncUrl = async () => {
    if (rowUrl) return;
    const url = (await resolveSyncUrl(credentials).catch(() => undefined)) ?? '';
    if (url === rawCore.SYNC_DATABASE_URL) return;
    install({ ...rawCore, SYNC_DATABASE_URL: url });
  };
  // Named remotes' URLs from the credential store (YAPA_REMOTE_<NAME>_DATABASE_URL),
  // held in memory by core, never put in the environment.
  refreshRemoteSecrets = async () => {
    const specs = safeRemotes();
    for (const spec of specs) {
      const ref = remoteUrlEnv(spec.name);
      const hit = credentials ? await credentials.resolve(ref).catch(() => undefined) : undefined;
      setRemoteUrlSecret(ref, hit?.value ?? '');
    }
    if (specs.length) install(rawCore);
  };
  let migrated = false;
  const useCredentials = () => {
    void refreshRemoteSecrets().then(() => refreshSyncUrl());
    if (!rowUrl || migrated || !credentials) return;
    migrated = true;
    void migratePlaintextSyncUrl(rowUrl, credentials, async () => {
      const editor = (ctx as any).get?.('configEditor');
      const entry = (ctx as any).fiber?.entry;
      if (!editor || entry === undefined) throw new Error('the profile cannot be edited here');
      await editor.edit(entry, (current: Record<string, unknown>) => {
        const next = { ...current };
        delete next.syncDatabaseUrl;
        return next;
      });
    });
  };
  useCredentials();
  try {
    ctx.inject(['credentials'], (child) => {
      const svc = credentialsOf(child) ?? ((child as any).credentials as CredentialsLike | undefined);
      if (!svc || svc === credentials) return;
      credentials = svc;
      secrets.credentials = svc;
      useCredentials();
    });
  } catch {
    // no credentials service in this composition: the environment only
  }
  if (rowUrl && !credentials) {
    // Reported once the Host had its chance to provide a store.
    setTimeout(() => {
      if (!credentials) void migratePlaintextSyncUrl(rowUrl, undefined, async () => {});
    }, 10_000).unref?.();
  }
  // A key stored or removed elsewhere (another session's settings page, the
  // Host's credential UI) reaches the next sync without a restart.
  try {
    (ctx as any).on?.('credentials/reference-updated', (ref: unknown) => {
      if (String(ref) === SYNC_URL_REF) void refreshSyncUrl();
      else if (/^YAPA_REMOTE_[A-Z0-9_]+_DATABASE_URL$/.test(String(ref))) void refreshRemoteSecrets();
    });
  } catch {
    // no such event in this composition
  }
  (ctx as any).logger?.('yapa')?.info?.(
    `YAPA ${VERSION} loaded: ${toolNames.size} tools, tasks ${resolved.tasksEnabled ? 'on' : 'off'}`,
  );
}
