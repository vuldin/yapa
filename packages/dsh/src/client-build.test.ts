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

  it('registers the YAPA settings section on the bundle page', () => {
    const code = readFileSync(bundlePath, 'utf8');
    let registration: any;
    new Function('window', code)({
      __ModuleLoader__: {
        load: (value: any) => { registration = value; },
      },
    });
    const exports = registration.factory((id: string) => {
      if (id === 'react') return {};
      throw new Error(`unexpected client import: ${id}`);
    });
    const calls: any[] = [];
    exports.apply({
      effect: () => () => {},
      locale: { register: () => () => {} },
      get: (name: string) => name === 'sessions' || name === 'uiWorkspace' ? {} : undefined,
      slots: {
        inject: (_name: string, register: () => void) => register(),
        register: (options: any, component: any) => {
          calls.push({ options, component });
          return () => {};
        },
      },
    });
    expect(calls.some(call =>
      call.options.name === 'plugins.bundle.config'
      && call.options.key === '@vuldin/yapa'
      && call.options.locale === 'yapa')).toBe(true);
    const panel = calls.find(call => call.options.name === 'conversation.session.panel.section');
    expect(typeof panel?.options.inject().taskActions.open).toBe('function');
    expect(typeof panel?.options.inject().taskActions.start).toBe('function');
    expect(typeof panel?.options.inject().taskActions.decide).toBe('function');
    const dock = calls.find(call => call.options.name === 'conversation.input.dock');
    expect(dock?.options.id).toBe('yapa-task-card');
    expect(dock?.options.locale).toBe('yapa');
    expect(typeof dock?.options.inject().taskActions.start).toBe('function');
  });
});
