import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const { scheduleSyncSoon } = vi.hoisted(() => ({ scheduleSyncSoon: vi.fn() }));
vi.mock('@yapa/core', async importOriginal => ({ ...(await importOriginal<any>()), scheduleSyncSoon }));

import {
  beginSpecRevalidation, createConfig, createLocalStore, createNewCollection, createTask as createTaskRaw, endSpecRevalidation, ensureWorkstreamFlow, getActiveProjectSpec, getCollectionCount, getConfig, getTask, listCollections, patchDocument,
  installBaselineProjectSpec, projectSpecHeadDocumentId, publishProjectSpecRevision, recordHumanSpecApproval,
  readImpactEvents, readLastWrite, resetConfig, resetStore, setConfig, setStore, claimsFor, updateTask,
} from '@yapa/core';
import { withSyncOnWrite, SYNC_ON_WRITE_TOOLS, registerTools } from './tools.js';

// These fixtures exercise tool behavior, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

function fakeServer() {
  const handlers = new Map<string, (...a: any[]) => any>();
  const server: any = { tool: (name: string, ...rest: any[]) => { handlers.set(name, rest[rest.length - 1]); } };
  return { server, handlers };
}

describe('withSyncOnWrite', () => {
  it('schedules a sync after write tools resolve, not for reads', async () => {
    const { server, handlers } = fakeServer();
    withSyncOnWrite(server);
    server.tool('memory_store', 'desc', {}, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    server.tool('memory_recall', 'desc', {}, async () => ({ content: [] }));

    const result = await handlers.get('memory_store')!({});
    expect(result.content[0].text).toBe('ok');
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);

    await handlers.get('memory_recall')!({});
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);
  });

  it('records tool calls by name in the impact ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yapa-tool-impact-'));
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      const { server, handlers } = fakeServer();
      withSyncOnWrite(server);
      server.tool('memory_recall', 'desc', {}, async () => ({ content: [] }));
      await handlers.get('memory_recall')!({});
      const events = readImpactEvents({ dir }).filter(e => e.kind === 'tool.called');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'tool.called', tool: 'memory_recall' });
    } finally {
      resetConfig();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('records YAPA tool result payload size in the impact ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yapa-tool-impact-result-'));
    setConfig(createConfig({ YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: dir, YAPA_USERNAME: 'tester' }));
    try {
      const { server, handlers } = fakeServer();
      withSyncOnWrite(server);
      server.tool('memory_recall', 'desc', {}, async () => ({ content: [{ type: 'text', text: 'hello world' }] }));
      await handlers.get('memory_recall')!({ collection: 'project-x' });
      const events = readImpactEvents({ dir }).filter(e => e.kind === 'context.injected');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'context.injected', form: 'tool_result', collection: 'project-x', chars: 11,
        tokens_est: Math.round(11 / 2.34),
      });
    } finally {
      resetConfig();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('covers every tool that mutates syncable state', () => {
    for (const name of ['memory_store', 'memory_update', 'memory_forget', 'task_create', 'task_update', 'task_complete', 'task_close', 'task_delete', 'task_remove_dependency', 'act', 'collection_merge', 'journal_consolidate', 'compaction_apply']) {
      expect(SYNC_ON_WRITE_TOOLS.has(name)).toBe(true);
    }
  });
});

describe('registered tools over the local store', () => {
  let dir: string;
  let savedProjectDir: string | undefined;
  const tools = new Map<string, { schema: Record<string, any>; handler: (...a: any[]) => any }>();
  /** Validate args with the tool's own schema, as the MCP SDK does, then run it. */
  const call = async (name: string, args: Record<string, any>) => {
    const t = tools.get(name)!;
    return t.handler(z.object(t.schema).parse(args));
  };
  const ready = { status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small' };
  const createReady = (args: Record<string, any>) => call('task_create', { ...ready, ...args });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'yapa-mcp-tools-test-'));
    // This session works in a project folder: it may create shared collections.
    await mkdir(join(dir, 'projects', 'acme'), { recursive: true });
    await mkdir(join(dir, 'projects', 'yapa'), { recursive: true });
    await writeFile(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = join(dir, 'projects', 'acme');
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_LOCAL_STORE_PATH: dir, YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
      YAPA_TASK_VERIFICATION_STRICT: 'false',
    }));
    setStore(createLocalStore(dir));
    const server: any = {
      tool: (name: string, ...rest: any[]) => {
        tools.set(name, { schema: rest.length === 3 ? rest[1] : {}, handler: rest[rest.length - 1] });
      },
    };
    registerTools(server);
  });

  afterAll(async () => {
    if (savedProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = savedProjectDir;
    await rm(dir, { recursive: true, force: true });
    resetStore();
    resetConfig();
  });

  it('a session linked to the remote refuses explicit reads of personal or local-only collections (vuldin-852)', async () => {
    // A store of its own: the shared fixture store's folder also holds scope.json, which a search of every collection would read.
    setStore(createLocalStore(join(dir, 'fence-store')));
    await call('memory_store', { content: 'the acme gateway listens on port 7443', collection: 'project-acme' });
    const storedPersonal = (await call('memory_store', { content: 'my personal gateway note: port 7443 at home', collection: 'global' })).content[0].text as string;
    const personalId = /(mem-[a-z0-9-]+)/.exec(storedPersonal)?.[1];
    await call('memory_store', { content: 'a private gateway note on port 7443', collection: 'private-fencenotes' });
    const refusal = async (name: string, args: Record<string, any>) => {
      try {
        const r = await call(name, args);
        return r?.isError ? String(r.content?.[0]?.text ?? '') : '';
      } catch (e) {
        return (e as Error).message;
      }
    };
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_SYNC_DATABASE_URL: 'postgres://u@db.invalid:5432/yapa',
    }));
    try {
      for (const collection of ['global', 'private-fencenotes']) {
        for (const [name, args] of [
          ['memory_recall', { query: 'gateway port', collection }],
          ['memory_list', { collection }],
          ['task_search', { query: 'gateway', collection }],
          ['task_list', { collection }],
          ['waiting', { collection }],
        ] as const) {
          expect(await refusal(name, args), `${name} ${collection}`).toMatch(/does not read it here/);
        }
      }
      // By id and by scan (vuldin-854): refused before the tool runs.
      expect(personalId).toBeTruthy();
      for (const [name, args] of [
        ['memory_update', { id: personalId, note: 'x' }],
        ['memory_forget', { id: personalId }],
      ] as const) {
        expect(await refusal(name, args), name).toMatch(/is in a personal or local-only collection/);
      }
      const cols = (await call('collection_list', {})).content[0].text as string;
      expect(cols).not.toContain('**global**');
      expect(cols).toMatch(/personal or local-only collection\(s\), not listed/);
      const all = (await call('memory_recall', { query: 'gateway port 7443', n_results: 20 })).content[0].text as string;
      expect(all).toContain('(project-acme,');
      expect(all).not.toContain('(global,');
      expect(all).not.toContain('(private-fencenotes,');
    } finally {
      setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: join(dir, 'scope.json'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
      setStore(createLocalStore(dir));
    }
  });

  describe('a session outside every project root', () => {
    const outside = () => { process.env.CLAUDE_PROJECT_DIR = join(dir, 'home'); };
    const back = () => { process.env.CLAUDE_PROJECT_DIR = join(dir, 'projects', 'acme'); };

    it('cannot create a new shared collection by writing to it, or by collection_create', async () => {
      outside();
      try {
        for (const [tool, args] of [
          ['memory_store', { content: 'x', collection: 'customer-newco' }],
          ['task_create', { title: 'x', collection: 'customer-newco' }],
          ['journal_append', { entry: 'x', collection: 'customer-newco' }],
          ['collection_create', { name: 'customer-newco' }],
        ] as const) {
          await expect(call(tool, args), tool).rejects.toThrow(/Refused: "customer-newco" does not exist here/);
        }
        expect((await listCollections()).map(c => c.name)).not.toContain('customer-newco');
        const ok = await call('memory_store', { content: 'x', collection: 'private-newco' });
        expect(ok.content[0].text).toMatch(/^Stored memory/);
      } finally {
        back();
      }
    });

    it('every other write tool refuses a new shared collection too', async () => {
      const id = await createTask('existing', {}, 'project-existing2');
      outside();
      try {
        for (const [tool, args] of [
          ['journal_consolidate', { collection: 'customer-newco' }],
          ['compaction_apply', { collection: 'customer-newco', member_ids: ['m1', 'm2'], summary: 's' }],
          ['memory_update', { id: 'mem-x', collection: 'customer-newco', note: 'n' }],
          ['task_update', { id, notes: 'note-from-outside', follow_ups: [{ title: 'next', collection: 'customer-newco' }] }],
        ] as const) {
          await expect(call(tool, args), tool).rejects.toThrow(/Refused: "customer-newco" does not exist here/);
        }
        expect(String((await getTask(id))?.metadata.notes ?? '')).not.toContain('note-from-outside');
      } finally {
        back();
      }
    });

    it('still writes to shared collections that exist, and refuses a new one in follow_ups before closing', async () => {
      const id = await createTask('existing work', {}, 'project-existing');
      outside();
      try {
        expect((await createReady({ title: 'more', collection: 'project-existing' })).content[0].text).toMatch(/^Created task/);
        await expect(call('task_complete', { id, follow_ups: [{ title: 'next', collection: 'project-brandnew' }] })).rejects.toThrow(/Refused/);
        expect((await getTask(id))?.status).not.toBe('done');
      } finally {
        back();
      }
    });

    it('may create shared collections once the user allows its folder with the scope tool', async () => {
      outside();
      try {
        const shown = await call('scope', { action: 'show' });
        expect(shown.content[0].text).toMatch(/may not create new shared collections/);
        await call('scope', { action: 'map', dir: join(dir, 'home'), collection: 'project-home' });
        expect((await call('collection_create', { name: 'project-home' })).content[0].text).toBe('Created collection "project-home"');
        await expect(call('collection_create', { name: 'project-other' })).rejects.toThrow(/Refused/);
      } finally {
        back();
      }
    });
  });

  it('task_update renames a task via title, and rejects an empty title', async () => {
    const id = await createTask('old title', {}, 'project-acme');
    await call('task_update', { id, title: 'new title' });
    expect((await getTask(id))?.title).toBe('new title');
    await expect(call('task_update', { id, title: '  ' })).rejects.toThrow();
  });

  it('task_next reads the verification queue', async () => {
    const C = 'private-mcp-verify';
    const id = await createTask('verify the MCP queue', { ...ready, status: 'verifying' }, C);
    const listed = await call('task_next', { collection: C, queue: 'verification' });
    expect(listed.content[0].text).toContain('Verification queue');
    expect(listed.content[0].text).toContain(id);
  });

  it('task_next reports an empty verification queue', async () => {
    const listed = await call('task_next', { collection: 'private-mcp-verify-empty', queue: 'verification' });
    expect(listed.content[0].text).toContain('No verifying tasks.');
    const claimed = await call('task_next', {
      collection: 'private-mcp-verify-empty', queue: 'verification', claim: true,
    });
    expect(claimed.content[0].text).toContain('Nothing to verify.');
  });

  it('task_next refuses a verifying claim already held by another session', async () => {
    const C = 'private-mcp-verify-contended';
    const id = await createTask('verify MCP contention', { ...ready, status: 'verifying' }, C);
    const previous = process.env.YAPA_SESSION;
    try {
      process.env.YAPA_SESSION = 'mcp-verify-1';
      const held = await call('task_next', { collection: C, queue: 'verification', claim: true });
      expect(held.content[0].text).toContain(`Claimed ${id}`);
      process.env.YAPA_SESSION = 'mcp-verify-2';
      const refused = await call('task_next', { collection: C, queue: 'verification', claim: true });
      expect(refused.content[0].text).toContain('Nothing to verify.');
      expect(refused.content[0].text).toContain('claimed by you (another session, mcp-verify-1)');
      expect((await getTask(id))?.metadata).toMatchObject({
        status: 'verifying', claim: { session: 'mcp-verify-1' },
      });
    } finally {
      if (previous === undefined) delete process.env.YAPA_SESSION;
      else process.env.YAPA_SESSION = previous;
    }
  });

  it('refuses unverified completion in strict mode and accepts the verifying lane with evidence', async () => {
    const C = 'private-mcp-strict';
    const previous = getConfig();
    setConfig({ ...previous, TASK_VERIFICATION_STRICT: true });
    try {
      const made = await createReady({ title: 'verify strict MCP completion', collection: C });
      const id = made.content[0].text.match(/(tester-\d+)/)![1];
      await call('task_update', { id, status: 'in_progress' });
      const refused = await call('task_complete', { id });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toMatch(/definition of done is missing/);
      expect(refused.content[0].text).toMatch(/verifying with acceptance evidence/);
      expect(refused.content[0].text).toMatch(/YAPA_TASK_VERIFICATION_STRICT=false/);
      expect((await getTask(id))?.metadata.status).toBe('in_progress');

      await call('task_update', { id, status: 'verifying' });
      const done = await call('task_complete', { id, evidence: 'tests pass' });
      expect(done.isError).not.toBe(true);
      expect((await getTask(id))?.metadata).toMatchObject({
        status: 'complete', evidence: 'tests pass',
      });
    } finally {
      setConfig(previous);
    }
  });

  it('task_next treats limit as a display cap and reports the hidden ready count', async () => {
    const C = 'private-mcp-limit';
    const high = await createTask('limit high priority', { ...ready, priority: 'high' }, C);
    const medium = await createTask('limit medium priority', { ...ready, priority: 'medium' }, C);
    const low = await createTask('limit low priority', { ...ready, priority: 'low' }, C);
    expect(tools.get('task_next')!.schema.limit.description).toMatch(/display-only/i);

    const listed = await call('task_next', { collection: C, limit: 2 });
    const text = listed.content[0].text as string;

    expect(text).toContain(high);
    expect(text).toContain(medium);
    expect(text).not.toContain(low);
    expect(text).toContain('- _…1 more_');
  });

  it('task_create and task_update carry experiment fields and completion requires an outcome', async () => {
    const C = 'private-mcp-experiment';
    const created = await createReady({
      title: 'spike the MCP path',
      collection: C,
      task_type: 'experiment',
      hypothesis: 'The shorter path halves p95',
      discard_criteria: 'Stop if p95 does not improve',
    });
    const id = created.content[0].text.match(/(tester-\d+)/)![1];
    await call('task_update', { id, status: 'in_progress' });
    await call('task_update', { id, status: 'verifying' });
    expect((await call('task_list', { id })).content[0].text).toContain('Type: experiment');

    const missing = await call('task_complete', { id, evidence: 'benchmark ran' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('outcome');
    const done = await call('task_complete', { id, evidence: 'benchmark ran', outcome: 'adopt' });
    expect(done.isError).toBeUndefined();
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', outcome: 'adopt' });
  });

  it('auto-creates a private scope for the session folder when no rule covers it', async () => {
    const workspace = join(dir, 'workspaces', 'yapa');
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = workspace;
    try {
      const stored = await call('memory_store', { content: 'the yapa workspace auto-scopes' });
      expect(stored.content[0].text).toMatch(/^Stored memory/);
      expect((await listCollections()).map(c => c.name)).toContain('private-yapa');
      expect((await getActiveProjectSpec('private-yapa'))?.sequence).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = saved;
    }
  });

  it('task_remove_dependency removes an edge added by task_add_dependency', async () => {
    const a = await createTask('a', {}, 'project-acme');
    const b = await createTask('b', {}, 'project-acme');
    await call('task_add_dependency', { task_id: a, depends_on_id: b });
    const res = await call('task_remove_dependency', { task_id: a, depends_on_id: b });
    expect(res.content[0].text).toBe(`${a} no longer depends on ${b}`);
    expect((await getTask(a))?.metadata.depends_on ?? []).toEqual([]);
  });

  it('task_add_dependency from a workstream parent attaches an implementation child and rejects a final child', async () => {
    const C = 'private-mcp-flow-attach';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'MCP flow attachment', key: 'mcp-attach',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    const impl = await createTask('MCP implementation', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, C);
    const ok = await call('task_add_dependency', { task_id: flow.parentId, depends_on_id: impl });
    expect(ok.content[0].text).toBe(`${flow.parentId} now depends on ${impl}`);
    expect((await getTask(flow.parentId))?.metadata.flow_phase).toBe('execute');
    const bad = await call('task_add_dependency', { task_id: flow.parentId, depends_on_id: flow.final.documentation });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/required documentation/);
  });

  it('treats a tag-only legacy program parent as a workstream in task tools', async () => {
    const C = 'private-mcp-legacy-program';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Legacy MCP attachment', key: 'legacy-mcp-attach',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    await updateTask(flow.parentId, { program: false, flow_kind: undefined });
    const impl = await createTask('Legacy MCP implementation', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, C);

    expect((await call('task_list', { id: flow.parentId })).content[0].text).toContain('Program: yes');
    const ok = await call('task_add_dependency', { task_id: flow.parentId, depends_on_id: impl });
    expect(ok.content[0].text).toBe(`${flow.parentId} now depends on ${impl}`);
    expect((await getTask(flow.parentId))?.metadata.flow_phase).toBe('execute');
  });

  it('memory_store records a typed memory; memory_update records the choice; waiting lists it until then', async () => {
    const stored = await call('memory_store', {
      content: 'Retry forever or give up after a minute?', collection: 'project-typed',
      kind: 'decision', status: 'needed', owner: 'tester', options: ['retry forever', 'give up after 60 s'], recommendation: 'give up after 60 s',
    });
    expect(stored.content[0].text).toMatch(/^Stored memory: (mem-\S+) \[decision, needed, for tester\]/);
    const id = stored.content[0].text.match(/(mem-\S+)/)[1];

    const bad = await call('memory_store', { content: 'x', collection: 'project-typed', kind: 'decision', status: 'needed', options: ['one'] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/two options/);

    const waiting = await call('waiting', {});
    expect(waiting.content[0].text).toContain(`**${id}** (project-typed) [decision needed, for tester`);

    const listed = await call('memory_list', { collection: 'project-typed', kind: 'decision', status: 'needed' });
    expect(listed.content[0].text).toContain('[decision, needed, for tester]');

    const upd = await call('memory_update', { id, status: 'accepted', note: 'give up after 60 s' });
    expect(upd.content[0].text).toBe(`Updated ${id} in project-typed [decision, accepted, for tester]`);
    expect((await call('waiting', {})).content[0].text).toBe('Nothing is waiting on anyone.');
    expect((await call('memory_update', { id: 'mem-nope', status: 'accepted' })).isError).toBe(true);
  });

  it('memory_update marks a memory outdated with its replacement, and restore clears it (vuldin-879)', async () => {
    const idOf = (r: any) => r.content[0].text.match(/(mem-\S+)/)[1];
    const old = idOf(await call('memory_store', { content: 'The gateway listens on 8080', collection: 'project-outdated', salience: 2 }));
    const now = idOf(await call('memory_store', { content: 'The gateway listens on 9090', collection: 'project-outdated' }));
    const upd = await call('memory_update', { id: old, outdated: 'moved to 9090 in the 2.0 rollout', replaced_by: now });
    expect(upd.content[0].text).toBe(`Updated ${old} in project-outdated [outdated]`);
    expect((await call('memory_update', { id: old, replaced_by: now })).isError).toBe(true);
    const back = await call('memory_update', { id: old, restore: true });
    expect(back.content[0].text).toBe(`Updated ${old} in project-outdated`);
  });

  it('in a records-elsewhere collection: memory_store keeps a kind as a note, the scope tool marks it, decision_needed is refused', async () => {
    const marked = await call('scope', { action: 'add_records_elsewhere', collection: 'private-recs' });
    expect(marked.content[0].text).toMatch(/^private-recs now keeps its records elsewhere/);
    const stored = await call('memory_store', { content: 'the recs gateway caps at 4 MB', collection: 'private-recs', kind: 'finding' });
    expect(stored.content[0].text).toMatch(/^Stored memory: mem-\S+\nKept as a note, without the kind finding: this collection keeps its records/);
    const id = stored.content[0].text.match(/(mem-\S+)/)[1];
    const upd = await call('memory_update', { id, kind: 'finding' });
    expect(upd.isError).toBe(true);
    expect(upd.content[0].text).toMatch(/^Refused: giving .* a kind in private-recs/);
    const task = (await createReady({ title: 'recs rollout', collection: 'private-recs' })).content[0].text.match(/(tester-\d+)/)[1];
    const dec = await call('task_update', { id: task, decision_needed: { question: 'Ship?', options: ['yes', 'no'] } });
    expect(dec.isError).toBe(true);
    expect(dec.content[0].text).toMatch(/pause the task/);
    const done = await call('task_complete', { id: task, learned: [{ content: 'recs needs TLS 1.3', kind: 'limitation' }] });
    expect(done.content[0].text).toMatch(/Kept mem-\S+ as a note, without a kind/);
    await call('scope', { action: 'remove_records_elsewhere', collection: 'private-recs' });
  });

  it('recurring tasks: created, listed (upcoming hidden unless asked), changed, stopped, and regenerated with dates', async () => {
    const C = 'project-recurring';
    const idOf = (r: any) => r.content[0].text.match(/(tester-\d+)/)[1];
    expect((await createReady({ title: 'x', collection: C, is_recurring: true })).isError).toBe(true);
    expect(() => z.object(tools.get('task_create')!.schema).parse({ title: 'x', recurrence_pattern: 'hourly' })).toThrow();

    const daily = await createReady({ title: 'check the backups', collection: C, recurrence_pattern: 'daily' });
    expect(daily.content[0].text).toMatch(/\nRepeats daily, opens on the day it is due; this occurrence is due .*, open now\.$/);
    const later = await createReady({ title: 'file the quarterly report', collection: C, recurrence_pattern: 'quarterly', due: 'in 60 days', notes: 'figures, review' });
    expect(later.content[0].text).toMatch(/Repeats quarterly, opens 14 day\(s\) before it is due; .*, opens \w{3}, \w{3} \d+ \(hidden from task lists until then\)\.$/);
    const laterId = idOf(later);

    const listed = (await call('task_list', { collection: C })).content[0].text;
    expect(listed).toContain(idOf(daily));
    expect(listed).not.toContain(laterId);
    expect(listed.split('\n').at(-1)).toBe('_1 upcoming recurring task(s) hidden (not open yet): pass include_upcoming: true to show them._');
    const all = (await call('task_list', { collection: C, include_upcoming: true })).content[0].text;
    expect(all).toMatch(new RegExp(`\\*\\*${laterId}\\*\\* .*\\(upcoming: due .*, opens \\w{3}, \\w{3} \\d+\\)`));
    expect(all).not.toMatch(/hidden/);
    const one = (await call('task_list', { id: laterId })).content[0].text;
    expect(one).toMatch(/Recurrence: repeats quarterly, opens 14 day\(s\) before it is due; upcoming: due/);
    expect(one).toContain(`Series: series ${laterId}`);

    const notesOnly = await call('task_update', { id: laterId, series_notes: 'figures, review' });
    expect(notesOnly.content[0].text).toMatch(/^Updated task tester-\d+\nRepeats quarterly, opens 14 day\(s\) before it is due; /);
    const upd = await call('task_update', { id: laterId, lead_days: 90, series_notes: 'figures, review, archive' });
    expect(upd.content[0].text).toMatch(/\nRepeats quarterly, opens 90 day\(s\) before it is due; this occurrence is due .*, open now\.$/);
    expect(() => z.object(tools.get('task_update')!.schema).parse({ id: laterId, recurrence_interval: 0 })).toThrow();
    const cleared = await call('task_update', { id: laterId, due: 'none' });
    expect(cleared.isError).toBe(true);
    expect(cleared.content[0].text).toMatch(/needs a due date/);

    const done = await call('task_complete', { id: laterId });
    expect(done.content[0].text.split('\n')[0]).toMatch(new RegExp(`^Completed task ${laterId} → regenerated as (tester-\\d+) \\(recurring\\), due \\w{3}, \\w{3} \\d+, opens \\w{3}, \\w{3} \\d+$`));
    const nextId = done.content[0].text.match(/regenerated as (tester-\d+)/)[1];
    expect((await getTask(nextId))?.metadata).toMatchObject({ notes: 'figures, review, archive', recurrence_series: laterId, previous_occurrence: laterId, lead_days: 90 });

    const stop = await call('task_update', { id: nextId, recurrence_pattern: 'none' });
    expect(stop.content[0].text).toBe(`Updated task ${nextId}\nNot recurring: completing it creates no next occurrence.`);
    expect((await call('task_complete', { id: nextId })).content[0].text.split('\n')[0]).toBe(`Completed task ${nextId}`);

    const plain = await createTask('back up the laptop', {}, C);
    const set = await call('task_update', { id: plain, recurrence_pattern: 'weekly', recurrence_interval: 2 });
    expect(set.content[0].text).toMatch(/\nRepeats every 2 weeks, opens 2 day\(s\) before it is due; this occurrence is due .*, open now\.$/);
  });

  it('task_update status complete continues a series like task_complete, with the other fields written with it', async () => {
    const C = 'private-recurring';
    const id = (await createReady({ title: 'send the monthly summary', collection: C, recurrence_pattern: 'monthly', notes: 'v1' })).content[0].text.match(/(tester-\d+)/)[1];
    const r = await call('task_update', { id, status: 'complete', series_notes: 'v2', duration: '30m' });
    expect(r.content[0].text.split('\n')[0]).toMatch(new RegExp(`^Completed task ${id} \\(effort: 30m\\) → regenerated as (tester-\\d+) \\(recurring\\), due .*, opens `));
    const next = r.content[0].text.match(/regenerated as (tester-\d+)/)[1];
    expect((await getTask(next))?.metadata).toMatchObject({ notes: 'v2', previous_occurrence: id });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', duration_minutes: 30 });

    const lead = await call('task_update', { id: next, status: 'complete', lead_days: 3 });
    expect(lead.content[0].text.split('\n')[1]).toBe('Repeats monthly, opens 3 day(s) before it is due.');
    const third = lead.content[0].text.match(/regenerated as (tester-\d+)/)[1];
    expect((await getTask(third))?.metadata.lead_days).toBe(3);
    const stopped = await call('task_update', { id: third, status: 'complete', recurrence_pattern: 'none' });
    expect(stopped.content[0].text.split('\n').slice(0, 2)).toEqual([`Completed task ${third}`, 'Series stopped: no next occurrence.']);

    const another = (await createReady({ title: 'send the monthly summary again', collection: C, recurrence_pattern: 'monthly' })).content[0].text.match(/(tester-\d+)/)[1];
    const refused = await call('task_update', { id: another, status: 'complete', recurrence_pattern: 'none', lead_days: 3 });
    expect(refused.isError).toBe(true);
    expect((await getTask(another))?.metadata.status).toBe('pending');
  });

  it('a refused recurrence change on task_update in_progress leaves no claim', async () => {
    const C = 'private-recurring';
    const id = await createTask('a one-off chore', {}, C);
    const r = await call('task_update', { id, status: 'in_progress', lead_days: 3 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not recurring/);
    expect((await claimsFor(C))?.get(id)).toBeUndefined();
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('write tools note the collection this session last wrote to, for the status line', async () => {
    const saved = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-lw';
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: join(dir, 'scope.json'), YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
    const last = () => readLastWrite('sess-lw')?.collection;
    try {
      await call('memory_store', { content: 'the lw port is 9000', collection: 'project-lw-a' });
      expect(last()).toBe('project-lw-a');
      const id = await createTask('lw task', {}, 'project-lw-b'); // straight through core: not a session write
      expect(last()).toBe('project-lw-a');
      await call('task_update', { id, notes: 'touched' }); // the task's collection, found by id
      expect(last()).toBe('project-lw-b');
      await call('memory_recall', { query: 'lw port', collection: 'project-lw-a' }); // reads change nothing
      expect(last()).toBe('project-lw-b');
      await createReady({ title: 'lw default' });
      expect(last()).toBe('project-acme');
      await call('task_delete', { id });
      expect(last()).toBe('project-lw-b');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = saved;
      setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_SCOPE_FILE: join(dir, 'scope.json'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
    }
  });

  it('task_create records the Claude Code session as the task creator', async () => {
    const saved = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-create';
    try {
      const made = await call('task_create', { title: 'session-created task', collection: 'private-session-create' });
      const id = made.content[0].text.match(/Created task ([^:]+):/)?.[1];
      expect(id).toBeDefined();
      expect((await getTask(id!))?.metadata.created_by_session).toBe('sess-create');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = saved;
    }
  });

  it('routes task creation to the referenced workspace and shows it, then refuses cross-workspace listing', async () => {
    await mkdir(join(dir, 'projects', 'other'), { recursive: true });
    await createNewCollection('project-other');
    const made = await createReady({
      title: 'Other workspace task',
      notes: 'Work in the project-other workspace and finish the change.',
      status: 'proposed',
    });
    expect(made.isError).toBeFalsy();
    expect(made.content[0].text).toContain('in workspace project-other (routed from the request)');
    const id = made.content[0].text.match(/(tester-\d+)/)?.[1];
    expect(id).toBeTruthy();
    expect((await getTask(id!))?.collection).toBe('project-other');
    const refused = await call('task_list', { collection: 'project-other' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("not visible from this session's workspace");
  });

  it('collection_delete: for everyone needs confirm; here only refuses while your unpushed documents cannot be pushed', async () => {
    await expect(call('collection_delete', { name: 'project-acme', scope: 'everyone' })).rejects.toThrow(/for everyone removes your documents.*collection_merge/s);
    // No remote database here: the unpushed tasks can't reach the team copy, so a local delete would lose them.
    await expect(call('collection_delete', { name: 'project-acme' })).rejects.toThrow(/could not be pushed/);
    await createNewCollection('customer-into');
    const before = await getCollectionCount('project-acme');
    const merged = await call('collection_merge', { from: 'project-acme', into: 'customer-into', dry_run: true });
    expect(merged.content[0].text).toMatch(new RegExp(`^Dry run: would move ${before} document`));
    const r = await call('collection_delete', { name: 'project-acme', scope: 'everyone', confirm: 'project-acme' });
    expect(r.content[0].text).toMatch(new RegExp(`^Deleted "project-acme" \\(${before} documents\\) here and, for everyone, your ${before} documents`));
    expect((await listCollections()).map(c => c.name)).not.toContain('project-acme');
  });

  it('task_close closes a duplicate without deleting it, and labels closed tasks', async () => {
    const C = 'private-mcp-closed';
    const idOf = (r: any) => r.content[0].text.match(/(tester-\d+)/)[1];
    const canonicalId = idOf(await createReady({ title: 'evaluate ad skipping', collection: C }));
    const dupId = idOf(await createReady({ title: 'test ad skipping on one feed', collection: C, allow_duplicate: true }));
    const closed = await call('task_close', { id: dupId, resolution: 'duplicate', duplicate_of: canonicalId, reason: 'same work' });
    expect(closed.content[0].text).toBe(`Closed task ${dupId} as a duplicate of ${canonicalId}: same work`);
    expect((await getTask(dupId))?.metadata).toMatchObject({ status: 'complete', resolution: 'duplicate', duplicate_of: canonicalId });

    expect((await call('task_list', { collection: C })).content[0].text).not.toContain(dupId);
    const all = (await call('task_list', { collection: C, include_complete: true })).content[0].text;
    expect(all).toContain('[closed (duplicate)]');
    const detail = (await call('task_list', { id: dupId })).content[0].text;
    expect(detail).toContain('Status: closed (duplicate)');
    expect(detail).toContain(`Duplicate of: ${canonicalId}`);
    expect(detail).toContain('Close reason: same work');

    const missing = await call('task_close', { id: dupId, resolution: 'cancelled' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/needs a reason/);
  });

  it('task_create returns an existing open task and honors allow_duplicate', async () => {
    const C = 'private-mcp-dedupe';
    const first = await createReady({ title: 'Repair the podcast feed timeout', collection: C });
    const firstId = first.content[0].text.match(/(tester-\d+)/)[1];
    const duplicate = await createReady({ title: 'repair the podcast feed timeout!', collection: C });
    expect(duplicate.content[0].text).toMatch(new RegExp(`^Task ${firstId} already exists: "Repair the podcast feed timeout" \\(title match\\)`));
    expect(duplicate.content[0].text).toContain('allow_duplicate: true');
    expect((await call('task_list', { collection: C })).content[0].text.match(/tester-\d+/g)).toHaveLength(1);

    const separate = await createReady({ title: 'Repair the podcast feed timeout', collection: C, allow_duplicate: true });
    expect(separate.content[0].text).toMatch(/^Created task tester-\d+/);
    expect((await call('task_list', { collection: C })).content[0].text.match(/tester-\d+/g)).toHaveLength(2);
  });

  it('task_create refuses ready tasks while the collection is revalidating and still allows intake', async () => {
    const C = 'private-mcp-revalidating-create';
    const previous = getConfig();
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
      YAPA_TASK_VERIFICATION_STRICT: 'false',
    }));
    beginSpecRevalidation({ collection: C, batchId: 'vuldin-1653' });
    try {
      const refused = await createReady({ title: 'Ready task held by revalidation', collection: C, allow_duplicate: true });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('vuldin-1653');
      const intake = await call('task_create', {
        title: 'Intake task allowed during revalidation', collection: C, allow_duplicate: true,
      });
      expect(intake.isError).not.toBe(true);
      expect(intake.content[0].text).toMatch(/^Created task/);
    } finally {
      endSpecRevalidation(C, 'vuldin-1653');
      setConfig(previous);
    }
  });

  it('task_create surfaces reworded possible duplicates without creating', async () => {
    const C = 'private-mcp-candidates';
    const first = await createReady({ title: 'Verify laptop can connect and control the dsh harness on this network', collection: C });
    const firstId = first.content[0].text.match(/(tester-\d+)/)[1];
    const second = await createReady({ title: 'Enable built-in LAN HTTPS access and verify laptop control', collection: C });
    expect(second.content[0].text).toContain('No task was created');
    expect(second.content[0].text).toContain(firstId);
    expect((await call('task_list', { collection: C })).content[0].text.match(/tester-\d+/g)).toHaveLength(1);

    const forced = await createReady({ title: 'Enable built-in LAN HTTPS access and verify laptop control', collection: C, allow_duplicate: true });
    expect(forced.content[0].text).toMatch(/^Created task tester-\d+/);
  });

  it('task_create routes to an unreadable owning project and notes overlap on allow_duplicate', async () => {
    const existing = await createTask('Fix handoff ownership instructions', {}, 'project-yapa');
    const first = await call('task_create', {
      title: 'Capture handoff ownership follow-up for another session',
      notes: `Follow-up to ${existing}; record the ownership default.`,
    });
    expect(first.isError).not.toBe(true);
    expect(first.content[0].text).toContain('No task was created');
    expect(first.content[0].text).toContain('not readable from this session');
    expect(first.content[0].text).toContain(existing);
    expect(first.content[0].text).toContain('allow_duplicate: true');

    const second = await call('task_create', {
      title: 'Capture handoff ownership follow-up for another session',
      notes: `Follow-up to ${existing}; record the ownership default.`,
      allow_duplicate: true,
    });
    expect(second.content[0].text).toMatch(/^Created task tester-\d+.*in workspace project-yapa/);
    expect(second.content[0].text).toContain('Likely overlap');
    const idMatch = second.content[0].text.match(/(tester-\d+)/);
    expect(idMatch).toBeTruthy();
    const id = idMatch![1];
    const made = await getTask(id);
    expect(made?.collection).toBe('project-yapa');
    expect(String(made?.metadata.notes)).toContain('Likely overlap');
    expect(String(made?.metadata.notes)).toContain(existing);
  });

  it('routes an unreadable owning project from an explicit collection or project name', async () => {
    const routedByCollection = await call('task_create', {
      title: 'Write a collection-routed ownership follow-up',
      notes: 'The work belongs to the project-yapa handoff.',
      allow_duplicate: true,
    });
    expect(routedByCollection.content[0].text).toContain('in workspace project-yapa');

    const foundByPath = await call('task_create', {
      title: 'Write a path-routed ownership follow-up',
      notes: `The work belongs to ${join(dir, 'projects', 'yapa', 'docs', 'tasks.md')}.`,
      allow_duplicate: true,
    });
    expect(foundByPath.content[0].text).toContain('in workspace project-yapa');
  });

  it('asks instead of creating when the named project matches no known workspace', async () => {
    const result = await call('task_create', {
      title: 'Fix the frobnicate project uploader',
      notes: 'No known workspace owns this.',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/matches no known workspace/i);
  });

  it('task_create starts in intake with filled ready fields and legacy proposals still need them', async () => {
    const C = 'private-mcp-intake';
    const made = await call('task_create', { title: 'unready idea', collection: C });
    expect(made.content[0].text).toContain('[intake]');
    expect(made.content[0].text).toContain('Intake:');
    const id = made.content[0].text.match(/(tester-\d+)/)[1];
    const created = await getTask(id);
    expect(created?.metadata).toMatchObject({ status: 'proposed' });
    for (const key of ['value', 'acceptance', 'size_hint']) expect(String(created?.metadata[key])).toBeTruthy();
    const accepted = await call('task_update', { id, status: 'pending' });
    expect(accepted.isError).not.toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('pending');

    const legacy = await call('task_create', { title: 'legacy unready idea', collection: C, allow_duplicate: true });
    const legacyId = legacy.content[0].text.match(/(tester-\d+)/)[1];
    await patchDocument(C, legacyId, { value: null, acceptance: null, size_hint: null });
    const refused = await call('task_update', { id: legacyId, status: 'pending' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/definition of ready/);
    const acceptedLegacy = await call('task_update', {
      id: legacyId, status: 'pending', value: 'worth doing', acceptance: 'the check passes', size_hint: 'small',
    });
    expect(acceptedLegacy.isError).not.toBe(true);
    expect((await getTask(legacyId))?.metadata).toMatchObject({ status: 'pending', value: 'worth doing', size_hint: 'small' });
  });

  it('task_complete records evidence after verifying, and warns without evidence', async () => {
    const C = 'private-mcp-verification';
    const first = await createReady({ title: 'verify the mcp flow', collection: C });
    const firstId = first.content[0].text.match(/(tester-\d+)/)[1];
    await call('task_update', { id: firstId, status: 'in_progress' });
    await call('task_update', { id: firstId, status: 'verifying' });
    const done = await call('task_complete', { id: firstId, evidence: 'npm test: 161 passed' });
    expect(done.content[0].text).toContain(`Completed task ${firstId}`);
    expect(done.content[0].text).not.toContain('Definition of done warning');
    expect((await getTask(firstId))?.metadata).toMatchObject({
      status: 'complete', evidence: 'npm test: 161 passed', verified_by_actor: 'agent',
    });

    const second = await createReady({ title: 'complete without evidence', collection: C });
    const secondId = second.content[0].text.match(/(tester-\d+)/)[1];
    await call('task_update', { id: secondId, status: 'in_progress' });
    await call('task_update', { id: secondId, status: 'verifying' });
    const warned = await call('task_complete', { id: secondId });
    expect(warned.content[0].text).toContain('Definition of done warning');
  });

  it('pauses at the current stage with a next actor and resumes', async () => {
    const C = 'private-mcp-stage-pause';
    const made = await createReady({ title: 'pause at ready', collection: C });
    const id = made.content[0].text.match(/(tester-\d+)/)[1];
    const paused = await call('task_update', {
      id, paused: true, blocked_reason: 'waiting on access', blocked_next_actor: 'agent',
    });
    expect(paused.isError).not.toBe(true);
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'pending', paused: true, blockedReason: 'waiting on access', blockedNextActor: 'agent',
    });
    const detail = await call('task_list', { id });
    expect(detail.content[0].text).toContain('Status: ready (blocked, next agent)');
    expect(detail.content[0].text).toContain('Paused/blocked: waiting on access; next actor: agent');
    const refused = await call('task_update', { id, status: 'in_progress' });
    expect(refused.isError).toBe(true);
    await call('task_update', { id, paused: false });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'pending', blockedReason: '' });
    expect((await getTask(id))?.metadata.paused).toBeUndefined();
    expect((await getTask(id))?.metadata.blockedNextActor).toBeUndefined();
  });

  it('reopens a closed task only to intake or ready', async () => {
    const C = 'private-mcp-reopen';
    const made = await createReady({ title: 'reopen stages', collection: C });
    const id = made.content[0].text.match(/(tester-\d+)/)[1];
    const closed = await call('task_close', { id, resolution: 'cancelled', reason: 'finished for now' });
    expect(closed.isError).not.toBe(true);
    const refused = await call('task_update', { id, status: 'in_progress' });
    expect(refused.isError).toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('complete');
    const reopened = await call('task_update', { id, status: 'ready' });
    expect(reopened.isError).not.toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('pending');
    await call('task_close', { id, resolution: 'cancelled', reason: 'finished again' });
    const intake = await call('task_update', { id, status: 'intake' });
    expect(intake.isError).not.toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('proposed');
  });

  it('pauses from a next actor even when the reason is empty, and rejects an empty status', async () => {
    const C = 'private-mcp-pause-edge';
    const made = await createReady({ title: 'pause edge', collection: C });
    const id = made.content[0].text.match(/(tester-\d+)/)[1];
    const paused = await call('task_update', { id, blocked_next_actor: 'agent', blocked_reason: '   ' });
    expect(paused.isError).not.toBe(true);
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'pending', paused: true, blockedNextActor: 'agent',
    });
    expect((await call('task_list', { status: '' })).isError).toBe(true);
    expect((await call('task_update', { id, status: '' })).isError).toBe(true);
    expect((await call('task_create', { title: 'empty status', status: '', collection: C })).isError).toBe(true);
  });

  it('keeps the stage for a decision wait and rejects pause fields on close and a blocked status', async () => {
    const C = 'private-mcp-decision-stage';
    const made = await createReady({ title: 'decision-stage', collection: C });
    const id = made.content[0].text.match(/(tester-\d+)/)[1];
    const combined = await call('task_update', {
      id, decision_needed: { question: 'Ship?', options: ['yes', 'no'] }, paused: true,
    });
    expect(combined.isError).toBe(true);
    const decision = await call('task_update', { id, decision_needed: { question: 'Ship?', options: ['yes', 'no'] } });
    expect(decision.isError).not.toBe(true);
    const waiting = (await getTask(id))?.metadata;
    expect(waiting).toMatchObject({ status: 'pending' });
    expect(waiting.depends_on?.length).toBe(1);
    expect(waiting.waits_on).toBeUndefined();
    const refusedClose = await call('task_update', { id, status: 'closed', blocked_reason: 'not now' });
    expect(refusedClose.isError).toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('pending');
    const refusedBlocked = await call('task_update', { id, status: 'blocked' });
    expect(refusedBlocked.isError).toBe(true);
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('task_audit reports drift classes with the task ids', async () => {
    const C = 'private-mcp-audit';
    const legacy = await createTask('legacy task without ready fields', {}, C);
    await patchDocument(C, legacy, { value: null, acceptance: null, size_hint: null });
    const audit = await call('task_audit', { collection: C });
    expect(audit.content[0].text).toContain('### Task accuracy audit — private-mcp-audit');
    expect(audit.content[0].text).toContain('Needs attention: yes');
    expect(audit.content[0].text).toContain(legacy);
    expect(audit.content[0].text).toContain('Definition of ready missing**: 1');
  });

  it('project_spec exposes parsed project rules and reports a rules error', async () => {
    const publishRules = async (name: string, rulesBlock: string) => {
      const installed = await installBaselineProjectSpec(name);
      const content = `${installed.revision.content}\n${rulesBlock}\n`;
      const approval = await recordHumanSpecApproval({
        project: name,
        content,
        parentRevisionId: installed.revision.id,
        evidence: 'rules render test',
        approvedBy: 'tester',
        channel: 'test-human',
      });
      await publishProjectSpecRevision({
        project: name,
        parentRevisionId: installed.revision.id,
        content,
        origin: 'human-approved',
        authorityBasis: `human approval ${approval.id}`,
        evidence: 'rules render test',
        approvalId: approval.id,
      });
    };

    await publishRules('private-mcp-rules-test', '```yapa-rules\n{"rules":[{"id":"no-release-files","kind":"paths","mode":"block","forbid":["CHANGELOG.md"]}]}\n```');
    const result = await call('project_spec', { collection: 'private-mcp-rules-test' });
    expect(result.content[0].text).toContain('**Rules:**');
    expect(result.content[0].text).toContain('- no-release-files [block] paths: forbid CHANGELOG.md');

    await publishRules('private-mcp-bad-rules-test', '```yapa-rules\n{not json\n```');
    const bad = await call('project_spec', { collection: 'private-mcp-bad-rules-test' });
    expect(bad.content[0].text).toContain('- (none)');
    expect(bad.content[0].text).toContain('Rules error:');
  });

  it('task views show a pre-spec legacy task and name spec-read failures', async () => {
    const C = 'private-mcp-spec-view';
    const created = await createReady({ title: 'spec view task', collection: C });
    const id = created.content[0].text.match(/(tester-\d+)/)![1];
    const before = await call('task_list', { collection: C });
    expect(before.content[0].text).toContain(id);
    expect(before.content[0].text).not.toContain('spec unavailable');
    const beforeDetail = await call('task_list', { id });
    expect(beforeDetail.content[0].text).not.toContain('Spec check:');

    const installed = await installBaselineProjectSpec(C);
    await patchDocument(C, id, { created_at: installed.head.createdAt - 1 });
    const legacyList = await call('task_list', { collection: C });
    expect(legacyList.content[0].text).toContain('legacy pre-spec task');
    const legacyDetail = await call('task_list', { id });
    expect(legacyDetail.content[0].text).toContain("Legacy: pending task created before the project's first spec copy");

    await patchDocument(C, projectSpecHeadDocumentId(C), { type: 'not_project_spec_head' });
    const headList = await call('task_list', { collection: C });
    expect(headList.content[0].text).toContain('spec unavailable (spec head)');
    expect(headList.content[0].text).not.toContain('spec check none');
    const headDetail = await call('task_list', { id });
    expect(headDetail.content[0].text).toContain('Spec unavailable (project spec head could not be read)');
    expect(headDetail.content[0].text).not.toContain('Spec check: none');

    const activeFailure = 'private-mcp-spec-active-failure';
    const second = await createReady({ title: 'active spec failure task', collection: activeFailure });
    const secondId = second.content[0].text.match(/(tester-\d+)/)![1];
    await installBaselineProjectSpec(activeFailure);
    await patchDocument(activeFailure, projectSpecHeadDocumentId(activeFailure), { active_revision_id: 'spec-rev-missing' });
    const activeList = await call('task_list', { collection: activeFailure });
    expect(activeList.content[0].text).toContain('spec unavailable (active spec)');
    const activeDetail = await call('task_list', { id: secondId });
    expect(activeDetail.content[0].text).toContain('Spec unavailable (active spec revision could not be read)');
  });

  it('act lists and invokes the built-in action surface', async () => {
    const C = 'private-mcp-actions';
    const listed = await call('act', { collection: C });
    const list = JSON.parse(listed.content[0].text as string);
    expect(list.actions.map((action: any) => action.name)).toEqual(['plan.workstream']);
    expect(list.actions[0].input_schema.required).toContain('items');

    const created = await call('act', {
      collection: C,
      action: 'plan.workstream',
      inputs: { title: 'MCP action plan', items: [{ title: 'MCP action child' }] },
    });
    const result = JSON.parse(created.content[0].text as string);
    expect(result.status).toBe('done');
    expect(result.parent_id).toMatch(/^tester-\d+$/);
  });

  it('task_integrate accepts no agent-supplied test or review booleans', () => {
    const schema = tools.get('task_integrate')!.schema;
    expect(schema).not.toHaveProperty('tests_passed');
    expect(schema).not.toHaveProperty('review_passed');
  });
});
