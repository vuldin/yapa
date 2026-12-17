import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

function runCli(args: string[], dir: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      YAPA_USERNAME: 'tester',
      YAPA_SYNC_ENABLED: 'false',
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
      YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_SYNC_HEALTH_FILE: 'off',
      YAPA_UPDATE_CHECK: 'false',
      YAPA_IMPACT_ENABLED: 'false',
      YAPA_DEVICE_ID: 'cli-audit-test-device',
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('yapa CLI task audit output', () => {
  it('prints markdown for --md and JSON by default through the entrypoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-cli-audit-'));
    try {
      const md = runCli(['task', 'audit', '--collection', 'project-cli-audit', '--md'], dir);
      expect(md.status).toBe(0);
      expect(md.stderr).toBe('');
      expect(md.stdout).toContain('### Task accuracy audit — project-cli-audit');

      const json = runCli(['task', 'audit', '--collection', 'project-cli-audit'], dir);
      expect(json.status).toBe(0);
      expect(json.stderr).toBe('');
      expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, collection: 'project-cli-audit' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
