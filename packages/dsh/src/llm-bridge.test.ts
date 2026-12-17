import { afterEach, describe, expect, it, vi } from 'vitest';
import { callCurationLLM } from '@yapa/core';
import { installLlmBridge } from './llm-bridge.js';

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
