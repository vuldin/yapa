import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, patchDocument } from '../store/index.js';
import { heartbeatIfDue, localCoordination } from '../sync/coordination.js';
import { createTask as createTaskRaw } from './create.js';
import { getTask, updateTask } from './update.js';

let dir: string;

// These fixtures exercise claim heartbeats, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-claim-heartbeat-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_DEVICE_ID: 'dev-hb',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(async () => {
  resetStore();
  resetConfig();
  await rm(dir, { recursive: true, force: true });
});

describe('claim heartbeat', () => {
  it('refreshes the claim expiry carried on the local task document', async () => {
    const id = await createTask('heartbeat claim', {}, 'private-heartbeat');
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-hb' });
    const before = (await getTask(id))?.metadata.claim;
    expect(before).toMatchObject({ user: 'tester', session: 'sess-hb', shared: true });
    // Move the carried expiry back so the test does not depend on a wall-clock
    // second passing between acquisition and heartbeat.
    await patchDocument('private-heartbeat', id, {
      claim: { ...before, heartbeat_at: before.heartbeat_at - 1000, expires_at: before.expires_at - 1000 },
    });
    const expiredAround = (await getTask(id))?.metadata.claim;

    const later = Math.floor(Date.now() / 1000) + 10_000;
    expect(await heartbeatIfDue(['sess-hb'], later)).toBeGreaterThanOrEqual(1);

    const after = (await getTask(id))?.metadata.claim;
    expect(after).toMatchObject({ user: 'tester', session: 'sess-hb', shared: true });
    expect(Number(after.expires_at)).toBeGreaterThan(Number(expiredAround.expires_at));
    expect(Number(after.heartbeat_at)).toBeGreaterThan(Number(expiredAround.heartbeat_at));
  });

  it('clears the carried claim when its lease is lost', async () => {
    const id = await createTask('lost heartbeat claim', {}, 'private-heartbeat');
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-lost' });
    expect((await getTask(id))?.metadata.claim).toMatchObject({ session: 'sess-lost' });

    // Drop the lease without the session's own release marker: the heartbeat
    // sees the watched key missing and must stop showing the claim.
    await localCoordination().leaseRelease('private-heartbeat', id, 'sess-lost', 'done');
    await heartbeatIfDue(['sess-lost'], Math.floor(Date.now() / 1000) + 10_000);

    expect((await getTask(id))?.metadata.claim).toBeUndefined();
  });
});
