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
import { setConfig, setStore, createLocalStore, isSyncConfigured, recordImpact, refreshSyncHealthNames } from '@yapa/core';
import { Config, recordActiveSettings, resolveConfig } from './config.js';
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
import { registerFlowGoalGate } from './flow-goal-gate.js';
import { registerApprovalGate } from './approval-gate.js';
import { registerStatusRoute } from './status.js';
import { registerSettingsRoute } from './settings-route.js';
import { registerTaskStartRoute } from './task-start-route.js';
import { registerTaskReviewRoute } from './task-review-route.js';
import { registerSpecRoute } from './spec-route.js';
import { registerSpecPublish } from './spec-publish.js';
import { registerImpact } from './impact.js';
import { RULES_SECTION_NAME, RULES_SECTION_ORDER, rulesText } from './rules.js';

export { Config } from './config.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'yapa';

/** Services required by this plugin (all composed by dsh-base). */
export const inject = ['tools', 'systemPrompt', 'settings', 'sessions', 'timer', 'llm', 'skills', 'approval', 'agents'];

export function apply(ctx: Context, config: Config): void {
  // --- Config resolution: env → cordis row ------------------------------------
  // The row config is static for this activation; the native configuration
  // form restarts the plugin for ordinary fields, which re-runs apply.
  const resolved = resolveConfig(config);
  setConfig(resolved.core);
  const toolNames = new Set<string>();
  // Keep the shared health record's remote name/disabled state current before
  // the Session panel or a status tool reads it (the Claude hooks do the same).
  refreshSyncHealthNames(isSyncConfigured(resolved.core), resolved.core.SYNC_HEALTH_FILE);
  const getResolved = () => resolved;
  const getConfigValues = () => config;

  // --- Storage: the embedded local store is the only path --------------------
  setStore(createLocalStore(resolved.core.LOCAL_STORE_PATH));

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
  const flowRouter = resolved.tasksEnabled ? new FlowRouter(ctx, getResolved) : undefined;
  flowRouter?.register();
  const flowEnforcer = resolved.tasksEnabled && flowRouter
    ? new FlowEnforcer(ctx, getResolved, flowRouter)
    : undefined;
  flowEnforcer?.register();
  if (resolved.tasksEnabled) registerFlowGoalGate(ctx, getResolved);
  if (resolved.tasksEnabled) {
    registerScheduleBridge(ctx, getResolved);
    registerTaskReconcileSchedule(ctx, getResolved);
    registerImpactDigestSchedule(ctx, getResolved);
  }
  registerCompactionCapture(ctx, getResolved);
  const supervisor = resolved.tasksEnabled ? new TaskSupervisor(ctx, getResolved, flowRouter) : undefined;
  supervisor?.register();
  registerResponseCapture(ctx, getResolved, supervisor);
  registerApprovalGate(ctx);
  registerStatusRoute(ctx, getResolved);
  registerSettingsRoute(ctx, getConfigValues);
  if (resolved.tasksEnabled) {
    registerTaskStartRoute(ctx);
    registerTaskReviewRoute(ctx);
    registerSpecRoute(ctx);
    registerSpecPublish(ctx, name => toolNames.add(name));
  }
  registerImpact(ctx);
  recordActiveSettings(config);
  recordImpact({ kind: 'settings.available', keys: SETTING_FIELDS.filter(field => field.kind !== 'secret').map(field => field.key), source: 'dsh' });
  recordImpact({ kind: 'tools.available', tools: [...toolNames].sort(), source: 'dsh' });

  // --- Always-on context injection + session lifecycle + timers ---------------
  registerInjector(ctx, getResolved, supervisor, flowRouter);
  registerLifecycle(ctx, getResolved);
}
