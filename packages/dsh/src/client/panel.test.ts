import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { en } from './locales.js';

type Node = string | number | null | undefined | false | VNode | Node[];
interface VNode {
  type: any;
  props: Record<string, any>;
  children: Node[];
}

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
    return { type, props: props ?? {}, children: children.flat(Infinity) as Node[] };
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

const registrations: any[] = [];
let bundleWindow: any;

function loadPanelComponent(): (props: any) => any {
  const code = readFileSync(fileURLToPath(new URL('../../dist/client.js', import.meta.url)), 'utf8');
  let registration: any;
  const loaderWindow = {
    localStorage: { getItem: () => null, setItem: () => {} },
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    __ModuleLoader__: { load: (value: any) => { registration = value; } },
  };
  bundleWindow = loaderWindow;
  new Function('window', code)(loaderWindow);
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
  const call = calls.find(item => item.options.name === 'conversation.session.panel.section');
  if (!call) throw new Error('panel section was not registered');
  registrations.push(...calls);
  return call.component;
}

const YapaSection = loadPanelComponent();
const YapaSpecViewDock = registrations
  .find(item => item.options.name === 'conversation.input.dock' && item.options.id === 'yapa-spec-view')!.component;
const taskDockCall = registrations
  .find(item => item.options.name === 'conversation.input.dock' && item.options.id === 'yapa-task-card')!;
const YapaTaskDock = taskDockCall.component;
const YapaSpecProposalDock = registrations
  .find(item => item.options.name === 'conversation.input.dock' && item.options.id === 'yapa-spec-proposal')!.component;

const t = (key: string, params?: Record<string, string | number>): string => {
  let value = (en as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
};

const originalFetch = globalThis.fetch;
let snapshotBody: any;

beforeAll(() => {
  (globalThis as any).window = {
    localStorage: { getItem: () => null, setItem: () => {} },
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as any).document = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

function renderPanel(): MiniRenderer {
  globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => snapshotBody })) as any;
  return new MiniRenderer(YapaSection, { sessionId: 'session-panel', t });
}

const baseSnapshot = {
  version: '1.2.3',
  sync: { state: 'disabled', configured: false },
  scopeKnown: true,
  tasksEnabled: true,
  tasksKnown: true,
  scope: { collection: 'project-test', localOnly: false, ambiguous: false },
  claimed: { total: 0, tasks: [] },
  open: { total: 0, tasks: [] },
  refreshedAt: 1_000_000_000,
};

describe('client Session panel rendering', () => {
  it('shows no flow, cross-project or session lineage sections, even from an older Host that sends them', async () => {
    snapshotBody = {
      ...baseSnapshot,
      flow: { windowDays: 7, generatedAt: Date.now() },
      portfolio: { windowDays: 7, generatedAt: Date.now(), total: 1, collections: [{ collection: 'project-beta' }] },
      lineage: { sessions: ['session-panel'], total: 1, tasks: [{ id: 'old-1', title: 'Lineage task', status: 'complete' }] },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes('No open tasks'));
    const text = textOf(panel.tree);
    expect(text).not.toContain('Flow (last 7d)');
    expect(text).not.toContain('Cross-project flow');
    expect(text).not.toContain('project-beta');
    expect(text).not.toContain('Session lineage');
    expect(text).not.toContain('Lineage task');
  });

  it('shows the tasks-unavailable notice when task reads failed', async () => {
    snapshotBody = { ...baseSnapshot, tasksKnown: false };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.unavailable')));
    expect(textOf(panel.tree)).toContain(t('tasks.unavailable'));
  });

  it('labels the claimed count with only this session\'s claims, not the Host total', async () => {
    snapshotBody = {
      ...baseSnapshot,
      claimed: {
        total: 7,
        tasks: [
          {
            id: 'mine-1', title: 'Mine claim', status: 'in_progress', priority: 'high',
            claim: { kind: 'mine', mine: true, shared: true, user: 'tester', session: 'session-panel' },
          },
          {
            id: 'foreign-1', title: 'Foreign claim', status: 'in_progress', priority: 'high',
            claim: { kind: 'other', mine: false, shared: true, user: 'tester', session: 'other-session' },
          },
        ],
      },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.claimedCount', { count: 1 })));
    const text = textOf(panel.tree);
    expect(text).toContain(t('tasks.claimedCount', { count: 1 }));
    expect(text).not.toContain(t('tasks.claimedCount', { count: 7 }));
    expect(text).toContain('Mine claim');
    expect(text).not.toContain('Foreign claim');
  });

  const page = (entries: any[], extra: Record<string, any> = {}) => ({
    total: entries.length,
    taskCount: entries.reduce((n: number, e: any) => n + 1 + (e.children?.length ?? 0), 0),
    page: 1, pageSize: 15, pages: 1, entries, ...extra,
  });

  it('shows Needs a person and Other open tasks, with a parent entry and its children inline (vuldin-913)', async () => {
    snapshotBody = {
      ...baseSnapshot,
      lists: {
        needsHuman: page([{ task: { id: 'blocked-1', title: 'Blocked child', status: 'blocked', parentId: 'parent-1' } }]),
        others: page([
          {
            task: { id: 'parent-1', title: 'Parent workstream', status: 'pending', priority: 'critical', program: true },
            children: [
              { id: 'child-a', title: 'Child A', status: 'pending', parentId: 'parent-1' },
              { id: 'child-b', title: 'Child B', status: 'pending', parentId: 'parent-1' },
            ],
          },
          { task: { id: 'solo-1', title: 'Solo task', status: 'pending', priority: 'low' } },
        ]),
      },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.needsHumanCount', { count: 1 })));
    let text = textOf(panel.tree);
    expect(text).toContain(t('tasks.needsHumanCount', { count: 1 }));
    expect(text).not.toContain('Blocked child');
    expect(text).toContain(t('tasks.othersCount', { count: 4 }));
    expect(text).not.toContain('Parent tasks');
    expect(text).not.toContain('Proposed');
    // Both open-task lists start collapsed; each expands on its own.
    expect(text).not.toContain('Solo task');
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.needsHumanCount', { count: 1 })))!.props.onClick();
    text = textOf(panel.tree);
    expect(text).toContain('Blocked child');
    expect(text).not.toContain('Solo task');
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.othersCount', { count: 4 })))!.props.onClick();
    text = textOf(panel.tree);
    const order = ['Parent workstream', 'Child A', 'Child B', 'Solo task'].map(title => text.indexOf(title));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(findAll(panel.tree, node => node.props?.className === 'yapa-pager')).toHaveLength(0);
  });

  it('makes each task ID a button that opens the card, with no Expand link (vuldin-1157)', async () => {
    const mine = { kind: 'mine', mine: true, shared: true, user: 'tester', session: 'session-task-id' };
    snapshotBody = {
      ...baseSnapshot,
      claimed: {
        total: 1,
        tasks: [{ id: 'claimed-1', title: 'Claimed work', status: 'in_progress', priority: 'high', claim: mine }],
      },
      lists: {
        needsHuman: page([{ task: { id: 'blocked-1', title: 'Blocked task', status: 'blocked' } }]),
        others: page([{ task: { id: 'solo-1', title: 'Solo task', status: 'pending', priority: 'low' } }]),
      },
    };
    const pending: Array<() => void> = [];
    const open = vi.fn(() => new Promise<void>(resolve => { pending.push(resolve); }));
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => snapshotBody })) as any;
    const panel = new MiniRenderer(YapaSection, { sessionId: 'session-task-id', t, taskActions: { open } });
    await until(() => textOf(panel.tree).includes(t('tasks.claimedCount', { count: 1 })));
    for (const heading of [t('tasks.needsHumanCount', { count: 1 }), t('tasks.othersCount', { count: 1 })]) {
      findAll(panel.tree, node => node.type === 'button' && textOf(node) === heading)[0].props.onClick();
    }
    const idButtons = () => findAll(panel.tree, node =>
      node.type === 'button' && String(node.props.className ?? '').includes('yapa-task-id-button'));
    expect(textOf(panel.tree)).not.toContain('Expand');
    expect(findAll(panel.tree, node => node.props?.className === 'yapa-task-action')).toHaveLength(0);
    expect(idButtons().map(textOf)).toEqual(['claimed-1', 'blocked-1', 'solo-1']);
    for (const button of idButtons()) {
      const id = textOf(button);
      expect(button.props.type).toBe('button');
      expect(button.props['aria-label']).toBe(t('tasks.start.openTitle', { id }));
      expect(button.props.title).toBe(t('tasks.start.openTitle', { id }));
    }
    // Claimed and parent rows keep their claim text beside the ID button.
    expect(findAll(panel.tree, node => node.props?.className === 'yapa-task-claim').length).toBeGreaterThan(0);

    idButtons()[0].props.onClick();
    await until(() => open.mock.calls.length === 1);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ id: 'claimed-1' }),
      collection: 'project-test',
      currentSessionId: 'session-task-id',
    }));
    // While the first open is pending, the ID buttons are disabled and a
    // second click cannot trigger another open.
    expect(idButtons().every(button => button.props.disabled)).toBe(true);
    idButtons()[1].props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(open).toHaveBeenCalledTimes(1);
    pending.shift()!();
    await until(() => idButtons().every(button => !button.props.disabled));
    idButtons()[2].props.onClick();
    await until(() => open.mock.calls.length === 2);
    expect(open.mock.calls[1][0].task.id).toBe('solo-1');
    pending.shift()?.();
  });

  it('keeps a claimed child in the Claimed section, above Needs a person, while its parent stays in the list', async () => {
    const mine = { kind: 'mine', mine: true, shared: true, user: 'tester', session: 'session-panel' };
    snapshotBody = {
      ...baseSnapshot,
      claimed: { total: 1, tasks: [{ id: 'child-claimed', title: 'Claimed child', status: 'in_progress', priority: 'high', parentId: 'parent-1', claim: mine }] },
      lists: {
        needsHuman: page([{ task: { id: 'blocked-2', title: 'Waiting on a person', status: 'blocked' } }]),
        others: page([{
          task: { id: 'parent-1', title: 'Selected parent', status: 'pending', priority: 'high', program: true },
          children: [{ id: 'child-pending', title: 'Pending child', status: 'pending', parentId: 'parent-1' }],
        }]),
      },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.claimedCount', { count: 1 })));
    let text = textOf(panel.tree);
    expect(text).toContain('Claimed child');
    expect(text).toContain(t('tasks.othersCount', { count: 2 }));
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.needsHumanCount', { count: 1 })))!.props.onClick();
    text = textOf(panel.tree);
    const order = [
      t('tasks.claimedCount', { count: 1 }),
      'Claimed child',
      t('tasks.needsHumanCount', { count: 1 }),
      'Waiting on a person',
      t('tasks.othersCount', { count: 2 }),
    ].map(part => text.indexOf(part));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('pages a list: shows where it is and fetches the next page from the Host', async () => {
    const entries = Array.from({ length: 15 }, (_, i) => ({ task: { id: `t-${i}`, title: `Task ${i}`, status: 'pending' } }));
    snapshotBody = {
      ...baseSnapshot,
      lists: { needsHuman: page([]), others: { ...page(entries), total: 40, taskCount: 40, pages: 3 } },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.othersCount', { count: 40 })));
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.othersCount', { count: 40 })))!.props.onClick();
    expect(textOf(panel.tree)).toContain(t('tasks.pageOf', { page: 1, pages: 3 }));
    const fetchMock = globalThis.fetch as any;
    expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('othersPage=1');
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node) === t('tasks.nextPage'))!.props.onClick();
    await until(() => String(fetchMock.mock.calls.at(-1)[0]).includes('othersPage=2'));
    expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('pageSize=15');
  });

  it('shows Retry after a failed status request and recovers when retried', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return { ok: false, json: async () => ({}) };
      return { ok: true, json: async () => ({ ...baseSnapshot }) };
    }) as any;
    const panel = new MiniRenderer(YapaSection, { sessionId: 'session-retry', t });
    await until(() => textOf(panel.tree).includes(t('retry')));
    expect(textOf(panel.tree)).toContain(t('unavailable'));
    const retry = findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('retry')))!;
    retry.props.onClick();
    await until(() => textOf(panel.tree).includes(t('status.version')));
    expect(calls).toBe(2);
    expect(textOf(panel.tree)).not.toContain(t('unavailable'));
  });

  describe('project spec action', () => {
    function routeFetch(spec: () => Promise<any>): string[] {
      const urls: string[] = [];
      globalThis.fetch = vi.fn(async (url: string) => {
        urls.push(url);
        if (url.startsWith('api/yapa.spec?')) return spec();
        return { ok: true, json: async () => ({ ...baseSnapshot }) };
      }) as any;
      return urls;
    }
    const specButton = (tree: Node): VNode | undefined => findAll(tree, node =>
      node.type === 'button' && node.props.title === t('spec.openTitle', { collection: 'project-test' }))[0];

    it('opens the active spec for the session collection above the composer and hides it again', async () => {
      const urls = routeFetch(async () => ({
        ok: true,
        json: async () => ({
          spec: {
            revision: 'spec-rev-abc',
            sequence: 3,
            content: '# Test spec\n\nYAPA-SCOPE-1: stay small.',
            clauses: [{ id: 'YAPA-SCOPE-1', title: 'Scope', authority: 'owner', body: 'stay small.' }],
          },
        }),
      }));
      const panel = new MiniRenderer(YapaSection, { sessionId: 'session-spec-open', t });
      const dock = new MiniRenderer(YapaSpecViewDock, { sessionId: 'session-spec-open', t });
      await until(() => !!specButton(panel.tree));
      expect(textOf(panel.tree)).toContain(t('status.spec'));
      expect(dock.tree).toBeNull();

      specButton(panel.tree)!.props.onClick();
      await until(() => textOf(specButton(panel.tree)!) === t('spec.hide'));
      expect(urls).toContain('api/yapa.spec?collection=project-test');
      const text = textOf(dock.tree);
      expect(text).toContain(t('spec.title', { collection: 'project-test' }));
      expect(text).toContain('Revision #3 (spec-rev-abc)');
      expect(text).toContain('1 clauses');
      expect(text).toContain('YAPA-SCOPE-1: stay small.');

      specButton(panel.tree)!.props.onClick();
      expect(dock.tree).toBeNull();
      expect(textOf(specButton(panel.tree)!)).toBe(t('spec.open'));
    });

    it('edits the spec, saves it as a new revision, and keeps an unsaved edit until the person confirms', async () => {
      const spec = {
        revision: 'spec-rev-one', sequence: 1,
        content: '# Test spec\n\n### SCOPE-2 — Silence {authority=human-only}\nOriginal **rule**.',
      };
      const saved = { ...spec, revision: 'spec-rev-two', sequence: 2, content: `${spec.content}\nEdited.` };
      const posts: any[] = [];
      let saveResponse: () => any = () => ({
        ok: true, json: async () => ({ revision: 'spec-rev-two', sequence: 2, rechecked: 0, spec: saved }),
      });
      globalThis.fetch = vi.fn(async (url: string, init?: any) => {
        if (url === 'api/yapa.spec-edit') {
          posts.push(JSON.parse(init.body));
          return saveResponse();
        }
        if (url.startsWith('api/yapa.spec?')) return { ok: true, json: async () => ({ spec }) };
        return { ok: true, json: async () => ({ ...baseSnapshot }) };
      }) as any;
      const confirm = vi.fn(() => false);
      bundleWindow.confirm = confirm;
      const panel = new MiniRenderer(YapaSection, { sessionId: 'session-spec-edit', t });
      const dock = new MiniRenderer(YapaSpecViewDock, { sessionId: 'session-spec-edit', t });
      await until(() => !!specButton(panel.tree));
      specButton(panel.tree)!.props.onClick();
      await until(() => dock.tree !== null);

      // Rendered view: the authority marker is a badge, emphasis is an element.
      expect(findAll(dock.tree, node => node.type === 'strong').map(textOf)).toEqual(['rule']);
      expect(findAll(dock.tree, node => node.props.className === 'yapa-md-authority').map(textOf)).toEqual(['human-only']);

      const button = (label: string) => findAll(dock.tree, node => node.type === 'button' && textOf(node) === label)[0];
      button(t('spec.editMode')).props.onClick();
      const editor = () => findAll(dock.tree, node => node.type === 'textarea')[0];
      expect(editor().props.value).toBe(spec.content);
      editor().props.onChange({ target: { value: `${spec.content}\nEdited.` } });
      expect(textOf(dock.tree)).toContain(t('spec.unsaved'));

      // Toggling back to View previews the unsaved draft.
      button(t('spec.viewMode')).props.onClick();
      expect(textOf(dock.tree)).toContain('Edited.');
      expect(textOf(dock.tree)).toContain(t('spec.unsaved'));

      // Close and Hide ask first; declining keeps the edit.
      button(t('spec.close')).props.onClick();
      specButton(panel.tree)!.props.onClick();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(dock.tree).not.toBeNull();
      expect(textOf(dock.tree)).toContain('Edited.');

      // A stale save is refused and the edit stays.
      saveResponse = () => ({
        ok: false,
        json: async () => ({ code: 'spec_revision_stale', message: 'The spec changed after you started editing.' }),
      });
      button(t('spec.save')).props.onClick();
      await until(() => textOf(dock.tree).includes('The spec changed after you started editing.'));
      expect(textOf(dock.tree)).toContain(t('spec.unsaved'));

      saveResponse = () => ({
        ok: true, json: async () => ({ revision: 'spec-rev-two', sequence: 2, rechecked: 0, spec: saved }),
      });
      button(t('spec.save')).props.onClick();
      await until(() => textOf(dock.tree).includes('Revision #2 (spec-rev-two)'));
      expect(posts.at(-1)).toEqual({
        collection: 'project-test', expectedRevision: 'spec-rev-one', content: `${spec.content}\nEdited.`,
      });
      expect(textOf(dock.tree)).not.toContain(t('spec.unsaved'));
      expect(textOf(dock.tree)).toContain(t('spec.savedSequence', { sequence: 2, revision: 'spec-rev-two', rechecked: 0 }));

      // With nothing unsaved, Close needs no confirmation.
      button(t('spec.close')).props.onClick();
      expect(dock.tree).toBeNull();
      expect(confirm).toHaveBeenCalledTimes(2);
      delete bundleWindow.confirm;
    });

    it('shows a clear message when the collection has no active spec', async () => {
      routeFetch(async () => ({ ok: true, json: async () => ({ spec: null }) }));
      const panel = new MiniRenderer(YapaSection, { sessionId: 'session-spec-none', t });
      const dock = new MiniRenderer(YapaSpecViewDock, { sessionId: 'session-spec-none', t });
      await until(() => !!specButton(panel.tree));
      specButton(panel.tree)!.props.onClick();
      await until(() => textOf(panel.tree).includes(t('spec.none', { collection: 'project-test' })));
      expect(dock.tree).toBeNull();
      expect(textOf(specButton(panel.tree)!)).toBe(t('spec.open'));
    });

    it('names the failure when the spec cannot be read', async () => {
      routeFetch(async () => ({ ok: false, json: async () => ({ code: 'spec_error', message: 'store locked' }) }));
      const panel = new MiniRenderer(YapaSection, { sessionId: 'session-spec-fail', t });
      await until(() => !!specButton(panel.tree));
      specButton(panel.tree)!.props.onClick();
      await until(() => textOf(panel.tree).includes('store locked'));
      expect(textOf(panel.tree)).toContain(t('spec.failed', { collection: 'project-test', error: 'store locked' }));
    });

    it('offers no spec action when the scope is ambiguous or unknown', async () => {
      snapshotBody = { ...baseSnapshot, scope: { collection: 'project-test', localOnly: false, ambiguous: true } };
      const ambiguous = renderPanel();
      await until(() => textOf(ambiguous.tree).includes(t('status.collection')));
      expect(specButton(ambiguous.tree)).toBeUndefined();

      snapshotBody = { ...baseSnapshot, scopeKnown: false };
      const unknown = renderPanel();
      await until(() => textOf(unknown.tree).includes(t('status.collection')));
      expect(textOf(unknown.tree)).not.toContain(t('status.spec'));
    });
  });
});

describe('task card for a spec-change request', () => {
  it('shows the pending spec proposal as the same before/after diff view as the proposal card', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const proposal = {
      id: 'spec-proposal-1', requestId: 'request-1', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2.',
      before: 'old\nbody', after: 'new\nbody',
    };
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, action: 'reject' }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'old\nbody' } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-1', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    await taskActions.open({ task, collection: 'project-test', currentSessionId: 'session-task-spec' });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId: 'session-task-spec', t, taskActions });
    await until(() => textOf(dock.tree).includes('Spec change waiting for your approval'));
    const text = textOf(dock.tree);
    expect(text).toContain("Spec change waiting for your approval: project-test's own spec");
    expect(text).toContain('spec-proposal-1 for request request-1.');
    expect(text).toContain('+1');
    expect(text).toContain('−1');
    expect(text).toContain('body');
    expect(text).not.toContain(t('tasks.spec.contentLabel'));
    expect(text).not.toContain(t('tasks.detail.acceptance'));

    const reject = findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Reject')[0];
    reject.props.onClick();
    await until(() => fetchMock.mock.calls.some(call =>
      String(call[0]) === 'api/yapa.spec-proposals' && (call[1] as any)?.method === 'POST'));
    const post = fetchMock.mock.calls.find(call =>
      String(call[0]) === 'api/yapa.spec-proposals' && (call[1] as any)?.method === 'POST')!;
    expect(String((post[1] as any).body)).toContain('"action":"reject"');
    expect(JSON.parse(String((post[1] as any).body)).session).toBe('session-task-spec');
  });

  it('shows a diff-style propose state for an open spec-change request with no pending proposal', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'vuldin-1124', title: "Revise project-yapa's spec: YAPA-SCOPE-1", status: 'pending',
      acceptance: 'A new spec revision resolves YAPA-SCOPE-1 and is active.',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['YAPA-SCOPE-1'],
        targetText: "project-yapa's own spec (YAPA product contract)",
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    await baseActions.open({ task, collection: 'project-yapa', currentSessionId: 'session-task-no-proposal' });
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const dock = new MiniRenderer(YapaTaskDock, { sessionId: 'session-task-no-proposal', t, taskActions });
    const summary = t('tasks.spec.noProposalSummary', {
      id: 'vuldin-1124', clauses: 'YAPA-SCOPE-1',
      target: "project-yapa's own spec (YAPA product contract)", revision: 'spec-rev-1',
    });
    await until(() => textOf(dock.tree).includes(summary));
    const text = textOf(dock.tree);
    expect(text).toContain(t('tasks.spec.requestTitle', { collection: 'project-yapa' }));
    expect(text).toContain('before: spec-rev-1 · after: not proposed yet');
    expect(text).toContain(t('tasks.spec.noProposalBody'));
    expect(text).not.toContain(t('tasks.detail.acceptance'));
    expect(text).not.toContain(t('tasks.spec.contentLabel'));
    expect(text).not.toContain('Spec change waiting for your approval');

    const propose = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.askPropose'))[0];
    propose.props.onClick();
    await until(() => notify.mock.calls.length === 1);
    expect(notify.mock.calls[0][0]).toBe('session-task-no-proposal');
    expect(notify.mock.calls[0][1]).toContain('vuldin-1124');
    expect(notify.mock.calls[0][1]).toContain('yapa_spec_propose');

    // The legacy human approval form stays reachable as a secondary path.
    const manual = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    manual.props.onClick();
    await until(() => textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    expect(textOf(dock.tree)).toContain(t('tasks.detail.acceptance'));
    const back = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.backToDiff'))[0];
    back.props.onClick();
    await until(() => !textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    expect(textOf(dock.tree)).toContain(summary);
  });

  it('shows the current wording of the affected spec sections without an agent', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const content = [
      '# Spec',
      '',
      '### YAPA-SCOPE-1 — Product scope {authority=human-only}',
      'YAPA provides durable tasks.',
      '',
      '### SCOPE-2 — Silence {authority=human-only}',
      'Silence is not permission.',
      '',
      '### YAPA-OTHER-1 — Other clause {authority=human-only}',
      'This clause is not named by the request.',
    ].join('\n');
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-active', content } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'vuldin-789', title: 'Revise project spec: YAPA-SCOPE-1, SCOPE-2', status: 'pending',
      notes: 'Raised while checking: let agents open spec-change requests directly.',
      specChangeRequest: { revisionId: 'spec-rev-old', clauses: ['YAPA-SCOPE-1', 'SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-current-sections';
    await taskActions.open({ task, collection: 'project-yapa', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('YAPA provides durable tasks.'));
    const text = textOf(dock.tree);
    expect(text).toContain('YAPA-SCOPE-1');
    expect(text).toContain('Product scope');
    expect(text).toContain('YAPA provides durable tasks.');
    expect(text).toContain('SCOPE-2');
    expect(text).toContain('Silence is not permission.');
    expect(text).toContain('YAPA-OTHER-1');
    expect(text).toContain('This clause is not named by the request.');
    expect(text).toContain(t('tasks.spec.sectionStatus.requested'));
    expect(text).toContain(t('tasks.spec.requestedChange', {
      notes: 'Raised while checking: let agents open spec-change requests directly.',
    }));
    expect(text).toContain(t('tasks.spec.staleRequest', { request: 'spec-rev-old', active: 'spec-rev-active' }));
    expect(text).toContain('before: spec-rev-active · after: not proposed yet');
    expect(text).not.toContain('there is no before/after diff to show');
  });

  it('shows the full spec diff for a pending proposal, including unchanged sections', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const before = [
      '# Spec',
      '',
      '### SCOPE-2 — Silence {authority=human-only}',
      'Silence is not permission.',
      '',
      '### YAPA-SCOPE-1 — Product scope {authority=human-only}',
      'YAPA provides tasks.',
    ].join('\n');
    const after = [
      '# Spec',
      '',
      '### SCOPE-2 — Silence {authority=human-only}',
      'Silence is not permission.',
      '',
      '### YAPA-SCOPE-1 — Product scope {authority=human-only}',
      'YAPA provides tasks and specs.',
    ].join('\n');
    const proposal = {
      id: 'spec-proposal-sections', requestId: 'request-sections', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: YAPA-SCOPE-1 (Product scope).',
      before, after,
    };
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-sections', title: 'Revise project spec: SCOPE-2, YAPA-SCOPE-1', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2', 'YAPA-SCOPE-1'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-section-diff';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('YAPA provides tasks and specs.'));
    const text = textOf(dock.tree);
    expect(text).toContain('YAPA-SCOPE-1');
    expect(text).toContain('YAPA provides tasks.');
    expect(text).toContain('YAPA provides tasks and specs.');
    expect(text).toContain('SCOPE-2');
    expect(text).toContain('Silence is not permission.');
    expect(text).toContain('+1');
    expect(text).toContain('−1');
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(1);
  });

  it('shows a proposal made in another session for the same request and acts on that session', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const before = '### SCOPE-2 — Silence {authority=human-only}\nSilence is not permission.';
    const after = '### SCOPE-2 — Silence {authority=human-only}\nSilence is expressly not permission.';
    const proposal = {
      id: 'spec-proposal-cross', requestId: 'request-cross', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2 (Silence).',
      before, after, sessionId: 'session-proposer',
    };
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      urls.push(String(url));
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, action: 'approve', revision: 'spec-rev-2' }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-2', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-cross', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-current';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Silence is expressly not permission.'));
    expect(urls).toContain('api/yapa.spec-proposals?request=request-cross');
    expect(textOf(dock.tree)).toContain(t('tasks.spec.staleProposal', { proposal: 'spec-rev-1', active: 'spec-rev-2' }));
    const approve = findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0];
    approve.props.onClick();
    await until(() => fetchMock.mock.calls.some(call =>
      String(call[0]) === 'api/yapa.spec-proposals' && (call[1] as any)?.method === 'POST'));
    const post = fetchMock.mock.calls.find(call =>
      String(call[0]) === 'api/yapa.spec-proposals' && (call[1] as any)?.method === 'POST')!;
    expect(JSON.parse(String((post[1] as any).body)).session).toBe('session-proposer');
    await until(() => notify.mock.calls.length === 1);
    expect(notify.mock.calls[0][0]).toBe('session-proposer');
  });

  it('keeps a displayed proposal when the proposals poll fails transiently', async () => {
    let poll: (() => void) | undefined;
    vi.stubGlobal('setInterval', (fn: () => void) => { poll = fn; return 1; });
    const before = '### SCOPE-2 — Silence {authority=human-only}\nSilence is not permission.';
    const after = '### SCOPE-2 — Silence {authority=human-only}\nSilence is explicitly reviewed.';
    const proposal = {
      id: 'spec-proposal-poll', requestId: 'request-poll', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2 (Silence).',
      before, after,
    };
    let proposalsOk = true;
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        if (!proposalsOk) return { ok: false, json: async () => ({ error: 'busy' }) };
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-poll', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-poll-failure';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Silence is explicitly reviewed.'));
    expect(poll).toBeTypeOf('function');
    proposalsOk = false;
    poll!();
    await until(() => fetchMock.mock.calls.filter(call =>
      String(call[0]).startsWith('api/yapa.spec-proposals?')).length >= 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    const text = textOf(dock.tree);
    expect(text).toContain('Silence is explicitly reviewed.');
    expect(text).toContain('Approve');
  });

  it('previews the diff live while the spec is edited manually', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const content = '### SCOPE-2 — Silence {authority=human-only}\nSilence is not permission.';
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-live-diff', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-live-diff';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Silence is not permission.'));
    const edit = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    edit.props.onClick();
    await until(() => textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    const textarea = findAll(dock.tree, node => node.type === 'textarea')[0];
    textarea.props.onChange({ target: { value: `${content}\nAn added rule.` } });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.diffPreviewTitle')));
    const text = textOf(dock.tree);
    expect(text).toContain('An added rule.');
    expect(text).toContain(t('tasks.spec.diffPreviewSummary', { revision: 'spec-rev-1' }));
  });

  it('shows the proposal once when the proposal dock already displays it', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const proposal = {
      id: 'spec-proposal-dup', requestId: 'request-dup', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2.',
      before: 'BEFORE_ONLY\nbody', after: 'AFTER_ONLY\nbody',
    };
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: proposal.before } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const sessionId = 'session-dock-dup';
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => proposalDock.tree !== null);

    const task = {
      id: 'request-dup', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const card = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const shown = t('tasks.spec.shownInDock', { id: proposal.id, request: proposal.requestId });
    await until(() => textOf(card.tree).includes(shown));
    const text = textOf(card.tree);
    expect(text).not.toContain('BEFORE_ONLY');
    expect(text).not.toContain('AFTER_ONLY');
    expect(text).not.toContain('Spec change waiting for your approval');
  });

  it('restores the task card when the proposal dock removes the proposal', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const proposal = {
      id: 'spec-proposal-drop', requestId: 'request-drop', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2.',
      before: 'BEFORE_ONLY\nbody', after: 'AFTER_ONLY\nbody',
    };
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: proposal.before } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const sessionId = 'session-dock-drop';
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => proposalDock.tree !== null);

    const task = {
      id: 'request-drop', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const card = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const shown = t('tasks.spec.shownInDock', { id: proposal.id, request: proposal.requestId });
    await until(() => textOf(card.tree).includes(shown));

    const proposalCard = findAll(proposalDock.tree, node =>
      typeof node.type === 'function' && typeof node.props?.onDone === 'function')[0];
    proposalCard.props.onDone(proposal.id);
    const summary = t('tasks.spec.noProposalSummary', {
      id: task.id, clauses: 'SCOPE-2', target: 'this project', revision: 'spec-rev-1',
    });
    await until(() => textOf(card.tree).includes(summary));
    const text = textOf(card.tree);
    expect(text).not.toContain(shown);
    expect(text).not.toContain('BEFORE_ONLY');
    expect(text).toContain(t('tasks.spec.askPropose'));
  });

  it('explains when the session cannot be asked to propose a revision', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-no-notify', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    await baseActions.open({ task, collection: 'project-test', currentSessionId: 'session-no-notify' });
    const taskActions = { ...baseActions, notify: undefined };
    const dock = new MiniRenderer(YapaTaskDock, { sessionId: 'session-no-notify', t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.askPropose')));
    const propose = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.askPropose'))[0];
    propose.props.onClick();
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposeUnavailable')));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.editManually'));
  });

  it('clears the manual form after a successful approval and reopens on the overview', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-manual-approve', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const approveSpec = vi.fn(async () => {});
    const taskActions = { ...baseActions, approveSpec };
    const sessionId = 'session-manual-approve';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const edit = () => findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    await until(() => !!edit());
    edit().props.onClick();
    await until(() => textOf(dock.tree).includes('Spec revision: spec-rev-1'));
    const approve = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.approve'))[0];
    expect(approve.props.disabled).toBe(false);
    approve.props.onClick();
    await until(() => approveSpec.mock.calls.length === 1);
    await until(() => dock.tree === null);

    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const summary = t('tasks.spec.noProposalSummary', {
      id: task.id, clauses: 'SCOPE-2', target: 'this project', revision: 'spec-rev-1',
    });
    await until(() => textOf(dock.tree).includes(summary));
    const reopened = textOf(dock.tree);
    expect(reopened).toContain(summary);
    expect(reopened).toContain(t('tasks.spec.askPropose'));
    expect(reopened).not.toContain(t('tasks.spec.contentLabel'));
  });

  it('keeps the diff-style state when the active spec cannot load and keeps the manual path', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: false, json: async () => ({ error: 'spec store unavailable' }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-load-failure', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], target: 'baseline' },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-load-failure';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const summary = t('tasks.spec.noProposalSummary', {
      id: task.id, clauses: 'SCOPE-2', target: 'the default spec every new project copies', revision: 'spec-rev-1',
    });
    await until(() => textOf(dock.tree).includes(summary));
    await until(() => textOf(dock.tree).includes(t('tasks.spec.loadFailed')));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.noProposalBodyUnavailable'));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.askPropose'));

    const edit = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    edit.props.onClick();
    await until(() => textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.loadFailed'));
    const approve = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.approve'))[0];
    expect(approve.props.disabled).toBe(true);
    const back = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.backToDiff'))[0];
    back.props.onClick();
    await until(() => !textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    expect(textOf(dock.tree)).toContain(summary);
  });

  it('keeps the manual form on approval failure and returns to the overview', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-approval-failure', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const approveSpec = vi.fn(async () => { throw new Error('Spec store rejected the revision'); });
    const taskActions = { ...baseActions, approveSpec };
    const sessionId = 'session-approval-failure';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const edit = () => findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    await until(() => !!edit());
    edit().props.onClick();
    await until(() => textOf(dock.tree).includes('Spec revision: spec-rev-1'));
    const approve = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.approve'))[0];
    expect(approve.props.disabled).toBe(false);
    approve.props.onClick();
    await until(() => textOf(dock.tree).includes('Spec store rejected the revision'));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.contentLabel'));
    const back = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.backToDiff'))[0];
    back.props.onClick();
    await until(() => !textOf(dock.tree).includes(t('tasks.spec.contentLabel')));
    const summary = t('tasks.spec.noProposalSummary', {
      id: task.id, clauses: 'SCOPE-2', target: 'this project', revision: 'spec-rev-1',
    });
    await until(() => textOf(dock.tree).includes(summary));
  });

  it('keeps the generic task card for a non-spec task', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ proposals: [] }) })) as any;
    const task = {
      id: 'normal-task', title: 'Normal task', status: 'pending',
      acceptance: 'Acceptance text for a normal task.',
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    await taskActions.open({ task, collection: 'project-test', currentSessionId: 'session-normal-task' });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId: 'session-normal-task', t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.start.question')));
    const text = textOf(dock.tree);
    expect(text).toContain(t('tasks.detail.acceptance'));
    expect(text).not.toContain(t('tasks.spec.requestTitle', { collection: 'project-test' }));
  });
});
