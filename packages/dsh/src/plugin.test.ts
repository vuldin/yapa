import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

// Mock the core before importing the plugin modules that use it.
vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@yapa/core')>();
  return {
    ...actual,
    setConfig: vi.fn(),
    getConfig: vi.fn(() => actual.createConfig({})),
    createTask: vi.fn(async (title: string) => 'user-7'),
    createTaskWithMetadata: vi.fn(async (title: string) => ({ id: 'user-7', collection: 'global', metadata: { title } })),
    parseRelativeDate: actual.parseRelativeDate,
  };
});

import { resolveConfig, PLUGIN_DEFAULTS } from './config.js';
import { RULES_TEXT, rulesText } from './rules.js';

describe('resolveConfig', () => {
  it('applies plugin defaults for unset knobs', () => {
    const r = resolveConfig({});
    expect(r).toMatchObject(PLUGIN_DEFAULTS);
  });

  it('maps the sync session-summary setting onto core config', () => {
    const d = resolveConfig({}).core;
    expect(d).toMatchObject({ SUMMARY_HARVEST_ENABLED: true, SUMMARY_HARVEST_BACKLOG: 'review', SYNC_SESSION_SUMMARIES: false });
    const r = resolveConfig({ syncSessionSummaries: true }).core;
    expect(r.SYNC_SESSION_SUMMARIES).toBe(true);
  });

  it('maps strict verification onto core config, defaulting on', () => {
    expect(resolveConfig({}).core.TASK_VERIFICATION_STRICT).toBe(true);
    expect(resolveConfig({ taskVerificationStrict: false }).core.TASK_VERIFICATION_STRICT).toBe(false);
  });

  it('maps remoteName onto the core remote name shown in the Session panel', () => {
    expect(resolveConfig({ remoteName: '  acme  ' }).core.REMOTE_NAME).toBe('acme');
    expect(resolveConfig({ remoteName: '   ' }).core.REMOTE_NAME).toBe('');
  });

  it('gives cordis config precedence over env-derived core defaults', () => {
    const r = resolveConfig({ username: 'ada', syncEnabled: true });
    expect(r.core.USERNAME).toBe('ada');
    expect(r.core.SYNC_ENABLED).toBe(true);
  });

  it('gives the settings layer precedence over the cordis config', () => {
    const r = resolveConfig({ username: 'a' }, { username: 'b' });
    expect(r.core.USERNAME).toBe('b');
  });

  it('ignores removed storage and embedding options with a warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({
        storage: 'chroma',
        chromaUrl: 'http://example:9999',
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
        voyageApiKey: 'key',
      } as any);
      expect(r.core).not.toHaveProperty('STORAGE');
      expect(r.core).not.toHaveProperty('CHROMA_URL');
      expect(r.core).not.toHaveProperty('EMBEDDING_PROVIDER');
      expect(r.core).not.toHaveProperty('EMBEDDING_MODEL');
      expect(r.core).not.toHaveProperty('VOYAGE_API_KEY');
      const logged = err.mock.calls.map(c => String(c[0])).join('');
      expect(logged).toMatch(/ignoring removed storage\/embedding options/);
      expect(logged).toMatch(/storage/);
      expect(logged).toMatch(/chromaUrl/);
    } finally {
      err.mockRestore();
    }
  });

  it('ignores removed always-on capture/recall/approval options with a warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({
        captureResponses: false,
        captureCompaction: false,
        captureMaxSalience: 3,
        captureDedupeDistance: 0.4,
        injectRecall: false,
        approvalGate: false,
      } as any);
      expect(r).not.toHaveProperty('captureResponses');
      expect(r).not.toHaveProperty('captureCompaction');
      expect(r).not.toHaveProperty('captureMaxSalience');
      expect(r).not.toHaveProperty('captureDedupeDistance');
      expect(r).not.toHaveProperty('injectRecall');
      expect(r).not.toHaveProperty('approvalGate');
      const logged = err.mock.calls.map(c => String(c[0])).join('');
      expect(logged).toMatch(/ignoring removed always-on options/);
      expect(logged).toMatch(/captureResponses/);
      expect(logged).toMatch(/approvalGate/);
    } finally {
      err.mockRestore();
    }
  });

  it('ignores removed maintenance and advanced options with warnings', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({
        janitorEnabled: false,
        janitorMaxPairs: 5,
        findingsSweepEnabled: false,
        autoCompaction: false,
        autoJournalConsolidate: false,
        decayOnStartup: false,
        summaryHarvestEnabled: false,
        summaryHarvestBacklog: 'auto',
        auxProvider: 'prov',
        auxModel: 'model',
        auxReasoningEffort: 'high',
        anthropicApiKey: 'secret',
      } as any);
      for (const key of [
        'janitorEnabled', 'janitorMaxPairs', 'findingsSweepEnabled', 'autoCompaction',
        'autoJournalConsolidate', 'decayOnStartup', 'summaryHarvestEnabled', 'summaryHarvestBacklog',
        'auxProvider', 'auxModel', 'auxReasoningEffort', 'anthropicApiKey',
      ]) expect(r).not.toHaveProperty(key);
      const logged = err.mock.calls.map(c => String(c[0])).join('');
      expect(logged).toMatch(/ignoring removed maintenance options/);
      expect(logged).toMatch(/janitorEnabled/);
      expect(logged).toMatch(/ignoring removed advanced options/);
      expect(logged).toMatch(/auxProvider/);
    } finally {
      err.mockRestore();
    }
  });

  it('moves the old folder settings into the scope file once, and leaves them out of the resolved config', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-legacy-'));
    process.env.YAPA_SCOPE_FILE = join(dir, 'scope.json');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({ collectionMap: ['/srv/acme=private-acme'] }, { projectRoots: ['/srv'] });
      expect(r).not.toHaveProperty('collectionMap');
      expect(r).not.toHaveProperty('projectRoots');
      expect(JSON.parse(readFileSync(process.env.YAPA_SCOPE_FILE, 'utf8'))).toEqual({
        project_roots: ['/srv'], customers: [], collection_map: { '/srv/acme': 'private-acme' }, records_elsewhere: [],
      });
      resolveConfig({ projectRoots: ['/other'] });
      expect(JSON.parse(readFileSync(process.env.YAPA_SCOPE_FILE, 'utf8')).project_roots).toEqual(['/srv']);
      expect(err.mock.calls.map(c => String(c[0])).join('')).toMatch(/still set but no longer read/);
    } finally {
      err.mockRestore();
      delete process.env.YAPA_SCOPE_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores undefined settings fields (inherits lower layers)', () => {
    const r = resolveConfig({ username: 'ada' }, { username: undefined, remoteName: 'acme' });
    expect(r.core.USERNAME).toBe('ada');
    expect(r.core.REMOTE_NAME).toBe('acme');
  });

  it('ignores removed task sub-options and defaults tasksEnabled on', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({
        injectTasks: false,
        scheduleBridge: false,
        captureTasksEnabled: false,
        captureMaxTasks: 1,
        taskSupervisor: false,
        taskReconcileSchedule: false,
        standupSkill: false,
      } as any);
      expect(r.tasksEnabled).toBe(true);
      for (const key of [
        'injectTasks', 'scheduleBridge', 'captureTasksEnabled', 'captureMaxTasks',
        'taskSupervisor', 'taskReconcileSchedule', 'standupSkill',
      ]) expect(r).not.toHaveProperty(key);
      const logged = err.mock.calls.map(c => String(c[0])).join('');
      expect(logged).toMatch(/ignoring removed task options/);
      expect(logged).toMatch(/tasksEnabled is now the single switch/);
      expect(logged).toMatch(/captureMaxTasks value is not carried over/);
      expect(logged).toMatch(/YAPA_CAPTURE_MAX_TASKS.*default 5/);
    } finally {
      err.mockRestore();
    }
  });

  it('honors tasksEnabled false and removed task options do not override it', () => {
    expect(resolveConfig({ tasksEnabled: false }).tasksEnabled).toBe(false);
  });

  it('ignores removed sync-over-MCP options with a warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = resolveConfig({
        syncMcpUrl: 'https://gw.example/mcp',
        syncMcpTokenCmd: 'echo token',
        syncMcpTool: 'remote__yapa_sync',
      } as any);
      expect(r.core).not.toHaveProperty('SYNC_MCP_URL');
      expect(r.core).not.toHaveProperty('SYNC_MCP_TOKEN_CMD');
      expect(r.core).not.toHaveProperty('SYNC_MCP_TOOL');
      const logged = err.mock.calls.map(c => String(c[0])).join('');
      expect(logged).toMatch(/ignoring removed sync-over-MCP options/);
      expect(logged).toMatch(/syncMcpUrl/);
    } finally {
      err.mockRestore();
    }
  });
});

describe('rules prompt section', () => {
  it('teaches the todo/goal/schedule/yapa-task boundary', () => {
    expect(RULES_TEXT).toContain('todo_write');
    expect(RULES_TEXT).toContain('create_goal');
    expect(RULES_TEXT).toContain('schedule_create');
    expect(RULES_TEXT).toContain('yapa_task_create');
  });

  it('uses yapa_-prefixed tool names throughout', () => {
    expect(RULES_TEXT).not.toMatch(/`memory_recall`/);
    expect(RULES_TEXT).toContain('yapa_memory_recall');
    expect(RULES_TEXT).toContain('yapa_memory_store');
  });

  it('disambiguates memory compaction from context compaction', () => {
    expect(RULES_TEXT).toMatch(/not context compaction/i);
  });

  it('teaches the cross-project task ownership default and direct-text rule', () => {
    expect(RULES_TEXT).toContain('### Task ownership across projects');
    expect(RULES_TEXT).toContain('project-<name>');
    expect(RULES_TEXT).toContain('collection: "project-<name>"');
    expect(RULES_TEXT).toMatch(/ambiguous/i);
    expect(RULES_TEXT).toContain('workspace-grants.json');
    expect(RULES_TEXT).toMatch(/must not be lost/i);
    expect(RULES_TEXT).toMatch(/not a workstream/i);
  });

  it('requires every agent-doable step before a code change is complete', () => {
    expect(RULES_TEXT).toContain('Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person.');
    expect(RULES_TEXT).toContain('That includes applying the merged change locally (for example refreshing or rebuilding the installed copy).');
    expect(RULES_TEXT).toContain('Do not hand an agent-doable step to the user or file it as a later task.');
  });

  it('states the completion bullet exactly once', () => {
    const completionBullets = RULES_TEXT.split('\n').filter(line => line.startsWith('- On completion:'));
    expect(completionBullets).toHaveLength(1);
    expect(RULES_TEXT.match(/On completion:/g) ?? []).toHaveLength(1);
    expect(RULES_TEXT).toContain('On completion: `yapa_task_complete`, with `learned`');
    expect(rulesText(false)).not.toContain('On completion:');
  });

  it('omits task sections and task tools when tasks are disabled', () => {
    const memoryOnly = rulesText(false);
    expect(memoryOnly).not.toContain('yapa_task');
    expect(memoryOnly).not.toContain('### Task lifecycle');
    expect(memoryOnly).not.toContain('### Task ownership across projects');
    expect(memoryOnly).not.toContain('### Choosing the right tracking tool');
    expect(memoryOnly).not.toContain('3. **Task check**');
    expect(memoryOnly).not.toContain('4. **Ensure a task exists**');
    expect(memoryOnly).toContain('yapa_memory_store');
    expect(rulesText(true)).toContain('yapa_task_create');
  });
});

describe('tool registration', () => {
  beforeEach(() => vi.clearAllMocks());
  // A temporary store, so a tool that reaches a real core write path can't touch this machine's store.
  let storeDir: string;
  beforeAll(async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const core = await import('@yapa/core');
    storeDir = mkdtempSync(join(tmpdir(), 'yapa-dsh-plugin-'));
    core.setStore(core.createLocalStore(storeDir));
  });
  afterAll(async () => {
    const core = await import('@yapa/core');
    core.resetStore();
    (await import('node:fs')).rmSync(storeDir, { recursive: true, force: true });
  });

  it('registers the mission tool set', async () => {
    const registered: { name: string }[] = [];
    const fakeCtx = {
      tools: { register: (def: { name: string }) => { registered.push(def); return () => {}; } },
    };
    const { registerTools } = await import('./tools.js');
    const { registerAdvancedTools } = await import('./tools-advanced.js');
    const { registerMaintenanceTools } = await import('./tools-maintenance.js');
    registerTools(fakeCtx as any);
    registerMaintenanceTools(fakeCtx as any, () => resolveConfig({}));
    registerAdvancedTools(fakeCtx as any);

    const names = registered.map(d => d.name).sort();
    expect(names).toEqual([
      // memory + tasks + collections + journal + compaction + hygiene
      'yapa_collection_create', 'yapa_collection_delete', 'yapa_collection_list', 'yapa_collection_merge',
      'yapa_compaction_apply', 'yapa_compaction_suggest', 'yapa_decay_sweep',
      'yapa_journal_append', 'yapa_journal_consolidate',
      'yapa_memory_forget', 'yapa_memory_list', 'yapa_memory_recall', 'yapa_memory_store', 'yapa_memory_update',
      'yapa_act', 'yapa_project_spec', 'yapa_scope', 'yapa_status', 'yapa_waiting', 'yapa_task_add_dependency', 'yapa_task_audit', 'yapa_task_close', 'yapa_task_complete', 'yapa_task_create', 'yapa_task_integrate',
      'yapa_task_delete', 'yapa_task_list', 'yapa_task_next', 'yapa_task_remove_dependency', 'yapa_task_search', 'yapa_task_update', 'yapa_trash',
      // maintenance + diagnosis: CLI parity for capture, expiry, harvest and janitor
      'yapa_capture_status', 'yapa_memory_expire', 'yapa_memory_harvest_summaries', 'yapa_janitor_status', 'yapa_memory_sweep_findings',
      'yapa_impact_digest',
      // advanced but mission-central: janitor and consolidated sync
      'yapa_janitor_now', 'yapa_sync',
    ].sort());
    expect(names.every(n => n.startsWith('yapa_'))).toBe(true);
    expect(names.length).toBe(40);
  });

  it('does not advertise task tools when tasksEnabled is false', async () => {
    const registered: { name: string }[] = [];
    const fakeCtx = {
      tools: { register: (def: { name: string }) => { registered.push(def); return () => {}; } },
    };
    const { registerTools } = await import('./tools.js');
    registerTools(fakeCtx as any, false);
    const names = registered.map(d => d.name);
    expect(names.filter(n => n.startsWith('yapa_task_'))).toEqual([]);
    expect(names).not.toContain('yapa_project_spec');
    expect(names).toContain('yapa_waiting');
    expect(names.length).toBe(18);
  });

  it('task_list folds in task_get: id param returns full detail', async () => {
    const registered = new Map<string, any>();
    const fakeCtx = {
      tools: { register: (def: any) => { registered.set(def.name, def); return () => {}; } },
    };
    const { registerTools } = await import('./tools.js');
    registerTools(fakeCtx as any);
    const def = registered.get('yapa_task_list');
    // defineTool wraps shorthand params into a JSON-Schema object.
    expect(def.parameters.properties.id).toBeDefined();
    expect(registered.has('yapa_task_get')).toBe(false);
  });

  it('task_create parses relative due dates and returns a structured value', async () => {
    const registered = new Map<string, any>();
    const fakeCtx = {
      tools: { register: (def: any) => { registered.set(def.name, def); return () => {}; } },
    };
    const { registerTools } = await import('./tools.js');
    registerTools(fakeCtx as any);

    const def = registered.get('yapa_task_create');
    const exec = { signal: new AbortController().signal } as any;
    const value = await def.execute({ title: 'Write tests', due: 'tomorrow' }, exec);
    expect(value.id).toBe('user-7');
    expect(value.title).toBe('Write tests');
    expect(typeof value.due_date).toBe('number');

    const rendered = def.output.render({ title: 'Write tests' }, value);
    expect(rendered[0].text).toContain('Created task user-7');
  });
});
