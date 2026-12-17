import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTaskWithMetadata } from './create.js';
import { getTask } from './update.js';
import {
  completeProposedReadyFields,
  fillReadyFieldsDeterministic,
  READY_FIELDS_SYSTEM_PROMPT,
} from './ready-fields.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-ready-fields-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_CURATION_LLM_PROVIDER: 'anthropic',
    YAPA_ANTHROPIC_API_KEY: '',
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterEach(() => {
  setHostLLMCaller(undefined);
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('proposed task ready fields', () => {
  it('fills missing fields deterministically while preserving explicit ones', () => {
    const fields = fillReadyFieldsDeterministic({
      title: 'Fix the sync retry',
      notes: 'The retry drops the last page.\n\nDiscovered by capture from session s1, turn 1.',
      value: 'Explicit value',
    });
    expect(fields.value).toBe('Explicit value');
    expect(fields.acceptance).toContain('Fix the sync retry');
    expect(fields.size_hint).toBe('<= 1 day');
  });

  it('fills experiment hypothesis and discard criteria when missing', () => {
    const fields = fillReadyFieldsDeterministic({ title: 'Spike a local cache', task_type: 'experiment' });
    expect(fields).toMatchObject({
      value: expect.stringContaining('Spike a local cache'),
      acceptance: expect.stringContaining('Spike a local cache'),
      size_hint: '<= 1 day',
      hypothesis: expect.stringContaining('Spike a local cache'),
      discard_criteria: expect.stringContaining('hypothesis'),
    });
  });

  it('uses auxiliary LLM suggestions for missing fields without overriding explicit ones', async () => {
    const calls: any[] = [];
    const fields = await completeProposedReadyFields({
      title: 'Add retry tests',
      value: 'Explicit value',
    }, {
      call: async (request: any) => {
        calls.push(request);
        return JSON.stringify({
          value: 'Model value should not win',
          acceptance: 'The retry tests pass',
          size_hint: '<= 0.5 day',
        });
      },
    });
    expect(fields).toMatchObject({
      value: 'Explicit value',
      acceptance: 'The retry tests pass',
      size_hint: '<= 0.5 day',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].messages[0]).toEqual({ role: 'system', content: READY_FIELDS_SYSTEM_PROMPT });
    expect(calls[0].messages[1].content).toContain('Missing fields to fill: acceptance, size_hint');
    expect(calls[0]).toMatchObject({ json_mode: true, purpose: 'proposed_task_ready_fields' });
  });

  it('falls back deterministically when the model fails or times out', async () => {
    const failed = await completeProposedReadyFields({ title: 'Model down task' }, {
      call: async () => { throw new Error('no route'); },
    });
    expect(failed.value).toContain('Model down task');
    expect(failed.acceptance).toBeTruthy();
    expect(failed.size_hint).toBe('<= 1 day');

    const timedOut = await completeProposedReadyFields({ title: 'Model slow task' }, {
      timeoutMs: 5,
      call: () => new Promise<string>(() => {}),
    });
    expect(timedOut.value).toContain('Model slow task');
    expect(timedOut.acceptance).toBeTruthy();
  });

  it('fills proposed tasks at creation through the host LLM caller', async () => {
    setHostLLMCaller(async request => {
      expect(request.purpose).toBe('proposed_task_ready_fields');
      return JSON.stringify({
        value: 'The importer loses the last page',
        acceptance: 'A retry test proves the last page is preserved',
        size_hint: '<= 0.5 day',
      });
    });
    const made = await createTaskWithMetadata('Fix importer retry', { status: 'proposed' }, 'private-ready-llm');
    expect(made.created).toBe(true);
    expect(made.metadata).toMatchObject({
      status: 'proposed',
      value: 'The importer loses the last page',
      acceptance: 'A retry test proves the last page is preserved',
      size_hint: '<= 0.5 day',
    });
  });

  it('falls back at creation when no aux route is available and fills experiment fields', async () => {
    const made = await createTaskWithMetadata('Probe the cache', {
      status: 'proposed',
      task_type: 'experiment',
      value: 'Know whether a local cache helps',
    }, 'private-ready-fallback');
    expect(made.created).toBe(true);
    expect(made.metadata).toMatchObject({
      status: 'proposed',
      task_type: 'experiment',
      value: 'Know whether a local cache helps',
    });
    expect(String(made.metadata.acceptance)).toContain('Probe the cache');
    expect(made.metadata.size_hint).toBe('<= 1 day');
    expect(String(made.metadata.hypothesis)).toContain('Probe the cache');
    expect(String(made.metadata.discard_criteria)).toContain('hypothesis');
    expect((await getTask(made.id))?.metadata).toMatchObject({
      value: 'Know whether a local cache helps',
      size_hint: '<= 1 day',
    });
  });
});
