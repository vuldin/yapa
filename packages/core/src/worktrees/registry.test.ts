import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readSessionWorktreeRecord,
  removeSessionWorktreeRecord,
  writeSessionWorktreeRecord,
} from './registry.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-worktree-records-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('session worktree records', () => {
  it('round-trips a record and removes it', () => {
    const record = {
      sessionId: 'session-record',
      path: '/repo/.agents/worktrees/yapa-x',
      branch: 'yapa-x',
      repositoryRoot: '/repo',
      baseCommit: 'abc',
      createdAt: 123,
    };
    writeSessionWorktreeRecord(record, dir);
    expect(readSessionWorktreeRecord('session-record', dir)).toEqual(record);
    removeSessionWorktreeRecord('session-record', dir);
    expect(readSessionWorktreeRecord('session-record', dir)).toBeNull();
  });

  it('returns null for a record whose embedded session id does not match', () => {
    const file = join(dir, `${createHash('sha256').update('wanted').digest('hex').slice(0, 32)}.json`);
    writeFileSync(file, JSON.stringify({ sessionId: 'other', path: '/p', repositoryRoot: '/r', branch: '' }));
    expect(readSessionWorktreeRecord('wanted', dir)).toBeNull();
    expect(readSessionWorktreeRecord('missing', dir)).toBeNull();
    writeFileSync(file, '{not json');
    expect(readSessionWorktreeRecord('wanted', dir)).toBeNull();
  });
});
