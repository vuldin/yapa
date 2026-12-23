import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pullCollection, captureTurn, heartbeatIfDue, pushDocsNow, harvestSummary } = vi.hoisted(() => ({
  pullCollection: vi.fn(),
  captureTurn: vi.fn(),
  heartbeatIfDue: vi.fn(),
  pushDocsNow: vi.fn(),
  harvestSummary: vi.fn(),
}));
vi.mock('@yapa/core', async importOriginal => ({ ...(await importOriginal<any>()), pullCollection, captureTurn, heartbeatIfDue, pushDocsNow, harvestSummary }));

import { addDocument, setConfig, createConfig, resetConfig, setStore, resetStore, createLocalStore, storeMemory, listMemories, createTask, deleteCollection, updateMemory, createTaskWithMetadata as createTaskWithMetadataRaw, getTask, listTasks, claimsFor, updateTask, readImpactEvents, setImpactContext, getActiveProjectSpec, projectSpecHeadDocumentId, installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval } from '@yapa/core';
import { userPromptSubmit, userText, sessionStart, stop, preToolUse, postToolUse, postCompact, sessionEnd, freshenFromRemote, attribution, presenceLines, syncDownLine, prepareStatusLine, waitingLines, pushWritten, fitContext, harvestPendingLine, syncTranscriptUsage } from './hooks.js';
import { noteClosedWork, readSupervisorState } from './hooks-supervisor.js';

let dir: string;
let out = '';

// These fixtures exercise hook behavior, not the intake gate; explicit statuses win.
const createTaskWithMetadata = (
  title: string,
  options: Parameters<typeof createTaskWithMetadataRaw>[1] = {},
  requested?: string,
) => createTaskWithMetadataRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);
const write = process.stdout.write.bind(process.stdout);
function capture() {
  out = '';
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
}
function restore(): any {
  (process.stdout as any).write = write;
  return out ? JSON.parse(out) : {};
}

function configure(env: Record<string, string> = {}, map: Record<string, string> = {}) {
  const scopeFile = join(dir, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'proj')], collection_map: map }));
  setConfig(createConfig({
    YAPA_USERNAME: 'josh', YAPA_DEVICE_ID: 'dev-A', YAPA_SCOPE_FILE: scopeFile,
    YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://x', YAPA_HOOK_PULL_TIMEOUT_MS: '200',
    ...env,
  }));
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-hooks-test-'));
  process.env.CLAUDE_PLUGIN_DATA = join(dir, 'plugin-data');
  setStore(createLocalStore(join(dir, 'store')));
  configure();
  await storeMemory('acme staging uses SASL/SCRAM-512 on port 9094', { collection: 'project-acme', salience: 3 });
  await storeMemory('acme prod maintenance moved to Thursdays 02:00 UTC', {
    collection: 'project-acme', salience: 3, metadata: { origin_user: 'teammate' },
  });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.CLAUDE_PLUGIN_DATA;
  resetStore();
  resetConfig();
});

beforeEach(() => {
  configure();
  pullCollection.mockReset();
  pullCollection.mockResolvedValue({ pulled: 0, updated: 0, moved: 0, linked: 0, skipped: 0, errors: 0 });
  captureTurn.mockReset();
  pushDocsNow.mockReset();
  pushDocsNow.mockResolvedValue({ pushed: [], renamed: {}, errors: 0 });
  heartbeatIfDue.mockReset();
  heartbeatIfDue.mockResolvedValue(0);
  harvestSummary.mockReset();
  harvestSummary.mockResolvedValue({ state: 'done', written: [], stored: 0 });
});

describe('freshenFromRemote', () => {
  it('pulls the active collection before recall when sync is on', async () => {
    pullCollection.mockResolvedValueOnce({ pulled: 2, updated: 1, linked: 0, skipped: 0, errors: 0 });
    expect(await freshenFromRemote('project-acme')).toBe(3);
    expect(pullCollection.mock.calls[0][0]).toBe('project-acme');
  });

  it('is bounded: a hung remote costs only the timeout', async () => {
    pullCollection.mockImplementationOnce(() => new Promise(() => {}));
    const t0 = Date.now();
    expect(await freshenFromRemote('project-acme')).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('never contacts the remote for local-only collections (global, private-*, local-*)', async () => {
    for (const c of ['global', 'private-notes', 'local-x']) expect(await freshenFromRemote(c)).toBe(0);
    expect(pullCollection).not.toHaveBeenCalled();
  });

  it('first visit backfills the whole collection, then follows it; later visits pull recent changes', async () => {
    const core = await import('@yapa/core');
    await core.updateSyncSubscriptions([]);
    await freshenFromRemote('project-newteam');
    expect(pullCollection.mock.calls.at(-1)?.slice(0, 2)).toEqual(['project-newteam', 0]);
    expect(await core.getSyncSubscriptions()).toContain('project-newteam');
    await core.updateSyncPullTimestamp(1_800_000_000);
    await freshenFromRemote('project-newteam');
    expect(pullCollection.mock.calls.at(-1)?.[1]).toBeGreaterThan(0);
  });

  it('a first-visit backfill that times out does not subscribe (retries next prompt)', async () => {
    const core = await import('@yapa/core');
    await core.updateSyncSubscriptions([]);
    pullCollection.mockImplementationOnce(() => new Promise(() => {}));
    await freshenFromRemote('project-slow');
    expect(await core.getSyncSubscriptions()).not.toContain('project-slow');
  });

  it('is a no-op with sync disabled', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    expect(await freshenFromRemote('project-acme')).toBe(0);
    expect(pullCollection).not.toHaveBeenCalled();
  });

  it('the prompt path skips a collection any session pulled moments ago; session start and backfills never skip', async () => {
    const core = await import('@yapa/core');
    configure({ YAPA_SYNC_HEALTH_FILE: join(dir, 'gate', 'sync-health.json') });
    await core.updateSyncSubscriptions(['project-acme']);
    await freshenFromRemote('project-acme', { gate: true });
    expect(pullCollection).toHaveBeenCalledTimes(1);
    await freshenFromRemote('project-acme', { gate: true }); // another prompt, any session
    expect(pullCollection).toHaveBeenCalledTimes(1);
    await freshenFromRemote('project-acme'); // session start
    expect(pullCollection).toHaveBeenCalledTimes(2);
    await core.updateSyncSubscriptions([]);
    await freshenFromRemote('project-acme', { gate: true }); // first visit: backfill
    expect(pullCollection.mock.calls.at(-1)?.slice(0, 2)).toEqual(['project-acme', 0]);
    // Outside the window it pulls again.
    configure({ YAPA_SYNC_HEALTH_FILE: join(dir, 'gate', 'sync-health.json'), YAPA_HOOK_PULL_WINDOW_MS: '0' });
    const before = pullCollection.mock.calls.length;
    await freshenFromRemote('project-acme', { gate: true });
    expect(pullCollection.mock.calls.length).toBe(before + 1);
  });
});

describe('userPromptSubmit', () => {
  it('injects scoped recall with teammate attribution', async () => {
    capture();
    await userPromptSubmit({ session_id: 's1', cwd: join(dir, 'proj', 'acme', 'src'), prompt: 'when is acme prod maintenance?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('**Scope:** `project-acme`');
    expect(ctx).toMatch(/Thursdays 02:00 UTC/);
    expect(ctx).toMatch(/by teammate\): acme prod maintenance/);
    expect(pullCollection).toHaveBeenCalledOnce();
  });

  it('leaves compaction summaries of past sessions out of prompt recall', async () => {
    await storeMemory('# Conversation compaction summary\n\nWe looked at when gamma prod maintenance happens and moved the gamma window.', {
      collection: 'project-gamma', tags: ['compaction', 'journal'], metadata: { source: 'compaction', harvest: 'done' },
    });
    await storeMemory('gamma prod maintenance is Tuesdays 04:00 UTC', { collection: 'project-gamma', salience: 2 });
    capture();
    await userPromptSubmit({ session_id: 's1', cwd: join(dir, 'proj', 'gamma'), prompt: 'when is gamma prod maintenance?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toMatch(/Tuesdays 04:00 UTC/);
    expect(ctx).not.toContain('Conversation compaction summary');
    capture();
    await sessionStart({ session_id: 'g1', cwd: join(dir, 'proj', 'gamma'), source: 'startup' });
    const start = restore().hookSpecificOutput.additionalContext as string;
    expect(start).toContain('## Top memories (by salience)');
    expect(start).not.toContain('Conversation compaction summary');
  });

  it('leaves outdated memories out of prompt recall (vuldin-880)', async () => {
    const { updateMemory } = await import('@yapa/core');
    const stale = (await storeMemory('delta prod deploys go through the old jenkins pipeline', { collection: 'project-delta', salience: 4 })).ids[0];
    await storeMemory('delta prod deploys go through GitHub Actions', { collection: 'project-delta', salience: 1 });
    await updateMemory(stale, { outdated: { reason: 'moved to GitHub Actions' } });
    capture();
    await userPromptSubmit({ session_id: 's-delta', cwd: join(dir, 'proj', 'delta'), prompt: 'how do delta prod deploys run?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('GitHub Actions');
    expect(ctx).not.toContain('jenkins');
  });

  it('adds strongly relevant hits from other customers, labeled with their collection', async () => {
    await storeMemory('acme prod maintenance window also applies to the globex prod cluster: Thursdays 02:00 UTC', { collection: 'customer-globex', salience: 2 });
    capture();
    await userPromptSubmit({ session_id: 's1', cwd: join(dir, 'proj', 'acme'), prompt: 'when is acme prod maintenance?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toMatch(/from `customer-globex`\): acme prod maintenance window also applies/);
  });

  it('emits nothing for an empty prompt', async () => {
    capture();
    await userPromptSubmit({ session_id: 's1', cwd: dir, prompt: '  ' });
    expect(restore()).toEqual({});
  });
  describe('hits already shown in this session', () => {
    const ask = async (session: string, prompt = 'when is acme prod maintenance?') => {
      capture();
      await userPromptSubmit({ session_id: session, cwd: join(dir, 'proj', 'acme', 'src'), prompt });
      return restore().hookSpecificOutput.additionalContext as string;
    };
    const ids = (ctx: string) => [...ctx.matchAll(/\*\*(mem-[a-z0-9-]+)\*\*/g)].map(m => m[1]);

    it('are named with a short preview, not repeated, on later prompts', async () => {
      const first = await ask('rep-1');
      expect(first).toMatch(/Thursdays 02:00 UTC/);
      const shown = ids(first);
      const second = await ask('rep-1');
      expect(ids(second)).toEqual([]);
      for (const id of shown) expect(second).toContain(id);
      expect(second).toMatch(/Also matched, shown earlier in this session: mem-[a-z0-9-]+ \(.*"/);
      expect(second).toMatch(/from `customer-globex`: "/);
      expect(second).toContain('**Scope:** `project-acme`');
      expect(await ask('rep-other')).toMatch(/Thursdays 02:00 UTC/);
    });

    it('shows a new hit in full next to named repeats', async () => {
      await ask('rep-mix');
      await storeMemory('acme prod maintenance also pauses the nightly acme backups', { collection: 'project-acme', salience: 2 });
      const next = await ask('rep-mix');
      expect(next).toContain('nightly acme backups');
      expect(next).toContain('Also matched, shown earlier in this session:');
    });

    it('shows an edited memory again, with its end, where the edit is', async () => {
      const long = `acme failover drill runbook: ${'step '.repeat(80)}done.`;
      const { ids: [id] } = await storeMemory(long, { collection: 'project-acme', salience: 3 });
      const first = await ask('rep-edit', 'what is the acme failover drill runbook?');
      expect(ids(first)).toContain(id);
      await updateMemory(id, { note: 'drill moved to Fridays from December' });
      const again = await ask('rep-edit', 'what is the acme failover drill runbook?');
      expect(again).toMatch(new RegExp(`\\*\\*${id}\\*\\*[^\\n]*\\(edited\\) …[\\s\\S]*?drill moved to Fridays`));
      const third = await ask('rep-edit', 'what is the acme failover drill runbook?');
      expect(ids(third)).not.toContain(id);
    });

    it('sweeps week-old state at startup only, keeping recent sessions\' lists', async () => {
      const sessions = join(dir, 'plugin-data', 'sessions');
      mkdirSync(sessions, { recursive: true });
      const old = join(sessions, 'old-session.recalled');
      const recent = join(sessions, 'recent-session.recalled');
      writeFileSync(old, '[]');
      writeFileSync(recent, '[]');
      const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
      utimesSync(old, weekAgo, weekAgo);
      capture();
      await sessionStart({ session_id: 'sweeper', cwd: join(dir, 'proj', 'acme'), source: 'resume' });
      restore();
      expect(existsSync(old)).toBe(true);
      capture();
      await sessionStart({ session_id: 'sweeper', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
      restore();
      expect(existsSync(old)).toBe(false);
      expect(existsSync(recent)).toBe(true);
    });

    it('still recalls when the state folder can\'t be written', async () => {
      const saved = process.env.CLAUDE_PLUGIN_DATA;
      const blocked = join(dir, 'blocked-data');
      mkdirSync(blocked, { recursive: true });
      writeFileSync(join(blocked, 'sessions'), 'not a folder');
      process.env.CLAUDE_PLUGIN_DATA = blocked;
      try {
        expect(ids(await ask('rep-blocked')).length).toBeGreaterThan(0);
        expect(ids(await ask('rep-blocked')).length).toBeGreaterThan(0);
        capture();
        await sessionStart({ session_id: 'rep-blocked', cwd: join(dir, 'proj', 'acme'), source: 'compact' });
        expect(restore().hookSpecificOutput.additionalContext).toContain('# YAPA Context');
      } finally {
        process.env.CLAUDE_PLUGIN_DATA = saved;
      }
    });

    it('come back in full after a compaction, a /clear or a new session, but not on resume', async () => {
      await ask('rep-2');
      for (const [source, full] of [['resume', false], ['compact', true], ['clear', true]] as const) {
        capture();
        await sessionStart({ session_id: 'rep-2', cwd: join(dir, 'proj', 'acme'), source });
        restore();
        const again = await ask('rep-2');
        expect(ids(again).length > 0, source).toBe(full);
      }
      await sessionEnd({ session_id: 'rep-2' });
      capture();
      await sessionStart({ session_id: 'rep-2', cwd: join(dir, 'proj', 'acme'), source: 'resume' });
      restore();
      expect(ids(await ask('rep-2'))).toEqual([]);
      await postCompact({ session_id: 'rep-2', cwd: join(dir, 'proj', 'acme'), compact_summary: '' });
      expect(ids(await ask('rep-2')).length).toBeGreaterThan(0);
    });

    it('still recalls in full when the state file is corrupt', async () => {
      await ask('rep-bad');
      const file = join(dir, 'plugin-data', 'sessions', 'rep-bad.recalled');
      expect(existsSync(file)).toBe(true);
      writeFileSync(file, '{not json');
      expect(ids(await ask('rep-bad')).length).toBeGreaterThan(0);
    });
  });
});

describe('background-task notifications', () => {
  const block = (id: string) => [
    '<task-notification>',
    `<task-id>${id}</task-id>`,
    '<tool-use-id>toolu_01abc</tool-use-id>',
    `<output-file>/tmp/tasks/${id}.output</output-file>`,
    '<status>completed</status>',
    '<summary>Background command "acme prod maintenance build" completed (exit code 0)</summary>',
    '</task-notification>',
  ].join('\n');
  const preamble = [
    '[SYSTEM NOTIFICATION - NOT USER INPUT]',
    'This is an automated background-task event, NOT a message from the user.',
    'Do NOT interpret this as user acknowledgement, confirmation, or response to any pending question.',
    '',
  ].join('\n');
  const cwd = () => join(dir, 'proj', 'acme');

  it('finds the user text, if any', () => {
    expect(userText(block('b1'))).toBe('');
    expect(userText(`${block('b1')}\n${block('b2')}`)).toBe('');
    expect(userText(`<system-reminder>\n${preamble}\n${block('b1')}\n</system-reminder>`)).toBe('');
    expect(userText(`${block('b1')}\nwhen is acme prod maintenance?`)).toBe('when is acme prod maintenance?');
    expect(userText('a plain prompt')).toBe('a plain prompt');
  });

  it('a notification-only prompt gets no recall and is not recorded, but leases are renewed', async () => {
    configure({ YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' });
    capture();
    await userPromptSubmit({ session_id: 'n1', cwd: cwd(), prompt: 'when is acme prod maintenance?' });
    restore();

    capture();
    await userPromptSubmit({ session_id: 'n1', cwd: cwd(), prompt: block('b1') });
    expect(restore()).toEqual({});
    expect(heartbeatIfDue).toHaveBeenCalledTimes(2);
    expect(pullCollection).toHaveBeenCalledOnce(); // only for the real prompt

    // The Stop hook still judges the user's turn, not the notification.
    captureTurn.mockResolvedValueOnce({ stored: 0, skipped: 0, superseded: 0 });
    await stop({ session_id: 'n1', cwd: cwd(), last_assistant_message: 'Thursdays 02:00 UTC. '.repeat(20) });
    expect(captureTurn.mock.calls[0][0]).toMatchObject({ turn: 1, userText: 'when is acme prod maintenance?' });
  });

  it('a mixed prompt gets recall on the user text only', async () => {
    capture();
    await userPromptSubmit({ session_id: 'n2', cwd: cwd(), prompt: `${preamble}\n${block('b3')}\nwhen is acme prod maintenance?` });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('**Query:** when is acme prod maintenance?');
    expect(ctx).not.toContain('task-notification');
    expect(ctx).toMatch(/Thursdays 02:00 UTC/);
  });
});

describe('sessionStart', () => {
  it('carries the context only: the standing rules come from the MCP server\'s instructions', async () => {
    capture();
    await sessionStart({ session_id: 's1', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx.startsWith('# YAPA Context')).toBe(true);
    expect(ctx).not.toContain('standing rules');
  });

  it('auto-creates a private scope from CLAUDE_PROJECT_DIR', async () => {
    const workspace = join(dir, 'workspaces', 'yapa');
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({}));
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = workspace;
    try {
      capture();
      await sessionStart({ session_id: 's-auto', cwd: join(workspace, 'sub'), source: 'startup' });
      const ctx = restore().hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain('**Scope:** `private-yapa` (local only, never synced)');
      expect(JSON.parse(readFileSync(join(dir, 'scope.json'), 'utf8')).collection_map).toEqual({ [workspace]: 'private-yapa' });
      expect((await getActiveProjectSpec('private-yapa'))?.sequence).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = saved;
    }
  });

  it('warns but still emits context when project spec provisioning fails', async () => {
    const cwd = join(dir, 'proj', 'broken-spec');
    const project = 'project-broken-spec';
    await addDocument(project, projectSpecHeadDocumentId(project), `Project specification for ${project}`, {
      type: 'project_spec',
      project,
      active_revision_id: 'missing-revision',
      active_revision_sequence: 1,
      active_revision_hash: 'a'.repeat(64),
      created_at: 100,
      updated_at: 100,
    });
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      capture();
      await sessionStart({ session_id: 's-broken-spec', cwd, source: 'startup' });
      const ctx = restore().hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain('**Scope:** `project-broken-spec`');
      expect(write.mock.calls.map(call => String(call[0])).join(''))
        .toContain('[yapa-hook] could not ensure project spec for project-broken-spec:');
    } finally {
      write.mockRestore();
    }
  });

  it('stays under the budget with a crowded collection, shrinking the least useful sections first', async () => {
    const crowded = 'private-crowded';
    const cwd = join(dir, 'crowded');
    configure({}, { [cwd]: crowded });
    for (let i = 0; i < 14; i++) await createTask(`Task ${i}: ${'a long title that keeps going '.repeat(12)}`, { priority: 'high' }, crowded);
    for (let i = 0; i < 6; i++) await storeMemory(`Crowded fact ${i}: ${'detail '.repeat(80)}`, { collection: crowded, salience: 3 });
    for (let i = 0; i < 8; i++) {
      await storeMemory(`Which option for ${i}?`, { collection: crowded, typed: { kind: 'decision', status: 'needed', options: ['a', 'b'], owner: 'josh', recommendation: `b, because ${'reasons '.repeat(120)}` } });
    }
    const start = async () => {
      capture();
      await sessionStart({ session_id: 's-crowded', cwd, source: 'startup' });
      return restore().hookSpecificOutput.additionalContext as string;
    };

    const roomy = await start();
    expect(roomy.length).toBeLessThanOrEqual(9000);
    expect(roomy).toContain('## Top memories');
    expect(roomy).toMatch(/b, because (reasons ){20}/);
    expect(roomy).not.toMatch(/(reasons ){120}/);

    configure({ YAPA_SESSION_START_MAX_CHARS: '3000' }, { [cwd]: crowded });
    const tight = await start();
    expect(tight.length).toBeLessThanOrEqual(3000);
    expect(tight).toContain('**Scope:** `private-crowded`');
    expect(tight).not.toContain('## Top memories');
    expect(tight).toContain('open task(s) in private-crowded: call `task_list`');
    expect(tight).toContain('…more: call `waiting`');
    expect(tight).not.toContain('context cut to fit');
    await deleteCollection(crowded);
    configure();
  });
});

describe('fitContext', () => {
  const big = (label: string, n: number) => ['', `## ${label}`, ...Array.from({ length: n }, (_, i) => `- ${label} ${i} ${'x'.repeat(80)}`)];

  it('keeps everything when it fits', () => {
    expect(fitContext([{ lines: ['# Head'] }, { lines: ['tail'] }], 100)).toBe('# Head\ntail');
  });

  it('shrinks the lowest priority first, one step at a time', () => {
    const text = fitContext([
      { lines: ['# Head'] },
      { lines: big('Tasks', 10), shrink: [big('Tasks', 3), ['tasks: call task_list']], priority: 5 },
      { lines: big('Memories', 10), shrink: [[]], priority: 2 },
    ], 1200);
    expect(text).toContain('Tasks 9');
    expect(text).not.toContain('Memories');
    const tighter = fitContext([
      { lines: ['# Head'] },
      { lines: big('Tasks', 10), shrink: [big('Tasks', 3), ['tasks: call task_list']], priority: 5 },
      { lines: big('Memories', 10), shrink: [[]], priority: 2 },
    ], 400);
    expect(tighter).toContain('Tasks 2');
    expect(tighter).not.toContain('Tasks 3');
  });

  it('takes one step from every section before cutting any to its last step', () => {
    const text = fitContext([
      { lines: ['# Head'] },
      { lines: big('Tasks', 10), shrink: [big('Tasks', 3), ['tasks: call task_list']], priority: 5 },
      { lines: big('Waiting', 10), shrink: [big('Waiting', 3), ['waiting: call waiting']], priority: 6 },
    ], 900);
    expect(text).toContain('Tasks 2');
    expect(text).toContain('Waiting 2');
    expect(text).not.toContain('call task_list');
  });

  it('never returns more than max, even below the note\'s length', () => {
    for (const max of [0, 10, 50, 120]) expect(fitContext([{ lines: big('Head', 50) }], max).length).toBeLessThanOrEqual(max);
  });

  it('cuts at a line boundary, with a note, when nothing is left to shrink', () => {
    const text = fitContext([{ lines: big('Head', 50) }], 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).toMatch(/context cut to fit/);
  });
});

describe('stop (response capture)', () => {
  const longAnswer = 'Root cause: the NLB idle timeout (350s) is shorter than connections.max.idle.ms (540s). '.repeat(4);

  it('captures the buffered prompt + last assistant message and surfaces a notice next prompt', async () => {
    configure({ YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' });
    captureTurn.mockResolvedValueOnce({ stored: 1, skipped: 0, superseded: 0, notice: 'Auto-captured 1 memory from last turn' });
    const cwd = join(dir, 'proj', 'acme');

    capture();
    await userPromptSubmit({ session_id: 's2', cwd, prompt: 'why do acme consumers time out?' });
    restore();
    capture();
    await stop({ session_id: 's2', cwd, last_assistant_message: longAnswer });
    expect(restore()).toEqual({});

    const [input, options] = captureTurn.mock.calls[0];
    expect(input).toMatchObject({ collection: 'project-acme', sessionId: 's2', turn: 1, userText: 'why do acme consumers time out?', assistantText: longAnswer.trim() });
    expect(options).toMatchObject({ tasksEnabled: true, maxTasks: 5 });

    capture();
    await userPromptSubmit({ session_id: 's2', cwd, prompt: 'and the fix?' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('_Auto-captured 1 memory from last turn_');
  });

  it('pushes what the turn stored right away, in a shared collection', async () => {
    configure({ YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' });
    captureTurn.mockResolvedValueOnce({
      stored: 1, skipped: 0, superseded: 0,
      written: [
        { collection: 'project-acme', id: 'mem-josh-1-abc' },
        { collection: 'project-acme', id: 'mem-josh-0-old' },
        { collection: 'project-other', id: 'mem-josh-q-other' },
        { collection: 'private-notes', id: 'mem-josh-q-private' },
      ],
    });
    const cwd = join(dir, 'proj', 'acme');
    capture();
    await userPromptSubmit({ session_id: 'p1', cwd, prompt: 'why do acme consumers time out?' });
    restore();
    await stop({ session_id: 'p1', cwd, last_assistant_message: longAnswer });
    expect(pushDocsNow.mock.calls).toEqual([
      ['project-acme', ['mem-josh-1-abc', 'mem-josh-0-old']],
      ['project-other', ['mem-josh-q-other']],
    ]);

    captureTurn.mockResolvedValueOnce({ stored: 0, skipped: 0, superseded: 0 });
    pushDocsNow.mockClear();
    capture();
    await userPromptSubmit({ session_id: 'p1', cwd, prompt: 'and the fix?' });
    restore();
    await stop({ session_id: 'p1', cwd, last_assistant_message: longAnswer });
    expect(pushDocsNow).not.toHaveBeenCalled();
  });

  it('skips when disabled, re-entrant, or the turn is trivial', async () => {
    configure({ YAPA_RESPONSE_CAPTURE: 'false' });
    await stop({ session_id: 's3', last_assistant_message: longAnswer });
    configure();
    await stop({ session_id: 's3', stop_hook_active: true, last_assistant_message: longAnswer });
    await stop({ session_id: 's3', last_assistant_message: 'ok' });
    expect(captureTurn).not.toHaveBeenCalled();
  });
});

describe('postCompact / sessionEnd', () => {
  it('stores the compaction summary as an episodic memory in scope', async () => {
    await postCompact({ session_id: 's4', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme moves to mTLS in Q1.', trigger: 'auto' });
    expect(pushDocsNow).toHaveBeenCalledTimes(1);
    expect(pushDocsNow.mock.calls[0][0]).toBe('project-acme');
    expect(pushDocsNow.mock.calls[0][1]).toHaveLength(1);
    const all = await listMemories({ collection: 'project-acme', limit: 50 });
    const summary = all.find(m => m.content.includes('mTLS in Q1'));
    expect(summary?.metadata.sector).toBe('episodic');
    expect(String(summary?.metadata.tags)).toContain('compaction');
    expect(summary?.metadata).toMatchObject({ source: 'compaction', harvest: 'pending', harvest_attempts: 0 });
    expect(harvestSummary).toHaveBeenCalledWith('project-acme', summary?.id);
  });

  it('harvests the summary in the hook and pushes what the harvest wrote; with harvesting off it only stores it', async () => {
    harvestSummary.mockResolvedValueOnce({ state: 'done', stored: 1, written: [{ collection: 'project-acme', id: 'mem-fact' }, { collection: 'project-acme', id: 'mem-stale' }] });
    await postCompact({ session_id: 's8', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme keeps three brokers.', trigger: 'auto' });
    expect(pushDocsNow).toHaveBeenCalledTimes(2);
    expect(pushDocsNow.mock.calls[1]).toEqual(['project-acme', ['mem-fact', 'mem-stale']]);

    pushDocsNow.mockClear();
    harvestSummary.mockClear();
    configure({ YAPA_SUMMARY_HARVEST_ENABLED: 'false' });
    await postCompact({ session_id: 's9', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme keeps the old port.', trigger: 'auto' });
    expect(harvestSummary).not.toHaveBeenCalled();
    expect(pushDocsNow).toHaveBeenCalledTimes(1);
  });

  it('session start mentions summaries that have waited over a day for their harvest', async () => {
    await postCompact({ session_id: 's11', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme pins its client version.', trigger: 'auto' });
    const now = Math.floor(Date.now() / 1000);
    expect(await harvestPendingLine(now)).toBeUndefined();
    expect(await harvestPendingLine(now + 3 * 86400)).toMatch(/session summar(y|ies) not yet harvested \(oldest 3 days\): `yapa memory harvest-summaries --apply`/);
  });

  it('harvests only the summary it just stored, never one waiting for review; session start names the review backlog', async () => {
    const { ids: [old] } = await storeMemory('# Conversation compaction summary\n\nAn older session.', { collection: 'project-acme', tags: ['compaction', 'journal'], metadata: { source: 'compaction' } });
    await postCompact({ session_id: 's12', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme uses TLS everywhere.', trigger: 'auto' });
    expect(harvestSummary).toHaveBeenCalledTimes(1);
    expect(harvestSummary.mock.calls[0][1]).not.toBe(old);
    expect(await harvestPendingLine()).toMatch(/^_1 session summary from before 1\.21 is waiting for review: run `yapa memory harvest-summaries --save FILE`/);
    const { forgetMemory } = await import('@yapa/core');
    await forgetMemory(old, { force: true });
  });

  it('a harvest that fails leaves the stored summary for the background job', async () => {
    harvestSummary.mockRejectedValueOnce(new Error('model down'));
    await postCompact({ session_id: 's10', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme moves to a new region.', trigger: 'auto' });
    const all = await listMemories({ collection: 'project-acme', limit: 50 });
    expect(all.find(m => m.content.includes('new region'))?.metadata.harvest).toBe('pending');
  });

  it('records compaction captures in capture health, and session start says when capture is failing', async () => {
    const health = join(dir, 'health-cap', 'sync-health.json');
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    const { readCaptureHealth, recordCapture } = await import('@yapa/core');
    await postCompact({ session_id: 's5', cwd: join(dir, 'proj', 'acme'), compact_summary: 'Decided: acme keeps the old port.', trigger: 'auto' });
    const capFile = join(dir, 'health-cap', 'capture-health.json');
    expect(Object.values(readCaptureHealth(capFile)!.days)[0]).toMatchObject({ compactions: 1, compactions_failed: 0 });

    capture();
    await sessionStart({ session_id: 's6', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    expect(restore().hookSpecificOutput.additionalContext).not.toContain('YAPA capture is failing');
    recordCapture({ kind: 'turn_failed', error: new Error('claude -p: command not found') }, Date.now(), capFile);
    capture();
    await sessionStart({ session_id: 's7', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('**YAPA capture is failing** (extractor, 1 failed run(s) today): claude -p: command not found. So memories from recent turns may be missing');
  });

  it('removes the session\'s hook state on session end', async () => {
    const sessions = join(dir, 'plugin-data', 'sessions');
    expect(readdirSync(sessions).some(f => f.startsWith('s2.'))).toBe(true);
    await sessionEnd({ session_id: 's2' });
    expect(existsSync(join(sessions, 's2.turn'))).toBe(false);
  });
});

describe('attribution', () => {
  it('labels only other users', () => {
    expect(attribution({ origin_user: 'teammate' })).toBe(', by teammate');
    expect(attribution({ origin_user: 'josh' })).toBe('');
    expect(attribution({})).toBe('');
  });
});

describe('lease presence at session start', () => {
  const lease = (key: string, user: string, session: string, extra: Record<string, unknown> = {}) => ({
    collection: 'project-acme', key, holder: { user, session, device: null }, title: null, scope: [`key:${key}`],
    ttl_seconds: 7200, acquired_at: 1000, heartbeat_at: 1000, expires_at: 8200, expired: false, took_over_from: null, ...extra,
  });

  it('shows nothing when nobody holds anything', () => {
    expect(presenceLines([], 2000, ['s1'], 'josh')).toEqual([]);
  });

  it("names teammates, this session and the user's other sessions", () => {
    const out = presenceLines([
      lease('josh-7', 'josh', 's1', { title: 'upgrade runbook' }),
      lease('josh-8', 'josh', 'other-session-id'),
      lease('dana-3', 'dana', 'd1'),
    ], 2800, ['s1', undefined], 'josh');
    expect(out[1]).toBe('## Work in progress (leases)');
    expect(out[2]).toBe('- **josh-7** upgrade runbook: you (this session), for 30m, expires in 90m');
    expect(out[3]).toBe('- **josh-8**: you (another session, other-session-id), for 30m, expires in 90m');
    expect(out[4]).toBe('- **dana-3**: dana, for 30m, expires in 90m');
  });
});

describe('sync health (status line)', () => {
  let health: string;
  const record = (h: object) => writeFileSync(health, JSON.stringify({ at: Date.now(), interval_ms: 300000, label: 'yapa', ...h }));

  beforeEach(() => {
    const hd = mkdtempSync(join(dir, 'health-'));
    health = join(hd, 'sync-health.json');
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    process.env.CLAUDE_CONFIG_DIR = join(hd, 'claude');
  });

  afterAll(() => {
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  it('a clean hook pull records sync as ok; a failed one does not', async () => {
    record({ status: 'signed_out', since: 1 });
    pullCollection.mockResolvedValueOnce({ pulled: 0, updated: 0, linked: 0, skipped: 0, errors: 1 });
    await freshenFromRemote('project-acme');
    expect(JSON.parse(readFileSync(health, 'utf-8')).status).toBe('signed_out');
    await freshenFromRemote('project-acme');
    expect(JSON.parse(readFileSync(health, 'utf-8'))).toMatchObject({ status: 'ok' });
  });

  it('tells Claude while sync is down, and says nothing while it is healthy', async () => {
    record({ status: 'ok' });
    expect(syncDownLine()).toBeUndefined();
    record({ status: 'signed_out', since: Date.UTC(2026, 10, 1, 9, 12) });
    expect(syncDownLine()).toBe('_YAPA sync is failing since 2026-11-01 09:12 UTC: writes stay on this machine for now._');
    expect(syncDownLine({ ...JSON.parse(readFileSync(health, 'utf-8')) })).toContain('writes stay on this machine for now');
    record({ status: 'unreachable' });
    expect(syncDownLine()).toContain('unreachable');
    configure({ YAPA_SYNC_HEALTH_FILE: health, YAPA_SYNC_ENABLED: 'false' });
    expect(syncDownLine()).toBeUndefined();

    record({ status: 'signed_out', since: Date.UTC(2026, 10, 1, 9, 12), message: 'token expired' });
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    expect(syncDownLine()).toContain('YAPA sync is failing');
    expect(syncDownLine()).not.toContain('token expired');
  });

  it('never shows database URL credentials in the sync-down line', () => {
    const url = 'postgres://user:password@db.example.com:5432/yapa';
    record({ status: 'error', since: Date.UTC(2026, 10, 1, 9, 12), message: `could not connect to ${url}` });
    const line = syncDownLine();
    expect(line).toContain('YAPA sync is failing');
    expect(line).toContain('postgres://***@db.example.com:5432/yapa');
    expect(line).not.toContain('password');
    expect(line).not.toContain('user:password');

    const direct = syncDownLine({
      status: 'error', at: Date.now(), interval_ms: 300000, label: 'yapa',
      message: `could not connect to ${url}`,
    });
    expect(direct).toContain('postgres://***@db.example.com:5432/yapa');
    expect(direct).not.toContain('password');
  });

  it('the down line reaches the prompt context even with no recall hits', async () => {
    record({ status: 'signed_out', since: 1 });
    // Still unavailable: the hook's own pull fails too.
    pullCollection.mockResolvedValue({ pulled: 0, updated: 0, linked: 0, skipped: 0, errors: 1 });
    capture();
    await userPromptSubmit({ session_id: 'h1', cwd: join(dir, 'proj', 'empty-project'), prompt: 'zzqx unrelated words' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('YAPA sync is failing');
    capture();
    await sessionStart({ session_id: 'h1', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('YAPA sync is failing');
  });

  it('keeps the stable script copy current and hints at the install once', () => {
    const src = join(dir, 'statusline-src.mjs');
    writeFileSync(src, 'console.log("v1")\n');
    const stable = join(health, '..', 'statusline.mjs');
    const hint = prepareStatusLine(src);
    expect(readFileSync(stable, 'utf-8')).toBe('console.log("v1")\n');
    expect(hint).toContain('--install');
    expect(prepareStatusLine(src)).toBeUndefined();
    writeFileSync(src, 'console.log("v2")\n');
    prepareStatusLine(src);
    expect(readFileSync(stable, 'utf-8')).toBe('console.log("v2")\n');
  });

  it('no hint once the status line is installed, or when sync is off', () => {
    const settings = join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    mkdirSync(join(settings, '..'), { recursive: true });
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'node "/h/.local/share/yapa/statusline.mjs"' } }));
    expect(prepareStatusLine(undefined)).toBeUndefined();
    rmSync(settings);
    configure({ YAPA_SYNC_HEALTH_FILE: health, YAPA_SYNC_ENABLED: 'false' });
    expect(prepareStatusLine(undefined)).toBeUndefined();
  });

  it('with the statusline option on, adds the status line itself (wrapping one already there), and never re-adds a removed one', async () => {
    const settings = join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    mkdirSync(join(settings, '..'), { recursive: true });
    const theirs = { type: 'command', command: 'echo mine' };
    writeFileSync(settings, JSON.stringify({ theme: 'dark', statusLine: theirs }));
    const src = join(dir, 'statusline-src.mjs');
    writeFileSync(src, 'console.log("v3")\n');
    const stable = join(health, '..', 'statusline.mjs');
    rmSync(join(health, '..', 'statusline-removed'), { force: true });
    rmSync(join(health, '..', 'statusline-added'), { force: true });
    configure({ YAPA_SYNC_HEALTH_FILE: health, YAPA_STATUSLINE: 'true' });

    const line = prepareStatusLine(src, settings);
    expect(line).toContain('added its status line');
    const after = JSON.parse(readFileSync(settings, 'utf-8'));
    expect(after.theme).toBe('dark');
    expect(after.statusLine.command).toContain(stable);
    expect(after.statusLine.command).toContain('--wrap');
    expect(prepareStatusLine(src, settings)).toBeUndefined(); // already there

    // The user removes it by hand: it stays removed.
    writeFileSync(settings, JSON.stringify({ theme: 'dark', statusLine: theirs }));
    expect(prepareStatusLine(src, settings)).toBeUndefined();
    expect(JSON.parse(readFileSync(settings, 'utf-8')).statusLine).toEqual(theirs);

    // Or with --uninstall, even on a device that never auto-added it.
    rmSync(join(health, '..', 'statusline-added'));
    const { setRemovedMarker, installStatusLine: install, uninstallStatusLine } = await import('./statusline.js');
    install(stable, settings);
    uninstallStatusLine(settings, stable);
    setRemovedMarker(join(health, '..'), true);
    expect(prepareStatusLine(src, settings)).toBeUndefined();
    expect(JSON.parse(readFileSync(settings, 'utf-8')).statusLine).toEqual(theirs);
    setRemovedMarker(join(health, '..'), false);
    rmSync(settings);
  });

  it('tells Claude about a newer release once, and the note clears after updating', async () => {
    const { updateLine } = await import('./hooks.js');
    const { YAPA_VERSION } = await import('../version.js');
    const state = join(health, '..', 'update-check.json');
    writeFileSync(state, JSON.stringify({ current: YAPA_VERSION, latest: '99.0.0', checked_at: Date.now() }));
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    expect(updateLine()).toMatch(/^_YAPA 99\.0\.0 is out \(running .+\)\. Tell the user once; to update: `git pull/);
    expect(updateLine()).toBeUndefined();
    writeFileSync(state, JSON.stringify({ current: '0.0.1', latest: YAPA_VERSION, checked_at: Date.now() }));
    expect(updateLine()).toBeUndefined(); // running it now: nothing to say
    expect(JSON.parse(readFileSync(state, 'utf-8'))).toMatchObject({ current: YAPA_VERSION });
    expect(JSON.parse(readFileSync(state, 'utf-8')).latest).toBeUndefined();
    rmSync(state);
  });
});

describe('task claims in hook context', () => {
  it('a claim notice reaches the next prompt once, even with no recall hits', async () => {
    const { addClaimNotice } = await import('@yapa/core');
    configure({ YAPA_LEASE_STATE_DIR: join(dir, 'leases-notice') });
    addClaimNotice('Your claim on josh-9 (project-acme) is no longer held: another session took it over or released it.');
    capture();
    await userPromptSubmit({ session_id: 'h1', cwd: join(dir, 'proj', 'empty-project'), prompt: 'zzqx unrelated words' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('**YAPA claim:** Your claim on josh-9');
    capture();
    await userPromptSubmit({ session_id: 'h1', cwd: join(dir, 'proj', 'empty-project'), prompt: 'zzqx unrelated words' });
    expect(JSON.stringify(restore())).not.toContain('YAPA claim');
  });
});

describe('waiting on you', () => {
  it('session start names a findings backlog over the threshold, with the sweep command', async () => {
    const { patchDocument } = await import('@yapa/core');
    configure({ YAPA_FINDINGS_CLEANUP_THRESHOLD: '2' });
    const old = Math.floor(Date.now() / 1000) - 5 * 86400;
    for (const t of ['The beta importer drops rows with a null region.', 'The beta export retries forever on a 403.']) {
      const { ids: [id] } = await storeMemory(t, { collection: 'project-beta', typed: { kind: 'finding' } });
      await patchDocument('project-beta', id, { created_at: old });
    }
    capture();
    await sessionStart({ session_id: 'fb1', cwd: join(dir, 'proj', 'beta'), source: 'startup' });
    let ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('## Findings backlog');
    expect(ctx).toContain('2 of your open findings in project-beta have had no disposition for over two days. `yapa memory sweep-findings --collection project-beta --save FILE`');

    configure({ YAPA_FINDINGS_CLEANUP_THRESHOLD: '3' });
    capture();
    await sessionStart({ session_id: 'fb2', cwd: join(dir, 'proj', 'beta'), source: 'startup' });
    ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).not.toContain('## Findings backlog');
  });

  it('session start lists decisions and steps that name you, and counts those for anyone', async () => {
    const { createTask } = await import('@yapa/core');
    await storeMemory('Keep the old API for one more release?', {
      collection: 'project-acme', typed: { kind: 'decision', status: 'needed', owner: 'josh', options: ['keep it', 'drop it'], recommendation: 'keep it' },
    });
    await storeMemory('Ask the vendor about rate limits', { collection: 'project-acme', typed: { kind: 'question', owner: 'alex' } });
    const { addDocument } = await import('@yapa/core');
    await addDocument('project-acme', 'alex-1', 'Alex signs off', { type: 'task', status: 'pending', username: 'alex', created_at: 1, tags: '' });
    await storeMemory('Does the CDN cache 404s?', { collection: 'project-acme', typed: { kind: 'question', owner: 'CDN support' } });
    await createTask('Approve the cloud spend', { tags: ['needs-human'] }, 'project-other');
    capture();
    await sessionStart({ session_id: 'w1', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('## Waiting on you');
    expect(ctx).toMatch(/\(project-acme\) \[decision needed, for josh, new\] Keep the old API/);
    expect(ctx).toContain('options: keep it | drop it; recommended: keep it');
    const section = ctx.slice(ctx.indexOf('## Waiting on you')).split('\n## ')[0];
    expect(section).not.toContain('Ask the vendor');
    expect(section).toMatch(/\[question, for josh, ask CDN support, new\] Does the CDN cache 404s\?/);
    expect(section).toContain('1 item(s) wait on anyone');
  });

  it('a shared scope only counts private decisions; their own scope (and global) lists them', async () => {
    await storeMemory('Rotate the acme private signing key now?', {
      collection: 'private-acme-keys', typed: { kind: 'decision', status: 'needed', owner: 'josh', options: ['now', 'next week'] },
    });
    const shared = (await waitingLines('josh', 2000, 'project-acme')).join('\n');
    expect(shared).not.toContain('Rotate the acme private signing key');
    expect(shared).not.toContain('private-acme-keys');
    expect(shared).toMatch(/1 more in personal or private collections, not listed in this shared scope/);
    expect(shared).toContain('Keep the old API');
    for (const scope of ['private-acme-keys', 'global']) {
      const lines = (await waitingLines('josh', 2000, scope)).join('\n');
      expect(lines).toMatch(/\(private-acme-keys\) \[decision needed, for josh, new\] Rotate the acme private signing key/);
      expect(lines).not.toContain('personal or private collections');
    }
  });

  it('a shared scope linked to the remote only counts global (personal) decisions; without sync they are listed', async () => {
    const { ids: [g] } = await storeMemory('Buy the 64GB RAM kit for the desktop?', {
      collection: 'global', typed: { kind: 'decision', status: 'needed', owner: 'josh', options: ['yes', 'no'] },
    });
    try {
      const linked = (await waitingLines('josh', 2000, 'project-acme')).join('\n');
      expect(linked).not.toContain('Buy the 64GB RAM kit');
      expect(linked).toMatch(/\d+ more in personal or private collections/);
      expect(linked).toContain('Keep the old API');
      configure({ YAPA_SYNC_ENABLED: 'false' });
      const unlinked = (await waitingLines('josh', 2000, 'project-acme')).join('\n');
      expect(unlinked).toMatch(/\(global\) \[decision needed, for josh, new\] Buy the 64GB RAM kit/);
      expect(unlinked).not.toContain('Rotate the acme private signing key');
    } finally {
      configure();
      await updateMemory(g, { typed: { status: 'rejected' } } as any, 'global').catch(() => {});
    }
  });
});

describe('collection_map: a folder with a private collection', () => {
  const cwd = () => join(dir, 'work', 'acme-private', 'src');
  const mapped = () => configure({ YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' }, { [join(dir, 'work', 'acme-private')]: 'private-acme' });

  it('every hook scopes to the mapped collection and never contacts the remote', async () => {
    mapped();
    await storeMemory('acme private: the staging password rotates on Mondays', { collection: 'private-acme', salience: 3 });
    // Any call on the sync backend (pull, presence lease list, heartbeat) is recorded.
    const core = await vi.importActual<any>('@yapa/core');
    const remoteCalls: string[] = [];
    const recorder = (prefix: string) => new Proxy({}, {
      get: (_t, k) => (k === 'then' ? undefined : async () => { remoteCalls.push(`${prefix}${String(k)}`); throw new Error('no remote in this test'); }),
    });
    const coordination = recorder('coordination.');
    core.setSyncBackend(new Proxy({}, {
      get: (_t, k) => (k === 'then' ? undefined : k === 'kind' ? 'postgres' : k === 'coordination' ? coordination : (recorder('') as any)[k]),
    }));
    heartbeatIfDue.mockImplementation(core.heartbeatIfDue);

    capture();
    await sessionStart({ session_id: 'm1', cwd: cwd(), source: 'startup' });
    expect(restore().hookSpecificOutput.additionalContext).toContain('**Scope:** `private-acme` (local only, never synced)');

    capture();
    await userPromptSubmit({ session_id: 'm1', cwd: cwd(), prompt: 'when does the acme staging password rotate?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('**Scope:** `private-acme` (local only, never synced)');
    expect(ctx).toMatch(/rotates on Mondays/);
    expect(pullCollection).not.toHaveBeenCalled();

    captureTurn.mockResolvedValueOnce({ stored: 1, skipped: 0, superseded: 0, written: [{ collection: 'private-acme', id: 'mem-josh-2-def' }] });
    await stop({ session_id: 'm1', cwd: cwd(), last_assistant_message: 'It rotates every Monday at 09:00 UTC. '.repeat(10) });
    expect(captureTurn.mock.calls[0][0]).toMatchObject({ collection: 'private-acme' });
    expect(pushDocsNow).not.toHaveBeenCalled();

    await postCompact({ session_id: 'm1', cwd: cwd(), compact_summary: 'Decided: acme private notes stay local.', trigger: 'auto' });
    expect(pushDocsNow).not.toHaveBeenCalled();
    const all = await listMemories({ collection: 'private-acme', limit: 50 });
    expect(all.some(m => m.content.includes('acme private notes stay local'))).toBe(true);
    expect(pullCollection).not.toHaveBeenCalled();
    // Presence is skipped for a private scope, and the heartbeat ran (for
    // real) without reaching the remote database: this session holds no leases.
    expect(heartbeatIfDue).toHaveBeenCalled();
    expect(remoteCalls).toEqual([]);
    // The recorder does see calls: a shared folder's session start asks for presence.
    capture();
    await sessionStart({ session_id: 'm1', cwd: join(dir, 'proj', 'acme'), source: 'startup' });
    restore();
    expect(remoteCalls).toContain('coordination.leaseList');
    core.setSyncBackend(undefined);
  });

  it("a private note never surfaces in another folder's recall", async () => {
    mapped();
    capture();
    await userPromptSubmit({ session_id: 'm2', cwd: join(dir, 'proj', 'acme'), prompt: 'when does the acme staging password rotate?' });
    expect(JSON.stringify(restore())).not.toContain('rotates on Mondays');
  });
});

describe('after merging a shared collection into a private one', () => {
  it('a prompt in the old folder lands in the target and neither recreates nor re-follows the source', async () => {
    const core = await import('@yapa/core');
    await storeMemory('acme-legacy build uses gradle 8', { collection: 'project-acme-legacy', salience: 3 });
    await core.createNewCollection('private-acme-legacy');
    await core.updateSyncSubscriptions([...(await core.getSyncSubscriptions()), 'project-acme-legacy']);
    await core.mergeCollections('project-acme-legacy', 'private-acme-legacy');

    capture();
    await userPromptSubmit({ session_id: 'r1', cwd: join(dir, 'proj', 'acme-legacy'), prompt: 'which gradle does acme-legacy build with?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('**Scope:** `private-acme-legacy` (local only, never synced) (merged from `project-acme-legacy`)');
    expect(ctx).toMatch(/gradle 8/);
    capture();
    await sessionStart({ session_id: 'r1', cwd: join(dir, 'proj', 'acme-legacy'), source: 'startup' });
    restore();

    expect(pullCollection).not.toHaveBeenCalled();
    expect(await freshenFromRemote('project-acme-legacy')).toBe(0);
    expect(pullCollection).not.toHaveBeenCalled();
    expect((await core.listCollections()).map(c => c.name)).not.toContain('project-acme-legacy');
    expect(await core.getSyncSubscriptions()).not.toContain('project-acme-legacy');

    // A hardcoded old name in a write follows the redirect too.
    await storeMemory('acme-legacy: switched to gradle 9', { collection: 'project-acme-legacy' });
    expect((await core.listCollections()).map(c => c.name)).not.toContain('project-acme-legacy');
    expect((await listMemories({ collection: 'private-acme-legacy', limit: 50 })).some(m => m.content.includes('gradle 9'))).toBe(true);
  });
});

describe('after removing a shared collection from this machine only', () => {
  it('a prompt in its folder never backfills or re-follows it', async () => {
    const core = await import('@yapa/core');
    await core.createNewCollection('project-acme-gone');
    await core.updateSyncSubscriptions([...(await core.getSyncSubscriptions()), 'project-acme-gone']);
    await core.removeCollection('project-acme-gone');
    expect(await core.getLeftCollections()).toContain('project-acme-gone');

    capture();
    await userPromptSubmit({ session_id: 'g1', cwd: join(dir, 'proj', 'acme-gone'), prompt: 'what did we decide for acme-gone?' });
    restore();
    capture();
    await sessionStart({ session_id: 'g1', cwd: join(dir, 'proj', 'acme-gone'), source: 'startup' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('(removed from this machine: writes to it are refused; `sync subscribe project-acme-gone` follows it again)');
    expect(await freshenFromRemote('project-acme-gone')).toBe(0);
    expect(pullCollection).not.toHaveBeenCalled();
    expect(await core.getSyncSubscriptions()).not.toContain('project-acme-gone');
  });
});

describe('postCompact in a collection removed from this machine', () => {
  it('writes nothing, pushes nothing and records no failure', async () => {
    const health = join(dir, 'health-left', 'sync-health.json');
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    const { addLeftCollection, readCaptureHealth } = await import('@yapa/core');
    await addLeftCollection('project-gone');
    await postCompact({ session_id: 'g1', cwd: join(dir, 'proj', 'gone'), compact_summary: 'Decided: gone keeps the old port.', trigger: 'auto' });
    expect(pushDocsNow).not.toHaveBeenCalled();
    expect(readCaptureHealth(join(dir, 'health-left', 'capture-health.json'))).toBeUndefined();
    expect((await listMemories({ collection: 'project-gone', limit: 10 })).length).toBe(0);
  });
});

describe('pushWritten', () => {
  it('pushes only shared collections with sync on and up, and never throws', async () => {
    await pushWritten('project-acme', []);
    await pushWritten('project-acme', undefined);
    await pushWritten('private-acme', ['m1']);
    await pushWritten('global', ['m1']);
    expect(pushDocsNow).not.toHaveBeenCalled();

    configure({ YAPA_SYNC_ENABLED: 'false' });
    await pushWritten('project-acme', ['m1']);
    expect(pushDocsNow).not.toHaveBeenCalled();

    const health = join(dir, 'health-push', 'sync-health.json');
    mkdirSync(join(dir, 'health-push'), { recursive: true });
    configure({ YAPA_SYNC_HEALTH_FILE: health });
    writeFileSync(health, JSON.stringify({ status: 'signed_out', at: Date.now(), interval_ms: 300000, label: 'yapa' }));
    await pushWritten('project-acme', ['m1']);
    expect(pushDocsNow).toHaveBeenCalledWith('project-acme', ['m1']);
    pushDocsNow.mockClear();
    writeFileSync(health, JSON.stringify({ status: 'unreachable', at: Date.now(), interval_ms: 300000, label: 'yapa' }));
    await pushWritten('project-acme', ['m1']);
    expect(pushDocsNow).not.toHaveBeenCalled();
    writeFileSync(health, JSON.stringify({ status: 'ok', at: Date.now(), interval_ms: 300000, label: 'yapa' }));
    await pushWritten('project-acme', ['m1']);
    expect(pushDocsNow).toHaveBeenCalledWith('project-acme', ['m1']);
    pushDocsNow.mockClear();
    writeFileSync(health, JSON.stringify({ status: 'unreachable', at: Date.now() - 11 * 60_000, interval_ms: 300000, label: 'yapa' }));
    await pushWritten('project-acme', ['m4']);
    expect(pushDocsNow).toHaveBeenCalledWith('project-acme', ['m4']);

    configure();
    pushDocsNow.mockRejectedValueOnce(new Error('remote down'));
    await expect(pushWritten('project-acme', ['m2'])).resolves.toBeUndefined();
    pushDocsNow.mockReturnValueOnce(new Promise(() => {}));
    const t = Date.now();
    await expect(pushWritten('project-acme', ['m3'], 50)).resolves.toBeUndefined();
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('task supervisor in Claude Code hooks', () => {
  const cwdFor = (name: string) => {
    const cwd = join(dir, 'proj', name);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  };

  it('applies project path rules before edits and injects the active rules', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-rules');
    const sid = 'sup-rules';
    const project = 'project-sup-rules';
    const installed = await installBaselineProjectSpec(project);
    const content = `${installed.revision.content}

\`\`\`yapa-rules
{"rules":[{"id":"no-changelog","kind":"paths","mode":"block","forbid":["CHANGELOG.md"]},{"id":"warn-readme","kind":"paths","mode":"warn","forbid":["README.md"]}]}
\`\`\`
`;
    const approval = await recordHumanSpecApproval({
      project,
      content,
      parentRevisionId: installed.revision.id,
      evidence: 'hooks rule gate test',
      approvedBy: 'tester',
      channel: 'hooks-rule-test',
    });
    await publishProjectSpecRevision({
      project,
      parentRevisionId: installed.revision.id,
      content,
      origin: 'human-approved',
      authorityBasis: `human approval ${approval.id}`,
      evidence: 'hooks rule gate test',
      approvalId: approval.id,
    });

    // The project-rule gate is the subject here; disable the claim gate so a
    // missing claim does not preempt the rule verdict.
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_CLAIM_GATE: 'off' });
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'CHANGELOG.md') } });
    expect(restore().hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('no-changelog'),
    });

    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'README.md') } });
    expect(restore()).toEqual({});
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'README.md') }, tool_response: {},
    });
    expect(restore().hookSpecificOutput.additionalContext).toContain('warn-readme');

    capture();
    await sessionStart({ session_id: sid, cwd, source: 'startup' });
    const context = restore().hookSpecificOutput.additionalContext as string;
    expect(context).toContain('## Project rules');
    expect(context).toContain('no-changelog');
    // Restore the default claim-gate mode for the tests that follow.
    configure({ YAPA_SYNC_ENABLED: 'false' });
  });

  it('denies a public release action when no release flow exists for its version', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-release-gate');
    capture();
    await preToolUse({
      session_id: 'sup-release-gate', cwd, tool_name: 'Bash', tool_input: { command: 'git tag v9.9.9' },
    });
    expect(restore().hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('requires a release flow'),
    });
  });

  it('records the todo context, creates and claims an umbrella, and injects the active task', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-todo');
    const sid = 'sup-todo';
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'Deploy the podcast service' });
    restore();

    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'TodoWrite',
      tool_input: { todos: [{ content: 'Bootstrap the runtime', status: 'in_progress' }, { content: 'Verify the route', status: 'pending' }] },
      tool_response: {},
    });
    restore();

    const tasks = await listTasks({ collection: 'project-sup-todo' });
    const umbrella = tasks.find(t => t.metadata.created_by_actor === 'supervisor');
    expect(umbrella).toBeDefined();
    expect(umbrella?.metadata).toMatchObject({
      status: 'in_progress', created_by_session: sid,
      value: 'Deploy the podcast service',
      acceptance: 'The session work recorded under this umbrella is complete with evidence, and its open tasks are closed.',
      size_hint: 'session-scale umbrella (child work <= 1 day)',
    });
    expect((await claimsFor('project-sup-todo'))?.get(umbrella!.id)?.holder.session).toBe(sid);
    expect(String(umbrella?.metadata.notes)).toContain('- [in_progress] Bootstrap the runtime');
    expect(String(umbrella?.metadata.notes)).toContain('Started from:');

    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'what is next?' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('## Active task');
    expect(ctx).toContain(`**${umbrella!.id}**`);
    expect(ctx).toContain("Deploy the podcast service");
    expect(ctx).toMatch(/claimed by you \(this session\)/);
  });

  it('passes todo, tool and task context to turn capture and applies extracted work items', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' });
    const cwd = cwdFor('sup-stop');
    const sid = 'sup-stop';
    const collection = 'project-sup-stop';
    const made = await createTaskWithMetadata('Fix the feed timeouts', {
      status: 'pending', value: 'The feed times out under load', acceptance: 'Timeouts are covered by a regression test',
      size_hint: 'small', created_by_session: sid,
    }, collection);

    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: `continue ${made.id}` });
    restore();
    capture();
    await postToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/feed.ts', description: 'fix the timeout' }, tool_response: {} });
    restore();
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'TodoWrite',
      tool_input: { todos: [{ content: 'Patch the timeout', status: 'in_progress' }] }, tool_response: {},
    });
    restore();
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');

    const actualCore = await vi.importActual<any>('@yapa/core');
    captureTurn.mockImplementationOnce((input: any, options: any) => actualCore.captureTurn(input, options, {
      followThrough: async () => ({ judged: 0, changes: [] }),
      extractTurn: async () => ({
        memories: [], tasks: [],
        work: [{ title: 'Fix the feed timeouts', state: 'done', certain: true, evidence: 'tests pass', task_id: made.id }],
      }),
    }));
    capture();
    await stop({ session_id: sid, cwd, last_assistant_message: 'The timeout fix is in place and tests pass. '.repeat(10) });
    restore();

    const [input, options] = captureTurn.mock.calls.at(-1)!;
    expect(options).toMatchObject({ trackWork: true });
    expect(input.workContext).toMatchObject({ todos: [{ content: 'Patch the timeout', status: 'in_progress' }] });
    expect(input.workContext.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['edit', 'todowrite']));
    expect(input.workContext.tasks.find((t: any) => t.id === made.id)).toMatchObject({ primary: true, status: 'in_progress' });

    const closed = await getTask(made.id);
    expect(closed?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'tests pass' });
    expect(readSupervisorState(sid).primaryTaskId).toBeUndefined();
  });

  it('ignores bookkeeping-only tool activity when capturing a Claude turn', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_RESPONSE_CAPTURE: 'true', YAPA_ANTHROPIC_API_KEY: 'k' });
    const cwd = cwdFor('sup-bookkeeping-only');
    const sid = 'sup-bookkeeping-only';
    const collection = 'project-sup-bookkeeping-only';
    const primary = await createTaskWithMetadata('Plan adding Yapa to the sidebar', { created_by_session: sid }, collection);

    capture();
    await userPromptSubmit({
      session_id: sid, cwd,
      prompt: `continue ${primary.id}; we also need sidebar keyboard shortcuts`,
    });
    restore();
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__task_update',
      tool_input: { id: primary.id, notes: 'amended the plan notes' }, tool_response: {},
    });
    restore();
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__journal_append',
      tool_input: { entry: 'recorded the plan amendment' }, tool_response: {},
    });
    restore();

    const actualCore = await vi.importActual<any>('@yapa/core');
    captureTurn.mockImplementationOnce((input: any, options: any) => actualCore.captureTurn(input, options, {
      followThrough: async () => ({ judged: 0, changes: [] }),
      extractTurn: async () => ({
        memories: [],
        tasks: [{
          title: 'Add sidebar keyboard shortcuts',
          notes: 'The owner asked for them while reviewing the plan.',
          requested: true, tags: ['ui'],
        }],
        work: [{ title: 'Amend the plan notes', state: 'done', certain: true, evidence: 'notes amended', tags: [] }],
        primary: { done: true, certain: true, evidence: 'notes amended' },
      }),
    }));
    capture();
    await stop({
      session_id: sid, cwd,
      last_assistant_message: 'Amended the plan notes and noted the keyboard shortcut follow-up in the journal. '.repeat(6),
    });
    restore();

    const [input] = captureTurn.mock.calls.at(-1)!;
    expect(input.workContext?.tools?.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['task_update', 'journal_append']),
    );
    expect(input.workContext?.bookkeepingOnly).toBe(true);
    expect(input.workContext?.tools?.find((t: any) => t.name === 'task_update')?.sourceName)
      .toBe('mcp__yapa__task_update');
    expect((await getTask(primary.id))?.metadata.status).toBe('in_progress');
    const tasks = await listTasks({ collection, includeComplete: true });
    expect(tasks.some(t => t.title === 'Add sidebar keyboard shortcuts')).toBe(true);
    expect(tasks).toHaveLength(2);
  });

  it('claims a task created by an MCP tool when a file-changing tool starts work, not on creation (vuldin-780)', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-adopt');
    const sid = 'sup-adopt';
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'work on the feed timeout' });
    restore();
    const made = await createTaskWithMetadata('Fix the feed timeout', {
      status: 'pending', value: 'The feed times out under load', acceptance: 'A regression test covers it',
      size_hint: 'small', created_by_session: sid,
    }, 'project-sup-adopt');

    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__task_create', tool_input: { title: 'Fix the feed timeout' },
      tool_response: { content: [{ type: 'text', text: `Created task ${made.id}: "Fix the feed timeout" [pending]` }] },
    });
    restore();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');

    // A read-only shell command is not work on it.
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command: 'ls' } });
    restore();
    capture();
    await postToolUse({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: {} });
    restore();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');

    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Write', tool_input: { file_path: '/repo/feed.ts' } });
    restore();
    capture();
    await postToolUse({ session_id: sid, cwd, tool_name: 'Write', tool_input: { file_path: '/repo/feed.ts' }, tool_response: {} });
    restore();
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor('project-sup-adopt'))?.get(made.id)?.holder.session).toBe(sid);
    expect(String((await getTask(made.id))?.metadata.tags)).not.toContain('supervisor');
  });

  it('claims before a git commit run through Bash, and treats several tasks filed in one turn as a plan (vuldin-872)', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-shell');
    const sid = 'sup-shell';
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'land the branch' });
    restore();
    const ready = { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', created_by_session: sid };
    const one = await createTaskWithMetadata('Land the branch', ready, 'project-sup-shell');
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__task_create', tool_input: { title: 'Land the branch' },
      tool_response: { content: [{ type: 'text', text: `Created task ${one.id}: "Land the branch" [pending]` }] },
    });
    restore();
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command: 'git status' } });
    restore();
    expect((await getTask(one.id))?.metadata.status).toBe('pending');
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command: 'git commit -am "land"' } });
    restore();
    expect((await getTask(one.id))?.metadata.status).toBe('in_progress');

    // A second session files two tasks in one turn: neither becomes its candidate.
    const sid2 = 'sup-shell-plan';
    capture();
    await userPromptSubmit({ session_id: sid2, cwd, prompt: 'plan the next steps' });
    restore();
    const filed: string[] = [];
    for (const title of ['Step one later', 'Step two later']) {
      const made = await createTaskWithMetadata(title, { ...ready, created_by_session: sid2 }, 'project-sup-shell');
      capture();
      await postToolUse({
        session_id: sid2, cwd, tool_name: 'mcp__yapa__task_create', tool_input: { title },
        tool_response: { content: [{ type: 'text', text: `Created task ${made.id}: "${title}" [pending]` }] },
      });
      restore();
      filed.push(made.id);
    }
    expect(readSupervisorState(sid2).pendingAgentTaskId).toBeUndefined();
    capture();
    await preToolUse({ session_id: sid2, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/x.ts' } });
    restore();
    for (const id of filed) expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('does not claim a follow-up created in an earlier turn when later edits are unrelated (vuldin-780)', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-followups');
    const sid = 'sup-followups';
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'file the follow-ups from the review' });
    restore();
    const made = await createTaskWithMetadata('A follow-up', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', created_by_session: sid,
    }, 'project-sup-followups');
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__task_create', tool_input: { title: 'A follow-up' },
      tool_response: { content: [{ type: 'text', text: `Created task ${made.id}: "A follow-up" [pending]` }] },
    });
    restore();
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'now fix the unrelated typo in the readme' });
    restore();
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/README.md' } });
    restore();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');
  });

  it('denies in a spec-governed project with no claimable task by default, and warns only in explicit warn mode (vuldin-780)', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-gate');
    const sid = 'sup-gate';
    await installBaselineProjectSpec('project-sup-gate');
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'tidy up the config loader code' });
    restore();
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } });
    expect(restore().hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command: 'git status --short' } });
    expect(restore()).toEqual({});

    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_CLAIM_GATE: 'warn' });
    capture();
    await preToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/b.ts' } });
    expect(restore()).toEqual({});
    capture();
    await postToolUse({ session_id: sid, cwd, tool_name: 'Edit', tool_input: { file_path: '/repo/b.ts' }, tool_response: {} });
    const post = restore();
    expect(post.hookSpecificOutput).toMatchObject({ hookEventName: 'PostToolUse', additionalContext: expect.stringMatching(/not covered by a task claim/) });
  });

  it('adopts and claims a task named in a continuation prompt', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-match');
    const sid = 'sup-match';
    const task = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, 'project-sup-match');

    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: `continue ${task.id}` });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect((await getTask(task.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor('project-sup-match'))?.get(task.id)?.holder.session).toBe(sid);
    expect(ctx).toContain('## Active task');
    expect(ctx).toContain(`**${task.id}**`);
  });

  it('drops the primary when MCP task tools release or complete it', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    for (const base of ['update', 'complete', 'close', 'delete']) {
      const cwd = cwdFor(`sup-clear-${base}`);
      const sid = `sup-clear-${base}`;
      const collection = `project-sup-clear-${base}`;
      const task = await createTaskWithMetadata(`Task cleared by ${base}`, {
        status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', created_by_session: sid,
      }, collection);
      capture();
      await postToolUse({
        session_id: sid, cwd, tool_name: 'mcp__yapa__task_create', tool_input: { title: 'x' },
        tool_response: { content: [{ type: 'text', text: `Created task ${task.id}: "x" [pending]` }] },
      });
      restore();
      // Work starting on it is what makes it the session's task (vuldin-780).
      capture();
      await preToolUse({ session_id: sid, cwd, tool_name: 'Write', tool_input: { file_path: '/repo/x.ts' } });
      restore();
      expect(readSupervisorState(sid).primaryTaskId).toBe(task.id);

      capture();
      await postToolUse({
        session_id: sid, cwd, tool_name: `mcp__yapa__task_${base}`,
        tool_input: base === 'update' ? { id: task.id, status: 'pending' } : { id: task.id },
        tool_response: {},
      });
      restore();
      expect(readSupervisorState(sid).primaryTaskId).toBeUndefined();
    }
  });

  it('adopts a task claimed by task_next', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-next');
    const sid = 'sup-next';
    const collection = 'project-sup-next';
    const task = await createTaskWithMetadata('Task picked from the queue', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, collection);
    capture();
    await postToolUse({
      session_id: sid, cwd, tool_name: 'mcp__yapa__task_next', tool_input: { collection },
      tool_response: { content: [{ type: 'text', text: `Claimed ${task.id}: teammates see it as yours.` }] },
    });
    restore();
    expect(readSupervisorState(sid).primaryTaskId).toBe(task.id);
    expect(readSupervisorState(sid).primarySource).toBe('agent');
  });

  it('resumes the session\'s live claim after a restart before prompt matching', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-resume');
    const sid = 'sup-resume';
    const task = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, 'project-sup-resume');
    await updateTask(task.id, { status: 'in_progress' }, { session: sid });

    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'just restarted' });
    const ctx = restore().hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('## Active task');
    expect(ctx).toContain(`**${task.id}**`);
  });

  it('releases the session\'s claims and returns unfinished owned work to pending on SessionEnd', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-end');
    const sid = 'sup-end';
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: 'Track a long deployment' });
    restore();

    const owned = await createTaskWithMetadata('Owned work still running', { created_by_session: sid }, 'project-sup-end');
    await updateTask(owned.id, { status: 'in_progress' }, { session: sid });
    const claimed = await createTaskWithMetadata('Work claimed but created elsewhere', {}, 'project-sup-end');
    await updateTask(claimed.id, { status: 'in_progress' }, { session: sid });

    capture();
    await sessionEnd({ session_id: sid, cwd });
    restore();

    const afterOwned = await getTask(owned.id);
    const afterClaimed = await getTask(claimed.id);
    expect(afterOwned?.metadata.status).toBe('pending');
    expect(String(afterOwned?.metadata.notes)).toContain('returned this task to pending');
    expect(afterClaimed?.metadata.status).toBe('pending');
    expect((await claimsFor('project-sup-end'))?.get(owned.id)).toBeUndefined();
    expect((await claimsFor('project-sup-end'))?.get(claimed.id)).toBeUndefined();
  });

  it('clears the primary when closed work names it', async () => {
    configure({ YAPA_SYNC_ENABLED: 'false' });
    const cwd = cwdFor('sup-note-closed');
    const sid = 'sup-note-closed';
    const collection = 'project-sup-note-closed';
    const task = await createTaskWithMetadata('Task closed by a work item', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', created_by_session: sid,
    }, collection);
    capture();
    await userPromptSubmit({ session_id: sid, cwd, prompt: `continue ${task.id}` });
    restore();
    expect(readSupervisorState(sid)).toMatchObject({ primaryTaskId: task.id, primarySource: 'prompt' });

    noteClosedWork(sid, [task.id]);

    expect(readSupervisorState(sid).primaryTaskId).toBeUndefined();
    expect(readSupervisorState(sid).primarySource).toBeUndefined();
  });
});

describe('Claude Code impact measurement', () => {
  it('records transcript token usage incrementally and dedupes repeated requests', () => {
    const impactDir = join(dir, 'impact-transcript');
    const transcript = join(dir, 'transcript.jsonl');
    const sid = 'impact-transcript-session';
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir });
    setImpactContext({ host: 'claude-code', version: '9.9.9' });
    try {
      const lines = [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1' }),
        JSON.stringify({
          type: 'assistant', requestId: 'req-1', uuid: 'a1', timestamp: '2026-12-16T12:00:00.000Z',
          message: {
            id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
          },
        }),
        JSON.stringify({
          type: 'assistant', requestId: 'req-1', uuid: 'a2', timestamp: '2026-12-16T12:00:01.000Z',
          message: {
            id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
          },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'b1', message: {
            id: 'msg-dup', role: 'assistant', model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'b2', message: {
            id: 'msg-dup', role: 'assistant', model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        'not json',
      ];
      writeFileSync(transcript, lines.join('\n') + '\n');
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });

      let events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage');
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        kind: 'session.usage', session: sid, host: 'claude-code', version: '9.9.9',
        model: 'claude-sonnet-4-5-20250929',
        tokens: { input: 10, output: 5, cache_read: 100, cache_write: 20 },
        ts: Math.floor(Date.parse('2026-12-16T12:00:00.000Z') / 1000),
      });
      expect(events[1]).toMatchObject({
        kind: 'session.usage', session: sid,
        model: 'claude-haiku-4-5-20251001',
        tokens: { input: 1, output: 1 },
      });

      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });
      expect(readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage')).toHaveLength(2);

      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', requestId: 'req-2', uuid: 'c1',
        message: { id: 'msg_2', role: 'assistant', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 7, output_tokens: 2 } },
      }) + '\n', { flag: 'a' });
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });
      events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage');
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({ session: sid, model: 'claude-sonnet-4-5-20250929', tokens: { input: 7, output: 2 } });
    } finally {
      setImpactContext(undefined);
    }
  });

  it('records transcript usage from hook invocation and YAPA context sizes', async () => {
    const impactDir = join(dir, 'impact-hooks');
    const transcript = join(dir, 'hook-transcript.jsonl');
    const sid = 'impact-hook-session';
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_RESPONSE_CAPTURE: 'false', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir });
    setImpactContext({ host: 'claude-code', version: '9.9.9' });
    try {
      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', requestId: 'hook-req', uuid: 'h1',
        message: { id: 'hook-msg', role: 'assistant', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 4, output_tokens: 2 } },
      }) + '\n');
      capture();
      await stop({ session_id: sid, cwd: join(dir, 'proj', 'acme'), transcript_path: transcript });
      restore();
      expect(readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage' && e.session === sid)).toHaveLength(1);

      capture();
      await sessionStart({ session_id: sid, cwd: join(dir, 'proj', 'acme'), source: 'startup' });
      const startText = restore().hookSpecificOutput.additionalContext as string;
      const start = readImpactEvents({ dir: impactDir }).find(e => e.kind === 'context.injected' && e.session === sid && e.form === 'session_start');
      expect(start).toMatchObject({ kind: 'context.injected', form: 'session_start', session: sid, collection: 'project-acme', chars: startText.length });
      expect((start as any).tokens_est).toBe(Math.round(startText.length / 2.34));

      capture();
      await userPromptSubmit({ session_id: 'impact-prompt-session', cwd: join(dir, 'proj', 'acme'), prompt: 'acme prod maintenance' });
      const promptText = restore().hookSpecificOutput.additionalContext as string;
      const prompt = readImpactEvents({ dir: impactDir }).find(e => e.kind === 'context.injected' && e.session === 'impact-prompt-session' && e.form === 'recall');
      expect(prompt).toMatchObject({ kind: 'context.injected', form: 'recall', collection: 'project-acme', chars: promptText.length });
      expect((prompt as any).hits).toBeGreaterThanOrEqual(1);
    } finally {
      setImpactContext(undefined);
    }
  });

  it('flushes a final transcript line without a newline on SessionEnd', async () => {
    const impactDir = join(dir, 'impact-final');
    const transcript = join(dir, 'final-transcript.jsonl');
    const sid = 'impact-final-session';
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir });
    setImpactContext({ host: 'claude-code', version: '9.9.9' });
    try {
      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', requestId: 'final-req', uuid: 'f1',
        message: {
          id: 'final-msg', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
          content: [{ type: 'text', text: 'ok ✓' }],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      }));
      capture();
      await sessionEnd({ session_id: sid, cwd: join(dir, 'proj', 'acme'), transcript_path: transcript });
      restore();
      const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage' && e.session === sid);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'session.usage', model: 'claude-sonnet-4-5-20250929', tokens: { input: 2, output: 1 } });
    } finally {
      setImpactContext(undefined);
    }
  });

  it('advances transcript reads by UTF-8 byte offsets for multibyte content', () => {
    const impactDir = join(dir, 'impact-byte-offset');
    const transcript = join(dir, 'byte-offset-transcript.jsonl');
    const sid = 'impact-byte-offset-session';
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir });
    setImpactContext({ host: 'claude-code', version: '9.9.9' });
    try {
      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', requestId: 'byte-1', uuid: 'b1',
        message: {
          id: 'byte-msg-1', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
          content: [{ type: 'text', text: 'ok ✓' }],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      }) + '\n');
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });
      expect(readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage' && e.session === sid)).toHaveLength(1);

      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', requestId: 'byte-2', uuid: 'b2',
        message: {
          id: 'byte-msg-2', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
          content: [{ type: 'text', text: 'second ✓' }],
          usage: { input_tokens: 3, output_tokens: 1 },
        },
      }) + '\n', { flag: 'a' });
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });

      const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage' && e.session === sid);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ tokens: { input: 3, output: 1 } });
    } finally {
      setImpactContext(undefined);
    }
  });

  it('records recall reuse detected from a later transcript tool call', async () => {
    const impactDir = join(dir, 'impact-reuse');
    const transcript = join(dir, 'reuse-transcript.jsonl');
    const sid = 'reuse-hook-session';
    configure({ YAPA_SYNC_ENABLED: 'false', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir });
    setImpactContext({ host: 'claude-code', version: '9.9.9' });
    try {
      const content = 'zephyr deployment requires quarterly maintenance validation';
      const { ids: [memId] } = await storeMemory(content, { collection: 'project-acme', salience: 3 });
      const cwd = join(dir, 'proj', 'acme');
      capture();
      await userPromptSubmit({ session_id: sid, cwd, prompt: content });
      const ctx = restore().hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain(memId);

      writeFileSync(transcript, JSON.stringify({
        type: 'assistant', uuid: 'reuse-1',
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use', id: 'tool-1', name: 'Bash',
            input: { command: 'echo zephyr deployment requires quarterly maintenance validation' },
          }],
        },
      }) + '\n');
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });
      const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'memory.reused');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'memory.reused', session: sid, collection: 'project-acme',
        hits: 1, via: 'preview', host: 'claude-code', version: '9.9.9',
        chars: content.length, tokens_est: Math.round(content.length / 2.34),
      });
      syncTranscriptUsage({ session_id: sid, transcript_path: transcript });
      expect(readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'memory.reused')).toHaveLength(1);
    } finally {
      setImpactContext(undefined);
    }
  });
});
