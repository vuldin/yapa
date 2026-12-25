import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { nextTasks } from './next.js';
import { taskNeedsPerson, type PersonGateSubject } from './person-gate.js';

const subject = (id: string, over: Partial<PersonGateSubject> = {}): PersonGateSubject => ({ id, ...over });

describe('shared task human gate', () => {
  it('classifies pauses, tags, waits, gates, requests and dependency chains', () => {
    const byId = new Map<string, PersonGateSubject>([
      ['paused-missing', subject('paused-missing', { paused: true })],
      ['paused-agent', subject('paused-agent', { paused: true, blockedNextActor: 'agent' })],
      ['agent-but-tagged', subject('agent-but-tagged', { paused: true, blockedNextActor: 'agent', tags: ['needs-human'] })],
      ['tagged', subject('tagged', { tags: ['needs:josh'] })],
      ['waiting', subject('waiting', { waitsOn: ['decision-open', 'decision-settled'] })],
      ['human-gate', subject('human-gate', { specGate: { kind: 'spec-check', nextActor: 'human' } })],
      ['agent-gate', subject('agent-gate', { specGate: { kind: 'spec-change', nextActor: 'agent', target: 'request' } })],
      ['spec-change-agent', subject('spec-change-agent', { specGate: { kind: 'spec-change', nextActor: 'agent' } })],
      ['request', subject('request', { specChangeRequest: {} })],
      ['published-request', subject('published-request', { specChangeRequest: { publishedRevisionId: 'rev-2' } })],
      ['human-dependency', subject('human-dependency', { tags: ['needs-human'] })],
      ['transitive', subject('transitive', { dependsOn: ['middle'] })],
      ['middle', subject('middle', { dependsOn: ['human-dependency'] })],
      ['agent-dependency', subject('agent-dependency', { dependsOn: ['paused-agent'] })],
    ]);
    const openWaitIds = new Set(['decision-open']);
    expect(taskNeedsPerson(byId.get('paused-missing')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('paused-agent')!, openWaitIds, byId)).toBe(false);
    expect(taskNeedsPerson(byId.get('agent-but-tagged')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('tagged')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('waiting')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('human-gate')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('agent-gate')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('spec-change-agent')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('request')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('published-request')!, openWaitIds, byId)).toBe(false);
    expect(taskNeedsPerson(byId.get('transitive')!, openWaitIds, byId)).toBe(true);
    expect(taskNeedsPerson(byId.get('agent-dependency')!, openWaitIds, byId)).toBe(false);
  });

  it('terminates on a dependency cycle and finds a human block inside it', () => {
    const clean = new Map<string, PersonGateSubject>([
      ['a', subject('a', { dependsOn: ['b'] })],
      ['b', subject('b', { dependsOn: ['a'] })],
    ]);
    expect(taskNeedsPerson(clean.get('a')!, new Set(), clean)).toBe(false);
    const withHuman = new Map<string, PersonGateSubject>([
      ['a', subject('a', { dependsOn: ['b'] })],
      ['b', subject('b', { dependsOn: ['a'], tags: ['needs-human'] })],
    ]);
    expect(taskNeedsPerson(withHuman.get('a')!, new Set(), withHuman)).toBe(true);
  });
});

let root: string;
let storeDir: string;
const dor = {
  value: 'The gate test needs ready work',
  acceptance: 'The queue withholds human-blocked tasks',
  size_hint: 'small',
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-person-gate-'));
  storeDir = join(root, 'store');
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: storeDir }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('queues consume the shared human gate', () => {
  it('withholds tagged tasks, open spec requests and their dependents from the ready queue', async () => {
    const collection = 'private-person-gate-ready';
    const tagged = await createTask('tagged human work', { ...dor, status: 'pending', tags: ['needs-human'] }, collection);
    const request = await createTask('open spec request', {
      ...dor,
      status: 'pending',
      spec_change_request: { revisionId: 'spec-rev-1', clauses: ['X-1'] },
    }, collection);
    const dependent = await createTask('waits on a person', {
      ...dor, status: 'pending', depends_on: [tagged],
    }, collection);
    const agentPaused = await createTask('paused for agent', {
      ...dor, status: 'pending', paused: true, blockedReason: 'agent step', blockedNextActor: 'agent',
    }, collection);
    const plain = await createTask('ordinary work', { ...dor, status: 'pending' }, collection);

    const queue = await nextTasks({ collection });
    expect(queue.ready.map(task => task.id)).toEqual([plain]);
    expect(queue.ready.map(task => task.id)).not.toContain(agentPaused);
    expect(queue.ready.map(task => task.id)).not.toContain(tagged);
    expect(queue.ready.map(task => task.id)).not.toContain(request);
    expect(queue.ready.map(task => task.id)).not.toContain(dependent);
    expect(queue.skipped.find(task => task.id === tagged)?.reason).toMatch(/^needs a person/);
    expect(queue.skipped.find(task => task.id === agentPaused)?.reason).toMatch(/^blocked/);
    expect(queue.skipped.find(task => task.id === request)?.reason).toBe('needs a person');
  });

  it('withholds a human-blocked verifying task from the verification queue', async () => {
    const collection = 'private-person-gate-verifying';
    const human = await createTask('verify but a person must act', {
      ...dor, status: 'verifying', tags: ['needs-human'],
    }, collection);
    const agent = await createTask('verify normally', { ...dor, status: 'verifying' }, collection);

    const queue = await nextTasks({ collection, queue: 'verification' });
    expect(queue.ready.map(task => task.id)).toEqual([agent]);
    expect(queue.skipped.find(task => task.id === human)?.reason).toMatch(/^needs a person/);
  });
});
