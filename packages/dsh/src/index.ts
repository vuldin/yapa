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
 * `yapa` row. Configuration is that row's `config:`; the native Plugins
 * configuration form edits it, and an ordinary field change restarts the
 * plugin, re-running `apply`. `YAPA_*` environment variables stay the lowest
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
import { setConfig, setStore, chromaStore, createLocalStore, isSyncConfigured, refreshSyncHealthNames, type YapaConfig } from '@yapa/core';
import { Config, resolveConfig } from './config.js';
import { registerTools } from './tools.js';
import { registerAdvancedTools } from './tools-advanced.js';
import { registerMaintenanceTools } from './tools-maintenance.js';
import { registerInjector } from './injector.js';
import { registerLifecycle } from './lifecycle.js';
import { installLlmBridge } from './llm-bridge.js';
import { registerPromotedSection } from './promoted-section.js';
import { registerSkills } from './skills.js';
import { registerScheduleBridge } from './schedule-bridge.js';
import { registerTaskReconcileSchedule } from './reconcile-schedule.js';
import { registerCompactionCapture } from './compaction-capture.js';
import { registerResponseCapture } from './response-capture.js';
import { TaskSupervisor } from './task-supervisor.js';
import { registerApprovalGate } from './approval-gate.js';
import { registerStatusRoute } from './status.js';
import { RULES_SECTION_NAME, RULES_SECTION_ORDER, RULES_TEXT } from './rules.js';

export { Config } from './config.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'yapa';

/** Services required by this plugin (all composed by dsh-base). */
export const inject = ['tools', 'systemPrompt', 'settings', 'sessions', 'timer', 'llm', 'skills', 'approval'];

export function apply(ctx: Context, config: Config): void {
  // --- Config resolution: env → cordis row ------------------------------------
  // The row config is static for this activation; the native configuration
  // form restarts the plugin for ordinary fields, which re-runs apply.
  const resolved = resolveConfig(config);
  setConfig(resolved.core);
  // Keep the shared health record's remote name/disabled state current before
  // the Session panel or a status tool reads it (the Claude hooks do the same).
  refreshSyncHealthNames(isSyncConfigured(resolved.core), resolved.core.SYNC_HEALTH_FILE);
  const getResolved = () => resolved;
  const getConfigValues = () => config;

  // --- Storage backend (ChromaDB server or embedded local store) -------------
  const applyStore = (core: YapaConfig) => {
    setStore(core.STORAGE === 'local' ? createLocalStore(core.LOCAL_STORE_PATH) : chromaStore);
  };
  applyStore(resolved.core);

  // --- Model-facing surface ---------------------------------------------------
  registerTools(ctx);
  registerMaintenanceTools(ctx, getResolved);
  // The 18 ML-ops tools are a static group for this activation; flipping
  // `trainingPipeline` in the configuration form restarts the plugin.
  registerAdvancedTools(ctx, getResolved);
  ctx.systemPrompt.section({
    name: RULES_SECTION_NAME,
    order: RULES_SECTION_ORDER,
    text: RULES_TEXT,
  });
  registerPromotedSection(ctx, getResolved);
  registerSkills(ctx, getResolved);

  // --- Harness integrations ---------------------------------------------------
  installLlmBridge(ctx, getConfigValues);
  registerScheduleBridge(ctx, getResolved);
  registerTaskReconcileSchedule(ctx, getResolved);
  registerCompactionCapture(ctx, getResolved);
  const supervisor = new TaskSupervisor(ctx, getResolved);
  supervisor.register();
  registerResponseCapture(ctx, getResolved, supervisor);
  registerApprovalGate(ctx, getResolved);
  registerStatusRoute(ctx, getResolved);

  // --- Always-on context injection + session lifecycle + timers ---------------
  registerInjector(ctx, getResolved, supervisor);
  registerLifecycle(ctx, getResolved);
}
