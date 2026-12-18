import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { claimsFor } from './claim.js';
import { completeTask, getTask, updateTask } from './update.js';
import { completedText } from './close.js';
import { isStateChangingCommand, isWorkToolCall } from './claim-gate.js';

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-claim-coverage-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: join(root, 'store'), YAPA_IMPACT_ENABLED: 'false', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(root, 'store')));
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };

describe('claiming follows from completing (vuldin-872)', () => {
  it('claims an unclaimed task for the completing agent session, and says so', async () => {
    const C = 'project-acme-cover-claim';
    const id = await createTask('worked without a claim', DOR, C);
    const r = await completeTask(id, undefined, { session: 'sess-cover', actor: 'agent' }, {}, { evidence: 'tests pass' });
    expect(r.claimNote).toMatch(new RegExp(`${id} was not claimed while it was worked: YAPA claimed it for this session`));
    expect(completedText(id, r)).toContain('YAPA claimed it for this session');
    const done = await getTask(id);
    expect(done?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    // It was started (claimed), so it has a start time, and the claim is released.
    expect(done?.metadata.started_at).toBeGreaterThan(0);
    expect((await claimsFor(C))?.has(id)).toBe(false);
  });

  it('gives the claim back when the completion itself is refused', async () => {
    const C = 'project-acme-cover-refused';
    const id = await createTask('a series', { ...DOR, recurrence_pattern: 'monthly' }, C);
    await expect(completeTask(id, undefined, { session: 'sess-refused', actor: 'agent' }, {}, { recurrence_pattern: 'none', lead_days: 2 }))
      .rejects.toThrow(/stops the series/);
    expect((await getTask(id))?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.has(id)).toBe(false);
  });

  it('leaves non-agent completions and already claimed work alone', async () => {
    const C = 'project-acme-cover-alone';
    const script = await createTask('closed by a script', DOR, C);
    const r1 = await completeTask(script, undefined, { session: 'sess-s', actor: 'script' });
    expect(r1.claimNote).toBeUndefined();
    const mine = await createTask('claimed first', DOR, C);
    await updateTask(mine, { status: 'in_progress' }, { session: 'sess-m', actor: 'agent' });
    const r2 = await completeTask(mine, undefined, { session: 'sess-m', actor: 'agent' }, {}, { evidence: 'ok' });
    expect(r2.claimNote).toBeUndefined();
  });

  it('ends a lease your other session still held when the task closes, naming that session in full', async () => {
    const C = 'project-acme-cover-stale';
    const id = await createTask('held by a finished session', DOR, C);
    await updateTask(id, { status: 'in_progress' }, { session: 'session-7650c0de-finished-long-ago', actor: 'agent' });
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('session-7650c0de-finished-long-ago');
    const r = await completeTask(id, undefined, { session: 'sess-closer', actor: 'agent' }, {}, { evidence: 'done elsewhere' });
    expect(r.release).toMatchObject({ kind: 'released_other' });
    expect(completedText(id, r)).toContain('your other session session-7650c0de-finished-long-ago');
    expect((await claimsFor(C))?.has(id)).toBe(false);
  });
});

describe('state-changing shell commands are work (vuldin-872)', () => {
  it('matches commits, pushes and PR creation, and never read-only commands', () => {
    for (const cmd of [
      'git commit -m "x"', 'git add -A && git commit -q -F msg.txt', 'git push -u origin feature',
      'git -C repo push', 'git merge --ff-only origin/main', 'git cherry-pick abc123', 'gh pr create --base main',
      'cd repo; git tag -a v1.0.0', 'git stash pop', 'bash -c "git commit -m x"',
    ]) {
      expect(isStateChangingCommand('bash', { command: cmd }), cmd).toBe(true);
      expect(isWorkToolCall('Bash', JSON.stringify({ command: cmd })), cmd).toBe(true);
    }
    for (const cmd of [
      'git status', 'git log --oneline -5', 'git diff --stat', 'npm test', 'grep -rn commit src',
      'git stash list',
    ]) {
      expect(isStateChangingCommand('bash', { command: cmd }), cmd).toBe(false);
    }
    expect(isStateChangingCommand('read', { command: 'git commit' })).toBe(false);
    expect(isWorkToolCall('edit')).toBe(true);
  });
});
