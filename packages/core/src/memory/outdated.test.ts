import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig, SALIENCE_FLOOR } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByIds, getStore } from '../store/index.js';
import { storeMemory } from './store.js';
import { recallMemory, settleRecallBoosts } from './recall.js';
import { updateMemory } from './update.js';
import { isOutdated, outdatedInfo, outdatedLabel } from './outdated.js';

const C = 'project-acme-outdated';
let dir: string;
const meta = async (id: string) => (await getDocumentsByIds(C, [id]))[0];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-outdated-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await settleRecallBoosts();
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('marking a memory outdated (vuldin-879)', () => {
  it('drops it to the floor with reason, replacement and who, keeps its text, and restores its salience', async () => {
    const old = (await storeMemory('The DSH plugin package is named yapa-dsh', { collection: C, salience: 2.5 })).ids[0];
    const current = (await storeMemory('The DSH plugin package is named @vuldin/yapa', { collection: C, salience: 2 })).ids[0];
    const before = await meta(old);

    const r = await updateMemory(old, { outdated: { reason: 'the package was renamed', replaced_by: current, by: 'agent:sess-1' } });
    expect(r.metadata).toMatchObject({
      outdated: true, outdated_reason: 'the package was renamed', outdated_replaced_by: current,
      outdated_by: 'agent:sess-1', outdated_prev_salience: 2.5, salience: SALIENCE_FLOOR,
    });
    const after = await meta(old);
    expect(after.content).toBe(before.content);
    expect(after.metadata.outdated_at).toBeGreaterThan(0);
    expect(after.metadata.is_synced).toBe(false);
    expect(isOutdated(after.metadata, after.content)).toBe(true);
    expect(outdatedLabel(outdatedInfo(after.metadata, after.content)!)).toBe(`outdated: the package was renamed (see ${current})`);

    // Marking it again keeps the salience to give back.
    await updateMemory(old, { outdated: { reason: 'renamed in 1.20' } });
    expect((await meta(old)).metadata.outdated_prev_salience).toBe(2.5);

    // Raising it by hand while it is outdated is refused.
    await expect(updateMemory(old, { salience: 3 })).rejects.toThrow(/is outdated: clear it/);

    const back = await updateMemory(old, { outdated: false });
    expect(back.metadata.outdated).toBe(false);
    expect(back.metadata.salience).toBe(2.5);
    for (const k of ['outdated_reason', 'outdated_replaced_by', 'outdated_by', 'outdated_at', 'outdated_prev_salience']) {
      expect(back.metadata[k]).toBeUndefined();
    }
    expect(isOutdated(back.metadata, (await meta(old)).content)).toBe(false);
  });

  it('needs a reason, an existing replacement that is not itself; restore clears it too', async () => {
    const id = (await storeMemory('Billing runs nightly at 02:00', { collection: C, salience: 1.5 })).ids[0];
    await expect(updateMemory(id, { outdated: { reason: '  ' } })).rejects.toThrow(/needs a reason/);
    await expect(updateMemory(id, { outdated: { reason: 'moved', replaced_by: 'mem-nope' } })).rejects.toThrow(/not found/);
    await expect(updateMemory(id, { outdated: { reason: 'moved', replaced_by: id } })).rejects.toThrow(/replaced by itself/);
    const marked = await updateMemory(id, { outdated: { reason: 'billing moved to 03:00' } });
    expect(marked.metadata.outdated_by).toBe('tester');
    const restored = await updateMemory(id, { restore: true });
    expect(restored.metadata).toMatchObject({ outdated: false, salience: 1.5 });
  });

  it('is never boosted by recall', async () => {
    const id = (await storeMemory('The staging cluster runs in us-east-1', { collection: C, salience: 2 })).ids[0];
    await updateMemory(id, { outdated: { reason: 'staging moved to us-west-2' } });
    const hits = await recallMemory('which region does the staging cluster run in?', { collection: C, nResults: 20 });
    expect(hits.map(h => h.id)).toContain(id);
    await settleRecallBoosts();
    expect((await meta(id)).metadata.salience).toBe(SALIENCE_FLOOR);
  });
});

describe('memories demoted by hand before the outdated state (vuldin-879)', () => {
  it('count as outdated from their floor salience and OUTDATED note, until restored', async () => {
    const id = (await storeMemory('The janitor only pairs untyped notes', { collection: C, salience: 2 })).ids[0];
    // The 2026-12-17 hand demotion: salience to the floor plus an appended note.
    const d = await meta(id);
    await getStore().addDocument(C, id, `${d.content}\n\n2026-12-17 vuldin: OUTDATED (rev-3 memory review): the janitor now covers typed memories. Current: mem-vuldin-1-abc`, { ...d.metadata, salience: 0.05 });
    const hand = await meta(id);
    expect(isOutdated(hand.metadata, hand.content)).toBe(true);
    expect(outdatedInfo(hand.metadata, hand.content)).toMatchObject({ legacy: true, reason: expect.stringContaining('the janitor now covers typed memories') });

    // Recall kept boosting hand demotions (adg2qg rose to 0.15): still outdated.
    expect(isOutdated({ ...hand.metadata, salience: 0.15 }, hand.content)).toBe(true);
    // One someone raised back to a normal salience by hand is not.
    expect(isOutdated({ ...hand.metadata, salience: 1 }, hand.content)).toBe(false);
    // A floor-salience memory without the note is just low, not outdated.
    expect(isOutdated({ salience: 0.05 }, 'an ordinary faded note')).toBe(false);
    // A memory that merely mentions the word is not outdated either.
    expect(isOutdated({ salience: 0.05 }, 'Mark outdated memories with OUTDATED notes')).toBe(false);

    await updateMemory(id, { salience: 0.05 }); // still allowed at the floor
    await expect(updateMemory(id, { salience: 2 })).rejects.toThrow(/is outdated/);
    const back = await updateMemory(id, { outdated: false });
    expect(back.metadata).toMatchObject({ outdated: false, salience: 1 });
    expect(isOutdated(back.metadata, (await meta(id)).content)).toBe(false);
  });
});

describe('recall honors the outdated state and the salience floor (vuldin-880)', () => {
  const R = 'project-acme-outdated-recall';
  it('keeps outdated and below-floor memories out of automatic recall, and ranks outdated ones last in explicit recall', async () => {
    const old = (await storeMemory('The DSH plugin package is named yapa-dsh', { collection: R, salience: 5 })).ids[0];
    const current = (await storeMemory('YAPA ships to DSH as the @vuldin/yapa bundle', { collection: R, salience: 1 })).ids[0];
    const faded = (await storeMemory('The DSH plugin package name was discussed on a call', { collection: R, salience: 0.06 })).ids[0];
    await updateMemory(old, { outdated: { reason: 'renamed to @vuldin/yapa', replaced_by: current } });

    const probe = 'DSH plugin package name';
    const auto = await recallMemory(probe, { collection: R, nResults: 3, automatic: true, boost: false });
    expect(auto.map(h => h.id)).not.toContain(old);
    expect(auto.map(h => h.id)).not.toContain(faded);
    expect(auto[0].id).toBe(current);

    const explicit = await recallMemory(probe, { collection: R, nResults: 3, boost: false });
    expect(explicit.map(h => h.id)).toEqual(expect.arrayContaining([old, current, faded]));
    expect(explicit.at(-1)?.id).toBe(old);
    expect(explicit[0].id).not.toBe(old);
  });
});
