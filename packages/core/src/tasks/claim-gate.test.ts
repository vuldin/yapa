import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, getConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { installBaselineProjectSpec } from '../specs/store.js';
import { beginSpecRevalidation, endSpecRevalidation } from '../specs/revalidation.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { createTaskWithMetadata } from './create.js';
import { getTask, updateTask } from './update.js';
import { claimBeforeWork, isFileChangingTool } from './claim-gate.js';

let root: string;
const base = (extra: Record<string, string> = {}) => createConfig({
  YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
  YAPA_LOCAL_STORE_PATH: join(root, 'store'), YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  YAPA_LEASE_STATE_DIR: join(root, 'leases'), ...extra,
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-claim-gate-'));
  setConfig(base());
  setStore(createLocalStore(join(root, 'store')));
});
afterAll(() => { resetStore(); resetConfig(); rmSync(root, { recursive: true, force: true }); });
afterEach(() => { setHostLLMCaller(undefined); setConfig(base()); });

const dor = { value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const conforms = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
const conflict = async () => JSON.stringify({ outcome: 'conflict', clauses: ['SCOPE-2'], rationale: 'Conflicts.' });

describe('claim before work (vuldin-780)', () => {
  it('defaults to deny and treats unset, empty or unknown modes as deny', () => {
    expect(base().CLAIM_GATE).toBe('deny');
    expect(base({ YAPA_CLAIM_GATE: '' }).CLAIM_GATE).toBe('deny');
    expect(base({ YAPA_CLAIM_GATE: 'denny' }).CLAIM_GATE).toBe('deny');
    expect(base({ YAPA_CLAIM_GATE: 'warn' }).CLAIM_GATE).toBe('warn');
    expect(base({ YAPA_CLAIM_GATE: 'off' }).CLAIM_GATE).toBe('off');
  });

  it('classifies file-changing tools, not shell or read tools', () => {
    for (const t of ['edit', 'write', 'apply_patch', 'MultiEdit', 'NotebookEdit']) expect(isFileChangingTool(t)).toBe(true);
    for (const t of ['bash', 'read', 'grep', 'Glob', 'yapa_task_update']) expect(isFileChangingTool(t)).toBe(false);
  });

  it('never blocks in a project without a spec but still claims its candidate; does nothing when off', async () => {
    expect(await claimBeforeWork({ collection: 'private-gate-nospec', sessionId: 's', candidateIds: [] })).toMatchObject({ action: 'allow', inactive: true });
    const plain = await createTaskWithMetadata('Unspecced work', { status: 'pending', ...dor }, 'private-gate-nospec');
    expect(await claimBeforeWork({ collection: 'private-gate-nospec', sessionId: 's', candidateIds: [plain.id] }))
      .toMatchObject({ action: 'allow', claimed: true, holding: plain.id });
    const project = 'private-gate-off';
    await installBaselineProjectSpec(project);
    setConfig(base({ YAPA_CLAIM_GATE: 'off' }));
    expect(await claimBeforeWork({ collection: project, sessionId: 's', candidateIds: [] })).toMatchObject({ action: 'allow', inactive: true });
  });

  it('claims the session candidate through admission, then reports the held claim', async () => {
    const project = 'private-gate-claim';
    await installBaselineProjectSpec(project);
    setHostLLMCaller(conforms);
    const task = await createTaskWithMetadata('Do the session work', { status: 'pending', ...dor }, project);
    const r = await claimBeforeWork({ collection: project, sessionId: 'sess-a', candidateIds: [task.id] });
    expect(r).toMatchObject({ action: 'allow', claimed: true, holding: task.id });
    expect((await getTask(task.id))?.metadata.status).toBe('in_progress');
    expect(await claimBeforeWork({ collection: project, sessionId: 'sess-a', candidateIds: [] })).toMatchObject({ action: 'allow', holding: task.id });
  });

  it('accepts a proposed candidate first, and never bypasses a spec gate', async () => {
    const project = 'private-gate-proposed';
    await installBaselineProjectSpec(project);
    setHostLLMCaller(conflict);
    const gated = await createTaskWithMetadata('Conflicting work', { status: 'proposed', ...dor }, project);
    setHostLLMCaller(async () => { throw new Error('the model must not be called while the decision is open'); });
    const r = await claimBeforeWork({ collection: project, sessionId: 'sess-b', candidateIds: [gated.id] });
    expect(r).toMatchObject({ action: 'deny', reason: expect.stringContaining(`${gated.id} could not be claimed`) });
    expect((await getTask(gated.id))?.metadata.status).toBe('proposed');

    setHostLLMCaller(conforms);
    const ok = await createTaskWithMetadata('Fine work', { status: 'proposed', ...dor }, project);
    expect(await claimBeforeWork({ collection: project, sessionId: 'sess-b', candidateIds: [ok.id] }))
      .toMatchObject({ action: 'allow', claimed: true, holding: ok.id });
  });

  it('denies with no candidate by default, names created tasks without claiming them, and warns only in explicit warn mode', async () => {
    const project = 'private-gate-none';
    await installBaselineProjectSpec(project);
    setHostLLMCaller(conforms);
    const created = await createTaskWithMetadata('Backlog follow-up', { status: 'pending', ...dor }, project);
    const denied = await claimBeforeWork({ collection: project, sessionId: 'sess-c', candidateIds: [], createdIds: [created.id] });
    expect(denied).toMatchObject({ action: 'deny', reason: expect.stringContaining(`${created.id} (created this session)`) });
    expect((await getTask(created.id))?.metadata.status).toBe('pending');

    setConfig(base({ YAPA_CLAIM_GATE: 'warn' }));
    expect(await claimBeforeWork({ collection: project, sessionId: 'sess-c', candidateIds: [] }))
      .toMatchObject({ action: 'warn', reason: expect.stringContaining('not covered by a task claim') });
  });

  it('does not take a task another session holds', async () => {
    const project = 'private-gate-held';
    await installBaselineProjectSpec(project);
    setHostLLMCaller(conforms);
    const task = await createTaskWithMetadata('Someone else is on it', { status: 'pending', ...dor }, project);
    await updateTask(task.id, { status: 'in_progress' }, { session: 'sess-other' });
    const r = await claimBeforeWork({ collection: project, sessionId: 'sess-d', candidateIds: [task.id] });
    expect(r).toMatchObject({ action: 'deny', reason: expect.stringContaining('already in progress for another session') });
  });

  it('holds file changes while a batch revalidates, even with a claim held or the gate off', async () => {
    const project = 'private-gate-revalidating';
    await installBaselineProjectSpec(project);
    setHostLLMCaller(conforms);
    const task = await createTaskWithMetadata('Work under revalidation', { status: 'pending', ...dor }, project);
    await updateTask(task.id, { status: 'in_progress' }, { session: 'sess-r' });
    beginSpecRevalidation({ collection: project, batchId: 'vuldin-test-hold' });
    try {
      const denied = await claimBeforeWork({ collection: project, sessionId: 'sess-r', candidateIds: [task.id] });
      expect(denied).toMatchObject({
        action: 'deny',
        reason: expect.stringContaining('vuldin-test-hold'),
      });
      expect(denied).toMatchObject({
        action: 'deny',
        reason: expect.stringContaining('waiting for spec revalidation'),
      });
      const previous = getConfig();
      setConfig({ ...previous, CLAIM_GATE: 'off' });
      try {
        expect(await claimBeforeWork({ collection: project, sessionId: 'sess-r', candidateIds: [task.id] }))
          .toMatchObject({ action: 'deny', reason: expect.stringContaining('vuldin-test-hold') });
      } finally {
        setConfig(previous);
      }
    } finally {
      endSpecRevalidation(project, 'vuldin-test-hold');
    }
    expect(await claimBeforeWork({ collection: project, sessionId: 'sess-r', candidateIds: [task.id] }))
      .toMatchObject({ action: 'allow', holding: task.id });
  });
});
