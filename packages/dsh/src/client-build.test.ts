import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bundlePath = fileURLToPath(new URL('../dist/client.js', import.meta.url));

describe('the built DSH client bundle', () => {
  it('registers a lazy factory under the package name and exports the plugin', () => {
    const code = readFileSync(bundlePath, 'utf8');
    expect(code.startsWith('window.__ModuleLoader__.load(')).toBe(true);
    let registration: any;
    new Function('window', code)({
      __ModuleLoader__: {
        load: (value: any) => { registration = value; },
      },
    });
    expect(registration.id).toBe('@vuldin/yapa');
    expect(typeof registration.factory).toBe('function');
    const exports = registration.factory((id: string) => {
      if (id === 'react') return {};
      throw new Error(`unexpected client import: ${id}`);
    });
    expect(exports.inject).toEqual(['slots', 'locale']);
    expect(typeof exports.apply).toBe('function');
    expect(code).not.toContain('@deepseek-ai/dsh-client');
  });
});
