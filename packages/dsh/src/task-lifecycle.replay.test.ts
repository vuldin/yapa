/**
 * Synthetic, redacted replay of the task-relevant shape of
 * session-1cc9ea30-fd87-4d96-8d88-491246a98cb6: an umbrella is created by the
 * agent, work is planned in a todo list, completed work is recorded as closed
 * ledger tasks, a duplicate follow-up is closed as a duplicate instead of
 * deleted, and unfinished work releases its claims at session end.
 *
 * The auxiliary extractor is scripted (no LLM); everything else is the real
 * supervisor, capture, task and claim code.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captureTurn, claimsFor, closeTask, createConfig, createLocalStore, createTaskWithMetadata as createTaskWithMetadataRaw,
  getTask, listTasks, resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import { TaskSupervisor } from './task-supervisor.js';

let dir: string;
const COLLECTION = 'project-replay';
const SID = 'sess-replay';

// These fixtures replay historical agent-created ready tasks, not the intake gate.
const createTaskWithMetadata = (
  title: string,
  options: Parameters<typeof createTaskWithMetadataRaw>[1] = {},
  requested?: string,
) => createTaskWithMetadataRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-replay-'));
  const scopeFile = join(dir, 'scope.json');
  mkdirSync(join(dir, 'projects', 'replay'), { recursive: true });
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const ctx = { on: (event: string, fn: (...args: any[]) => any) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); return () => {}; } };
  const supervisor = new TaskSupervisor(ctx as any, () => ({ tasksEnabled: true }) as any);
  supervisor.register();
  const fire = (event: string, ...args: any[]) => { for (const fn of listeners.get(event) ?? []) fn(...args); };
  const cwd = join(dir, 'projects', 'replay');
  const session = { id: SID, header: { cwd } };
  const send = (type: string, data: unknown) => fire('session/event', session, { type, data });
  const toolResult = (name: string, value: unknown) => fire('tools/result', {
    name, arguments: '{}', agent: { id: SID, session: { header: { cwd } } },
  }, { isError: false, value });
  const turnStart = (turn: number) => {
    send('turn/start', { turn });
    send('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `Redacted human request for replay turn ${turn}` }] });
  };
  const capture = async (
    turn: number,
    output: { tasks?: unknown[]; work?: unknown[] },
  ) => {
    const workContext = await supervisor.workContext(SID);
    return captureTurn(
      {
        collection: COLLECTION, sessionId: SID, turn,
        userText: `Redacted human request for replay turn ${turn}`,
        assistantText: `Redacted assistant response for replay turn ${turn}.`,
        ...(workContext ? { workContext } : {}),
      },
      {
        maxMemories: 3, maxSalience: 2.0, dedupeDistance: 0.25,
        tasksEnabled: true, trackWork: true, maxTasks: 5, maxWork: 6, taskDedupeDistance: 0.05,
      },
      {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({ memories: [], tasks: output.tasks ?? [], work: output.work ?? [] })) as any,
      },
    );
  };
  return { supervisor, fire, send, toolResult, turnStart, capture, session };
}

describe('session-1cc9ea30 task-lifecycle replay (redacted, scripted extractor)', () => {
  it('replays creation, claiming, closure, duplicate handling and session-end release', async () => {
    const { supervisor, fire, send, toolResult, turnStart, capture, session } = harness();

    // Turn 1: the agent writes a plan and creates the umbrella task explicitly.
    turnStart(1);
    send('tool/call', { name: 'apply_patch', callId: 'c1', arguments: '{"description":"Write PLAN.md"}' });
    const umbrella = await createTaskWithMetadata('Deploy Anypod with YouTube audio feeds and public RSS access', {
      priority: 'high', tags: ['podcasts', 'anypod', 'deployment'],
      created_by_session: SID, created_by_actor: 'agent',
    }, COLLECTION);
    toolResult('yapa_task_create', { id: umbrella.id, title: umbrella.metadata.title, created: true });
    await supervisor.whenIdle();
    // Creating a task is not starting it (vuldin-780): nothing is claimed yet.
    expect((await getTask(umbrella.id))?.metadata.status).toBe('pending');

    const t1 = await capture(1, {
      work: [
        { title: 'Write the Anypod deployment plan', state: 'done', certain: true, evidence: 'PLAN.md written', tags: ['planning'] },
        { title: 'Deploy Anypod with YouTube audio feeds and public RSS access', state: 'in_progress', certain: false, task_id: umbrella.id, tags: ['deployment'] },
        { title: 'Verify the feed in Podcast Addict', state: 'planned', tags: ['verification'] },
      ],
    });
    // The turn's work on it is what claims it, through admission.
    expect((await getTask(umbrella.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(COLLECTION))?.get(umbrella.id)?.holder.session).toBe(SID);
    expect(t1.work?.created).toHaveLength(2);
    expect(t1.work?.closed).toHaveLength(1);
    const ledgerPlan = t1.work!.closed[0];
    expect((await getTask(ledgerPlan))?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'PLAN.md written' });
    expect(String((await getTask(ledgerPlan))?.metadata.tags)).toContain('ledger');
    const verifyPlan = await listTasks({ collection: COLLECTION }).then(ts => ts.find(t => t.title === 'Verify the feed in Podcast Addict'));
    expect(verifyPlan?.metadata.status).toBe('proposed');

    // Turn 2: a todo plan arrives; completed work is recorded, uncertain work stays open.
    turnStart(2);
    send('todo/write', { todos: [
      { content: 'Verify Cloudflare route', status: 'completed' },
      { content: 'Bootstrap the local runtime', status: 'in_progress' },
      { content: 'Write the Caddy config', status: 'pending' },
    ] });
    send('tool/call', { name: 'bash', callId: 'c2', arguments: '{"description":"Verify the public route","command":"scripts/verify.sh"}' });
    const t2 = await capture(2, {
      work: [
        { title: 'Add the podcasts hostname to the Cloudflare Tunnel', state: 'done', certain: true, evidence: 'public health returned 401 without auth and 200 with auth', tags: ['cloudflare'] },
        { title: 'Remove the temporary test episode', state: 'done', certain: false, evidence: 'the feed may still be cached', tags: ['cleanup'] },
        { title: 'Bootstrap the local runtime', state: 'in_progress', tags: ['runtime'] },
      ],
    });
    expect(t2.work?.closed).toHaveLength(1);
    expect(t2.work?.claimed).toHaveLength(2);
    const cloudflare = t2.work!.closed[0];
    expect((await getTask(cloudflare))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    const bootstrap = await listTasks({ collection: COLLECTION }).then(ts => ts.find(t => t.title === 'Bootstrap the local runtime'));
    expect(bootstrap?.metadata.status).toBe('in_progress');
    expect((await claimsFor(COLLECTION))?.get(bootstrap!.id)?.holder.session).toBe(SID);
    const uncertain = await listTasks({ collection: COLLECTION }).then(ts => ts.find(t => t.title === 'Remove the temporary test episode'));
    expect(uncertain?.metadata.status).toBe('in_progress');
    expect(String(uncertain?.metadata.notes)).toContain('Completion was not certain');
    expect((await claimsFor(COLLECTION))?.get(uncertain!.id)?.holder.session).toBe(SID);

    // Turn 3: the agent adds a SponsorBlock task; capture later proposes a near-related follow-up.
    turnStart(3);
    const sponsor = await createTaskWithMetadata('Evaluate and implement automatic ad skipping for Anypod feeds (SponsorBlock)', {
      priority: 'medium', tags: ['sponsorblock'],
      created_by_session: SID, created_by_actor: 'agent',
    }, COLLECTION);
    toolResult('yapa_task_create', { id: sponsor.id, title: sponsor.metadata.title, created: true });
    await supervisor.whenIdle();
    const t3 = await capture(3, {
      tasks: [{ title: 'Test SponsorBlock ad skipping on one podcast feed', requested: true, tags: ['sponsorblock'] }],
    });
    // The titles are related but not near-identical, so a distinct follow-up is created.
    expect(t3.tasks).toHaveLength(1);
    const duplicate = t3.tasks![0].id;
    expect(duplicate).not.toBe(sponsor.id);
    // The correct resolution is a linked closed duplicate, not a hard delete.
    await closeTask(duplicate, {
      resolution: 'duplicate', duplicate_of: sponsor.id,
      reason: 'The SponsorBlock work is already tracked by the evaluation task.',
    }, { session: SID, actor: 'agent' });
    expect((await getTask(sponsor.id))?.metadata.status).toBe('pending');
    expect((await getTask(duplicate))?.metadata).toMatchObject({
      status: 'complete', resolution: 'duplicate', duplicate_of: sponsor.id,
    });
    const history = await listTasks({ collection: COLLECTION, includeComplete: true });
    expect(history.map(t => t.id)).toEqual(expect.arrayContaining([umbrella.id, sponsor.id, duplicate, bootstrap!.id, cloudflare, ledgerPlan]));

    // Session end: unfinished work is returned to pending and the claim is released.
    fire('session/disposed', session);
    await supervisor.whenIdle();
    const afterUmbrella = await getTask(umbrella.id);
    expect(afterUmbrella?.metadata.status).toBe('pending');
    expect(String(afterUmbrella?.metadata.notes)).toContain('returned this task to pending');
    expect((await getTask(bootstrap!.id))?.metadata.status).toBe('pending');
    expect((await getTask(uncertain!.id))?.metadata.status).toBe('pending');
    expect((await claimsFor(COLLECTION))?.get(umbrella.id)).toBeUndefined();
    expect((await claimsFor(COLLECTION))?.get(bootstrap!.id)).toBeUndefined();
    expect((await claimsFor(COLLECTION))?.get(uncertain!.id)).toBeUndefined();
    // Open views never show closed work; history still keeps everything.
    expect((await listTasks({ collection: COLLECTION })).map(t => t.id)).not.toContain(duplicate);
    expect((await listTasks({ collection: COLLECTION, includeComplete: true })).map(t => t.id)).toContain(duplicate);
  });
});
