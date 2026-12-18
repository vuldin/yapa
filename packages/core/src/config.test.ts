import { describe, it, expect } from 'vitest';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createConfig } from './config.js';

describe('createConfig', () => {
  it('treats empty strings as unset (Claude Code substitutes "" for unconfigured plugin options)', () => {
    const c = createConfig({ YAPA_SYNC_INTERVAL_MS: '', YAPA_USERNAME: '' });
    expect(c.SYNC_INTERVAL_MS).toBe(300000);
    expect(c.USERNAME).toBe(userInfo().username);
  });

  it('ignores the removed storage and embedding-provider options', () => {
    const c = createConfig({
      YAPA_STORAGE: 'chroma',
      YAPA_CHROMA_URL: 'http://example:8000',
      YAPA_EMBEDDING_PROVIDER: 'openai',
      YAPA_EMBEDDING_MODEL: 'text-embedding-3-small',
      YAPA_VOYAGE_API_KEY: 'key',
    });
    expect(c).not.toHaveProperty('STORAGE');
    expect(c).not.toHaveProperty('CHROMA_URL');
    expect(c).not.toHaveProperty('EMBEDDING_PROVIDER');
    expect(c).not.toHaveProperty('EMBEDDING_MODEL');
    expect(c).not.toHaveProperty('VOYAGE_API_KEY');
  });

  it('defaults the username to the OS login and honors YAPA_USERNAME', () => {
    expect(createConfig({}).USERNAME).toBe(userInfo().username);
    expect(createConfig({ YAPA_USERNAME: 'josh' }).USERNAME).toBe('josh');
  });

  it('keeps the folder rules in the scope file, never in options', () => {
    expect(createConfig({ YAPA_SCOPE_FILE: '/x/scope.json' }).SCOPE_FILE).toBe('/x/scope.json');
    expect(createConfig({}).SCOPE_FILE).toMatch(/yapa-test-scope-\d+\.json$/);
    expect(createConfig({ YAPA_PROJECT_ROOTS: '/srv' })).not.toHaveProperty('PROJECT_ROOTS');
  });

  it('keeps multi-user safety defaults conservative', () => {
    const c = createConfig({});
    expect(c.RESPONSE_CAPTURE).toBe(true);
    expect(c.SYNC_PULL_OVERLAP_SECONDS).toBeGreaterThan(0);
    expect(c.SYNC_PUSH_DEBOUNCE_MS).toBeGreaterThan(0);
    expect(c.TASK_VERIFICATION_STRICT).toBe(true);
  });

  it('requires verification evidence by default, with an explicit opt-out', () => {
    expect(createConfig({}).TASK_VERIFICATION_STRICT).toBe(true);
    expect(createConfig({ YAPA_TASK_VERIFICATION_STRICT: 'true' }).TASK_VERIFICATION_STRICT).toBe(true);
    expect(createConfig({ YAPA_TASK_VERIFICATION_STRICT: 'false' }).TASK_VERIFICATION_STRICT).toBe(false);
  });

  it('ignores the removed training/ML-ops options', () => {
    const c = createConfig({
      YAPA_TRAINING_PIPELINE: 'true',
      YAPA_CURATION_ENABLED: 'true',
      YAPA_CURATION_INTERVAL_MS: '60000',
      YAPA_ARTIFACTS_DIR: '/tmp/artifacts',
      YAPA_TRAINING_BACKEND: 'fireworks',
      YAPA_VERIFICATION_ENABLED: 'true',
      YAPA_EVAL_MIN_IMPROVEMENT: '0.1',
      YAPA_INFERENCE_BASE_URL: 'http://example',
    });
    for (const key of [
      'TRAINING_PIPELINE', 'CURATION_ENABLED', 'CURATION_INTERVAL_MS', 'ARTIFACTS_DIR',
      'TRAINING_BACKEND', 'VERIFICATION_ENABLED', 'EVAL_MIN_IMPROVEMENT', 'INFERENCE_BASE_URL',
    ]) expect(c).not.toHaveProperty(key);
  });

  it('ignores the removed sync-over-MCP options', () => {
    const c = createConfig({
      YAPA_SYNC_MCP_URL: 'https://gateway.example/mcp',
      YAPA_SYNC_MCP_TOKEN_CMD: 'echo bearer',
      YAPA_SYNC_MCP_TOOL: 'remote__yapa_sync',
    });
    expect(c).not.toHaveProperty('SYNC_MCP_URL');
    expect(c).not.toHaveProperty('SYNC_MCP_TOKEN_CMD');
    expect(c).not.toHaveProperty('SYNC_MCP_TOOL');
  });

  it('parses opt-in WIP caps per collection and stage, defaulting to warn mode', () => {
    const off = createConfig({});
    expect(off.WIP_CAPS).toEqual({});
    expect(off.WIP_CAP_MODE).toBe('warn');

    const c = createConfig({
      YAPA_WIP_CAPS: JSON.stringify({
        'project-yapa': { in_progress: 2, verifying: 1 },
        'private-one': { in_progress: 0 },
        'ignored-bad': { in_progress: -1, verifying: '1' },
        'ignored-shape': 'nope',
      }),
      YAPA_WIP_CAP_MODE: 'HARD',
    });
    expect(c.WIP_CAPS).toEqual({
      'project-yapa': { in_progress: 2, verifying: 1 },
      'private-one': { in_progress: 0 },
    });
    expect(c.WIP_CAP_MODE).toBe('hard');

    expect(createConfig({ YAPA_WIP_CAPS: 'not json' }).WIP_CAPS).toEqual({});
    expect(createConfig({ YAPA_WIP_CAPS: '[]' }).WIP_CAPS).toEqual({});
    expect(createConfig({ YAPA_WIP_CAP_MODE: 'unexpected' }).WIP_CAP_MODE).toBe('warn');
  });
});

describe('remote name', () => {
  it('comes from REMOTE_NAME, else a legacy status line name other than yapa', () => {
    expect(createConfig({}).REMOTE_NAME).toBe('');
    expect(createConfig({ YAPA_REMOTE_NAME: ' acme ' }).REMOTE_NAME).toBe('acme');
    expect(createConfig({ YAPA_STATUS_LABEL: 'acme' }).REMOTE_NAME).toBe('acme');
    expect(createConfig({ YAPA_STATUS_LABEL: 'yapa' }).REMOTE_NAME).toBe('');
    expect(createConfig({ YAPA_REMOTE_NAME: 'team', YAPA_STATUS_LABEL: 'old' }).REMOTE_NAME).toBe('team');
    expect(createConfig({ YAPA_STATUSLINE: 'true' }).STATUSLINE).toBe(true);
    expect(createConfig({ YAPA_STATUSLINE: 'false' }).STATUSLINE).toBe(false);
  });
});

describe('shared sync cycle', () => {
  it('is on by default with a 30 s prompt-pull window', () => {
    expect(createConfig({}).SYNC_COORDINATE).toBe(true);
    expect(createConfig({ YAPA_SYNC_COORDINATE: 'false' }).SYNC_COORDINATE).toBe(false);
    expect(createConfig({}).HOOK_PULL_WINDOW_MS).toBe(30000);
    expect(createConfig({ YAPA_HOOK_PULL_WINDOW_MS: '0' }).HOOK_PULL_WINDOW_MS).toBe(0);
  });
});

describe('impact test isolation', () => {
  it('isolates the ledger in tests and uses the user ledger outside tests', () => {
    const previous = process.env.VITEST;
    try {
      process.env.VITEST = '1';
      const testConfig = createConfig({});
      expect(testConfig.IMPACT_ENABLED).toBe(false);
      expect(testConfig.IMPACT_DIR).toMatch(/yapa-test-impact-\d+$/);

      delete process.env.VITEST;
      const productionConfig = createConfig({});
      expect(productionConfig.IMPACT_ENABLED).toBe(true);
      expect(productionConfig.IMPACT_DIR.endsWith(join('.local', 'share', 'yapa', 'impact'))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.VITEST;
      else process.env.VITEST = previous;
    }
  });
});

describe('session summary retention', () => {
  it('defaults to 90 days, and only an explicit 0 keeps summaries forever', () => {
    const days = (v?: string) => createConfig(v === undefined ? {} : { YAPA_SESSION_SUMMARY_RETENTION_DAYS: v }).SESSION_SUMMARY_RETENTION_DAYS;
    expect(days()).toBe(90);
    expect(days('30')).toBe(30);
    expect(days('0')).toBe(0);
    for (const bad of ['ninety', '-5', '1.5', '']) expect(days(bad)).toBe(90);
  });
});
