/**
 * Per-session git worktree isolation for DSH sessions.
 *
 * A git-backed session gets its own worktree and branch before its first
 * model step (baseline WORKTREE-1), so concurrent sessions on one project do
 * not collide in the working tree or on branches. The DSH worktrees service
 * creates and enters the checkout when available (getting its linked-worktree
 * write grant); otherwise the core helper creates it and the working-directory
 * service moves the session. The worktree is removed at session end only when
 * clean; a dirty checkout is retained and reported. Sessions outside git are
 * untouched, and failures stay visible without blocking the session.
 *
 * @module yapa/session-worktree
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  cleanupSessionWorktree,
  cleanupWorkspaceSessionView,
  detectCollection,
  ensureSessionWorktree,
  ensureWorkspaceSessionView,
  inspectGitCheckout,
  readSessionWorktreeRecord,
  removeSessionWorktreeRecord,
  sessionWorktreeName,
  workspaceWritableRoots,
  writeSessionWorktreeRecord,
  type WorktreeCleanupResult,
  type SessionWorktreeRepositoryRecord,
} from '@yapa/core';
import { basename, dirname, resolve } from 'node:path';
import {
  registerSessionWritableRoot,
  sandboxPolicyService,
} from './sandbox-access.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Session worktree: ${msg}\n`); };

interface SessionWorktreeState {
  path: string;
  branch: string;
  repositoryRoot: string;
  created: boolean;
  repositories?: SessionWorktreeRepositoryRecord[];
}

interface CreatedByHost {
  path: string;
  branch?: string;
  baseCommit?: string;
  repositoryRoot: string;
}

interface WorktreeServiceLike {
  create(agent: Agent, request?: { name?: string }, signal?: AbortSignal): Promise<CreatedByHost>;
}

interface WorkingDirectoryLike {
  get(session: unknown): string;
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>;
}

/** Context lines another module (the injector) can show for a session. */
export interface SessionWorktreeViewer {
  contextLines(sessionId: string): string[];
}

export class SessionWorktreeManager implements SessionWorktreeViewer {
  private states = new Map<string, SessionWorktreeState>();
  private skipped = new Set<string>();
  private failures = new Map<string, string>();
  private inflight = new Map<string, Promise<void>>();
  private accessDisposers = new Map<string, Array<() => void>>();

  constructor(private ctx: Context) {}

  register(): void {
    this.ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      // Create and enter before downstream handlers (and tools) see the step.
      try {
        await this.ensure(agent, signal);
      } catch (e) {
        log(`pre-step check failed (non-fatal): ${e}`);
      }
      return next();
    });
    this.ctx.on('session/disposed', session => {
      void this.cleanup(session.id).catch(e => log(`cleanup of session ${session.id} failed: ${e}`));
    });
  }

  private service<T>(key: string): T | undefined {
    try {
      return (this.ctx as any).get?.(key) as T | undefined;
    } catch {
      return undefined;
    }
  }

  private currentFolder(agent: Agent): string | undefined {
    const workingDirectory = this.service<WorkingDirectoryLike>('workingDirectory');
    try {
      return workingDirectory?.get?.(agent.session) ?? agent.session.header.cwd;
    } catch {
      return agent.session.header.cwd;
    }
  }

  private remember(sessionId: string, state: SessionWorktreeState, baseCommit?: string): void {
    this.states.set(sessionId, state);
    writeSessionWorktreeRecord({
      sessionId,
      path: state.path,
      branch: state.branch,
      repositoryRoot: state.repositoryRoot,
      ...(state.repositories?.length ? { repositories: state.repositories } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      createdAt: Math.floor(Date.now() / 1000),
    });
  }

  /** Ensure the session has its own checkout, once per session. */
  async ensure(agent: Agent, signal?: AbortSignal): Promise<void> {
    const sessionId = agent.id;
    if (this.states.has(sessionId) || this.skipped.has(sessionId) || this.failures.has(sessionId)) return;
    const running = this.inflight.get(sessionId);
    if (running) return running;
    const task = this.ensureOnce(agent, signal)
      .catch(e => {
        const message = e instanceof Error ? e.message : String(e);
        this.failures.set(sessionId, message);
        log(`could not create a worktree for session ${sessionId}: ${message}`);
      })
      .finally(() => { this.inflight.delete(sessionId); });
    this.inflight.set(sessionId, task);
    return task;
  }

  private async ensureOnce(agent: Agent, signal?: AbortSignal): Promise<void> {
    const sessionId = agent.id;
    const header = agent.session.header as unknown as { origin?: string; parentSession?: string; delegationDepth?: number };
    // Subagents share the session they belong to; only a top-level session gets a worktree.
    if (header.origin === 'subagent' || header.parentSession || header.delegationDepth) {
      this.skipped.add(sessionId);
      return;
    }
    const folder = this.currentFolder(agent);
    if (!folder) {
      this.skipped.add(sessionId);
      return;
    }
    const info = await inspectGitCheckout(folder);
    const workspaceCollection = (await detectCollection(folder).catch(() => undefined))?.collection;
    const grantRoots = workspaceCollection ? workspaceWritableRoots(workspaceCollection) : [];
    if (!info) {
      // A multi-repository workspace gets its own per-session view with all
      // sibling repository worktrees; a plain folder keeps the shared-directory
      // behavior, while any inherited workspace grant still applies.
      const workspaceFolder = this.workspaceFolderFor(folder, sessionId);
      const view = await ensureWorkspaceSessionView({ folder: workspaceFolder, sessionId });
      if (view) {
        const workingDirectory = this.service<WorkingDirectoryLike>('workingDirectory');
        if (!workingDirectory?.set) throw new Error('this host provides neither a worktree nor a working-directory service');
        if (resolve(folder) !== resolve(view.path)) await workingDirectory.set(agent, view.path, signal);
        const state: SessionWorktreeState = {
          path: view.path,
          branch: sessionWorktreeName(sessionId),
          repositoryRoot: view.workspaceFolder,
          created: view.created,
          repositories: view.repositories.map(repository => ({
            name: repository.name,
            path: repository.path,
            branch: repository.branch,
            repositoryRoot: repository.repositoryRoot,
            commonDir: repository.commonDir,
            baseCommit: repository.baseCommit,
          })),
        };
        this.remember(sessionId, state);
        this.registerWorktreeAccess(agent, state, {}, grantRoots);
        return;
      }
      if (grantRoots.length) this.registerWorktreeAccess(agent, {
        path: folder, branch: '', repositoryRoot: folder, created: false,
      }, {}, grantRoots);
      this.skipped.add(sessionId);
      return;
    }
    if (info.linked) {
      // Already inside a worktree (a resumed session or one the user made):
      // reuse it and only take cleanup ownership of YAPA's own checkout.
      const record = readSessionWorktreeRecord(sessionId);
      const owned = (!!record && resolve(record.path) === resolve(info.topLevel))
        || basename(info.topLevel) === sessionWorktreeName(sessionId);
      if (!owned) {
        this.skipped.add(sessionId);
        return;
      }
      const state: SessionWorktreeState = {
        path: info.topLevel,
        branch: info.branch ?? '',
        repositoryRoot: info.repositoryRoot,
        created: false,
      };
      this.states.set(sessionId, state);
      if (!record) this.remember(sessionId, state);
      this.registerWorktreeAccess(agent, state, info, grantRoots);
      return;
    }
    const name = sessionWorktreeName(sessionId);
    const worktrees = this.service<WorktreeServiceLike>('worktrees');
    if (worktrees?.create) {
      const made = await worktrees.create(agent, { name }, signal);
      this.remember(sessionId, {
        path: made.path,
        branch: made.branch ?? name,
        repositoryRoot: made.repositoryRoot,
        created: true,
      }, made.baseCommit);
      this.registerWorktreeAccess(agent, {
        path: made.path,
        branch: made.branch ?? name,
        repositoryRoot: made.repositoryRoot,
        created: true,
      }, info, grantRoots);
      return;
    }
    const workingDirectory = this.service<WorkingDirectoryLike>('workingDirectory');
    if (!workingDirectory?.set) throw new Error('this host provides neither a worktree nor a working-directory service');
    const made = await ensureSessionWorktree({ folder, sessionId });
    if (!made) {
      this.skipped.add(sessionId);
      return;
    }
    if (made.created) await workingDirectory.set(agent, made.path, signal);
    this.remember(sessionId, {
      path: made.path,
      branch: made.branch,
      repositoryRoot: made.repositoryRoot,
      created: made.created,
    }, made.baseCommit);
    this.registerWorktreeAccess(agent, {
      path: made.path,
      branch: made.branch,
      repositoryRoot: made.repositoryRoot,
      created: made.created,
    }, info, grantRoots);
  }

  /** The workspace folder whose repositories a session view isolates. */
  private workspaceFolderFor(folder: string, sessionId: string): string {
    const resolved = resolve(folder);
    const name = sessionWorktreeName(sessionId);
    if (basename(resolved) === name
      && basename(dirname(resolved)) === 'worktrees'
      && basename(dirname(dirname(resolved))) === '.agents') {
      return dirname(dirname(dirname(resolved)));
    }
    return resolved;
  }

  /**
   * Make the session's worktree and the repository's shared git metadata
   * writable for this live session through the host sandbox policy
   * (YAPA-WORKTREE-1, vuldin-1061). Paths already writable under the session's
   * policy are skipped. The host owns the grant lifetime; cleanup disposes it.
   */
  private registerWorktreeAccess(
    agent: Agent,
    state: SessionWorktreeState,
    info: { commonDir?: string },
    extraRoots: readonly string[] = [],
  ): void {
    if (this.accessDisposers.has(agent.id)) return;
    if (!sandboxPolicyService(this.ctx)) return;
    const repositoryRoots = (state.repositories ?? []).flatMap(repository =>
      [repository.commonDir, repository.path].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0));
    const targets = [...new Set([
      state.path,
      info.commonDir,
      ...repositoryRoots,
      ...extraRoots,
    ].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0))];
    const disposers: Array<() => void> = [];
    for (const directory of targets) {
      const registration = registerSessionWritableRoot(this.ctx, agent.session, directory);
      if (registration.registered && registration.dispose) {
        disposers.push(registration.dispose);
        log(`registered writable root ${registration.directory ?? directory} for session ${agent.id}`);
      } else if (!registration.registered) {
        log(`could not register writable root ${directory} for session ${agent.id}: ${registration.reason ?? 'unknown reason'}`);
      }
    }
    if (disposers.length) this.accessDisposers.set(agent.id, disposers);
  }

  /** Lines for the injected YAPA context: the session's checkout, or a visible failure. */
  contextLines(sessionId: string): string[] {
    const failure = this.failures.get(sessionId);
    if (failure) {
      return [
        '## Session worktree',
        `- YAPA could not create a separate worktree for this session: ${failure}`,
        '- This session shares the project checkout; avoid concurrent edits or create a worktree yourself.',
      ];
    }
    const state = this.states.get(sessionId);
    if (!state) return [];
    if (state.repositories?.length) {
      return [
        '## Session worktree',
        `- Multi-repository workspace view ${state.path} (repositories: ${state.repositories.map(repo => `${repo.name} at ${repo.path}`).join(', ')})`,
        '- Work in these per-repository worktrees; other sessions have their own view and branches.',
      ];
    }
    return [
      '## Session worktree',
      `- ${state.path} (branch ${state.branch || '(detached)'})`,
      '- Work only in this checkout; other sessions have their own worktrees and branches.',
    ];
  }

  /** Clean up the session's worktree at session end when clean; never force or delete branches. */
  async cleanup(sessionId: string): Promise<WorktreeCleanupResult | null> {
    const live = this.states.get(sessionId);
    const disposers = this.accessDisposers.get(sessionId);
    this.accessDisposers.delete(sessionId);
    for (const dispose of disposers ?? []) {
      try {
        dispose();
      } catch (e) {
        log(`could not dispose a writable-root grant for session ${sessionId}: ${e}`);
      }
    }
    this.states.delete(sessionId);
    this.skipped.delete(sessionId);
    this.failures.delete(sessionId);
    const record = live
      ? {
        path: live.path,
        repositoryRoot: live.repositoryRoot,
        ...(live.repositories?.length ? { repositories: live.repositories } : {}),
      }
      : readSessionWorktreeRecord(sessionId);
    if (!record) return null;
    const result = record.repositories?.length
      ? await cleanupWorkspaceSessionView({
        path: record.path,
        repositories: record.repositories.map(repository => ({
          path: repository.path,
          repositoryRoot: repository.repositoryRoot,
        })),
      })
      : await cleanupSessionWorktree({ path: record.path, repositoryRoot: record.repositoryRoot });
    if (result.removed || result.reason === 'missing' || result.reason === 'not-registered') {
      removeSessionWorktreeRecord(sessionId);
      if (result.removed) log(`removed ${record.path}`);
    } else {
      log(`retained ${record.path}: ${result.reason}${result.detail ? ` (${result.detail})` : ''}; remove it when its changes are handled`);
    }
    return result;
  }
}
