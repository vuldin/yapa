import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-cli-index-'));
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        YAPA_USERNAME: 'tester',
        YAPA_SYNC_ENABLED: 'false',
        YAPA_IMPACT_ENABLED: 'true',
        YAPA_IMPACT_DIR: join(dir, 'impact'),
        YAPA_SCOPE_FILE: join(dir, 'scope.json'),
        YAPA_SYNC_HEALTH_FILE: 'off',
        YAPA_UPDATE_CHECK: 'false',
        YAPA_DEVICE_ID: 'cli-test-device',
      },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('yapa CLI impact wiring', () => {
  it('prints impact help to stderr and exits 0 for the subcommand help convention', () => {
    const help = runCli(['impact', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toBe('');
    expect(help.stderr.startsWith('Usage: yapa impact')).toBe(true);

    const usage = runCli(['usage', '--help']);
    expect(usage.status).toBe(0);
    expect(usage.stdout).toBe('');
    expect(usage.stderr.startsWith('Usage: yapa impact')).toBe(true);
  });

  it('writes successful --json reports to stdout only', () => {
    const result = runCli(['impact', '--json', '--since', '7d']);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const body = JSON.parse(result.stdout);
    expect(body).toMatchObject({ events: { total: 0 }, tasks: { created: 0 } });
    expect(typeof body.ledger_dir).toBe('string');
  });

  it('routes impact argument errors to stderr with the error exit code and no stdout JSON', () => {
    const result = runCli(['impact', '--json', '--bogus']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('unknown argument: --bogus');
    expect(result.stderr).toContain('Usage: yapa impact');
  });
});
