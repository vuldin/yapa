import { describe, it, expect, vi, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ fail: false, body: null as string | null }));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: any[]) => {
      if (state.fail) throw new Error('package.json is missing');
      if (state.body !== null) return state.body;
      return (actual as any).readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

afterEach(() => {
  state.fail = false;
  state.body = null;
  vi.resetModules();
});

describe('bundle version', () => {
  it('falls back to 0.0.0 when package.json is unreadable', async () => {
    state.fail = true;
    const { VERSION } = await import('./version.js');
    expect(VERSION).toBe('0.0.0');
  });

  it('falls back to 0.0.0 when package.json is malformed or has no version', async () => {
    state.body = '{';
    let { VERSION } = await import('./version.js');
    expect(VERSION).toBe('0.0.0');

    vi.resetModules();
    state.body = JSON.stringify({ name: 'yapa' });
    ({ VERSION } = await import('./version.js'));
    expect(VERSION).toBe('0.0.0');
  });

  it('reads the version from the manifest when present', async () => {
    state.body = JSON.stringify({ version: '9.8.7' });
    const { VERSION } = await import('./version.js');
    expect(VERSION).toBe('9.8.7');
  });
});
