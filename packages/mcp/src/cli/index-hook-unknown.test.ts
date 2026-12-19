import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

describe('yapa hook with a name this build does not know', () => {
  // hooks.json can be newer than the bundle (an install from an unreleased
  // checkout). Claude Code blocks a PreToolUse call on exit 2, so an unknown
  // hook must warn and exit 0 instead of printing usage and exiting 2.
  it('warns and exits 0 so Claude Code does not block the tool call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-cli-hook-'));
    try {
      const result = spawnSync(process.execPath, [cli, 'hook', 'some-future-hook'], {
        cwd: dir,
        encoding: 'utf8',
        input: JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'SomeFutureHook' }),
        env: {
          ...process.env,
          YAPA_USERNAME: 'tester',
          YAPA_SYNC_ENABLED: 'false',
          YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
          YAPA_SCOPE_FILE: join(dir, 'scope.json'),
          YAPA_SYNC_HEALTH_FILE: 'off',
          YAPA_UPDATE_CHECK: 'false',
          YAPA_IMPACT_ENABLED: 'false',
        },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('{}');
      expect(result.stderr).toContain('unknown hook "some-future-hook"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
