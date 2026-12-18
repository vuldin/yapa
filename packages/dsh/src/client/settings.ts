/** Browser half: the YAPA configuration section on the DSH Plugins page. */
import type { Translate } from './format.js';
import {
  SETTING_FIELDS,
  SETTING_GROUPS,
  buildSettingsOps,
  remoteFields,
  settingBooleanValue,
  settingEffectiveSource,
  settingEffectiveValue,
  settingIsOverridden,
  settingSecretConfigured,
  settingStringValue,
  type SettingDraft,
  type SettingField,
  type SettingsStateView,
} from './settings-model.js';

// The loader provides React through the baseline module table; keep it a
// runtime require so the client bundle imports no Harness Client package.
const React: any = require('react');
const h = React.createElement;

const CSS = `
.yapa-settings { display: flex; flex-direction: column; gap: 14px; color: var(--dsw-alias-label-primary); font: var(--dsw-font-xs-13); line-height: 18px; }
.yapa-settings-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; }
.yapa-settings-intro { margin: 0; color: var(--dsw-alias-label-secondary); max-width: 760px; }
.yapa-settings-section { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; }
.yapa-settings-section-title { margin: 0 0 2px; font-size: 13px; font-weight: 600; line-height: 18px; }
.yapa-settings-row { display: grid; grid-template-columns: minmax(170px, 1fr) minmax(210px, 1.4fr); gap: 6px 12px; align-items: start; padding: 6px 0; }
.yapa-settings-label { display: flex; align-items: center; gap: 8px; min-width: 0; padding-top: 5px; }
.yapa-settings-label label { color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.yapa-settings-reset { flex: none; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 12px; cursor: pointer; text-decoration: underline; }
.yapa-settings-reset:disabled { opacity: .5; cursor: default; }
.yapa-settings-control { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.yapa-settings-control input[type=text],
.yapa-settings-control input[type=number],
.yapa-settings-control input[type=password],
.yapa-settings-control select { box-sizing: border-box; width: 100%; min-height: 30px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; }
.yapa-settings-control input:disabled,
.yapa-settings-control select:disabled { opacity: .6; }
.yapa-settings-control input[type=checkbox] { width: 16px; height: 16px; margin: 6px 0 0; accent-color: var(--dsw-alias-brand-primary); }
.yapa-settings-effective { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; }\n.yapa-settings-help { grid-column: 1 / -1; margin: 0 0 2px 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.yapa-settings-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 17px; }
.yapa-settings-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.yapa-settings-save { min-height: 30px; padding: 5px 12px; border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-on-brand, white); font: inherit; cursor: pointer; }
.yapa-settings-discard { min-height: 30px; padding: 5px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer; }
.yapa-settings-save:disabled,
.yapa-settings-discard:disabled { opacity: .5; cursor: default; }
.yapa-settings-saved { color: var(--dsw-alias-state-success-primary); }
.yapa-settings-role { margin: 0; color: var(--dsw-alias-label-secondary); }
@media (max-width: 720px) {
  .yapa-settings-row { grid-template-columns: 1fr; gap: 4px; }
  .yapa-settings-label { padding-top: 0; }
}
`;

interface SettingsRemote {
  values?: Record<string, unknown>;
  user?: unknown;
  effective?: Record<string, unknown>;
  sources?: Record<string, unknown>;
  configured?: Record<string, unknown>;
  writable?: boolean;
  /** Named remotes from the folder rules, names and usernames only. */
  remotes?: unknown;
}

interface YapaSettingsProps {
  view?: 'summary' | 'page';
  t?: Translate;
}

const GROUP_FIELDS = SETTING_GROUPS.map(group => ({
  group,
  fields: SETTING_FIELDS.filter(field => field.group === group.key),
}));

function defaultPlaceholder(field: SettingField, t: Translate): string | undefined {
  if (field.defaultValue === undefined) return undefined;
  return `${t('settings.default')} ${String(field.defaultValue)}`;
}

function envDefaultLabel(field: SettingField, t: Translate): string {
  const builtin = field.defaultValue !== undefined ? ` (${String(field.defaultValue)})` : '';
  return `${t('settings.useEnvDefault')}${builtin}`;
}

/** Render the YAPA configuration section (and the small summary fallback). */
export function YapaSettings(props: YapaSettingsProps): any {
  const t: Translate = typeof props.t === 'function' ? props.t : (key: string) => key;
  if (props.view === 'summary') return h('span', null, t('settings.summary'));
  return h(YapaSettingsForm, { ...props, t });
}

function YapaSettingsForm(props: YapaSettingsProps & { t: Translate }): any {
  const t = props.t;
  const [drafts, setDrafts] = React.useState({} as Record<string, SettingDraft>);
  const [clears, setClears] = React.useState({} as Record<string, true>);
  const [remote, setRemote] = React.useState(null as SettingsRemote | null);
  const [loadState, setLoadState] = React.useState('loading' as 'loading' | 'ready' | 'failed');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState(null as 'saved' | 'failed' | null);
  const draftsRef = React.useRef({} as Record<string, SettingDraft>);
  const clearsRef = React.useRef({} as Record<string, true>);
  const loadRef = React.useRef(null) as { current: null | (() => void) };

  React.useEffect(() => {
    let stopped = false;
    const load = (): void => {
      setLoadState('loading');
      fetch('api/yapa.settings', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
        .then(async response => {
          if (!response.ok) throw new Error('settings request failed');
          return response.json();
        })
        .then((body: any) => {
          if (stopped) return;
          if (!body || typeof body !== 'object' || !body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
            throw new Error('invalid settings');
          }
          setRemote({
            values: body.values,
            user: body.user,
            effective: body.effective,
            sources: body.sources,
            configured: body.configured,
            writable: body.writable === true,
            remotes: body.remotes,
          });
          setLoadState('ready');
        })
        .catch(() => {
          if (!stopped) setLoadState('failed');
        });
    };
    loadRef.current = load;
    load();
    return () => {
      stopped = true;
      loadRef.current = null;
    };
  }, []);

  const retryLoad = (): void => {
    const load = loadRef.current;
    if (typeof load === 'function') load();
  };

  const ready = loadState === 'ready' && remote !== null;
  const writable = ready && remote?.writable === true;
  const disabled = busy || !ready || !writable;
  const state = {
    value: remote?.values,
    user: remote?.user,
    effective: remote?.effective,
    sources: remote?.sources,
    configured: remote?.configured,
  };
  const viewState: SettingsStateView = state;
  const edit = { drafts, clears };
  // Named remotes each get a write-only URL field (kept in the credential store).
  const allFields = [...SETTING_FIELDS, ...remoteFields(remote?.remotes, t as any)];
  const plan = buildSettingsOps(allFields, edit);
  const hasChanges = Object.keys(drafts).length > 0 || Object.keys(clears).length > 0;

  const editField = (field: SettingField, value: SettingDraft): void => {
    if (busy || !ready || !writable) return;
    const nextDrafts = { ...draftsRef.current, [field.key]: value };
    draftsRef.current = nextDrafts;
    setDrafts(nextDrafts);
    if (field.key in clearsRef.current) {
      const nextClears = { ...clearsRef.current };
      delete nextClears[field.key];
      clearsRef.current = nextClears;
      setClears(nextClears);
    }
    setMessage(null);
  };
  const resetField = (field: SettingField): void => {
    if (busy || !ready || !writable) return;
    if (field.key in draftsRef.current) {
      const nextDrafts = { ...draftsRef.current };
      delete nextDrafts[field.key];
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
    }
    const nextClears = { ...clearsRef.current, [field.key]: true };
    clearsRef.current = nextClears;
    setClears(nextClears);
    setMessage(null);
  };
  const discard = (): void => {
    const emptyDrafts = {};
    const emptyClears = {};
    draftsRef.current = emptyDrafts;
    clearsRef.current = emptyClears;
    setDrafts(emptyDrafts);
    setClears(emptyClears);
    setMessage(null);
  };
  const save = (): void => {
    const latest = buildSettingsOps(allFields, {
      drafts: draftsRef.current,
      clears: clearsRef.current,
    });
    if (!writable || busy || latest.error || latest.ops.length === 0) return;
    setBusy(true);
    setMessage(null);
    fetch('api/yapa.settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ops: latest.ops }),
    })
      .then(async response => {
        if (!response.ok) throw new Error('save failed');
        return response.json();
      })
      .then((body: any) => {
        if (body && typeof body === 'object' && body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
          setRemote({
            values: body.values,
            user: body.user,
            effective: body.effective,
            sources: body.sources,
            configured: body.configured,
            writable: body.writable === true,
            remotes: body.remotes,
          });
        }
        const emptyDrafts = {};
        const emptyClears = {};
        draftsRef.current = emptyDrafts;
        clearsRef.current = emptyClears;
        setDrafts(emptyDrafts);
        setClears(emptyClears);
        setMessage('saved');
      })
      .catch(() => setMessage('failed'))
      .finally(() => setBusy(false));
  };

  const section = (title: string, children: any[]): any =>
    h('section', { className: 'yapa-settings-section', key: title }, [
      h('h3', { className: 'yapa-settings-section-title', key: 'title' }, title),
      ...children,
    ]);

  const fieldRow = (field: SettingField): any => {
    const label = field.label ?? t(`settings.field.${field.key}`);
    const help = field.help ?? t(`settings.field.${field.key}.help`);
    const overridden = settingIsOverridden(field, viewState);
    const invalid = plan.error?.key === field.key;
    const cleared = clears[field.key] === true;
    const envDerived = field.envDerived === true;
    const secretConfigured = settingSecretConfigured(field, viewState);
    const effectiveValue = settingEffectiveValue(field, viewState);
    const source = settingEffectiveSource(field, viewState);
    const effectiveText = field.kind === 'secret'
      ? (secretConfigured ? t('settings.configured') : t('settings.notConfigured'))
      : field.kind === 'boolean'
        ? (effectiveValue === true ? t('settings.on') : t('settings.off'))
        : effectiveValue === undefined ? t('settings.default') : String(effectiveValue);
    const id = `yapa-setting-${field.key}`;
    let control: any;
    if (field.kind === 'boolean') {
      if (envDerived) {
        const draft = drafts[field.key];
        let current = '';
        if (typeof draft === 'string') current = draft;
        else if (typeof draft === 'boolean') current = draft ? 'true' : 'false';
        else if (!cleared) {
          const stored = state.value?.[field.key];
          if (typeof stored === 'boolean') current = stored ? 'true' : 'false';
        }
        control = h('select', {
          id,
          value: current,
          disabled,
          'aria-label': label,
          onChange: (event: any) => editField(field, event.target.value),
        }, [
          h('option', { key: '', value: '' }, envDefaultLabel(field, t)),
          h('option', { key: 'true', value: 'true' }, t('settings.on')),
          h('option', { key: 'false', value: 'false' }, t('settings.off')),
        ]);
      } else {
        control = h('input', {
          id,
          type: 'checkbox',
          checked: settingBooleanValue(field, viewState, edit),
          disabled,
          'aria-label': label,
          onChange: (event: any) => editField(field, !!event.target.checked),
        });
      }
    } else if (field.kind === 'select') {
      const current = settingStringValue(field, viewState, edit);
      const options = [
        h('option', { key: '', value: '' }, envDerived
          ? envDefaultLabel(field, t)
          : defaultPlaceholder(field, t) ?? t('settings.default')),
        ...(field.options ?? []).map(option => h('option', {
          key: option,
          value: option,
        }, t(`settings.option.${field.key}.${option}`))),
      ];
      control = h('select', {
        id,
        value: current,
        disabled,
        'aria-label': label,
        'aria-invalid': invalid || undefined,
        onChange: (event: any) => editField(field, event.target.value),
      }, options);
    } else {
      const current = settingStringValue(field, viewState, edit);
      const secret = field.kind === 'secret';
      control = h('input', {
        id,
        type: secret ? 'password' : field.kind === 'number' ? 'number' : 'text',
        value: current,
        placeholder: secret
          ? (cleared ? t('settings.secretCleared') : secretConfigured ? t('settings.configured') : t('settings.secretHelp'))
          : envDerived
            ? envDefaultLabel(field, t)
            : defaultPlaceholder(field, t),
        autoComplete: secret ? 'new-password' : 'off',
        step: field.kind === 'number' ? 'any' : undefined,
        disabled,
        'aria-label': label,
        'aria-invalid': invalid || undefined,
        onChange: (event: any) => editField(field, event.target.value),
      });
    }
    return h('div', { className: 'yapa-settings-row', key: field.key }, [
      h('div', { className: 'yapa-settings-label', key: 'label' }, [
        h('label', { htmlFor: id, key: 'text' }, label),
        overridden
          ? h('button', {
            type: 'button',
            key: 'reset',
            className: 'yapa-settings-reset',
            disabled,
            onClick: () => resetField(field),
          }, t(field.kind === 'secret' ? 'settings.clear' : 'settings.reset'))
          : null,
      ]),
      h('div', { className: 'yapa-settings-control', key: 'control' }, [
        control,
        invalid
          ? h('p', { key: 'error', className: 'yapa-settings-error', role: 'alert' },
            t(plan.error?.kind === 'select' ? 'settings.invalidChoice' : 'settings.invalidNumber'))
          : null,
      ]),
      h('p', { className: 'yapa-settings-help', key: 'help' }, help),
      h('p', { className: 'yapa-settings-effective', key: 'effective' },
        t('settings.effective', { value: effectiveText, source: t(`settings.source.${source}`) })),
    ]);
  };

  if (!ready) {
    return h('div', { className: 'yapa-settings' }, [
      h('style', { key: 'style' }, CSS),
      h('h3', { className: 'yapa-settings-title', key: 'title' }, t('settings.title')),
      h('p', { className: 'yapa-settings-role', key: 'state', role: 'status' },
        t(loadState === 'failed' ? 'settings.loadFailed' : 'settings.loading')),
      loadState === 'failed'
        ? h('div', { className: 'yapa-settings-actions', key: 'retry' }, [
          h('button', {
            type: 'button',
            className: 'yapa-settings-discard',
            onClick: retryLoad,
          }, t('retry')),
        ])
        : null,
    ]);
  }

  const dynamic = allFields.slice(SETTING_FIELDS.length);
  const sections = GROUP_FIELDS.map(({ group, fields }) => {
    const all = [...fields, ...dynamic.filter(f => f.group === group.key)];
    return all.length === 0 ? null : section(t(group.labelKey), all.map(fieldRow));
  });

  return h('div', { className: 'yapa-settings' }, [
    h('style', { key: 'style' }, CSS),
    h('h3', { className: 'yapa-settings-title', key: 'title' }, t('settings.title')),
    h('p', { className: 'yapa-settings-intro', key: 'intro' }, t('settings.intro')),
    writable ? null : h('p', { className: 'yapa-settings-role', key: 'readonly', role: 'status' }, t('settings.readOnly')),
    ...sections,
    h('div', { className: 'yapa-settings-actions', key: 'actions' }, [
      h('button', {
        type: 'button',
        key: 'save',
        className: 'yapa-settings-save',
        disabled: disabled || busy || !hasChanges || !!plan.error || plan.ops.length === 0,
        onClick: save,
      }, busy ? t('settings.saving') : t('settings.save')),
      h('button', {
        type: 'button',
        key: 'discard',
        className: 'yapa-settings-discard',
        disabled: disabled || busy || !hasChanges,
        onClick: discard,
      }, t('settings.discard')),
      message === 'saved'
        ? h('span', { key: 'saved', className: 'yapa-settings-saved', role: 'status' }, t('settings.saved'))
        : null,
      message === 'failed'
        ? h('span', { key: 'failed', className: 'yapa-settings-error', role: 'alert' }, t('settings.saveFailed'))
        : null,
    ]),
  ]);
}
