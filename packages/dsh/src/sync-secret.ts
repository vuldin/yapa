/**
 * The sync database URL is a secret (it carries the database password), so
 * it lives in the Host's credential store, never in the `yapa` row of the
 * profile's `cordis.patch.yml` (YAPA-SECRETS-1, vuldin-752).
 *
 * The URL is stored under the credential reference `YAPA_SYNC_DATABASE_URL`.
 * A reference resolves the stored value first and then the launch
 * environment, so `YAPA_SYNC_DATABASE_URL=… dsh` keeps working unchanged.
 * A URL still found in the row (written by an older YAPA, or by hand) moves
 * into the store once and is removed from the row.
 *
 * Official DSH packages are external to this bundle and imported as types
 * only, so the credentials service is reached through `ctx.get('credentials')`
 * and a reference is its plain environment-variable name.
 */
import type { Context } from '@deepseek-ai/cordis';

export const SYNC_URL_REF = 'YAPA_SYNC_DATABASE_URL';

/** The slice of the DSH credentials service this plugin uses. */
export interface CredentialsLike {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>;
  describe(ref: string): Promise<{ configured: boolean; source?: string; writable: boolean }>;
  set(ref: string, value: string): Promise<void>;
  unset(ref: string): Promise<void>;
}

/** The Host credentials service, or undefined in a composition without one. */
export function credentialsOf(ctx: Context): CredentialsLike | undefined {
  const c = ctx as any;
  try {
    const svc = typeof c.get === 'function' ? c.get('credentials') : c.credentials;
    return svc && typeof svc.resolve === 'function' && typeof svc.set === 'function' ? svc as CredentialsLike : undefined;
  } catch {
    return undefined;
  }
}

/** The stored (or environment) sync URL, or undefined while none is configured. */
export async function resolveSyncUrl(credentials: CredentialsLike | undefined): Promise<string | undefined> {
  if (!credentials) return process.env[SYNC_URL_REF] || undefined;
  const hit = await credentials.resolve(SYNC_URL_REF);
  return hit?.value || undefined;
}

/** Is a sync URL configured, and where from (`store`, `env`, ...)? Never the value. */
export async function describeSyncUrl(credentials: CredentialsLike | undefined): Promise<{ configured: boolean; source?: string }> {
  if (!credentials) return process.env[SYNC_URL_REF] ? { configured: true, source: 'env' } : { configured: false };
  const info = await credentials.describe(SYNC_URL_REF);
  return { configured: info.configured, ...(info.source ? { source: info.source } : {}) };
}

export type MigrationResult = 'none' | 'migrated' | 'kept';

/**
 * Move a plaintext `syncDatabaseUrl` out of the row into the credential
 * store, then remove it from the row. Without a credential store, or when
 * storing or editing fails, the row keeps the URL (sync still works) and the
 * reason is reported on stderr: nothing is ever lost.
 */
export async function migratePlaintextSyncUrl(
  rowUrl: unknown,
  credentials: CredentialsLike | undefined,
  removeFromRow: () => Promise<void>,
  log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): Promise<MigrationResult> {
  if (typeof rowUrl !== 'string' || !rowUrl.trim()) return 'none';
  if (!credentials) {
    log('[yapa] the sync database URL is stored in plain text in the profile, and this DSH has no credential store to move it to.');
    return 'kept';
  }
  try {
    const info = await credentials.describe(SYNC_URL_REF);
    if (!info.writable) {
      log('[yapa] the sync database URL is stored in plain text in the profile: the credential store is read-only, so it stays there.');
      return 'kept';
    }
    await credentials.set(SYNC_URL_REF, rowUrl.trim());
  } catch (e) {
    log(`[yapa] could not move the sync database URL into the credential store; it stays in the profile for now (${(e as Error).message}).`);
    return 'kept';
  }
  try {
    await removeFromRow();
  } catch (e) {
    log(`[yapa] the sync database URL is now in the credential store, but could not be removed from the profile; remove syncDatabaseUrl from the yapa row by hand (${(e as Error).message}).`);
    return 'kept';
  }
  log('[yapa] moved the sync database URL from the profile into the DSH credential store.');
  return 'migrated';
}
