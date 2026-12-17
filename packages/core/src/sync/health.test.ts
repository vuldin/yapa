import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createConfig, setConfig, resetConfig } from '../config.js';
import { healthStatusFor, readSyncHealth, recordSyncHealth, recordUnpushed, redactSyncError } from './health.js';
import {
  isCycleFatal, isSignedOutError, isSyncConfigured, lastSyncError, noteSyncError, noteSyncOk, syncBackendKind,
} from './backend.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-health-'));
  file = join(dir, 'sub', 'sync-health.json');
  setConfig(createConfig({ YAPA_SYNC_HEALTH_FILE: file, YAPA_SYNC_INTERVAL_MS: '60000', YAPA_STATUS_LABEL: 'acme-sync' }));
});

afterEach(() => {
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('sync health record', () => {
  it('maps error codes to what the person sees', () => {
    expect(healthStatusFor('unreachable')).toBe('unreachable');
    expect(healthStatusFor('token_command')).toBe('error');
    expect(healthStatusFor('unauthenticated')).toBe('error');
    expect(healthStatusFor('cloud_run_unauthenticated')).toBe('error');
    expect(healthStatusFor('rate_limited')).toBe('error');
    expect(healthStatusFor(undefined)).toBe('error');
  });

  it('keeps the start of a failure streak across observations, and clears it on success', () => {
    recordSyncHealth({ status: 'ok' }, 1000);
    const first = recordSyncHealth({ status: 'signed_out', code: 'token_command', message: 'no token' }, 2000)!;
    expect(first).toMatchObject({ status: 'signed_out', since: 2000, at: 2000, last_ok_at: 1000, label: 'acme-sync', remote: 'acme-sync', interval_ms: 60000 });
    // A different failure later is still the same outage.
    recordSyncHealth({ status: 'unreachable', code: 'unreachable' }, 3000);
    expect(readSyncHealth()).toMatchObject({ status: 'unreachable', since: 2000, at: 3000 });
    const ok = recordSyncHealth({ status: 'ok' }, 4000)!;
    expect(ok).toEqual({ status: 'ok', at: 4000, last_ok_at: 4000, interval_ms: 60000, label: 'acme-sync', remote: 'acme-sync' });
  });

  it('keeps the to-push count until a new one is known', () => {
    recordSyncHealth({ status: 'ok', unpushed: 3 }, 1000);
    recordSyncHealth({ status: 'signed_out' }, 2000);
    expect(readSyncHealth()?.unpushed).toBe(3);
    recordUnpushed(5);
    expect(readSyncHealth()).toMatchObject({ status: 'signed_out', since: 2000, unpushed: 5 });
  });

  it('writes 0600 atomically and reads a corrupt file as no record', () => {
    recordSyncHealth({ status: 'ok' }, 1000);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'sub'))).toEqual(['sync-health.json']);
    writeFileSync(file, '{not json');
    expect(readSyncHealth()).toBeUndefined();
  });

  it('records nothing when the file is off', () => {
    setConfig(createConfig({ YAPA_SYNC_HEALTH_FILE: 'off' }));
    expect(recordSyncHealth({ status: 'ok' })).toBeUndefined();
    expect(readSyncHealth()).toBeUndefined();
  });
});

describe('noteSyncError / noteSyncOk', () => {
  it('record failures by code and clear the in-memory error on success', () => {
    noteSyncError(Object.assign(new Error('token command failed'), { code: 'token_command' }));
    expect(readSyncHealth()).toMatchObject({ status: 'error', code: 'token_command' });
    expect(lastSyncError()?.message).toContain('token command failed');
    noteSyncOk(2);
    expect(readSyncHealth()).toMatchObject({ status: 'ok', unpushed: 2 });
    expect(lastSyncError()).toBeUndefined();
  });

  it('a plain error (no code) is a generic sync error', () => {
    noteSyncError(new Error('relation does not exist'));
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ status: 'error', message: 'relation does not exist' });
  });

  it('no longer treats retired service auth codes as signed-out failures', () => {
    expect(isSignedOutError(Object.assign(new Error('x'), { code: 'unauthenticated' }))).toBe(false);
    expect(isSignedOutError(Object.assign(new Error('x'), { code: 'token_command' }))).toBe(false);
    expect(isSignedOutError(Object.assign(new Error('x'), { code: 'unavailable' }))).toBe(false);
  });
});

describe('single-backend error classification', () => {
  it('maps Postgres failures to error/unreachable, never signed_out', () => {
    expect(healthStatusFor('28P01')).toBe('error');
    expect(healthStatusFor('08006')).toBe('error');
    expect(healthStatusFor('ECONNREFUSED')).toBe('error');
    expect(healthStatusFor('unreachable')).toBe('unreachable');
    expect(healthStatusFor(undefined)).toBe('error');

    noteSyncError(Object.assign(new Error('password authentication failed'), { code: '28P01' }));
    expect(readSyncHealth()).toMatchObject({ status: 'error', code: '28P01' });
    expect(isSignedOutError(Object.assign(new Error('x'), { code: '28P01' }))).toBe(false);

    noteSyncError(Object.assign(new Error('connection refused'), { code: 'unreachable' }));
    expect(readSyncHealth()).toMatchObject({ status: 'unreachable', code: 'unreachable' });
  });

  it('isCycleFatal keeps only transport and access codes that end a cycle', () => {
    for (const code of ['unreachable', 'unauthenticated', 'not_member', 'user_inactive', 'rate_limited', 'unavailable']) {
      expect(isCycleFatal(Object.assign(new Error('x'), { code }))).toBe(true);
    }
    for (const code of ['28P01', 'gateway_forbidden', 'no_sync_tool', 'ambiguous_sync_tool', 'token_command']) {
      expect(isCycleFatal(Object.assign(new Error('x'), { code }))).toBe(false);
    }
    expect(isCycleFatal(new Error('plain'))).toBe(false);
  });

  it('selects the direct Postgres backend only when a database URL is configured', () => {
    expect(syncBackendKind(createConfig({}))).toBeUndefined();
    expect(syncBackendKind(createConfig({ YAPA_SYNC_DATABASE_URL: 'postgres://u:p@db:5432/yapa' }))).toBe('postgres');
    expect(isSyncConfigured(createConfig({
      YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u:p@db:5432/yapa',
    }))).toBe(true);
    expect(isSyncConfigured(createConfig({ YAPA_SYNC_ENABLED: 'false', YAPA_SYNC_DATABASE_URL: 'postgres://u:p@db:5432/yapa' }))).toBe(false);
  });
});

describe('sync error redaction', () => {
  const url = 'postgres://user:password@db.example.com:5432/yapa';

  it('redacts database URL credentials before recording a Postgres error', () => {
    setConfig(createConfig({ YAPA_SYNC_HEALTH_FILE: file, YAPA_SYNC_DATABASE_URL: url }));
    noteSyncError(Object.assign(new Error(`could not connect to ${url}`), { code: 'unreachable' }));

    const stored = JSON.parse(readFileSync(file, 'utf-8'));
    expect(stored).toMatchObject({ status: 'unreachable', code: 'unreachable' });
    expect(stored.message).toContain('postgres://***@db.example.com:5432/yapa');
    expect(stored.message).not.toContain('password');
    expect(stored.message).not.toContain('user:password');
    expect(readSyncHealth()?.message).toBe(stored.message);
    expect(lastSyncError()?.message).toBe(stored.message);
  });

  it('redacts credentials in direct health records and legacy files on read', () => {
    recordSyncHealth({ status: 'error', message: `connect failed: ${url}` }, 1000);
    expect(JSON.parse(readFileSync(file, 'utf-8')).message).toBe('connect failed: postgres://***@db.example.com:5432/yapa');

    writeFileSync(file, JSON.stringify({
      status: 'error', at: 1000, interval_ms: 60000, label: 'acme-sync',
      message: 'legacy postgres://alice:hunter2@db.example.com/yapa',
    }));
    const read = readSyncHealth();
    expect(read?.message).toContain('postgres://***@db.example.com/yapa');
    expect(read?.message).not.toContain('hunter2');
  });

  it('redacts URL passwords, query passwords, DSN passwords, and tokens', () => {
    expect(redactSyncError(`could not connect to ${url}`, url)).toBe('could not connect to postgres://***@db.example.com:5432/yapa');
    expect(redactSyncError('connect postgres://host/db?password=s3cret&sslmode=require'))
      .toBe('connect postgres://host/db?password=***&sslmode=require');
    expect(redactSyncError('host=db user=alice password=s3cret dbname=yapa')).toBe('host=db user=alice password=*** dbname=yapa');
    expect(redactSyncError('bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature')).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });
});

describe('refreshSyncHealthNames', () => {
  it('renames the remote in place, and records local only when sync is off and nothing is there', async () => {
    const { refreshSyncHealthNames, readSyncHealth, recordSyncHealth } = await import('./health.js');
    recordSyncHealth({ status: 'ok' }, 5000, file);
    setConfig(createConfig({ YAPA_SYNC_HEALTH_FILE: file, YAPA_REMOTE_NAME: 'acme' }));
    refreshSyncHealthNames(true, file);
    expect(readSyncHealth(file)).toMatchObject({ status: 'ok', at: 5000, remote: 'acme' });
    setConfig(createConfig({ YAPA_SYNC_HEALTH_FILE: file }));
    refreshSyncHealthNames(true, file);
    expect(readSyncHealth(file)?.remote).toBeUndefined();
    rmSync(file, { force: true });
    refreshSyncHealthNames(true, file);
    expect(readSyncHealth(file)).toBeUndefined();
    refreshSyncHealthNames(false, file);
    expect(readSyncHealth(file)?.status).toBe('disabled');
  });
});
