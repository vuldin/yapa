/**
 * Authenticated settings route for the YAPA section on the DSH Plugins page.
 *
 * DSH's plugin manager does not currently hand the YAPA row's Config form to
 * `plugins.bundle.config`. The Configuration section therefore reads the
 * active row config from this route and writes it
 * through the Host's ConfigEditor, which validates the full Config and applies
 * the edit through the normal Loader restart path. Secret values never leave
 * the Host; the client receives only a "configured" marker for them.
 */
import type { Context } from '@deepseek-ai/cordis';
import { readScopeSettings, recordImpact, remoteUrlEnv } from '@yapa/core';
import { resolveConfig } from './config.js';
import { SETTING_FIELDS } from './client/settings-model.js';
import { SYNC_URL_REF, type CredentialsLike } from './sync-secret.js';

export const SETTINGS_PATH = '/api/yapa.settings';

const FIELDS_BY_KEY = new Map(SETTING_FIELDS.map(field => [field.key, field]));
const MAX_OPS = 100;
const MAX_TEXT = 16_384;

export type SettingsOp =
  | { op: 'set'; path: string[]; value: string | number | boolean }
  | { op: 'unset'; path: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}

export type SettingSource = 'default' | 'env' | 'row' | 'override' | 'store';

/**
 * Secret fields kept in the Host credential store instead of the row, by the
 * credential reference that holds each (sync-secret.ts).
 */
const STORED_SECRETS: Record<string, string> = { syncDatabaseUrl: SYNC_URL_REF };

export interface SettingsSecrets {
  credentials?: CredentialsLike;
  /** Called after a stored secret changed, so the running plugin picks it up. */
  secretChanged?: () => Promise<void> | void;
}

/** The named remotes in the folder rules: names and usernames only. */
function namedRemotes(): Array<{ name: string; username: string }> {
  try {
    return (readScopeSettings().remotes ?? []).map(r => ({ name: r.name, username: r.username }));
  } catch {
    return [];
  }
}

/** Mark each stored secret configured (and its source) from the credential store, never its value. */
async function withStoredSecrets(
  view: ReturnType<typeof publicEffective>,
  credentials: CredentialsLike | undefined,
): Promise<ReturnType<typeof publicEffective> & { remotes: Array<{ name: string; username: string }> }> {
  const remotes = namedRemotes();
  const out = { ...view, sources: { ...view.sources }, configured: { ...view.configured }, remotes };
  // A named remote's URL field: configured when the credential store holds it.
  for (const r of remotes) {
    const key = `remote:${r.name}`;
    const info = credentials ? await credentials.describe(remoteUrlEnv(r.name)).catch(() => undefined) : undefined;
    const stored = !!info?.configured && info.writable && !/env/i.test(info.source ?? '');
    out.configured[key] = stored;
    out.sources[key] = stored ? 'store' : info?.configured ? 'env' : 'default';
  }
  for (const key of Object.keys(STORED_SECRETS)) {
    // A value still in the row or an override wins until it moves into the store.
    if (out.sources[key] === 'row' || out.sources[key] === 'override') continue;
    // Only a value this page can clear counts as configured here: an exported
    // environment value is reported by its source alone, as before.
    const info = credentials
      ? await credentials.describe(SYNC_URL_REF).catch(() => undefined)
      : undefined;
    const stored = !!info?.configured && info.writable && !/env/i.test(info.source ?? '');
    out.configured[key] = stored;
    if (stored) out.sources[key] = 'store';
  }
  return out;
}

/**
 * Write the stored-secret operations to the credential store and return the
 * rest for the row. Setting stores the value under its reference; unsetting
 * removes it (an environment value then applies again).
 */
export async function applyStoredSecretOps(ops: unknown, credentials: CredentialsLike | undefined): Promise<{ rest: unknown[]; changed: boolean }> {
  if (!Array.isArray(ops)) throw new Error('Invalid settings operations');
  const rest: unknown[] = [];
  let changed = false;
  for (const raw of ops) {
    const key = isRecord(raw) && Array.isArray(raw.path) && typeof raw.path[0] === 'string' ? raw.path[0] : undefined;
    // A named remote's URL (`remote:<name>`): only for a remote the folder rules define.
    const remoteName = key?.startsWith('remote:') ? key.slice('remote:'.length) : undefined;
    if (remoteName !== undefined && !namedRemotes().some(r => r.name === remoteName)) throw new Error('Unknown remote');
    const ref = remoteName !== undefined ? remoteUrlEnv(remoteName)
      : key !== undefined && Object.hasOwn(STORED_SECRETS, key) ? STORED_SECRETS[key] : undefined;
    if (!ref || !isRecord(raw)) {
      rest.push(raw);
      continue;
    }
    if (!credentials) throw new Error('This DSH has no credential store for the sync database URL');
    if (raw.op === 'unset') {
      await credentials.unset(ref);
      changed = true;
    } else if (raw.op === 'set' && typeof raw.value === 'string' && raw.value.trim() && raw.value.length <= MAX_TEXT) {
      await credentials.set(ref, raw.value.trim());
      changed = true;
    } else {
      throw new Error('Invalid setting value');
    }
    // Moving the secret out of the row: a plaintext copy there would still win.
    if (remoteName === undefined) rest.push({ op: 'unset', path: [key] });
  }
  return { rest, changed };
}

const ENV_NAMES: Record<string, string> = {
  syncEnabled: 'YAPA_SYNC_ENABLED',
  syncDatabaseUrl: 'YAPA_SYNC_DATABASE_URL',
  username: 'YAPA_USERNAME',
  remoteName: 'YAPA_REMOTE_NAME',
  syncIntervalMs: 'YAPA_SYNC_INTERVAL_MS',
  syncSessionSummaries: 'YAPA_SYNC_SESSION_SUMMARIES',
};

function layerHas(source: Record<string, unknown> | undefined, key: string): boolean {
  if (!source || !Object.hasOwn(source, key)) return false;
  const value = source[key];
  return value !== undefined && value !== null;
}

function envHas(key: string): boolean {
  if (key === 'remoteName') return Boolean(process.env.YAPA_REMOTE_NAME || process.env.YAPA_STATUS_LABEL);
  const name = ENV_NAMES[key];
  return Boolean(name && process.env[name]);
}

function sourceOf(key: string, row: Record<string, unknown>, user: Record<string, unknown>): SettingSource {
  if (layerHas(user, key)) return 'override';
  if (layerHas(row, key)) return 'row';
  if (envHas(key)) return 'env';
  return 'default';
}

/**
 * Resolved effective values and their highest-precedence layer, plus a
 * configured marker for secret fields. The marker is true only when the row
 * or the user override explicitly carries the secret; an environment-only
 * secret is not reported. Secret values never leave the Host.
 */
export function publicEffective(config: unknown, user: unknown): {
  effective: Record<string, string | number | boolean>;
  sources: Record<string, SettingSource>;
  configured: Record<string, boolean>;
} {
  const row = isRecord(config) ? config : {};
  const override = isRecord(user) ? user : {};
  const resolved = resolveConfig(row as any, override as any);
  const values: Record<string, string | number | boolean> = {
    syncEnabled: resolved.core.SYNC_ENABLED,
    username: resolved.core.USERNAME,
    remoteName: resolved.core.REMOTE_NAME,
    syncIntervalMs: resolved.core.SYNC_INTERVAL_MS,
    syncSessionSummaries: resolved.core.SYNC_SESSION_SUMMARIES,
    captureMinChars: resolved.captureMinChars,
    captureMaxMemories: resolved.captureMaxMemories,
    tasksEnabled: resolved.tasksEnabled,
    recallResults: resolved.recallResults,
    maxContextBytes: resolved.maxContextBytes,
  };
  const effective: Record<string, string | number | boolean> = {};
  const sources: Record<string, SettingSource> = {};
  const configured: Record<string, boolean> = {};
  for (const field of SETTING_FIELDS) {
    sources[field.key] = sourceOf(field.key, row, override);
    if (field.kind === 'secret') {
      configured[field.key] = sources[field.key] === 'row' || sources[field.key] === 'override';
    } else if (values[field.key] !== undefined) {
      effective[field.key] = values[field.key];
    }
  }
  return { effective, sources, configured };
}

/** The non-secret values of the active YAPA row config, filtered to page fields. */
export function publicConfig(config: unknown): Record<string, string | number | boolean> {
  const source = isRecord(config) ? config : {};
  const out: Record<string, string | number | boolean> = {};
  for (const field of SETTING_FIELDS) {
    if (field.kind === 'secret') continue;
    const value = source[field.key];
    if (scalar(value)) out[field.key] = value;
  }
  return out;
}

/**
 * The user-override layer with secret values removed. A secret's presence is
 * still marked (with null) so the page can offer to clear an override without
 * ever receiving the secret.
 */
export function publicUser(user: unknown): Record<string, unknown> {
  const source = isRecord(user) ? user : {};
  const out: Record<string, unknown> = {};
  for (const field of SETTING_FIELDS) {
    if (!Object.hasOwn(source, field.key)) continue;
    if (field.kind === 'secret') {
      out[field.key] = null;
      continue;
    }
    const value = source[field.key];
    if (scalar(value)) out[field.key] = value;
  }
  return out;
}

/**
 * Apply the page's field operations to a raw config. The Host ConfigEditor
 * still validates the complete Config; this layer only rejects malformed or
 * unknown operations and values of the wrong scalar shape.
 */
export function applyConfigOps(current: unknown, ops: unknown): Record<string, unknown> {
  if (!isRecord(current)) throw new Error('Invalid current configuration');
  if (!Array.isArray(ops) || ops.length > MAX_OPS) throw new Error('Invalid settings operations');
  const next: Record<string, unknown> = { ...current };
  for (const raw of ops) {
    if (!isRecord(raw)) throw new Error('Invalid settings operation');
    const { op, path } = raw;
    if (op !== 'set' && op !== 'unset') throw new Error('Invalid settings operation');
    if (!Array.isArray(path) || path.length !== 1 || typeof path[0] !== 'string') {
      throw new Error('Invalid settings path');
    }
    const key = path[0];
    const field = FIELDS_BY_KEY.get(key);
    if (!field || key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new Error('Unknown setting');
    }
    if (op === 'unset') {
      delete next[key];
      continue;
    }
    const value = raw.value;
    if (!scalar(value)) throw new Error('Invalid setting value');
    if ((field.kind === 'text' || field.kind === 'secret') && typeof value !== 'string') {
      throw new Error('Invalid setting value');
    }
    if (field.kind === 'number' && typeof value !== 'number') throw new Error('Invalid setting value');
    if (field.kind === 'boolean' && typeof value !== 'boolean') throw new Error('Invalid setting value');
    if (field.kind === 'select' && (
      typeof value !== 'string' || (field.options !== undefined && !field.options.includes(value))
    )) throw new Error('Invalid setting value');
    if (typeof value === 'string' && value.length > MAX_TEXT) throw new Error('Setting value too long');
    next[key] = value;
  }
  return next;
}

function configEditorOf(ctx: Context): any {
  const context = ctx as any;
  if (typeof context.get === 'function') return context.get('configEditor');
  return context.configEditor;
}

function entryOf(ctx: Context): any {
  const fromContext = (ctx as any).fiber?.entry;
  if (fromContext !== undefined) return fromContext;
  const editor = configEditorOf(ctx);
  if (editor && typeof editor.entries === 'function') {
    try {
      const entries = editor.entries();
      if (Array.isArray(entries)) {
        return entries.find((entry: any) =>
          entry?.options?.name === '@vuldin/yapa' || entry?.options?.id === 'include:yapa');
      }
    } catch {
      // fall through
    }
  }
  return undefined;
}

function overrideOf(ctx: Context, entry: any): Record<string, unknown> | undefined {
  const editor = configEditorOf(ctx);
  if (!entry || !editor || typeof editor.configuration !== 'function') return undefined;
  try {
    const rows = editor.configuration();
    if (!Array.isArray(rows)) return undefined;
    const row = rows.find((item: any) =>
      item?.entry === entry
      || (entry.id !== undefined && item?.entry?.id === entry.id));
    return isRecord(row?.override) ? row.override : undefined;
  } catch {
    return undefined;
  }
}

function headers(): { 'cache-control': string } {
  return { 'cache-control': 'no-store' };
}

/** Register GET/POST /api/yapa.settings on the authenticated Web connection. */
export function registerSettingsRoute(
  ctx: Context,
  getConfig: () => unknown,
  secrets: SettingsSecrets = {},
): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as any).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;
    connection.fetch.register({
      path: SETTINGS_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        try {
          if (request.method === 'GET') {
            const entry = entryOf(ctx);
            const editor = configEditorOf(ctx);
            const override = overrideOf(ctx, entry);
            return Response.json({
              values: publicConfig(getConfig()),
              user: publicUser(override),
              ...await withStoredSecrets(publicEffective(getConfig(), override), secrets.credentials),
              writable: Boolean(entry && editor && typeof editor.edit === 'function'),
            }, { headers: headers() });
          }
          if (request.method !== 'POST') {
            return Response.json({ error: 'Method not allowed' }, { status: 405, headers: headers() });
          }

          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return Response.json({ error: 'Invalid JSON' }, { status: 400, headers: headers() });
          }
          if (!isRecord(body)) {
            return Response.json({ error: 'Invalid request' }, { status: 400, headers: headers() });
          }

          const entry = entryOf(ctx);
          const editor = configEditorOf(ctx);
          if (!entry || !editor || typeof editor.edit !== 'function') {
            return Response.json(
              { error: 'YAPA settings cannot be saved in this profile' },
              { status: 503, headers: headers() },
            );
          }

          let nextConfig: Record<string, unknown> | undefined;
          let secretChanged = false;
          try {
            const { rest, changed } = await applyStoredSecretOps(body.ops, secrets.credentials);
            secretChanged = changed;
            const current = getConfig();
            // Only stored secrets, and none of them in the row: no row edit, no restart.
            const rowTouched = rest.some(op => !(isRecord(op) && op.op === 'unset' && Array.isArray(op.path)
              && Object.hasOwn(STORED_SECRETS, String(op.path[0])) && !(isRecord(current) && Object.hasOwn(current, String(op.path[0])))));
            if (rowTouched) {
              await editor.edit(entry, (cur: unknown) => {
                nextConfig = applyConfigOps(cur, rest);
                return nextConfig;
              });
            }
          } catch {
            return Response.json(
              { error: 'Could not save YAPA settings' },
              { status: 400, headers: headers() },
            );
          }

          const changed = new Set<string>();
          if (Array.isArray(body.ops)) {
            for (const op of body.ops) {
              if (isRecord(op) && Array.isArray(op.path) && typeof op.path[0] === 'string') {
                const field = FIELDS_BY_KEY.get(op.path[0]);
                if (field && field.kind !== 'secret') changed.add(op.path[0]);
              }
            }
          }
          for (const key of changed) {
            recordImpact({ kind: 'settings.changed', key, source: 'settings-page' });
          }

          if (secretChanged) await Promise.resolve(secrets.secretChanged?.()).catch(() => undefined);
          const override = overrideOf(ctx, entry);
          const effectiveConfig = nextConfig ?? getConfig();
          return Response.json({
            values: publicConfig(effectiveConfig),
            user: publicUser(override),
            ...await withStoredSecrets(publicEffective(effectiveConfig, override), secrets.credentials),
            writable: true,
          }, { headers: headers() });
        } catch {
          return Response.json(
            { error: 'YAPA settings unavailable' },
            { status: 503, headers: headers() },
          );
        }
      },
    });
  });
}
