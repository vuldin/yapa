/**
 * Field metadata and pure edit planning for the YAPA settings page.
 *
 * The Host owns configuration validation and persistence. This module only
 * describes the row config's fields, turns the page's drafts into the
 * revision-fenced operations the Plugins page accepts, and keeps secret
 * values out of displayed state.
 */

export type SettingGroupKey = 'sync' | 'capture' | 'tasks' | 'recall';

export interface SettingField {
  readonly key: string;
  readonly group: SettingGroupKey;
  readonly kind: 'boolean' | 'text' | 'number' | 'secret' | 'select';
  /**
   * The resolver can derive this field's effective default from the
   * environment, so leave the control in its "use environment/default" state
   * when the row does not override it. `defaultValue` is then only the
   * built-in fallback shown as context.
   */
  readonly envDerived?: boolean;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly string[];
  /** A field the page builds at run time (a named remote's URL): its label and help, already worded. */
  readonly label?: string;
  readonly help?: string;
}

/** A named remote the Host lists (scope.json `remotes`): never its URL. */
export interface SettingsRemoteEntry {
  readonly name: string;
  readonly username: string;
}

/** The page key of a named remote's URL field. */
export const remoteFieldKey = (name: string) => `remote:${name}`;

/** One write-only URL field per named remote, in the sync group. */
export function remoteFields(remotes: unknown, t: (key: string, vars?: Record<string, unknown>) => string): SettingField[] {
  if (!Array.isArray(remotes)) return [];
  return remotes
    .filter((r): r is SettingsRemoteEntry => !!r && typeof r.name === 'string' && typeof r.username === 'string')
    .map(r => ({
      key: remoteFieldKey(r.name),
      group: 'sync' as const,
      kind: 'secret' as const,
      label: t('settings.remoteUrl', { name: r.name }),
      help: t('settings.remoteUrl.help', { name: r.name, username: r.username }),
    }));
}

export const SETTING_GROUPS: readonly { key: SettingGroupKey; labelKey: string }[] = [
  { key: 'sync', labelKey: 'settings.group.sync' },
  { key: 'capture', labelKey: 'settings.group.capture' },
  { key: 'tasks', labelKey: 'settings.group.tasks' },
  { key: 'recall', labelKey: 'settings.group.recall' },
];

/**
 * Every editable option on the `yapa` row, grouped for the page. The three
 * deprecated folder fields (`projectRoots`, `customers`, `collectionMap`) are
 * intentionally absent: they migrate into the scope file once and are ignored.
 */
export const SETTING_FIELDS: readonly SettingField[] = [
  // Team sync (username identifies direct-database sync and task-id prefixes).
  { key: 'syncEnabled', group: 'sync', kind: 'boolean', envDerived: true, defaultValue: false },
  { key: 'syncDatabaseUrl', group: 'sync', kind: 'secret' },
  { key: 'username', group: 'sync', kind: 'text', envDerived: true },
  { key: 'remoteName', group: 'sync', kind: 'text', envDerived: true },
  { key: 'syncIntervalMs', group: 'sync', kind: 'number', envDerived: true, defaultValue: 300000 },
  { key: 'syncSessionSummaries', group: 'sync', kind: 'boolean', envDerived: true, defaultValue: false },

  // Capture after each turn.
  { key: 'captureMinChars', group: 'capture', kind: 'number', defaultValue: 280 },
  { key: 'captureMaxMemories', group: 'capture', kind: 'number', defaultValue: 3 },

  // Durable tasks, one master switch for every task capability.
  { key: 'tasksEnabled', group: 'tasks', kind: 'boolean', defaultValue: true },
  { key: 'taskVerificationStrict', group: 'tasks', kind: 'boolean', envDerived: true, defaultValue: true },

  // Recall, injection, and session surfaces.
  { key: 'recallResults', group: 'recall', kind: 'number', defaultValue: 3 },
  { key: 'maxContextBytes', group: 'recall', kind: 'number', defaultValue: 6000 },
];

export type SettingDraft = string | boolean;

/** A read-only view of the form state the Host page passes into the component. */
export interface SettingsStateView {
  readonly value?: unknown;
  readonly user?: unknown;
  readonly effective?: unknown;
  readonly sources?: unknown;
  readonly configured?: unknown;
}

export interface SettingsEdit {
  readonly drafts: Readonly<Record<string, SettingDraft>>;
  readonly clears: Readonly<Record<string, true>>;
}

export type SettingsOp =
  | { op: 'set'; path: string[]; value: string | number | boolean }
  | { op: 'unset'; path: string[] };

export interface SettingsPlan {
  readonly ops: SettingsOp[];
  readonly error?: { readonly key: string; readonly kind: 'number' | 'select' };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** The Host-resolved effective value for a non-secret field, when present. */
export function settingEffectiveValue(field: SettingField, state: SettingsStateView): unknown {
  const effective = record(state.effective);
  return effective && Object.hasOwn(effective, field.key) ? effective[field.key] : undefined;
}

/** Highest-precedence layer the Host reports for this field. */
export function settingEffectiveSource(field: SettingField, state: SettingsStateView): string {
  const sources = record(state.sources);
  const source = sources && Object.hasOwn(sources, field.key) ? sources[field.key] : undefined;
  return typeof source === 'string' && source ? source : 'default';
}

/** True when a secret is configured, using the Host marker or the redacted user layer. */
export function settingSecretConfigured(field: SettingField, state: SettingsStateView): boolean {
  if (field.kind !== 'secret') return false;
  const configured = record(state.configured);
  if (configured && Object.hasOwn(configured, field.key)) return configured[field.key] === true;
  const user = record(state.user);
  if (user && Object.hasOwn(user, field.key)) return true;
  const value = record(state.value)?.[field.key];
  return typeof value === 'string' && value !== '';
}

/**
 * True when the user layer carries an explicit override for this field, or a
 * secret is held in the Host credential store: either one can be cleared here.
 */
export function settingIsOverridden(field: SettingField, state: SettingsStateView): boolean {
  const user = record(state.user);
  if (user !== undefined && Object.hasOwn(user, field.key)) return true;
  return field.kind === 'secret' && settingEffectiveSource(field, state) === 'store';
}

/** Display text for a non-boolean field. Secret values are never read back. */
export function settingStringValue(field: SettingField, state: SettingsStateView, edit: SettingsEdit): string {
  const draft = edit.drafts[field.key];
  if (typeof draft === 'string') return draft;
  if (edit.clears[field.key]) return '';
  if (field.kind === 'secret') return '';
  const value = record(state.value)?.[field.key];
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : String(value);
}

/** Current checkbox value: draft, then stored value, then the plugin default. */
export function settingBooleanValue(field: SettingField, state: SettingsStateView, edit: SettingsEdit): boolean {
  const draft = edit.drafts[field.key];
  if (typeof draft === 'boolean') return draft;
  if (edit.clears[field.key]) return field.defaultValue === true;
  const value = record(state.value)?.[field.key];
  if (typeof value === 'boolean') return value;
  const effective = settingEffectiveValue(field, state);
  return typeof effective === 'boolean' ? effective : field.defaultValue === true;
}

/**
 * Turn staged edits into Host operations. Empty text and number drafts clear
 * an override; empty secret drafts mean "keep the stored secret" and emit no
 * operation, so opening the page can never erase a secret by accident.
 */
export function buildSettingsOps(
  fields: readonly SettingField[],
  edit: SettingsEdit,
): SettingsPlan {
  const ops: SettingsOp[] = [];
  for (const field of fields) {
    if (edit.clears[field.key]) {
      if (!(field.key in edit.drafts)) ops.push({ op: 'unset', path: [field.key] });
      continue;
    }
    if (!(field.key in edit.drafts)) continue;
    const draft = edit.drafts[field.key];

    if (field.kind === 'boolean') {
      if (typeof draft === 'boolean') ops.push({ op: 'set', path: [field.key], value: draft });
      else if (typeof draft === 'string') {
        if (draft === '') ops.push({ op: 'unset', path: [field.key] });
        else if (draft === 'true' || draft === 'false') {
          ops.push({ op: 'set', path: [field.key], value: draft === 'true' });
        }
      }
      continue;
    }

    const text = typeof draft === 'string' ? draft.trim() : String(draft).trim();
    if (field.kind === 'secret') {
      if (text !== '') ops.push({ op: 'set', path: [field.key], value: text });
      continue;
    }
    if (text === '') {
      ops.push({ op: 'unset', path: [field.key] });
      continue;
    }
    if (field.kind === 'number') {
      const number = Number(text);
      if (!Number.isFinite(number)) return { ops, error: { key: field.key, kind: 'number' } };
      ops.push({ op: 'set', path: [field.key], value: number });
      continue;
    }
    if (field.kind === 'select' && field.options !== undefined && !field.options.includes(text)) {
      return { ops, error: { key: field.key, kind: 'select' } };
    }
    ops.push({ op: 'set', path: [field.key], value: text });
  }
  return { ops };
}
