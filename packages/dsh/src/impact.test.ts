import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  callCurationLLM,
  createConfig,
  createLocalStore,
  readImpactEvents,
  resetConfig,
  resetStore,
  setConfig,
  setImpactContext,
  setStore,
  storeMemory,
} from '@yapa/core';
import { registerImpact } from './impact.js';
import { installLlmBridge } from './llm-bridge.js';
import { registerInjector } from './injector.js';
import { recordActiveSettings, resolveConfig } from './config.js';
import { VERSION } from './version.js';

let dir: string;
let storeDir: string;
let impactDir: string;
let counter = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-impact-'));
  storeDir = join(dir, 'store');
  writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setStore(createLocalStore(storeDir));
});

beforeEach(() => {
  impactDir = join(dir, `impact-${++counter}`);
  setImpactContext(undefined);
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: impactDir,
  }));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

type Listener = (...args: any[]) => void;

const activeSettings = {
  username: 'ada',
  syncEnabled: false,
  tasksEnabled: false,
  captureMinChars: 500,
  syncDatabaseUrl: 'postgres://user:secret@host/db',
} as any;

/** Event fields without the unix timestamp, which can contain the test's setting value. */
function fieldsWithoutTimestamp(events: any[]): any[] {
  return events.map(event => Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'ts')));
}

function activeSettingEvents(clock?: number): any[] {
  if (clock !== undefined) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock * 1000);
  }
  try {
    recordActiveSettings(activeSettings);
  } finally {
    if (clock !== undefined) vi.useRealTimers();
  }
  return readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'settings.active') as any[];
}

function expectActiveSettingKeysOnly(events: any[]): void {
  expect(events.map(e => e.key).sort()).toEqual(['captureMinChars', 'syncEnabled', 'tasksEnabled', 'username']);
  const raw = JSON.stringify(fieldsWithoutTimestamp(events));
  expect(raw).not.toContain('postgres://user:secret');
  expect(raw).not.toContain('500');
}

describe('DSH impact measurement', () => {
  it('records measured token usage from each completed model step, with model and host', () => {
    const listeners = new Map<string, Listener>();
    const ctx = {
      on: (name: string, fn: Listener) => {
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
      effect: (fn: () => unknown) => { fn(); },
    };
    registerImpact(ctx as any);
    const fire = (data: unknown) => listeners.get('session/event')!({ id: 'sess-impact' }, { type: 'assistant/message', data });

    fire({
      message: { source: { provider: 'prov', model: 'model-x' } },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500, cacheWriteTokens: 40, reasoningTokens: 7 },
    });
    // A step the adapter reported no usage for records nothing.
    fire({ message: { source: { provider: 'prov', model: 'model-x' } } });

    const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'session.usage', session: 'sess-impact', host: 'dsh', version: VERSION,
      provider: 'prov', model: 'model-x',
      tokens: { input: 100, output: 20, cache_read: 500, cache_write: 40, reasoning: 7 },
    });
  });

  it('never throws on a malformed event and clamps bad token counts to zero', () => {
    const listeners = new Map<string, Listener>();
    const ctx = {
      on: (name: string, fn: Listener) => {
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
      effect: (fn: () => unknown) => { fn(); },
    };
    registerImpact(ctx as any);
    const fire = (data: unknown) => listeners.get('session/event')!({ id: 'sess-bad' }, { type: 'assistant/message', data });
    expect(() => fire(null)).not.toThrow();
    expect(() => fire({ usage: 'not-an-object' })).not.toThrow();
    expect(() => fire({
      message: { source: { provider: 1, model: null } },
      usage: { inputTokens: 'many', outputTokens: -5, cacheReadTokens: NaN, cacheWriteTokens: 0 },
    })).not.toThrow();

    const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'session.usage');
    expect(events).toHaveLength(1);
    expect((events[0] as any).tokens).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0 });
  });

  it('records active non-default settings keys without values', () => {
    const events = activeSettingEvents();
    expectActiveSettingKeysOnly(events);
  });

  it('records active non-default settings keys without values when the ledger timestamp contains the setting value', () => {
    const events = activeSettingEvents(1797550050);
    expect(events.map(e => e.ts)).toEqual([1797550050, 1797550050, 1797550050, 1797550050]);
    expectActiveSettingKeysOnly(events);
  });

  it('records yapa tool calls by name', () => {
    const listeners = new Map<string, Listener>();
    const ctx = {
      on: (name: string, fn: Listener) => {
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
      effect: (fn: () => unknown) => { fn(); },
    };
    registerImpact(ctx as any);
    listeners.get('tools/result')!({ name: 'yapa_memory_store' }, {});
    listeners.get('tools/result')!({ name: 'bash' }, {});
    const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'tool.called');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'tool.called', tool: 'yapa_memory_store' });
  });

  it('records an auxiliary call with its purpose, model and measured usage', async () => {
    setImpactContext({ host: 'dsh', version: VERSION });
    let dispose: (() => void) | undefined;
    const ctx = {
      settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 'prov', model: 'aux-model' } }] },
      llm: {
        prepareCall: async (config: any, _signal: unknown, configure?: (c: any, m: any) => any) => ({
          config: configure ? configure(config, { provider: config.provider, id: config.model, name: config.model }) : config,
          stream: () => (async function* () {
            yield { type: 'text-delta', text: '{"action":"add"}' };
            yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 } };
            yield { type: 'finish', reason: { kind: 'stop' } };
          })(),
        }),
      },
      effect: (fn: () => unknown) => {
        const d = fn();
        if (typeof d === 'function') dispose = d as () => void;
      },
    };
    installLlmBridge(ctx as any);
    const answer = await callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' });
    expect(answer).toBe('{"action":"add"}');
    dispose?.();

    const call = readImpactEvents({ dir: impactDir }).find(e => e.kind === 'aux.call');
    expect(call).toMatchObject({
      kind: 'aux.call', purpose: 'resolver', provider: 'prov', model: 'aux-model', ok: true,
      tokens: { input: 11, output: 3, cache_read: 2, cache_write: 1 },
    });
    expect(typeof (call as any).duration_ms).toBe('number');
  });

  it('records the context it injects, with its size and recall hit counts', async () => {
    // In production registerImpact installs this context; this test wires only the injector.
    setImpactContext({ host: 'dsh', version: VERSION });
    let preStep: ((event: any, next: () => Promise<any>) => Promise<any>) | undefined;
    const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') preStep = fn; } };
    registerInjector(ctx as any, () => resolveConfig({}), undefined);
    const agent = { id: 'agent-impact', session: { id: 'sess-inject', header: { cwd: join(dir, 'projects', 'acme') } } };
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'what does the impact ledger record?' }], source: { kind: 'user' } as any });
    const decision = await preStep!(
      { agent, messages: [prompt], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }),
    );
    const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
    expect(injected).toBeTruthy();
    const text = injected.content.map((b: any) => b.text ?? '').join('');

    const event = readImpactEvents({ dir: impactDir }).find(e => e.kind === 'context.injected');
    expect(event).toMatchObject({
      kind: 'context.injected', session: 'agent-impact', collection: 'project-acme',
      form: 'prompt_context', host: 'dsh', version: VERSION, chars: text.length,
    });
    expect((event as any).tokens_est).toBe(Math.round(text.length / 2.34));
  });

  it('records recall reuse from DSH assistant messages and tool calls', async () => {
    setImpactContext({ host: 'dsh', version: VERSION });
    const cwd = join(dir, 'projects', 'reuse');
    const collection = 'project-reuse';
    const content1 = 'zephyr deployment requires quarterly maintenance validation';
    const content2 = 'helios migration depends on secure archival retention';
    const { ids: [mem1] } = await storeMemory(content1, { collection, salience: 3 });
    const { ids: [mem2] } = await storeMemory(content2, { collection, salience: 3 });
    let preStep: ((event: any, next: () => Promise<any>) => Promise<any>) | undefined;
    const sessionListeners: Array<(session: any, event: any) => void> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/pre-step') preStep = fn;
        if (name === 'session/event') sessionListeners.push(fn);
      },
    };
    registerInjector(ctx as any, () => resolveConfig({}), undefined);
    const fire = (session: any, type: string, data: unknown) => {
      for (const fn of sessionListeners) fn(session, { type, data });
    };
    const run = async (sid: string, text: string) => {
      const agent = { id: sid, session: { id: sid, header: { cwd } } };
      const prompt = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } as any });
      const decision = await preStep!(
        { agent, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      return { agent, body: injected?.content.map((c: any) => c.text).join('') ?? '' };
    };

    const first = await run('sess-reuse-1', content1);
    expect(first.body).toContain(mem1);
    fire(first.agent.session, 'assistant/message', {
      message: { content: [{ type: 'text', text: `The zephyr deployment requires quarterly maintenance validation.` }] },
    });
    fire(first.agent.session, 'assistant/message', {
      message: { content: [{ type: 'text', text: `The zephyr deployment requires quarterly maintenance validation.` }] },
    });
    const second = await run('sess-reuse-2', content2);
    expect(second.body).toContain(mem2);
    fire(second.agent.session, 'tool/call', {
      name: 'bash', callId: 'c1',
      arguments: JSON.stringify({ command: 'grep helios migration depends secure archival retention' }),
    });

    const events = readImpactEvents({ dir: impactDir }).filter(e => e.kind === 'memory.reused');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'memory.reused', session: 'sess-reuse-1', collection, hits: 1,
      chars: content1.length, tokens_est: Math.round(content1.length / 2.34), via: 'preview',
      host: 'dsh', version: VERSION,
    });
    expect(events[1]).toMatchObject({
      kind: 'memory.reused', session: 'sess-reuse-2', collection, hits: 1,
      chars: content2.length, tokens_est: Math.round(content2.length / 2.34), via: 'preview',
    });
  });

  it('reports a missing harness default model route for auxiliary calls', async () => {
    let dispose: (() => void) | undefined;
    const ctx = {
      settings: { describe: () => [] },
      effect: (fn: () => unknown) => {
        const d = fn();
        if (typeof d === 'function') dispose = d as () => void;
      },
    };
    installLlmBridge(ctx as any);
    try {
      await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' }))
        .rejects.toThrow(/configure the harness default model/);
    } finally {
      dispose?.();
    }
  });
});
