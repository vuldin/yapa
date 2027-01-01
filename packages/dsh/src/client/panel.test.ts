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
  taskListsKnown: true,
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

  it('keeps claimed tasks but shows an unavailable notice when the shared classification failed', async () => {
    snapshotBody = {
      ...baseSnapshot,
      taskListsKnown: false,
      claimed: {
        total: 1,
        tasks: [{
          id: 'claimed-1', title: 'Claimed work', status: 'in_progress', priority: 'high',
          claim: { kind: 'mine', mine: true, shared: true, user: 'tester', session: 'session-panel' },
        }],
      },
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.listsUnavailable')));
    const text = textOf(panel.tree);
    expect(text).toContain('Claimed work');
    expect(text).toContain(t('tasks.listsUnavailable'));
    expect(text).not.toContain(t('tasks.noOpen'));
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
    taskCount: entries.reduce((n: number, e: any) => n + (e.task.program ? 0 : 1) + (e.children?.length ?? 0), 0),
    page: 1, pageSize: 15, pages: 1, entries, ...extra,
  });
  const taskLists = (extra: Record<string, any> = {}) => ({
    needsHuman: page([]),
    ready: page([]),
    ...extra,
  });

  it('shows action sections with a parent entry and its children inline (vuldin-913)', async () => {
    snapshotBody = {
      ...baseSnapshot,
      lists: taskLists({
        needsHuman: page([{ task: { id: 'blocked-1', title: 'Blocked child', status: 'blocked', parentId: 'parent-1' } }]),
        ready: page([
          {
            task: { id: 'parent-1', title: 'Parent workstream', status: 'pending', priority: 'critical', program: true },
            children: [
              { id: 'child-a', title: 'Child A', status: 'pending', parentId: 'parent-1' },
              { id: 'child-b', title: 'Child B', status: 'pending', parentId: 'parent-1' },
            ],
          },
          { task: { id: 'solo-1', title: 'Solo task', status: 'pending', priority: 'low' } },
        ]),
      }),
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.needsHumanCount', { count: 1 })));
    let text = textOf(panel.tree);
    expect(text).toContain(t('tasks.needsHumanCount', { count: 1 }));
    expect(text).not.toContain('Blocked child');
    expect(text).toContain(t('tasks.readyCount', { count: 3 }));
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
      .find(node => textOf(node).includes(t('tasks.readyCount', { count: 3 })))!.props.onClick();
    text = textOf(panel.tree);
    const order = ['Parent workstream', 'Child A', 'Child B', 'Solo task'].map(title => text.indexOf(title));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(findAll(panel.tree, node => node.props?.className === 'yapa-pager')).toHaveLength(0);
  });

  it('shows the two action lists, marks auto-tagged ready tasks, and names an agent-side wait', async () => {
    snapshotBody = {
      ...baseSnapshot,
      lists: taskLists({
        needsHuman: page([{ task: { id: 'human-1', title: 'Human task', status: 'ready', tags: ['needs-human'] } }]),
        ready: page([{
          task: {
            id: 'auto-1', title: 'Unattended task', status: 'ready', tags: ['auto'],
            waitReason: 'waiting on an agent gate',
          },
        }]),
      }),
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.readyCount', { count: 1 })));
    const headings = [
      t('tasks.needsHumanCount', { count: 1 }),
      t('tasks.readyCount', { count: 1 }),
    ];
    const text = textOf(panel.tree);
    const order = headings.map(heading => text.indexOf(heading));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(findAll(panel.tree, node => node.props?.className === 'yapa-task-auto')).toHaveLength(0);
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.readyCount', { count: 1 })))!.props.onClick();
    const badges = findAll(panel.tree, node => node.props?.className === 'yapa-task-auto');
    expect(badges).toHaveLength(1);
    expect(textOf(badges[0])).toBe(t('tasks.autoBadge'));
    expect(textOf(panel.tree)).toContain('Unattended task');
    expect(textOf(panel.tree)).toContain(t('tasks.waiting', { reason: 'waiting on an agent gate' }));
  });

  it('fills every lifecycle stage up to the current one next to the ID', async () => {
    snapshotBody = {
      ...baseSnapshot,
      lists: taskLists({
        ready: page([
          { task: { id: 'intake-1', title: 'Intake task', status: 'intake' } },
          { task: { id: 'ready-1', title: 'Ready task', status: 'ready', tags: ['auto'] } },
          { task: { id: 'progress-1', title: 'In-progress task', status: 'in_progress' } },
          { task: { id: 'verify-1', title: 'Verifying task', status: 'verifying' } },
        ]),
      }),
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.readyCount', { count: 4 })));
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.readyCount', { count: 4 })))!.props.onClick();
    const stages = findAll(panel.tree, node => node.props?.className === 'yapa-task-stages');
    expect(stages).toHaveLength(4);
    expect(stages.map(textOf)).toEqual(['◼□□□', '◼◼□□', '◼◼◼□', '◼◼◼◼']);
    expect(stages.map(node => node.props['aria-label'])).toEqual([
      t('tasks.stageAria', { stage: t('taskStatus.intake'), position: 1 }),
      t('tasks.stageAria', { stage: t('taskStatus.ready'), position: 2 }),
      t('tasks.stageAria', { stage: t('taskStatus.in_progress'), position: 3 }),
      t('tasks.stageAria', { stage: t('taskStatus.verifying'), position: 4 }),
    ]);
    const stageClasses = [
      ['yapa-task-stage yapa-task-stage-current', 'yapa-task-stage', 'yapa-task-stage', 'yapa-task-stage'],
      ['yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-current', 'yapa-task-stage', 'yapa-task-stage'],
      ['yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-current', 'yapa-task-stage'],
      ['yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-filled', 'yapa-task-stage yapa-task-stage-current'],
    ];
    expect(stages.map(stage => findAll(stage, node =>
      typeof node.props?.className === 'string'
      && node.props.className.split(' ').includes('yapa-task-stage'))
      .map(node => node.props.className))).toEqual(stageClasses);
    const readyCell = findAll(panel.tree, node =>
      node.props?.className === 'yapa-task-id-cell' && textOf(node).startsWith('ready-1'))[0];
    expect(textOf(readyCell)).toBe(`ready-1◼◼□□${t('tasks.autoBadge')}`);
  });

  it('makes each task ID a button that opens the card, with no Expand link (vuldin-1157)', async () => {
    const mine = { kind: 'mine', mine: true, shared: true, user: 'tester', session: 'session-task-id' };
    snapshotBody = {
      ...baseSnapshot,
      claimed: {
        total: 1,
        tasks: [{ id: 'claimed-1', title: 'Claimed work', status: 'in_progress', priority: 'high', claim: mine }],
      },
      lists: taskLists({
        needsHuman: page([{ task: { id: 'blocked-1', title: 'Blocked task', status: 'blocked' } }]),
        ready: page([{ task: { id: 'solo-1', title: 'Solo task', status: 'pending', priority: 'low' } }]),
      }),
    };
    const pending: Array<() => void> = [];
    const open = vi.fn(() => new Promise<void>(resolve => { pending.push(resolve); }));
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => snapshotBody })) as any;
    const panel = new MiniRenderer(YapaSection, { sessionId: 'session-task-id', t, taskActions: { open } });
    await until(() => textOf(panel.tree).includes(t('tasks.claimedCount', { count: 1 })));
    for (const heading of [t('tasks.needsHumanCount', { count: 1 }), t('tasks.readyCount', { count: 1 })]) {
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
      lists: taskLists({
        needsHuman: page([{ task: { id: 'blocked-2', title: 'Waiting on a person', status: 'blocked' } }]),
        ready: page([{
          task: { id: 'parent-1', title: 'Selected parent', status: 'pending', priority: 'high', program: true },
          children: [{ id: 'child-pending', title: 'Pending child', status: 'pending', parentId: 'parent-1' }],
        }]),
      }),
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.claimedCount', { count: 1 })));
    let text = textOf(panel.tree);
    expect(text).toContain('Claimed child');
    expect(text).toContain(t('tasks.parentOf', { parent: 'parent-1: Selected parent' }));
    expect(text).toContain(t('tasks.readyCount', { count: 1 }));
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.needsHumanCount', { count: 1 })))!.props.onClick();
    text = textOf(panel.tree);
    const order = [
      t('tasks.claimedCount', { count: 1 }),
      'Claimed child',
      t('tasks.needsHumanCount', { count: 1 }),
      'Waiting on a person',
      t('tasks.readyCount', { count: 1 }),
    ].map(part => text.indexOf(part));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('pages a list: shows where it is and fetches the next page from the Host', async () => {
    const entries = Array.from({ length: 15 }, (_, i) => ({ task: { id: `t-${i}`, title: `Task ${i}`, status: 'pending' } }));
    snapshotBody = {
      ...baseSnapshot,
      lists: taskLists({ ready: { ...page(entries), total: 40, taskCount: 40, pages: 3 } }),
    };
    const panel = renderPanel();
    await until(() => textOf(panel.tree).includes(t('tasks.readyCount', { count: 40 })));
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node).includes(t('tasks.readyCount', { count: 40 })))!.props.onClick();
    expect(textOf(panel.tree)).toContain(t('tasks.pageOf', { page: 1, pages: 3 }));
    const fetchMock = globalThis.fetch as any;
    expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('readyPage=1');
    findAll(panel.tree, node => node.type === 'button')
      .find(node => textOf(node) === t('tasks.nextPage'))!.props.onClick();
    await until(() => String(fetchMock.mock.calls.at(-1)[0]).includes('readyPage=2'));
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

    const batchTask = (id: string) => ({
      id,
      title: "Spec-change batch: project-test's own spec",
      status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1',
        clauses: ['YAPA-SCOPE-1'],
        target: 'project:project-test',
      },
      specChangeBatch: {
        target: 'project:project-test',
        state: 'collecting',
        briefVersion: 1,
        briefText: 'Change goal: show the batch link.',
        items: [{ id: 'item-1', clauses: ['YAPA-SCOPE-1'], goal: 'Show the batch link', waitingTaskIds: [] }],
      },
    });

    it('shows the open batch id as a Changes link beside Open and opens that batch card', async () => {
      const batch = batchTask('batch-42');
      snapshotBody = { ...baseSnapshot, specChangeBatch: batch };
      const open = vi.fn(async () => {});
      globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => snapshotBody })) as any;
      const panel = new MiniRenderer(YapaSection, {
        sessionId: 'session-spec-changes', t, taskActions: { open },
      });
      await until(() => textOf(panel.tree).includes(batch.id));
      const rowValue = findAll(panel.tree, node => node.props?.className === 'yapa-spec-row-value')[0];
      const rowText = textOf(rowValue);
      expect(rowText).toContain(t('spec.open'));
      expect(rowText).toContain(t('spec.changesLabel'));
      expect(rowText.indexOf(t('spec.open'))).toBeLessThan(rowText.indexOf(t('spec.changesLabel')));
      expect(rowText.indexOf(t('spec.changesLabel'))).toBeLessThan(rowText.indexOf(batch.id));

      const link = findAll(panel.tree, node =>
        node.type === 'button' && String(node.props.className ?? '').includes('yapa-spec-changes-id'))[0];
      expect(textOf(link)).toBe(batch.id);
      expect(link.props.title).toBe(t('spec.changesTitle', { id: batch.id }));
      expect(link.props['aria-label']).toBe(t('spec.changesTitle', { id: batch.id }));
      link.props.onClick();
      await until(() => open.mock.calls.length === 1);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({
        task: expect.objectContaining({
          id: batch.id,
          specChangeRequest: expect.objectContaining({ target: 'project:project-test' }),
        }),
        collection: 'project-test',
        currentSessionId: 'session-spec-changes',
      }));
    });

    it('hides the Changes link when there is no live batch or tasks are disabled', async () => {
      snapshotBody = { ...baseSnapshot };
      const none = renderPanel();
      await until(() => !!specButton(none.tree));
      expect(textOf(none.tree)).not.toContain(t('spec.changesLabel'));

      snapshotBody = { ...baseSnapshot, tasksEnabled: false, specChangeBatch: batchTask('batch-off') };
      const off = renderPanel();
      await until(() => textOf(off.tree).includes(t('status.spec')));
      expect(textOf(off.tree)).not.toContain(t('spec.changesLabel'));
    });

    it('hides the Changes link for a foreign-target batch or without a resolved scope', async () => {
      const foreign = {
        ...batchTask('batch-foreign'),
        specChangeBatch: { ...batchTask('batch-foreign').specChangeBatch, target: 'project:other' },
      };
      snapshotBody = { ...baseSnapshot, specChangeBatch: foreign };
      const mismatched = renderPanel();
      await until(() => textOf(mismatched.tree).includes(t('status.spec')));
      expect(textOf(mismatched.tree)).not.toContain(t('spec.changesLabel'));

      snapshotBody = { ...baseSnapshot, scopeKnown: false, scope: undefined, specChangeBatch: batchTask('batch-no-scope') };
      const noScope = renderPanel();
      await until(() => textOf(noScope.tree).includes(t('status.collection')));
      expect(textOf(noScope.tree)).not.toContain(t('status.spec'));
      expect(textOf(noScope.tree)).not.toContain(t('spec.changesLabel'));
    });

    it('follows a replaced batch task on the next status refresh without a reload', async () => {
      let current = { ...baseSnapshot, specChangeBatch: batchTask('batch-old') };
      globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => current })) as any;
      const originalSetInterval = bundleWindow.setInterval;
      const callbacks: Array<() => void> = [];
      bundleWindow.setInterval = (fn: () => void) => {
        callbacks.push(fn);
        return callbacks.length;
      };
      try {
        const panel = new MiniRenderer(YapaSection, { sessionId: 'session-spec-refresh', t });
        await until(() => textOf(panel.tree).includes('batch-old'));
        current = { ...baseSnapshot, specChangeBatch: batchTask('batch-new') };
        expect(callbacks.length).toBeGreaterThan(0);
        for (const callback of callbacks) callback();
        await until(() => textOf(panel.tree).includes('batch-new'));
        expect(textOf(panel.tree)).not.toContain('batch-old');
      } finally {
        bundleWindow.setInterval = originalSetInterval;
      }
    });
  });
});

describe('task card for a spec-change request', () => {
  it('shows the batch change items and generates View Diff on the host without asking an agent', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const briefText = 'Change goal: revise the batch.\n\nDetails: cover both clauses.';
    const before = '# Spec\n\n### SCOPE-2 — Silence {authority=human-only}\nSilence.\n';
    const after = '# Spec\n\n### SCOPE-2 — Silence {authority=human-only}\nNew silence.\n';
    const generatedProposal = {
      id: 'spec-proposal-batch', requestId: 'batch-card', collection: 'project-test',
      target: 'project:project-test', parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2.',
      before, after, sessionId: 'session-batch-card',
    };
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url) === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, briefVersion: 4 }) };
      }
      if (String(url) === 'api/yapa.task-spec-diff' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ proposal: generatedProposal }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: '### SCOPE-2 — Silence {authority=human-only}\nSilence.' } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'batch-card', title: "Spec-change batch: project-test's own spec", status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2', 'YAPA-SCOPE-1'], proposedChange: briefText,
        target: 'project:project-test',
      },
      specChangeBatch: {
        target: 'project:project-test', state: 'collecting', briefVersion: 3, briefText,
        items: [
          {
            id: 'item-1', clauses: ['SCOPE-2'], goal: 'Clarify scope', details: 'Make scope explicit.',
            waitingTaskIds: ['tester-9'], disposition: 'open',
          },
          {
            id: 'item-2', clauses: ['YAPA-SCOPE-1'], goal: 'Extend product scope',
            waitingTaskIds: [], disposition: 'open',
          },
          {
            id: 'item-3', clauses: ['YAPA-SPECS-2'], goal: 'Withdrawn need', details: 'No longer in this batch.',
            waitingTaskIds: ['tester-10'], disposition: 'withdrawn',
          },
          {
            id: 'item-4', clauses: ['YAPA-SPECS-1'], goal: 'Rejected need', details: 'Declined for this batch.',
            waitingTaskIds: ['tester-11'], disposition: 'rejected',
          },
        ],
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-batch-card';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.batchItemsHeading')));
    const initial = textOf(dock.tree);
    expect(initial).toContain('Clarify scope');
    expect(initial).toContain('Make scope explicit.');
    expect(initial).toContain('Extend product scope');
    expect(initial).toContain('SCOPE-2');
    expect(initial).toContain('tester-9');
    expect(initial).not.toContain('Withdrawn need');
    expect(initial).not.toContain('tester-10');
    expect(initial).not.toContain('Rejected need');
    expect(initial).not.toContain('tester-11');
    expect(initial).not.toContain('YAPA-SPECS-2');
    expect(initial).toContain('with 2 change item(s)');
    expect(initial).toContain(t('tasks.spec.briefLabel'));
    expect(initial).not.toContain('Silence.');
    const textarea = findAll(dock.tree, node => node.type === 'textarea')[0];
    expect(textarea.props.value).toBe(briefText);
    textarea.props.onChange({ target: { value: 'Change goal: revise the batch.\n\nDetails: cover both clauses clearly.' } });
    await until(() => String(findAll(dock.tree, node => node.type === 'textarea')[0].props.value).includes('clearly'));
    const view = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0];
    view.props.onClick();
    await until(() => fetchMock.mock.calls.some(call =>
      String(call[0]) === 'api/yapa.task-spec-diff' && (call[1] as any)?.method === 'POST'));
    await until(() => textOf(dock.tree).includes('New silence.'));
    expect(notify).not.toHaveBeenCalled();
    const saveCall = fetchMock.mock.calls.find(call =>
      String(call[0]) === 'api/yapa.task-spec-change' && (call[1] as any)?.method === 'POST');
    expect(JSON.parse(String((saveCall![1] as any).body))).toMatchObject({
      taskId: 'batch-card',
      collection: 'project-test',
      proposedChange: 'Change goal: revise the batch.\n\nDetails: cover both clauses clearly.',
      expectedVersion: 3,
    });
  });

  it('shows proposed-change details and reveals only the changed diff on View Diff', async () => {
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
    const after = before.replace('YAPA provides tasks.', 'YAPA provides tasks and specs.');
    const proposal = {
      id: 'spec-proposal-details', requestId: 'request-details', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: YAPA-SCOPE-1 (Product scope).',
      before, after,
    };
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url) === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-details', title: 'Revise project spec: SCOPE-2, YAPA-SCOPE-1', status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-0', clauses: ['SCOPE-2', 'YAPA-SCOPE-1'],
        proposedChange: 'Change goal: widen product scope.\n\nDetails: cover configurable waits.',
      },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-details';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    await until(() => textOf(dock.tree).includes('before: spec-rev-1'));
    const initial = textOf(dock.tree);
    const editor = findAll(dock.tree, node => node.type === 'textarea')[0];
    expect(editor.props.value).toBe(task.specChangeRequest.proposedChange);
    expect(initial).toContain(t('tasks.spec.viewDiff'));
    expect(initial).toContain(t('tasks.spec.dismiss'));
    expect(initial).not.toContain('YAPA provides tasks and specs.');
    expect(initial).not.toContain('Silence is not permission.');

    const view = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0];
    view.props.onClick();
    await until(() => textOf(dock.tree).includes('YAPA provides tasks and specs.'));
    const diff = textOf(dock.tree);
    expect(diff).toContain('YAPA-SCOPE-1');
    expect(diff).toContain('YAPA provides tasks.');
    expect(diff).not.toContain('Silence is not permission.');
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Reject')).toHaveLength(1);
  });

  it('saves edited proposed-change text and asks this session to generate the diff', async () => {
    let poll: (() => void) | undefined;
    vi.stubGlobal('setInterval', (fn: () => void) => { poll = fn; return 1; });
    const before = '### SCOPE-2 — Silence {authority=human-only}\nSilence is not permission.';
    const after = '### SCOPE-2 — Silence {authority=human-only}\nSilence is explicitly reviewed.';
    const proposal = {
      id: 'spec-proposal-generated', requestId: 'request-generate', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2 (Silence).',
      before, after,
    };
    let proposals: any[] = [];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals }) };
      }
      if (String(url) === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-generate', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'],
        proposedChange: 'Change goal: clarify silence.\n\nDetails: say silence is expressly reviewed.',
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-generate';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    const textarea = findAll(dock.tree, node => node.type === 'textarea')[0];
    expect(textarea.props.value).toBe(task.specChangeRequest.proposedChange);
    textarea.props.onChange({ target: { value: 'Change goal: clarify silence fully.\n\nDetails: add the reviewed wording.' } });
    await until(() => String(findAll(dock.tree, node => node.type === 'textarea')[0].props.value).includes('clarify silence fully'));
    const view = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0];
    view.props.onClick();
    await until(() => notify.mock.calls.length === 1);
    const saveCall = fetchMock.mock.calls.find(call =>
      String(call[0]) === 'api/yapa.task-spec-change' && (call[1] as any)?.method === 'POST');
    expect(JSON.parse(String((saveCall![1] as any).body))).toMatchObject({
      taskId: 'request-generate',
      collection: 'project-test',
      proposedChange: 'Change goal: clarify silence fully.\n\nDetails: add the reviewed wording.',
    });
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    expect(notify.mock.calls[0][1]).toContain('clarify silence fully');
    expect(notify.mock.calls[0][1]).toContain('yapa_spec_propose');
    await until(() => textOf(dock.tree).includes(t('tasks.spec.generatingDiff')));
    proposals = [proposal];
    poll?.();
    await until(() => textOf(dock.tree).includes('Silence is explicitly reviewed.'));
    const diff = textOf(dock.tree);
    expect(diff).toContain('Silence is not permission.');
    expect(diff).not.toContain(t('tasks.spec.proposedChangeLabel'));
  });

  it('closes the pop-up on Cancel without saving or generating a diff', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const fetchMock = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const task = {
      id: 'request-cancel', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'],
        proposedChange: 'Change goal: clarify silence.',
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-cancel';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.dismiss')));
    const cancel = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.dismiss'))[0];
    cancel.props.onClick();
    await until(() => dock.tree === null);
    expect(notify).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]) === 'api/yapa.task-spec-change')).toBe(false);
  });

  it('re-asks the agent instead of revealing an existing proposal when the text changed', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const before = '### SCOPE-2 — Silence {authority=human-only}\nSilence is not permission.';
    const after = '### SCOPE-2 — Silence {authority=human-only}\nSilence is explicitly reviewed.';
    const proposal = {
      id: 'spec-proposal-old', requestId: 'request-reask', collection: 'project-test',
      parentRevisionId: 'spec-rev-1', changeLine: 'Changes: SCOPE-2 (Silence).',
      before, after,
    };
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (String(url) === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    globalThis.fetch = fetchMock;
    const task = {
      id: 'request-reask', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'],
        proposedChange: 'Change goal: clarify silence.',
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-reask';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    await until(() => textOf(dock.tree).includes('before: spec-rev-1'));
    await until(() => fetchMock.mock.calls.some(call => String(call[0]).startsWith('api/yapa.spec-proposals?')));
    await new Promise(resolve => setTimeout(resolve, 0));
    const textarea = findAll(dock.tree, node => node.type === 'textarea')[0];
    textarea.props.onChange({ target: { value: 'Change goal: clarify silence differently.' } });
    await until(() => String(findAll(dock.tree, node => node.type === 'textarea')[0].props.value).includes('differently'));
    const view = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0];
    view.props.onClick();
    await until(() => notify.mock.calls.length === 1);
    expect(notify.mock.calls[0][1]).toContain('clarify silence differently');
    expect(textOf(dock.tree)).not.toContain('Silence is explicitly reviewed.');
  });

  it('falls back to the task notes for older spec-change requests without proposed-change text', async () => {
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
      id: 'request-legacy', title: 'Revise project spec: SCOPE-2', status: 'pending',
      notes: 'Raised while checking: the task needs a scope clause.\n\nSpec check: SCOPE-2.',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    };
    const taskActions = taskDockCall.options.inject().taskActions;
    const sessionId = 'session-legacy';
    await taskActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    const textarea = findAll(dock.tree, node => node.type === 'textarea')[0];
    expect(textarea.props.value).toBe(task.notes);
  });

  it('keeps the editor open and shows the error when saving the proposed change fails', async () => {
    vi.stubGlobal('setInterval', () => 1);
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?')) {
        return { ok: true, json: async () => ({ proposals: [] }) };
      }
      if (String(url) === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: false, json: async () => ({ code: 'task_spec_change_closed', message: 'This spec-change request is no longer open.' }) };
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: 'active spec' } }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const task = {
      id: 'request-save-fail', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'],
        proposedChange: 'Change goal: clarify silence.',
      },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    const sessionId = 'session-save-fail';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    const view = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0];
    view.props.onClick();
    await until(() => textOf(dock.tree).includes('This spec-change request is no longer open.'));
    expect(textOf(dock.tree)).toContain(t('tasks.spec.proposedChangeLabel'));
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the manual spec edit and approval path from the details view', async () => {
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
      id: 'request-manual', title: 'Revise project spec: SCOPE-2', status: 'pending',
      specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], proposedChange: 'Change goal: clarify silence.' },
    };
    const baseActions = taskDockCall.options.inject().taskActions;
    const approveSpec = vi.fn(async () => {});
    const taskActions = { ...baseActions, approveSpec };
    const sessionId = 'session-manual';
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    const dock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.editManually')));
    const edit = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.editManually'))[0];
    edit.props.onClick();
    await until(() => textOf(dock.tree).includes('Spec revision: spec-rev-1'));
    const approve = findAll(dock.tree, node =>
      node.type === 'button' && textOf(node) === t('tasks.spec.approve'))[0];
    expect(approve.props.disabled).toBe(false);
    approve.props.onClick();
    await until(() => approveSpec.mock.calls.length === 1);
    await until(() => dock.tree === null);
    await baseActions.open({ task, collection: 'project-test', currentSessionId: sessionId });
    await until(() => textOf(dock.tree).includes(t('tasks.spec.proposedChangeLabel')));
    expect(textOf(dock.tree)).not.toContain(t('tasks.spec.contentLabel'));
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

describe('spec proposal diff windows', () => {
  const before = '### SCOPE-2 — Silence {authority=human-only}\nSilence.';
  const after = '### SCOPE-2 — Silence {authority=human-only}\nNew silence.';
  const batchTask = (sessionId: string, taskId: string) => ({
    id: taskId,
    title: "Spec-change batch: project-test's own spec",
    status: 'pending',
    specChangeRequest: {
      revisionId: 'spec-rev-1', clauses: ['SCOPE-2'],
      proposedChange: 'Change goal: revise SCOPE-2.', target: 'project:project-test',
    },
    specChangeBatch: {
      target: 'project:project-test', state: 'collecting', briefVersion: 3,
      briefText: 'Change goal: revise SCOPE-2.',
      items: [{
        id: 'item-1', clauses: ['SCOPE-2'], goal: 'Clarify silence',
        details: 'Say how silence is handled.', waitingTaskIds: [], disposition: 'open',
      }],
    },
    sessionId,
  });
  const proposalFor = (sessionId: string, taskId: string) => ({
    id: `spec-proposal-${sessionId}`, requestId: taskId, collection: 'project-test',
    target: 'project:project-test', parentRevisionId: 'spec-rev-1',
    ...(taskId.startsWith('batch-') ? { batch: true } : {}),
    changeLine: 'Changes: SCOPE-2.', before, after, sessionId,
  });

  it('keeps one window when the composer dock polls the task card\'s proposal, and closes it from the task card', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-one-diff-window';
    const taskId = 'batch-one-diff-window';
    const proposal = proposalFor(sessionId, taskId);
    let hostProposals: any[] = [];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        if (body.action === 'dismiss') hostProposals = hostProposals.filter(p => p.id !== body.id);
        return { ok: true, json: async () => ({ ok: true, action: body.action }) };
      }
      if (u === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, briefVersion: 4 }) };
      }
      if (u === 'api/yapa.task-spec-diff' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ proposal }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const taskActions = { ...baseActions, notify: vi.fn(async () => {}) };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => textOf(taskDock.tree).includes(t('tasks.spec.viewDiff')));

    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0]
      .props.onClick();
    await until(() => textOf(taskDock.tree).includes('New silence.'));
    hostProposals = [proposal];
    for (const poll of polls) poll();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(textOf(taskDock.tree)).toContain('New silence.');
    expect(textOf(proposalDock.tree)).not.toContain('New silence.');
    expect(findAll(proposalDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(1);

    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === t('tasks.spec.close'))[0]
      .props.onClick();
    await until(() => taskDock.tree === null);
    expect(hostProposals).toEqual([]);
    const dismissCall = fetchMock.mock.calls.find(call =>
      String(call[0]) === 'api/yapa.spec-proposals' && (call[1] as any)?.method === 'POST');
    expect(JSON.parse(String((dismissCall![1] as any).body))).toMatchObject({
      session: sessionId, id: proposal.id, action: 'dismiss',
    });
  });

  it('keeps the task card View Diff open with progress after the approval response, then closes on completion', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-task-early-approval';
    const taskId = 'batch-task-early-approval';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'revalidating', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
    };
    let hostProposals: any[] = [];
    let hostDecision: any = null;
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=') && !init?.method) {
        return {
          ok: true,
          json: async () => ({
            proposal: hostProposals.find(p => p.id === proposal.id) ?? null,
            decision: hostDecision,
          }),
        };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [{ ...proposal, approval, progress: { completed: 1, total: 3 } }];
        return {
          ok: true,
          json: async () => ({
            ok: true, action: 'approve', revision: 'spec-rev-2', sequence: 2,
            requestCompleted: false, revalidation: 'running',
          }),
        };
      }
      if (u === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, briefVersion: 4 }) };
      }
      if (u === 'api/yapa.task-spec-diff' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ proposal }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(taskDock.tree).includes(t('tasks.spec.viewDiff')));
    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0]
      .props.onClick();
    hostProposals = [proposal];
    for (const poll of polls) poll();
    await until(() => textOf(taskDock.tree).includes('New silence.'));
    notify.mockClear();
    const approve = findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve');
    expect(approve).toHaveLength(1);
    approve[0].props.onClick();
    await until(() => textOf(taskDock.tree).includes('Approval recorded; revalidating open tasks'));
    expect(textOf(taskDock.tree)).toContain('Revalidating open tasks 1/3');
    expect(findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();

    hostDecision = {
      action: 'approved', revision: 'spec-rev-2', sequence: 2, collection: 'project-test',
      requestId: taskId, sessionId, batch: true, requestCompleted: true, rechecked: 2,
    };
    hostProposals = [];
    for (const poll of polls) poll();
    await until(() => taskDock.tree === null);
    await until(() => notify.mock.calls.length === 1);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    expect(notify.mock.calls[0][1]).toContain('batch batch-task-early-approval closed');
    expect(notify.mock.calls[0][1]).toContain('2 open tasks revalidated — proceed.');
  });

  it('closes a composer proposal window the host no longer knows about', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-stale-proposal-window';
    const taskId = 'request-stale-proposal-window';
    const proposal = proposalFor(sessionId, taskId);
    let hostProposals: any[] = [proposal];
    const decisions: any[] = [];
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        decisions.push(JSON.parse(String(init.body)));
        return { ok: false, status: 404, json: async () => ({ error: 'This spec proposal is no longer pending.' }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => textOf(dock.tree).includes('Approve'));
    hostProposals = [];
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Close')[0].props.onClick();
    await until(() => dock.tree === null);
    expect(decisions).toEqual([{ session: sessionId, id: proposal.id, action: 'dismiss' }]);
  });

  it('approves a composer proposal and closes its diff window', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-dock-approves';
    const taskId = 'request-dock-approves';
    const proposal = proposalFor(sessionId, taskId);
    let hostProposals: any[] = [proposal];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        if (body.action === 'approve') hostProposals = [];
        return {
          ok: true,
          json: async () => ({
            ok: true, action: body.action, revision: 'spec-rev-2', sequence: 2,
            requestCompleted: true, rechecked: 0,
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const notify = vi.fn(async () => {});
    const taskActions = { ...taskDockCall.options.inject().taskActions, notify };
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Approve'));
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => textOf(dock.tree).includes('Approved: published revision spec-rev-2'));
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Reject')).toHaveLength(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toContain('published revision spec-rev-2');
    expect(notify.mock.calls[0][1]).toContain('— proceed');
    expect(hostProposals).toEqual([]);
  });

  it('keeps an approved proposal and live progress after the approval response, then reports completion', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-early-response';
    const taskId = 'request-early-response';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'revalidating', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
    };
    let hostProposals: any[] = [proposal];
    let hostDecision: any = null;
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=') && !init?.method) {
        return {
          ok: true,
          json: async () => ({
            proposal: hostProposals.find(item => item.id === proposal.id) ?? null,
            decision: hostDecision,
          }),
        };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [{ ...proposal, approval, progress: { completed: 1, total: 3 } }];
        return {
          ok: true,
          json: async () => ({
            ok: true, action: 'approve', revision: 'spec-rev-2', sequence: 2,
            requestCompleted: false, revalidation: 'running',
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const notify = vi.fn(async () => {});
    const taskActions = { ...taskDockCall.options.inject().taskActions, notify };
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Approve'));
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => textOf(dock.tree).includes('Approval recorded; revalidating open tasks'));
    expect(textOf(dock.tree)).toContain('Revalidating open tasks 1/3');
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();

    hostDecision = {
      action: 'approved', revision: 'spec-rev-2', sequence: 2, collection: 'project-test',
      requestId: taskId, sessionId, requestCompleted: true, rechecked: 3,
    };
    hostProposals = [];
    for (const poll of polls) poll();
    await until(() => textOf(dock.tree).includes('Approved: published revision spec-rev-2'));
    await until(() => notify.mock.calls.length === 1);
    expect(textOf(dock.tree)).toContain('Approved: published revision spec-rev-2 (sequence 2)');
    expect(notify.mock.calls[0][1]).toContain('request request-early-response completed');
    expect(notify.mock.calls[0][1]).toContain('3 open tasks revalidated — proceed.');
  });

  it('keeps approval progress in the composer dock when both surfaces see an approved proposal', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-approved-both-surfaces';
    const taskId = 'batch-approved-both-surfaces';
    const proposal = proposalFor(sessionId, taskId);
    const other = {
      ...proposalFor(sessionId, 'request-other-dock'),
      id: 'spec-proposal-other-dock',
      changeLine: 'Changes: SCOPE-3.',
      before: '### SCOPE-3 — Other {authority=human-only}\nOther.',
      after: '### SCOPE-3 — Other {authority=human-only}\nOther silence.',
    };
    const approval = {
      target: 'project:project-test', state: 'revalidating', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
    };
    let hostProposals: any[] = [
      { ...proposal, approval, progress: { completed: 1, total: 3 } },
      other,
    ];
    let hostDecision: any = null;
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=') && !init?.method) {
        return {
          ok: true,
          json: async () => ({
            proposal: hostProposals.find(item => item.id === proposal.id) ?? null,
            decision: hostDecision,
          }),
        };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });

    await until(() => textOf(proposalDock.tree).includes('New silence.'));
    await until(() => textOf(taskDock.tree).includes('revalidation progress is shown in the card above'));
    expect(textOf(proposalDock.tree)).toContain('Revalidating open tasks 1/3');
    expect(textOf(proposalDock.tree)).toContain('Other silence.');
    expect(textOf(taskDock.tree)).not.toContain('New silence.');
    expect(textOf(taskDock.tree)).not.toContain('Revalidating open tasks');
    expect(findAll(proposalDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(1);

    hostProposals = [
      { ...proposal, approval, progress: { completed: 2, total: 3 } },
      other,
    ];
    for (const poll of polls) poll();
    await until(() => textOf(proposalDock.tree).includes('Revalidating open tasks 2/3'));
    for (let i = 0; i < 3; i++) {
      for (const poll of polls) poll();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(textOf(proposalDock.tree)).toContain('New silence.');
    expect(textOf(proposalDock.tree)).toContain('Revalidating open tasks 2/3');
    expect(textOf(proposalDock.tree)).toContain('Other silence.');
    expect(textOf(taskDock.tree)).not.toContain('New silence.');
    expect(textOf(taskDock.tree)).not.toContain('Revalidating open tasks');

    hostDecision = {
      action: 'approved', revision: 'spec-rev-2', sequence: 2, collection: 'project-test',
      requestId: taskId, sessionId, batch: true, requestCompleted: true, rechecked: 1,
    };
    hostProposals = [other];
    for (const poll of polls) poll();
    await until(() => textOf(proposalDock.tree).includes('Approved: published revision spec-rev-2'));
    await until(() => taskDock.tree === null);
    await until(() => notify.mock.calls.length === 1);
    expect(findAll(proposalDock.tree, node => node.props?.className === 'yapa-spec-diff yapa-spec-done')).toHaveLength(1);
    expect(textOf(proposalDock.tree)).toContain('Other silence.');
    expect(findAll(proposalDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    expect(notify.mock.calls[0][1]).toContain('batch batch-approved-both-surfaces closed');
    expect(notify.mock.calls[0][1]).toContain('1 open task revalidated — proceed.');
  });

  it('points a failed approval to the composer dock without duplicating its diff', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-failed-approval-pointer';
    const taskId = 'batch-failed-approval-pointer';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'failed', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
      error: 'Post-publication revalidation failed.',
    };
    const hostProposals = [{ ...proposal, approval, progress: { completed: 1, total: 3 } }];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const taskActions = { ...baseActions, notify: vi.fn(async () => {}) };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });

    await until(() => textOf(proposalDock.tree).includes('Retry'));
    await until(() => textOf(taskDock.tree).includes('did not complete'));
    expect(textOf(taskDock.tree)).toContain('Approval did not complete; retry in the card above');
    expect(textOf(taskDock.tree)).toContain('Close');
    expect(textOf(taskDock.tree)).not.toContain('New silence.');
    expect(textOf(taskDock.tree)).not.toContain('Retry');
    expect(textOf(proposalDock.tree)).toContain('New silence.');
    expect(textOf(proposalDock.tree)).toContain('Post-publication revalidation failed.');
    expect(findAll(proposalDock.tree, node => node.type === 'button' && textOf(node) === 'Retry')).toHaveLength(1);
  });

  it('keeps a task-card approval in the task card until it completes, then leaves one dock notice', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-task-card-approval-dock';
    const taskId = 'batch-task-card-approval-dock';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'revalidating', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
    };
    let hostProposals: any[] = [];
    let hostDecision: any = null;
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=') && !init?.method) {
        return {
          ok: true,
          json: async () => ({
            proposal: hostProposals.find(item => item.id === proposal.id) ?? null,
            decision: hostDecision,
          }),
        };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [{ ...proposal, approval, progress: { completed: 1, total: 3 } }];
        return {
          ok: true,
          json: async () => ({
            ok: true, action: 'approve', revision: 'spec-rev-2', sequence: 2,
            requestCompleted: false, revalidation: 'running',
          }),
        };
      }
      if (u === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, briefVersion: 4 }) };
      }
      if (u === 'api/yapa.task-spec-diff' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ proposal }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-1', content: before } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    const proposalDock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => textOf(taskDock.tree).includes(t('tasks.spec.viewDiff')));
    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0]
      .props.onClick();
    hostProposals = [proposal];
    for (const poll of polls) poll();
    await until(() => textOf(taskDock.tree).includes('New silence.'));
    expect(proposalDock.tree).toBeNull();
    expect(findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(1);

    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0].props.onClick();
    await until(() => textOf(taskDock.tree).includes('Approval recorded; revalidating open tasks'));
    await until(() => textOf(taskDock.tree).includes('Revalidating open tasks 1/3'));
    expect(proposalDock.tree).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    hostProposals = [{ ...proposal, approval, progress: { completed: 2, total: 3 } }];
    for (const poll of polls) poll();
    await until(() => textOf(taskDock.tree).includes('Revalidating open tasks 2/3'));
    for (let i = 0; i < 3; i++) {
      for (const poll of polls) poll();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(proposalDock.tree).toBeNull();
    expect(textOf(taskDock.tree)).toContain('New silence.');
    expect(textOf(taskDock.tree)).not.toContain('Approved: published revision');

    hostDecision = {
      action: 'approved', revision: 'spec-rev-2', sequence: 2, collection: 'project-test',
      requestId: taskId, sessionId, batch: true, requestCompleted: true, rechecked: 2,
    };
    hostProposals = [];
    for (const poll of polls) poll();
    await until(() => taskDock.tree === null);
    await until(() => textOf(proposalDock.tree).includes('Approved: published revision spec-rev-2'));
    await until(() => notify.mock.calls.length === 1);
    expect(findAll(proposalDock.tree, node => node.props?.className === 'yapa-spec-diff yapa-spec-done')).toHaveLength(1);
    expect(findAll(proposalDock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    expect(notify.mock.calls[0][1]).toContain('batch batch-task-card-approval-dock closed');
    expect(notify.mock.calls[0][1]).toContain('2 open tasks revalidated — proceed.');
  });

  it('notifies the agent distinctly when a task-card approval response is lost and revalidation failed', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-task-card-lost-failure';
    const taskId = 'batch-task-card-lost-failure';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'failed', revisionId: 'spec-rev-2', sequence: 2,
      approvalId: 'approval-2', error: 'Post-publication revalidation failed.',
    };
    const failedProposal = { ...proposal, approval, progress: { completed: 2, total: 3 } };
    let hostProposals: any[] = [proposal];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=')) {
        return { ok: true, json: async () => ({ proposal: failedProposal, decision: null }) };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [failedProposal];
        throw new TypeError('Failed to fetch');
      }
      if (u === 'api/yapa.task-spec-change' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ ok: true, briefVersion: 4 }) };
      }
      if (u === 'api/yapa.task-spec-diff' && init?.method === 'POST') {
        return { ok: true, json: async () => ({ proposal }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-2', sequence: 2, requestId: taskId } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const baseActions = taskDockCall.options.inject().taskActions;
    const notify = vi.fn(async () => {});
    const taskActions = { ...baseActions, notify };
    await baseActions.open({ task: batchTask(sessionId, taskId), collection: 'project-test', currentSessionId: sessionId });
    const taskDock = new MiniRenderer(YapaTaskDock, { sessionId, t, taskActions });
    await until(() => textOf(taskDock.tree).includes(t('tasks.spec.viewDiff')));
    findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === t('tasks.spec.viewDiff'))[0]
      .props.onClick();
    await until(() => textOf(taskDock.tree).includes('New silence.'));
    const approve = findAll(taskDock.tree, node => node.type === 'button' && textOf(node) === 'Approve');
    expect(approve).toHaveLength(1);
    approve[0].props.onClick();
    await until(() => textOf(taskDock.tree).includes('Post-publication revalidation failed.'));
    await until(() => notify.mock.calls.length === 1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    const message = notify.mock.calls[0][1];
    expect(message).toContain('did not complete; the request remains gated.');
    expect(message).toContain('Post-publication revalidation failed.');
    expect(message).not.toContain('proceed');
  });

  it('shows the reconciled approval state and elapsed failure when the approval connection is lost', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-transport-failure';
    const taskId = 'request-transport-failure';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'revalidating', revisionId: 'spec-rev-2', sequence: 2, approvalId: 'approval-2',
    };
    let hostProposals: any[] = [proposal];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?proposal=')) {
        return { ok: true, json: async () => ({ proposal: { ...proposal, approval, progress: { completed: 2, total: 3 } }, decision: null }) };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [{ ...proposal, approval, progress: { completed: 2, total: 3 } }];
        throw new TypeError('Failed to fetch');
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-2', sequence: 2, requestId: taskId } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const notify = vi.fn(async () => {});
    const taskActions = { ...taskDockCall.options.inject().taskActions, notify };
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Approve'));
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => textOf(dock.tree).includes('The revision was published: spec-rev-2 (sequence 2) is active'));
    const text = textOf(dock.tree);
    expect(text).toContain('Approving spec proposal');
    expect(text).toContain('failed after');
    expect(text).toContain('Failed to fetch');
    expect(text).toContain('post-publication revalidation is still running');
    expect(text).toContain('Approval recorded; revalidating open tasks');
    expect(text).toContain('Revalidating open tasks 2/3');
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies once when a lost approval response reconciles to a completed approval', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-lost-success';
    const taskId = 'request-lost-success';
    const proposal = proposalFor(sessionId, taskId);
    let hostProposals: any[] = [proposal];
    const decision = {
      action: 'approved', revision: 'spec-rev-2', sequence: 25, collection: 'project-test',
      requestId: taskId, sessionId, requestCompleted: true, rechecked: 3,
    };
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [];
        throw new TypeError('Failed to fetch');
      }
      if (u.startsWith('api/yapa.spec-proposals?proposal=')) {
        return { ok: true, json: async () => ({ proposal: null, decision }) };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-2', sequence: 25, requestId: taskId } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const notify = vi.fn(async () => {});
    const taskActions = { ...taskDockCall.options.inject().taskActions, notify };
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Approve'));
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => textOf(dock.tree).includes('Approved: published revision spec-rev-2'));
    await until(() => notify.mock.calls.length === 1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    const message = notify.mock.calls[0][1];
    expect(message).toContain('published revision spec-rev-2 (sequence 25)');
    expect(message).toContain('request request-lost-success completed');
    expect(message).toContain('3 open tasks revalidated — proceed.');
    expect(message).not.toContain('post-publication revalidation is still running');
  });

  it('notifies the agent distinctly when a lost approval response resolves to failure', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-lost-failure';
    const taskId = 'request-lost-failure';
    const proposal = proposalFor(sessionId, taskId);
    const approval = {
      target: 'project:project-test', state: 'failed', revisionId: 'spec-rev-2', sequence: 2,
      approvalId: 'approval-2', error: 'Post-publication revalidation failed.',
    };
    const failedProposal = { ...proposal, approval, progress: { completed: 2, total: 3 } };
    let hostProposals: any[] = [proposal];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        hostProposals = [failedProposal];
        throw new TypeError('Failed to fetch');
      }
      if (u.startsWith('api/yapa.spec-proposals?proposal=')) {
        return { ok: true, json: async () => ({ proposal: failedProposal, decision: null }) };
      }
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u.startsWith('api/yapa.spec?')) {
        return { ok: true, json: async () => ({ spec: { revision: 'spec-rev-2', sequence: 2, requestId: taskId } }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    globalThis.fetch = fetchMock as any;
    const notify = vi.fn(async () => {});
    const taskActions = { ...taskDockCall.options.inject().taskActions, notify };
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t, taskActions });
    await until(() => textOf(dock.tree).includes('Approve'));
    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => textOf(dock.tree).includes('Post-publication revalidation failed.'));
    await until(() => notify.mock.calls.length === 1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(sessionId);
    const message = notify.mock.calls[0][1];
    expect(message).toContain('did not complete; the request remains gated.');
    expect(message).toContain('Post-publication revalidation failed.');
    expect(message).not.toContain('proceed');
  });

  it('shows live task revalidation progress while a proposal is publishing', async () => {
    const polls: Array<() => void> = [];
    vi.stubGlobal('setInterval', (fn: () => void) => {
      polls.push(fn);
      return polls.length;
    });
    const sessionId = 'session-progress';
    const taskId = 'request-progress';
    const proposal = proposalFor(sessionId, taskId);
    let hostProposals: any[] = [{ ...proposal, progress: { completed: 1, total: 3 } }];
    let releaseApproval: (() => void) | undefined;
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: hostProposals }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return new Promise((resolve) => {
          releaseApproval = () => resolve({
            ok: true,
            json: async () => ({
              ok: true, action: 'approve', revision: 'spec-rev-2', sequence: 2,
              requestCompleted: true, rechecked: 3,
            }),
          });
        });
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => textOf(dock.tree).includes('Approve'));
    expect(textOf(dock.tree)).toContain('Revalidating open tasks 1/3');

    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => typeof releaseApproval === 'function');
    await until(() => findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Publishing…').length === 1);
    expect(textOf(dock.tree)).not.toContain('Publishing… 1/3');

    hostProposals = [{ ...proposal, progress: { completed: 2, total: 3 } }];
    for (const poll of polls) poll();
    await until(() => textOf(dock.tree).includes('Revalidating open tasks 2/3'));
    expect(findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Publishing…')).toHaveLength(1);
    expect(textOf(dock.tree)).not.toContain('Publishing… 2/3');

    releaseApproval?.();
    await until(() => textOf(dock.tree).includes('Approved: published revision spec-rev-2'));
  });

  it('keeps the baseline approval button plain while showing revalidation progress', async () => {
    vi.stubGlobal('setInterval', () => 1);
    const sessionId = 'session-baseline-progress';
    const taskId = 'batch-baseline-progress';
    const proposal = {
      ...proposalFor(sessionId, taskId), target: 'baseline',
      progress: { completed: 1, total: 3 },
    };
    let releaseApproval: (() => void) | undefined;
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.startsWith('api/yapa.spec-proposals?') && !init?.method) {
        return { ok: true, json: async () => ({ proposals: [proposal] }) };
      }
      if (u === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return new Promise((resolve) => {
          releaseApproval = () => resolve({
            ok: true,
            json: async () => ({ ok: true, action: 'approve', revision: 'baseline-v2', rechecked: 0 }),
          });
        });
      }
      return { ok: false, json: async () => ({}) };
    }) as any;
    const dock = new MiniRenderer(YapaSpecProposalDock, { sessionId, t });
    await until(() => textOf(dock.tree).includes('Approve'));
    expect(textOf(dock.tree)).toContain('Revalidating open tasks 1/3');

    findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approve')[0]
      .props.onClick();
    await until(() => typeof releaseApproval === 'function');
    await until(() => findAll(dock.tree, node => node.type === 'button' && textOf(node) === 'Approving…').length === 1);
    expect(textOf(dock.tree)).not.toContain('Approving… 1/3');

    releaseApproval?.();
    await until(() => textOf(dock.tree).includes('Approved: baseline change approval baseline-v2 recorded'));
  });
});
