import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore } from '../store/index.js';
import { createTask, createTaskWithMetadata } from './create.js';
import { getTask } from './update.js';
import { listTasks } from './list.js';
import { duplicateTaskInNeighbors, findOpenTaskCandidates, findReferencedTask, matchOpenTask, taskIdsInText } from './duplicates.js';

let dir: string;
const C = 'private-dedupe';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-dedupe-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_COMPACTION_THRESHOLD: '100000' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('shared task creation dedupe', () => {
  it('returns the existing open task instead of creating a near-copy', async () => {
    const first = await createTaskWithMetadata('Repair the podcast feed timeout', {}, C);
    const second = await createTaskWithMetadata('  repair the podcast feed timeout!  ', {}, C);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);
    expect(second.existing).toMatchObject({ id: first.id, title: first.metadata.title, match: 'title' });
    expect(second.metadata.id).toBe(first.id);
    expect((await listTasks({ collection: C })).filter(t => t.title === first.metadata.title)).toHaveLength(1);
    expect(await getTask(second.id)).toBeTruthy();
  });

  it('allows a genuinely separate task only when asked', async () => {
    const title = 'Review the backup policy';
    const first = await createTask(title, {}, C);
    const second = await createTaskWithMetadata(title, {}, C, { allowDuplicate: true });
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first);
    expect((await listTasks({ collection: C })).filter(t => t.title === title)).toHaveLength(2);
  });

  it('does not let a closed task block new work, and does not match across collections', async () => {
    const done = await createTaskWithMetadata('Publish the weekly report', { status: 'complete' }, C);
    const fresh = await createTaskWithMetadata('Publish the weekly report', {}, C);
    expect(fresh.created).toBe(true);
    expect(fresh.id).not.toBe(done.id);
    const other = await createTaskWithMetadata('Publish the weekly report', {}, 'private-dedupe-other');
    expect(other.created).toBe(true);
    expect(other.id).not.toBe(fresh.id);
    expect(other.id).not.toBe(done.id);
  });

  it('uses the configured similarity threshold and ignores closed neighbors', () => {
    const neighbors = [
      { id: 'closed', content: 'Fix the importer', metadata: { status: 'complete' }, distance: 0.01 },
      { id: 'near', content: 'Fix the importer now', metadata: { status: 'pending' }, distance: 0.12 },
      { id: 'far', content: 'Unrelated work', metadata: { status: 'pending' }, distance: 0.9 },
    ];
    expect(duplicateTaskInNeighbors(neighbors, 'Fix the importer', { distance: 0.2 })?.id).toBe('near');
    expect(duplicateTaskInNeighbors(neighbors, 'Fix the importer', { distance: 0.05 })).toBeUndefined();
    expect(duplicateTaskInNeighbors(neighbors, 'Fix the importer', { distance: 0.9 })?.id).toBe('near');
    expect(duplicateTaskInNeighbors(neighbors, 'Fix the importer', { distance: 0.1 })).toBeUndefined();
    expect(duplicateTaskInNeighbors([{ ...neighbors[1], metadata: { status: 'complete' } }], 'Fix the importer', { distance: 0.2 })).toBeUndefined();
    expect(duplicateTaskInNeighbors([{ ...neighbors[1], metadata: { status: 'pending', archived: true } }], 'Fix the importer', { distance: 0.2 })).toBeUndefined();
    // Near-identical embeddings do not merge numbered tasks or titles with no shared wording.
    expect(duplicateTaskInNeighbors([{ id: 'zero', content: 'dep 0', metadata: { status: 'pending' }, distance: 0 }], 'dep 1', { distance: 0.2 })).toBeUndefined();
    expect(duplicateTaskInNeighbors([{ id: 'unrelated', content: 'weekly report', metadata: { status: 'pending' }, distance: 0 }], 'shared task', { distance: 0.2 })).toBeUndefined();
    // One shared word is not enough: most of the wording must agree.
    expect(duplicateTaskInNeighbors([{ id: 'timeout', content: 'timeout the deploy pipeline', metadata: { status: 'pending' }, distance: 0.01 }], 'repair the podcast feed timeout', { distance: 0.2 })).toBeUndefined();
    // Partial wording overlap below the 0.6 Jaccard threshold is a separate task.
    expect(duplicateTaskInNeighbors([
      { id: 'tests', content: 'Add importer header validation tests', metadata: { status: 'pending' }, distance: 0.01 },
    ], 'Fix importer header validation', { distance: 0.2 })).toBeUndefined();
  });

  it('does not dedupe explicit exactCollection writes', async () => {
    const first = await createTaskWithMetadata('Exact target task', {}, C);
    const second = await createTaskWithMetadata('Exact target task', {}, C, { exactCollection: true });
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first.id);
  });

  it('surfaces a reworded possible duplicate as a candidate without merging it', async () => {
    const C = 'private-candidate-reworded';
    const existing = await createTask('Verify laptop can connect and control the dsh harness on this network', {}, C);
    const candidates = await findOpenTaskCandidates(C, 'Enable built-in LAN HTTPS access and verify laptop control');
    expect(candidates.map(c => c.id)).toContain(existing);
    expect(candidates.find(c => c.id === existing)?.distance).toBeLessThan(0.65);
    expect(await findOpenTaskCandidates(C, 'Enable built-in LAN HTTPS access and verify laptop control', { maxDistance: 0.01 })).toEqual([]);
  });

  it('always considers open tasks named in the title or notes as candidates', async () => {
    const C = 'private-candidate-reference';
    const existing = await createTask('Separate prerequisite for the launch', {}, C);
    expect((await findOpenTaskCandidates(C, `Enable the feature for ${existing}`, { maxDistance: 0.01 })).map(c => c.id))
      .toContain(existing);
    expect((await findOpenTaskCandidates(C, 'Enable the feature', { text: `Blocked by ${existing}`, maxDistance: 0.01 })).map(c => c.id))
      .toContain(existing);
  });

  it('finds an exact open title beyond the eight embedding neighbors', async () => {
    const D = `private-dedupe-many-${Date.now()}`;
    for (let i = 0; i < 9; i++) {
      await createTaskWithMetadata(`Separate topic ${i} for the importer work`, {}, D, { allowDuplicate: true });
    }
    const target = await createTask('Exact title hidden behind the top eight', {}, D);
    const spy = vi.spyOn(getStore(), 'queryDocuments').mockRejectedValueOnce(new Error('embedding unavailable'));
    try {
      const duplicate = await createTaskWithMetadata('Exact title hidden behind the top eight', {}, D);
      expect(duplicate.created).toBe(false);
      expect(duplicate.id).toBe(target);
      expect(duplicate.existing).toMatchObject({ match: 'title', id: target });
    } finally {
      spy.mockRestore();
    }
  });

  it('serializes concurrent creation so two sessions cannot both create the same work', async () => {
    const results = await Promise.all([
      createTaskWithMetadata('Investigate the nightly sync failure', {}, C),
      createTaskWithMetadata('Investigate the nightly sync failure', {}, C),
    ]);
    expect(results.filter(r => r.created).length).toBe(1);
    expect(results[0].id).toBe(results[1].id);
    expect((await listTasks({ collection: C })).filter(t => t.title === 'Investigate the nightly sync failure')).toHaveLength(1);
  });

  it('matches a user prompt to the single open task it is continuing', async () => {
    const P = 'private-prompt-match';
    const target = await createTask('Restart DSH and verify the task supervisor live', {}, P);
    await createTask('Plan lunch for Friday with the team', {}, P);
    const hit = await matchOpenTask(P, 'just restarted dsh');
    expect(hit?.id).toBe(target);
    expect(await matchOpenTask(P, 'just restarted dsh', { maxDistance: 0.3 })).toBeUndefined();
    expect(await matchOpenTask(P, 'completely unrelated question about gardening')).toBeUndefined();
  });

  it('matches a follow-up prompt at the 0.50 threshold', async () => {
    const P = 'private-prompt-match-capture';
    const target = await createTask('Decide whether to hide or remove the Capture row in the DSH YAPA panel', {}, P);
    expect((await matchOpenTask(P, 'remove capture as recommended'))?.id).toBe(target);
  });

  it('matches a prompt in the 0.45-0.50 band that the old threshold missed', async () => {
    const P = 'private-prompt-match-band';
    const target = await createTask('Review the quarterly deployment checklist', {}, P);
    const neighbor = [{
      id: target,
      content: 'Review the quarterly deployment checklist',
      metadata: { status: 'pending' },
      distance: 0.47,
    }];
    const first = vi.spyOn(getStore(), 'queryDocuments').mockResolvedValueOnce(neighbor as any);
    try {
      expect(await matchOpenTask(P, 'check the deployment checklist')).toMatchObject({ id: target, distance: 0.47 });
    } finally {
      first.mockRestore();
    }
    const second = vi.spyOn(getStore(), 'queryDocuments').mockResolvedValueOnce(neighbor as any);
    try {
      expect(await matchOpenTask(P, 'check the deployment checklist', { maxDistance: 0.45 })).toBeUndefined();
    } finally {
      second.mockRestore();
    }
  });

  it('extracts task ids from text and ignores memory ids and version strings', () => {
    expect(taskIdsInText('Tracked as tester-318; see vuldin-12.')).toEqual(['tester-318', 'vuldin-12']);
    expect(taskIdsInText('mem-vuldin-1797272113-jpb06m and v1.24.0')).toEqual([]);
  });

  it('finds a referenced open task only with a tracking cue or a near-copy title', async () => {
    const existing = await createTask('Add cross-month window and content-leakage tests for impact ledger', {}, C);
    expect((await findReferencedTask(C, {
      title: 'Add cross-month window and content-leakage tests for YAPA impact measurement',
      notes: `Tracked as ${existing}; keep the work there.`,
    }))?.id).toBe(existing);
    expect((await findReferencedTask(C, {
      title: 'Add cross-month window and content-leakage tests for YAPA impact measurement',
      notes: `Related to ${existing}.`,
    }))?.id).toBe(existing);

    const distinct = await findReferencedTask(C, {
      title: 'Write the deployment runbook',
      notes: `Follow-up to ${existing}.`,
    });
    expect(distinct).toBeUndefined();

    const closed = await createTaskWithMetadata('Close the old report', { status: 'complete' }, C);
    expect((await findReferencedTask(C, {
      title: 'Close the old report',
      notes: `Tracked as ${closed.id}.`,
    }))).toBeUndefined();
  });
});
