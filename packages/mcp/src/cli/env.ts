import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConfig, importLegacyScope } from '@yapa/core';

const PLUGIN_OPTION_PREFIX = 'CLAUDE_PLUGIN_OPTION_';
const RETIRED_STORAGE_ENV = [
  'YAPA_STORAGE', 'YAPA_CHROMA_URL', 'YAPA_EMBEDDING_PROVIDER', 'YAPA_EMBEDDING_MODEL',
  'YAPA_VOYAGE_API_KEY',
] as const;

/** A warning for storage/embedding options removed when the local store became the only path. */
export function retiredStorageEnvWarning(env: Record<string, string | undefined>): string | undefined {
  const found = RETIRED_STORAGE_ENV.filter(key => env[key] !== undefined && env[key] !== '');
  if (!found.length) return undefined;
  return `[yapa] ignoring removed storage/embedding environment options (${found.join(', ')}): `
    + 'the embedded local store and in-process MiniLM are the only path; data in an old ChromaDB store is not read.\n';
}

/**
 * Hook commands run as plain subprocesses of Claude Code, so they don't see
 * the env the yapa MCP server was configured with. Resolve the same settings
 * the server gets, in priority order:
 *
 *   1. explicit YAPA_* env (the user's shell, or a hook's own env)
 *   2. plugin options — Claude Code exports userConfig to plugin hooks as
 *      CLAUDE_PLUGIN_OPTION_<KEY>; key `sync_database_url` -> YAPA_SYNC_DATABASE_URL
 *   3. the `yapa` server's env block in ~/.claude.json (a `claude mcp add`
 *      install), project-scoped entry for `cwd` first, then user scope —
 *      only when NOT running as a plugin hook
 *
 * Returns only the variables to add; never overrides what's already set.
 */
export function resolveHostEnv(
  env: Record<string, string | undefined>,
  claudeConfig: any,
  cwd?: string,
): Record<string, string> {
  const add: Record<string, string> = {};
  const offer = (key: string, value: unknown) => {
    if (typeof value !== 'string' || value === '') return;
    if (env[key] !== undefined || add[key] !== undefined) return;
    add[key] = value;
  };

  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(PLUGIN_OPTION_PREFIX)) {
      offer(`YAPA_${key.slice(PLUGIN_OPTION_PREFIX.length)}`, value);
    }
  }

  // Running as a plugin hook: the hooks share the model cache with the
  // plugin's server.
  // Plugin options are then the ONLY source — falling through to a legacy
  // `claude mcp add` entry would mix two installs' settings (e.g. hooks
  // syncing as one user while the plugin's server runs as another).
  if (env.CLAUDE_PLUGIN_ROOT) {
    if (env.CLAUDE_PLUGIN_DATA) offer('YAPA_MODEL_CACHE_DIR', join(env.CLAUDE_PLUGIN_DATA, 'models'));
    return add;
  }

  const projectEnv = cwd ? claudeConfig?.projects?.[cwd]?.mcpServers?.yapa?.env : undefined;
  for (const block of [projectEnv, claudeConfig?.mcpServers?.yapa?.env]) {
    if (!block || typeof block !== 'object') continue;
    for (const [key, value] of Object.entries(block)) offer(key, value);
  }
  return add;
}

/**
 * Plugin options as YAPA_* variables, read from Claude Code settings
 * (`pluginConfigs["yapa@yapa"].options`), for commands run from a plain
 * shell (`yapa coord`, called by scripts) that get no CLAUDE_PLUGIN_OPTION_*.
 * Only when the plugin is enabled; never overrides what's already set.
 */
export function pluginSettingsEnv(env: Record<string, string | undefined>, settings: any): Record<string, string> {
  const add: Record<string, string> = {};
  if (settings?.enabledPlugins?.['yapa@yapa'] !== true) return add;
  const options = settings?.pluginConfigs?.['yapa@yapa']?.options;
  if (!options || typeof options !== 'object') return add;
  for (const [key, value] of Object.entries(options)) {
    const name = `YAPA_${key.toUpperCase()}`;
    const v = typeof value === 'boolean' || typeof value === 'number' ? String(value) : value;
    if (typeof v === 'string' && v !== '' && env[name] === undefined) add[name] = v;
  }
  return add;
}

/**
 * For `yapa coord` from a shell: explicit env, then the enabled plugin's
 * options in settings.json, then a `claude mcp add` install (adoptHostEnv).
 */
export function adoptCliEnv(cwd?: string): void {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf-8'));
    const add = pluginSettingsEnv(process.env, settings);
    if (Object.keys(add).length) {
      Object.assign(process.env, add);
      const warning = retiredStorageEnvWarning(process.env);
      if (warning) process.stderr.write(warning);
      adoptLegacyScope();
      return; // the plugin is the install; do not mix in a legacy mcp entry
    }
  } catch {
    // no settings.json: fall through
  }
  adoptHostEnv(cwd);
}

/**
 * Folder rules an install still holds the old way (the project_roots,
 * customers and collection_map options: YAPA_* env, CLAUDE_PLUGIN_OPTION_*,
 * or the plugin's options in Claude Code settings), moved into the scope
 * file once, while it doesn't exist yet (core importLegacyScope).
 */
export function adoptLegacyScope(env: Record<string, string | undefined> = process.env): boolean {
  let options: Record<string, unknown> | undefined;
  try {
    const dir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    options = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf-8'))?.pluginConfigs?.['yapa@yapa']?.options;
  } catch {
    options = undefined;
  }
  const pick = (key: string): string | undefined => {
    for (const v of [env[`YAPA_${key.toUpperCase()}`], env[`${PLUGIN_OPTION_PREFIX}${key.toUpperCase()}`], options?.[key]]) {
      if (typeof v === 'string' && v.trim()) return v;
    }
    return undefined;
  };
  try {
    return importLegacyScope(
      { project_roots: pick('project_roots'), customers: pick('customers'), collection_map: pick('collection_map') },
      createConfig(env).SCOPE_FILE,
    );
  } catch (e) {
    process.stderr.write(`[yapa] could not move the old folder rules into the scope file: ${e instanceof Error ? e.message : e}\n`);
    return false;
  }
}

/** Apply resolveHostEnv to process.env (reads ~/.claude.json if present). */
export function adoptHostEnv(cwd?: string): void {
  let claudeConfig: any;
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? homedir();
    claudeConfig = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf-8'));
  } catch {
    claudeConfig = undefined; // other harness, or Claude Code not installed
  }
  Object.assign(process.env, resolveHostEnv(process.env, claudeConfig, cwd));
  const warning = retiredStorageEnvWarning(process.env);
  if (warning) process.stderr.write(warning);
  adoptLegacyScope();
}
