import { describe, expect, it } from 'vitest';
import { en, zh } from './locales.js';
import {
  SETTING_FIELDS,
  SETTING_GROUPS,
  buildSettingsOps,
  settingBooleanValue,
  settingEffectiveSource,
  settingEffectiveValue,
  settingIsOverridden,
  settingSecretConfigured,
  settingStringValue,
} from './settings-model.js';

const EXPECTED_FIELDS = [
  'username',
  'syncEnabled', 'syncDatabaseUrl', 'remoteName', 'syncIntervalMs', 'syncSessionSummaries',
  'captureMinChars', 'captureMaxMemories',
  'tasksEnabled', 'taskVerificationStrict',
  'recallResults', 'maxContextBytes',
].sort();

describe('YAPA settings model', () => {
  const field = (key: string) => SETTING_FIELDS.find(candidate => candidate.key === key)!;
  it('describes every non-deprecated YAPA row option once, in known groups', () => {
    const keys = SETTING_FIELDS.map(field => field.key);
    expect([...keys].sort()).toEqual(EXPECTED_FIELDS);
    expect(new Set(keys).size).toBe(keys.length);
    const groups = new Set(SETTING_GROUPS.map(group => group.key));
    expect(SETTING_FIELDS.every(field => groups.has(field.group))).toBe(true);
    for (const field of SETTING_FIELDS) {
      if (field.kind === 'select') {
        expect(field.options).toBeDefined();
        if (field.defaultValue !== undefined) expect(field.options).toContain(field.defaultValue);
      }
    }
    expect(field('syncEnabled').envDerived).toBe(true);
    expect(field('recallResults').envDerived).toBeUndefined();
  });

  it('has both locale dictionaries for all labels and groups', () => {
    for (const group of SETTING_GROUPS) {
      expect(Object.hasOwn(zh, group.labelKey)).toBe(true);
      expect(Object.hasOwn(en, group.labelKey)).toBe(true);
    }
    for (const field of SETTING_FIELDS) {
      const key = `settings.field.${field.key}`;
      expect(Object.hasOwn(zh, key)).toBe(true);
      expect(Object.hasOwn(en, key)).toBe(true);
      expect(Object.hasOwn(zh, `${key}.help`)).toBe(true);
      expect(Object.hasOwn(en, `${key}.help`)).toBe(true);
      for (const option of field.options ?? []) {
        expect(Object.hasOwn(zh, `settings.option.${field.key}.${option}`)).toBe(true);
        expect(Object.hasOwn(en, `settings.option.${field.key}.${option}`)).toBe(true);
      }
    }
    for (const key of [
      'settings.title', 'settings.loadFailed',
      'settings.summary', 'settings.intro', 'settings.loading', 'settings.unavailable',
      'settings.readOnly', 'settings.save', 'settings.saving', 'settings.saved', 'settings.saveFailed',
      'settings.discard', 'settings.reset', 'settings.clear', 'settings.default', 'settings.secretHelp',
      'settings.effective', 'settings.configured', 'settings.notConfigured',
      'settings.source.default', 'settings.source.env', 'settings.source.row', 'settings.source.override', 'settings.source.store',
      'settings.secretCleared', 'settings.useEnvDefault', 'settings.on', 'settings.off',
      'settings.invalidNumber', 'settings.invalidChoice',
    ]) {
      expect(Object.hasOwn(zh, key)).toBe(true);
      expect(Object.hasOwn(en, key)).toBe(true);
    }
  });

  it('reads the Host effective value, source and secret configured marker', () => {
    const state = {
      value: { syncEnabled: true },
      user: { syncDatabaseUrl: null },
      effective: { syncEnabled: true, tasksEnabled: false, syncDatabaseUrl: null },
      sources: { syncEnabled: 'row', tasksEnabled: 'default', syncDatabaseUrl: 'override' },
      configured: { syncDatabaseUrl: true },
    };
    expect(settingEffectiveValue(field('syncEnabled'), state)).toBe(true);
    expect(settingEffectiveValue(field('tasksEnabled'), state)).toBe(false);
    expect(settingEffectiveSource(field('tasksEnabled'), state)).toBe('default');
    expect(settingEffectiveSource(field('syncDatabaseUrl'), state)).toBe('override');
    expect(settingSecretConfigured(field('syncDatabaseUrl'), state)).toBe(true);
    expect(settingSecretConfigured(field('syncEnabled'), state)).toBe(false);
    expect(settingSecretConfigured(field('syncDatabaseUrl'), { user: { syncDatabaseUrl: null } })).toBe(true);
    expect(settingSecretConfigured(field('syncDatabaseUrl'), {
      value: { syncDatabaseUrl: 'postgres://env-secret' },
      configured: { syncDatabaseUrl: false },
    })).toBe(false);
  });

  it('falls back to the effective boolean when the row has no value', () => {
    expect(settingBooleanValue(field('tasksEnabled'), { effective: { tasksEnabled: false } }, { drafts: {}, clears: {} })).toBe(false);
  });

  it('turns changed fields into revision-fenced set and unset operations', () => {
    const plan = buildSettingsOps(SETTING_FIELDS, {
      drafts: {
        syncEnabled: true,
        syncIntervalMs: ' 120000 ',
        remoteName: '  work  ',
        syncDatabaseUrl: ' postgres://new ',
      },
      clears: {},
    });
    expect(plan.error).toBeUndefined();
    expect(plan.ops).toEqual([
      { op: 'set', path: ['syncEnabled'], value: true },
      { op: 'set', path: ['syncDatabaseUrl'], value: 'postgres://new' },
      { op: 'set', path: ['remoteName'], value: 'work' },
      { op: 'set', path: ['syncIntervalMs'], value: 120000 },
    ]);
  });

  it('keeps secrets on an empty draft and clears only when explicitly reset', () => {
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { syncDatabaseUrl: '' },
      clears: {},
    })).toEqual({ ops: [] });

    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: {},
      clears: { syncDatabaseUrl: true },
    })).toEqual({ ops: [{ op: 'unset', path: ['syncDatabaseUrl'] }] });
  });

  it('maps env-backed tri-state choices to overrides and clears', () => {
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { syncEnabled: 'false' }, clears: {},
    }).ops).toEqual([{ op: 'set', path: ['syncEnabled'], value: false }]);
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { syncEnabled: 'true' }, clears: {},
    }).ops).toEqual([{ op: 'set', path: ['syncEnabled'], value: true }]);
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { syncEnabled: '' }, clears: {},
    }).ops).toEqual([{ op: 'unset', path: ['syncEnabled'] }]);
  });

  it('clears blank text and number fields and rejects invalid numbers', () => {
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { remoteName: '', syncIntervalMs: ' ' },
      clears: {},
    }).ops).toEqual([
      { op: 'unset', path: ['remoteName'] },
      { op: 'unset', path: ['syncIntervalMs'] },
    ]);
    expect(buildSettingsOps(SETTING_FIELDS, {
      drafts: { captureMinChars: 'many' },
      clears: {},
    }).error).toEqual({ key: 'captureMinChars', kind: 'number' });
  });

  it('displays stored values, defaults, drafts, and resets correctly', () => {
    const state = { value: { tasksEnabled: false, recallResults: 7 }, user: { recallResults: 7 } };
    const edit = { drafts: {}, clears: {} };
    expect(settingBooleanValue(field('tasksEnabled'), state, edit)).toBe(false);
    expect(settingBooleanValue(field('tasksEnabled'), { value: {} }, edit)).toBe(true);
    expect(settingBooleanValue(field('tasksEnabled'), state, { drafts: { tasksEnabled: true }, clears: {} })).toBe(true);
    expect(settingStringValue(field('recallResults'), state, edit)).toBe('7');
    expect(settingStringValue(field('recallResults'), state, { drafts: {}, clears: { recallResults: true } })).toBe('');
    expect(settingIsOverridden(field('recallResults'), state)).toBe(true);
    expect(settingIsOverridden(field('tasksEnabled'), state)).toBe(false);
  });

  it('never reads a stored secret back into display state', () => {
    const state = { value: { syncDatabaseUrl: 'postgres://secret', user: { syncDatabaseUrl: 'postgres://secret' } } };
    expect(settingStringValue(field('syncDatabaseUrl'), state, {
      drafts: {}, clears: {},
    })).toBe('');
    expect(settingStringValue(field('syncDatabaseUrl'), state, {
      drafts: { syncDatabaseUrl: 'postgres://new' }, clears: {},
    })).toBe('postgres://new');
  });
});
