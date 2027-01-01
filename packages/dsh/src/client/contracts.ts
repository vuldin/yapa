/**
 * Compile-time contracts for the DSH client surfaces the browser half uses.
 *
 * The client bundle deliberately imports no DSH client package at runtime: the
 * harness supplies slots, locale and services through the client plugin
 * context, and the module loader supplies React. These type-only imports still
 * pull the packages' `SlotMap` declaration merges into the program, so a
 * future DSH rename of a slot YAPA registers into fails `tsc` instead of
 * failing when the browser plugin activates.
 *
 * Keep this list in step with the `ctx.slots.register` call sites in
 * `./index.ts`; the packages are devDependencies only.
 */
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type {} from '@deepseek-ai/dsh-client-ui-slots/client';
import type {} from '@deepseek-ai/dsh-client-ui-tool/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';

export interface ClientSlotContracts {
  sessionPanel: PropsRuntime<'conversation.session.panel.section'>;
  inputDock: PropsRuntime<'conversation.input.dock'>;
  toolView: PropsRuntime<'tool.call.toolview'>;
  pluginConfig: PropsRuntime<'plugins.bundle.config'>;
}
