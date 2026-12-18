import { afterEach, describe, expect, it, vi } from 'vitest';
import { callCurationLLM } from '@yapa/core';
import { auxCallControls, describeLlmFailure, installLlmBridge } from './llm-bridge.js';

function bridgeContext(describe: () => any[]): { ctx: any; dispose: () => void } {
  let dispose: () => void = () => {};
  const ctx = {
    settings: { describe },
    effect: (fn: () => unknown) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') dispose = cleanup as () => void;
    },
  };
  return { ctx, dispose: () => dispose() };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('llm bridge', () => {
  function fakeLlm(streamChunks: any[]): { ctx: any; dispose: () => void; streamed: () => any[] } {
    const streamed: any[] = [];
    const ctx = {
      settings: { describe: () => [{ ns: 'agent-default-model', value: { provider: 'adp', model: 'claude-opus-5-5' } }] },
      effect: (fn: () => unknown) => { fn(); },
      llm: {
        prepareCall: async (config: any, _signal: unknown, configure: (c: any, m: any) => any) => {
          // The adp gateway route lists models by id only: no reasoning metadata.
          const model = { provider: config.provider, id: config.model, name: config.model };
          const resolved = configure(config, model);
          return {
            config: resolved,
            stream: (options: any) => {
              streamed.push(options);
              return (async function* () { for (const c of streamChunks) yield c; })();
            },
          };
        },
      },
    };
    return { ctx, dispose: () => {}, streamed: () => streamed };
  }

  it('sends no reasoning effort to a model that declares none, so the harness does not reject the call', async () => {
    const { ctx, streamed } = fakeLlm([{ type: 'text-delta', index: 0, text: '{"ok":true}' }, { type: 'finish', reason: { kind: 'stop' } }]);
    installLlmBridge(ctx);
    await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' })).resolves.toBe('{"ok":true}');
    expect(streamed()[0].reasoningEffort).toBeUndefined();
    expect(streamed()[0].temperature).toBeUndefined();
  });

  it('raises a small requested output cap to the floor, so adaptive thinking cannot truncate the JSON', async () => {
    const { ctx, streamed } = fakeLlm([{ type: 'text-delta', index: 0, text: '{}' }, { type: 'finish', reason: { kind: 'stop' } }]);
    installLlmBridge(ctx);
    await callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], max_tokens: 800, purpose: 'task_spec_check' });
    expect(streamed()[0].maxTokens).toBe(4096);
    await callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], max_tokens: 6000, purpose: 'capture' });
    expect(streamed()[1].maxTokens).toBe(6000);
  });

  it('names the failure code, status and message when the model stream errors', async () => {
    const { ctx } = fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400, message: 'bad request' } } }]);
    installLlmBridge(ctx);
    await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' }))
      .rejects.toThrow(/adp\/claude-opus-5-5 finished without content \(finish reason: error; INVALID_REQUEST, HTTP 400: bad request\)/);
  });

  it('reports the missing agent-default-model route for auxiliary calls', async () => {
    const { ctx, dispose } = bridgeContext(() => []);
    installLlmBridge(ctx);
    try {
      await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' }))
        .rejects.toThrow(/YAPA auxiliary LLM has no route: configure the harness default model/);
    } finally {
      dispose();
    }
  });

  it('keeps the settings-read diagnostic when the default route cannot be read', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { ctx, dispose } = bridgeContext(() => { throw new Error('settings unavailable'); });
    installLlmBridge(ctx);
    try {
      await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'resolver' }))
        .rejects.toThrow(/configure the harness default model/);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not read the harness default model route from settings'));
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('settings unavailable'));
    } finally {
      dispose();
    }
  });

  it('requests reasoning off only when the model declares it; otherwise the lowest effort, or none; never temperature', () => {
    const base = { temperature: 0, maxTokens: 8192 };
    expect(auxCallControls(base, { reasoning: { efforts: [{ id: 'low' as any, name: 'low' }, { id: 'off' as any, name: 'off' }] } }))
      .toEqual({ maxTokens: 8192, reasoningEffort: 'off' });
    expect(auxCallControls(base, { reasoning: { efforts: [{ id: 'low' as any, name: 'low' }, { id: 'high' as any, name: 'high' }] } }))
      .toEqual({ maxTokens: 8192, reasoningEffort: 'low' });
    expect(auxCallControls(base, {})).toEqual({ maxTokens: 8192 });
    expect(auxCallControls(base, { reasoning: { efforts: [] } })).toEqual({ maxTokens: 8192 });
  });

  it('describes a harness LLM failure with its code, status and message, without secrets', () => {
    expect(describeLlmFailure({ code: 'INVALID_REQUEST', status: 400, message: 'bad request' }))
      .toBe('INVALID_REQUEST, HTTP 400: bad request');
    expect(describeLlmFailure(undefined)).toBe('no failure details');
  });

  it('rejects a default route without both provider and model', async () => {
    const { ctx, dispose } = bridgeContext(() => [
      { ns: 'agent-default-model', value: { provider: 'provider-a' } },
    ]);
    installLlmBridge(ctx);
    try {
      await expect(callCurationLLM({ messages: [{ role: 'user', content: 'judge this' }], purpose: 'capture' }))
        .rejects.toThrow(/configure the harness default model/);
    } finally {
      dispose();
    }
  });
});
