import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setHostLLMCaller } from '../curation/provider.js';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from '../tasks/create.js';
import { nextTasks } from '../tasks/next.js';
import { getTask } from '../tasks/update.js';
import {
  attachImplementationChild, ensureWorkstreamFlow, updateWorkstreamBrief,
} from './workstream.js';
import {
  FLOW_BRIEF_FIELDS, briefQuestionsFor, extractFlowBriefAnswers, missingBriefFields, normalizeFlowBrief,
} from './brief.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-flow-brief-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: join(root, 'store') }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('flow brief', () => {
  it('normalizes and reports missing fields with questions', () => {
    const brief = normalizeFlowBrief({ outcome: '  ship it  ', access: '', constraints: 'no new deps' });
    expect(brief).toEqual({ outcome: 'ship it', constraints: 'no new deps' });
    expect(missingBriefFields(brief)).toEqual(['acceptance', 'non_goals', 'access', 'human_actions']);
    expect(briefQuestionsFor(['constraints'])[0].question).toMatch(/constraints|invariants/i);
  });

  it('states the parent-task purpose and includes known plan details in clarification questions', () => {
    const [question] = briefQuestionsFor(['constraints'], {
      parentId: 'vuldin-1',
      title: 'Simplify YAPA',
      brief: { outcome: 'too complex', acceptance: 'simpler to use', non_goals: 'none' },
    });
    expect(question.question).toContain('Part of generating the parent task vuldin-1 "Simplify YAPA"');
    expect(question.question).toContain('outcome: "too complex"');
    expect(question.question).toContain('acceptance: "simpler to use"');
    expect(question.question).toContain('non-goals: "none"');
    expect(question.question).toContain('What constraints or invariants must hold');
    expect(question.question).not.toContain('human actions');
  });

  it('still states the parent-task purpose when plan details are not known yet', () => {
    const [withTitle] = briefQuestionsFor(['outcome'], { title: 'Fresh workstream' });
    expect(withTitle.question).toBe('Part of generating the parent task "Fresh workstream". What outcome should the workstream achieve?');
    const [withId] = briefQuestionsFor(['acceptance'], { parentId: 'vuldin-7' });
    expect(withId.question).toBe('Part of generating the parent task vuldin-7. What check or evidence proves the workstream is done?');
    const [bare] = briefQuestionsFor(['acceptance'], {});
    expect(bare.question).toBe('Part of generating the parent task. What check or evidence proves the workstream is done?');
  });

  it('suggests distinct optional answers with one recommendation and no duplicate free-text option', () => {
    for (const field of FLOW_BRIEF_FIELDS) {
      const [question] = briefQuestionsFor([field]);
      expect(question.suggestions.length).toBeGreaterThan(1);
      expect(question.suggestions.filter(option => option.recommended)).toHaveLength(1);
      expect(question.suggestions[0].recommended).toBe(true);
      const labels = question.suggestions.map(option => option.label);
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels.some(label => /free.?text|type my|type your|let'?s discuss/i.test(label))).toBe(false);
    }
  });

  it('extracts only answered brief fields through the auxiliary LLM', async () => {
    let seen: any;
    setHostLLMCaller(async options => {
      seen = options;
      return '{"constraints":"no new dependencies","access":"local repo only"}';
    });
    const answers = await extractFlowBriefAnswers({
      prompt: 'No new deps, local repo only.',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none' },
      missing: ['constraints', 'access', 'human_actions'],
      collection: 'project-x',
    });
    expect(answers).toEqual({ constraints: 'no new dependencies', access: 'local repo only' });
    expect(seen.purpose).toBe('flow_brief');
    expect(JSON.stringify(seen.messages)).toContain('What constraints');
    expect(JSON.stringify(seen.messages)).toContain('No new deps');
  });

  it('starts incomplete flows in clarify, blocks attachment, and advances to plan when answers arrive', async () => {
    const C = 'private-brief-flow';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Clarify before work', key: 'brief-1',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none' },
    });
    expect(flow.phase).toBe('clarify');
    expect(flow.missing_brief).toEqual(['constraints', 'access', 'human_actions']);

    const next = await nextTasks({ collection: C });
    for (const id of Object.values(flow.final)) {
      expect(next.ready.map(t => t.id)).not.toContain(id);
      expect(next.skipped.find(s => s.id === id)?.reason).toContain('clarification');
    }
    const impl = await createTask('Implementation', { status: 'pending', value: 'v', acceptance: 'a', size_hint: '<= 1 day' }, C);
    await expect(attachImplementationChild(flow.parentId, impl)).rejects.toThrow(/needs clarification/);

    const still = await updateWorkstreamBrief(flow.parentId, { constraints: 'no new deps' });
    expect(still.phase).toBe('clarify');
    const ready = await updateWorkstreamBrief(flow.parentId, {
      access: 'local repo', human_actions: 'no deploy or spend',
    });
    expect(ready.phase).toBe('plan');
    expect(ready.missing_brief).toEqual([]);
    expect(ready.brief).toMatchObject({ outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'no new deps' });
    const attached = await attachImplementationChild(flow.parentId, impl);
    expect(attached.phase).toBe('execute');
  });

  it('updates flat DoR fields from brief answers and lets a keyed re-ensure fill missing brief fields', async () => {
    const C = 'private-brief-sync';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Sync fields', key: 'brief-sync', brief: { outcome: 'old outcome' },
    });
    expect(flow.phase).toBe('clarify');
    const updated = await updateWorkstreamBrief(flow.parentId, {
      outcome: 'new outcome', acceptance: 'new acceptance', non_goals: 'new non-goals',
      constraints: 'c', access: 'a', human_actions: 'h',
    });
    expect(updated.phase).toBe('plan');
    expect((await getTask(flow.parentId))?.metadata).toMatchObject({
      value: 'new outcome', acceptance: 'new acceptance', non_goals: 'new non-goals',
    });

    // A second keyed flow still in clarify advances when a re-ensure supplies
    // the remaining brief fields.
    const other = await ensureWorkstreamFlow({
      collection: C, title: 'Re-ensure brief', key: 'brief-reensure', brief: { outcome: 'o', acceptance: 'a', non_goals: 'n' },
    });
    expect(other.phase).toBe('clarify');
    const filled = await ensureWorkstreamFlow({
      collection: C, title: 'Re-ensure brief', key: 'brief-reensure',
      brief: { outcome: 'o', acceptance: 'a', non_goals: 'n', constraints: 'c', access: 'a', human_actions: 'h' },
    });
    expect(filled.phase).toBe('plan');
  });
});
