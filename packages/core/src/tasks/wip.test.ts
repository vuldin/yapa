import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { claimsFor, describeClaim } from './claim.js';
import { nextTasks } from './next.js';
import { getTask, updateTask } from './update.js';
import { TaskWipCapError } from './wip.js';

let root: string;
let storeDir: string;

const ready = {
  status: 'pending' as const,
  value: 'WIP caps hold a stage at its configured limit',
  acceptance: 'Claims over the cap warn or refuse, and task_next omits work',
  size_hint: 'small',
};

function configure(
  caps?: Record<string, { in_progress?: number; verifying?: number }>,
  mode: 'warn' | 'hard' = 'warn',
  username = 'tester',
) {
  setConfig(createConfig({
    YAPA_USERNAME: username,
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
    YAPA_IMPACT_ENABLED: 'false',
    ...(caps ? { YAPA_WIP_CAPS: JSON.stringify(caps) } : {}),
    YAPA_WIP_CAP_MODE: mode,
  }));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-wip-caps-'));
  storeDir = join(root, 'store');
  setStore(createLocalStore(storeDir));
});

beforeEach(() => configure());

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('WIP caps', () => {
  it('warns an explicit claim past a configured cap in warn mode and still claims', async () => {
    const C = 'private-wip-warn';
    configure({ [C]: { in_progress: 1 } }, 'warn');
    const a = await createTask('first in progress', ready, C);
    const b = await createTask('second in progress', ready, C);

    const first = await updateTask(a, { status: 'in_progress' }, { session: 'sess-a' });
    expect(first.wipWarning).toBeUndefined();

    const second = await updateTask(b, { status: 'in_progress' }, { session: 'sess-a' });
    expect(second.claim).toMatchObject({ kind: 'granted' });
    expect(second.wipWarning).toMatch(/WIP cap warning/);
    expect(second.wipWarning).toMatch(/in_progress in private-wip-warn already has 1\/1 live claim/);
    expect(describeClaim(second.claim!)).toContain('WIP cap warning');
    expect((await getTask(b))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C))?.size).toBe(2);
  });

  it('refuses a claim past the cap in hard mode without leaving a lease behind', async () => {
    const C = 'private-wip-hard';
    configure({ [C]: { in_progress: 1 } }, 'hard');
    const a = await createTask('first in progress', ready, C);
    const b = await createTask('second in progress', ready, C);
    await updateTask(a, { status: 'in_progress' }, { session: 'sess-a' });

    await expect(updateTask(b, { status: 'in_progress' }, { session: 'sess-a' }))
      .rejects.toBeInstanceOf(TaskWipCapError);

    expect((await getTask(b))?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.has(b)).toBe(false);
    expect((await claimsFor(C))?.size).toBe(1);
  });

  it('counts only the current user\'s live claims in that collection', async () => {
    const C = 'private-wip-user';
    configure({ [C]: { in_progress: 1 } }, 'hard', 'alex');
    const theirs = await createTask('alex work', ready, C);
    await updateTask(theirs, { status: 'in_progress' }, { session: 'alex-1' });

    configure({ [C]: { in_progress: 1 } }, 'hard', 'tester');
    const mine = await createTask('my first work', ready, C);
    const second = await createTask('my second work', ready, C);
    expect((await updateTask(mine, { status: 'in_progress' }, { session: 'tester-1' })).claim)
      .toMatchObject({ kind: 'granted' });
    await expect(updateTask(second, { status: 'in_progress' }, { session: 'tester-1' }))
      .rejects.toBeInstanceOf(TaskWipCapError);
    expect((await getTask(theirs))?.metadata.status).toBe('in_progress');
  });

  it('does not consume another slot when renewing or reclaiming a task already held', async () => {
    const C = 'private-wip-renew';
    configure({ [C]: { in_progress: 1 } }, 'hard');
    const id = await createTask('held work', ready, C);
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-a' });

    const renewed = await updateTask(id, { status: 'in_progress' }, { session: 'sess-a' });
    expect(renewed.claim).toMatchObject({ kind: 'granted', renewed: true });
    expect(renewed.wipWarning).toBeUndefined();

    const reclaimed = await updateTask(id, { status: 'in_progress' }, { session: 'sess-b', reclaim: true });
    expect(reclaimed.claim).toMatchObject({ kind: 'granted' });
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-b');
  });

  it('releases the WIP slot when a task is paused at its stage', async () => {
    const C = 'private-wip-blocked';
    configure({ [C]: { in_progress: 1 } }, 'hard');
    const a = await createTask('will block', ready, C);
    const b = await createTask('can start', ready, C);
    await updateTask(a, { status: 'in_progress' }, { session: 'sess-a' });
    await updateTask(a, { paused: true, blockedReason: 'waiting on access' }, { session: 'sess-a' });

    expect((await updateTask(b, { status: 'in_progress' }, { session: 'sess-a' })).claim)
      .toMatchObject({ kind: 'granted' });
  });

  it('tracks in_progress and verifying caps separately', async () => {
    const C = 'private-wip-stages';
    configure({ [C]: { in_progress: 1, verifying: 1 } }, 'hard');
    const a = await createTask('implemented then verifying', ready, C);
    const b = await createTask('next implementation', ready, C);
    const c = await createTask('blocked implementation', ready, C);

    await updateTask(a, { status: 'in_progress' }, { session: 'sess-a' });
    expect((await updateTask(a, { status: 'verifying' }, { session: 'sess-a' })).claim)
      .toMatchObject({ kind: 'granted' });
    expect((await updateTask(b, { status: 'in_progress' }, { session: 'sess-a' })).claim)
      .toMatchObject({ kind: 'granted' });
    await expect(updateTask(c, { status: 'in_progress' }, { session: 'sess-a' }))
      .rejects.toBeInstanceOf(TaskWipCapError);
  });

  it('omits otherwise-ready work when a cap is full and says why', async () => {
    const C = 'private-wip-next';
    configure({ [C]: { in_progress: 1 } }, 'warn');
    const a = await createTask('already in progress', ready, C);
    const b = await createTask('otherwise ready', ready, C);
    await updateTask(a, { status: 'in_progress' }, { session: 'sess-a' });

    const queue = await nextTasks({ collection: C });
    expect(queue.ready.map(t => t.id)).not.toContain(b);
    expect(queue.wipCap).toMatchObject({
      collection: C, stage: 'in_progress', count: 1, limit: 1, mode: 'warn', user: 'tester',
    });
    expect(queue.skipped.find(s => s.id === b)?.reason).toMatch(/^WIP cap reached for in_progress/);

    const claimed = await nextTasks({ collection: C, claim: true, session: 'sess-b' });
    expect(claimed.claimed?.id).not.toBe(b);
    expect((await getTask(b))?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.has(b)).toBe(false);
  });

  it('omits verifying work from the verification queue at the verifying cap', async () => {
    const C = 'private-wip-verify-queue';
    configure({ [C]: { verifying: 1 } }, 'hard');
    const held = await createTask('already verifying', { ...ready, status: 'verifying' }, C);
    const queued = await createTask('queued verification', { ...ready, status: 'verifying' }, C);
    await updateTask(held, { status: 'verifying' }, { session: 'sess-a' });

    const queue = await nextTasks({ collection: C, queue: 'verification' });
    expect(queue.ready.map(t => t.id)).not.toContain(queued);
    expect(queue.wipCap).toMatchObject({ stage: 'verifying', count: 1, limit: 1, mode: 'hard' });
    expect(queue.skipped.find(s => s.id === queued)?.reason).toMatch(/^WIP cap reached for verifying/);

    const claimed = await nextTasks({ collection: C, queue: 'verification', claim: true, session: 'sess-b' });
    expect(claimed.claimed).toBeUndefined();
    expect((await claimsFor(C))?.has(queued)).toBe(false);
  });

  it('holds each stage at its own cap in the default ready queue', async () => {
    const C = 'private-wip-mixed';
    configure({ [C]: { in_progress: 1, verifying: 1 } }, 'warn');
    const held = await createTask('already implementing', ready, C);
    const implement = await createTask('next implementation', ready, C);
    const verify = await createTask('verifying next', { ...ready, status: 'verifying' }, C);
    await updateTask(held, { status: 'in_progress' }, { session: 'sess-a' });

    const queue = await nextTasks({ collection: C });
    expect(queue.ready.map(t => t.id)).toContain(verify);
    expect(queue.ready.map(t => t.id)).not.toContain(implement);
    expect(queue.skipped.find(s => s.id === implement)?.reason).toMatch(/^WIP cap reached for in_progress/);
    expect(queue.skipped.find(s => s.id === verify)).toBeUndefined();
    expect(queue.wipCap).toMatchObject({ stage: 'in_progress', count: 1, limit: 1 });
  });

  it('does not let dependency cascade claims bypass the cap', async () => {
    const C = 'private-wip-cascade';
    configure({ [C]: { in_progress: 1 } }, 'hard');
    const blocker = await createTask('blocking prerequisite', ready, C);
    const dependent = await createTask('dependent work', { ...ready, depends_on: [blocker] }, C);

    const claimed = await updateTask(dependent, { status: 'in_progress' }, { session: 'sess-a' });
    expect(claimed.claim).toMatchObject({ kind: 'granted', id: dependent });
    expect(claimed.claimedDependencies ?? []).not.toContain(blocker);
    expect((await getTask(blocker))?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.has(blocker)).toBe(false);
    expect((await claimsFor(C))?.has(dependent)).toBe(true);
  });

  it('does not let dependency cascade claims exceed a cap in warn mode', async () => {
    const C = 'private-wip-cascade-warn';
    configure({ [C]: { in_progress: 1 } }, 'warn');
    const blocker = await createTask('warn-mode prerequisite', ready, C);
    const dependent = await createTask('warn-mode dependent', { ...ready, depends_on: [blocker] }, C);

    const claimed = await updateTask(dependent, { status: 'in_progress' }, { session: 'sess-a' });
    expect(claimed.claim).toMatchObject({ kind: 'granted', id: dependent });
    expect(claimed.claimedDependencies ?? []).not.toContain(blocker);
    expect((await getTask(blocker))?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.has(blocker)).toBe(false);
    expect((await claimsFor(C))?.has(dependent)).toBe(true);
  });

  it('allows a cascade while the cap still has room', async () => {
    const C = 'private-wip-cascade-room';
    configure({ [C]: { in_progress: 2 } }, 'hard');
    const blocker = await createTask('room prerequisite', ready, C);
    const dependent = await createTask('room dependent', { ...ready, depends_on: [blocker] }, C);

    const claimed = await updateTask(dependent, { status: 'in_progress' }, { session: 'sess-a' });
    expect(claimed.claimedDependencies).toEqual([blocker]);
    expect((await getTask(blocker))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C))?.size).toBe(2);
  });

  it('treats a cap of 0 as active', async () => {
    const C = 'private-wip-zero';
    configure({ [C]: { in_progress: 0 } }, 'hard');
    const a = await createTask('zero-cap work', ready, C);
    await expect(updateTask(a, { status: 'in_progress' }, { session: 'sess-a' }))
      .rejects.toBeInstanceOf(TaskWipCapError);
    expect((await claimsFor(C))?.size).toBe(0);

    configure({ [C]: { in_progress: 0 } }, 'warn');
    const queue = await nextTasks({ collection: C });
    expect(queue.ready).toEqual([]);
    expect(queue.wipCap).toMatchObject({ count: 0, limit: 0, mode: 'warn' });
  });
});
