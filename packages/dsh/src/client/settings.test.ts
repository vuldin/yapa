import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Node = string | number | null | undefined | false | VNode | Node[];
interface VNode {
  type: any;
  props: Record<string, any>;
  children: Node[];
}

/**
 * A tiny React hook harness for this one component: enough to render
 * YapaSettingsForm, run its mount effect, and re-render on state changes.
 * The production client gets React from the Host's baseline module table;
 * tests load the built client bundle with the same module-loader contract.
 */
class MiniRenderer {
  private hooks: any[] = [];
  private index = 0;
  tree: Node;

  constructor(private component: (props: any) => any, private props: any) {
    this.tree = this.render();
  }

  useState(initial: any): [any, (next: any) => void] {
    const cell = this.hooks[this.index] ?? (this.hooks[this.index] = {
      kind: 'state', value: typeof initial === 'function' ? initial() : initial,
    });
    this.index++;
    const set = (next: any): void => {
      const value = typeof next === 'function' ? next(cell.value) : next;
      if (Object.is(value, cell.value)) return;
      cell.value = value;
      this.render();
    };
    return [cell.value, set];
  }

  useRef(initial: any): { current: any } {
    const cell = this.hooks[this.index] ?? (this.hooks[this.index] = { kind: 'ref', ref: { current: initial } });
    this.index++;
    return cell.ref;
  }

  useEffect(fn: () => void | (() => void), deps?: any[]): void {
    const cell = this.hooks[this.index] ?? (this.hooks[this.index] = { kind: 'effect', deps: undefined, queued: false });
    this.index++;
    const changed = cell.deps === undefined || deps === undefined
      || deps.length !== cell.deps.length
      || deps.some((d, i) => !Object.is(d, cell.deps[i]));
    cell.fn = fn;
    if (changed) {
      cell.deps = deps;
      cell.queued = true;
    }
  }

  private render(): Node {
    const previous = current;
    current = this;
    this.index = 0;
    try {
      this.tree = this.component(this.props);
    } finally {
      current = previous;
    }
    for (const cell of this.hooks) {
      if (cell.kind !== 'effect' || !cell.queued) continue;
      cell.queued = false;
      cell.cleanup?.();
      const cleanup = cell.fn();
      cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
    return this.tree;
  }
}

let current: MiniRenderer | undefined;

const fakeReact = {
  Fragment: 'Fragment',
  createElement(type: any, props: Record<string, any> | null, ...children: any[]): VNode {
    return {
      type,
      props: props ?? {},
      children: children.flat(Infinity) as Node[],
    };
  },
  useState(initial: any) {
    return current!.useState(initial);
  },
  useRef(initial: any) {
    return current!.useRef(initial);
  },
  useEffect(fn: () => void | (() => void), deps?: any[]) {
    return current!.useEffect(fn, deps);
  },
};

/** Load YapaSettings from the built client bundle through its module loader. */
function loadSettingsComponent(): (props: any) => any {
  const code = readFileSync(fileURLToPath(new URL('../../dist/client.js', import.meta.url)), 'utf8');
  let registration: any;
  new Function('window', code)({ __ModuleLoader__: { load: (value: any) => { registration = value; } } });
  const exports = registration.factory((id: string) => {
    if (id === 'react') return fakeReact;
    throw new Error(`unexpected client import: ${id}`);
  });
  const calls: any[] = [];
  exports.apply({
    effect: (fn: () => unknown) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    get: () => undefined,
    slots: {
      inject: (_name: string, register: () => void) => register(),
      register: (options: any, component: any) => {
        calls.push({ options, component });
        return () => {};
      },
    },
  });
  const call = calls.find(item => item.options.name === 'plugins.bundle.config');
  if (!call) throw new Error('settings section was not registered');
  return call.component;
}

const YapaSettings = loadSettingsComponent();

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const t = (key: string): string => key;

function textOf(node: Node): string {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children);
}

function findAll(node: Node, predicate: (v: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (!node || typeof node === 'string' || typeof node === 'number' || Array.isArray(node)) {
    if (Array.isArray(node)) for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  for (const child of node.children) findAll(child, predicate, out);
  return out;
}

async function until(check: () => boolean, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('condition not reached');
}

function renderPage(): MiniRenderer {
  const page = YapaSettings({ view: 'page', t });
  return new MiniRenderer(page.type, page.props);
}

const readyBody = {
  values: { recallResults: 3 },
  user: {},
  effective: { recallResults: 3 },
  sources: {},
  configured: {},
  writable: true,
};

describe('YapaSettings component', () => {
  it('dispatches the summary fallback and the page form', () => {
    const summary = YapaSettings({ view: 'summary', t });
    expect(summary.type).toBe('span');
    expect(textOf(summary)).toBe('settings.summary');

    const page = YapaSettings({ view: 'page', t });
    expect(typeof page.type).toBe('function');
  });

  it('shows loading until the request resolves, and read-only when the Host is not writable', async () => {
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as any;
    const loading = renderPage();
    expect(textOf(loading.tree)).toContain('settings.loading');

    globalThis.fetch = vi.fn(async () => ({
      ok: true, json: async () => ({ ...readyBody, writable: false }),
    })) as any;
    const readOnly = renderPage();
    await until(() => textOf(readOnly.tree).includes('settings.readOnly'));
    expect(textOf(readOnly.tree)).not.toContain('settings.loading');
    const save = findAll(readOnly.tree, node => node.props.className === 'yapa-settings-save')[0];
    expect(save.props.disabled).toBe(true);
  });

  it('shows the load-failed state and retry action', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('offline'); }) as any;
    const failed = renderPage();
    await until(() => textOf(failed.tree).includes('settings.loadFailed'));
    const retry = findAll(failed.tree, node => node.props.className === 'yapa-settings-discard')[0];
    expect(typeof retry.props.onClick).toBe('function');
  });

  it('saves an edited value and shows success', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        return { ok: true, json: async () => ({ ...readyBody, values: { recallResults: 5 } }) };
      }
      return { ok: true, json: async () => readyBody };
    });
    globalThis.fetch = fetchMock as any;
    const page = renderPage();
    await until(() => findAll(page.tree, node => node.props.id === 'yapa-setting-recallResults').length > 0);
    const input = findAll(page.tree, node => node.props.id === 'yapa-setting-recallResults')[0];
    input.props.onChange({ target: { value: '5' } });
    const save = findAll(page.tree, node => node.props.className === 'yapa-settings-save')[0];
    expect(save.props.disabled).toBe(false);
    save.props.onClick();
    await until(() => textOf(page.tree).includes('settings.saved'));
    const post = fetchMock.mock.calls.find(call => call[1]?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(post![1].body)).toEqual({
      ops: [{ op: 'set', path: ['recallResults'], value: 5 }],
    });
  });

  it('shows a failed save when the Host rejects the request', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: any) => {
      if (init?.method === 'POST') return { ok: false, json: async () => ({}) };
      return { ok: true, json: async () => readyBody };
    });
    globalThis.fetch = fetchMock as any;
    const page = renderPage();
    await until(() => findAll(page.tree, node => node.props.id === 'yapa-setting-recallResults').length > 0);
    findAll(page.tree, node => node.props.id === 'yapa-setting-recallResults')[0].props.onChange({ target: { value: '5' } });
    findAll(page.tree, node => node.props.className === 'yapa-settings-save')[0].props.onClick();
    await until(() => textOf(page.tree).includes('settings.saveFailed'));
    expect(fetchMock.mock.calls.some(call => call[1]?.method === 'POST')).toBe(true);
  });
});
