/**
 * Schedule an unattended task-backlog reconciliation session for each project
 * workspace. The weekly prompt asks a fresh session to claim the
 * `cleanup:reconcile` item and verify a batch of open tasks against the
 * repository and tests. The schedule service is optional; without it the
 * cleanup item is still offered by `task_next` and the `yapa-reconcile` skill
 * can be run manually.
 *
 * @module yapa/reconcile-schedule
 */
import type { Context } from '@deepseek-ai/cordis';
import { detectCollection, listTasks } from '@yapa/core';
import type { ResolvedConfig } from './config.js';

interface ScheduleEntryLike {
  id?: string;
  title?: string;
  prompt?: string;
  status?: string;
}

interface SchedulePage {
  items: ScheduleEntryLike[];
  total?: number;
}

interface ScheduleServiceLike {
  list(request?: { active?: boolean; limit?: number; offset?: number }): Promise<SchedulePage>;
  create(request: {
    title: string;
    prompt: string;
    timing: { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } };
    target: { kind: 'new'; create: { cwd: string } };
  }, actorSessionId?: string): Promise<unknown>;
  edit?(request: {
    id: string;
    action: 'update';
    patch: { prompt?: string };
  }, actorSessionId?: string): Promise<unknown>;
}

const log = (msg: string) => process.stderr.write(`[yapa] ${msg}\n`);
const SCHEDULE_TITLE_PREFIX = 'YAPA task reconciliation: ';
/** How many cleanup:reconcile batches one scheduled run may drain. */
export const RECONCILE_BATCHES_PER_RUN = 3;
const PAGE = 100;
const MAX_PAGES = 20;

function scheduleService(ctx: Context): ScheduleServiceLike | undefined {
  try {
    const service = (ctx as any).get?.('schedule') ?? (ctx as any).schedule;
    return service && typeof service.create === 'function' && typeof service.list === 'function'
      ? service as ScheduleServiceLike
      : undefined;
  } catch {
    return undefined;
  }
}

export function reconcileScheduleTitle(collection: string): string {
  return `${SCHEDULE_TITLE_PREFIX}${collection}`;
}

export function reconcileSchedulePrompt(collection: string, cwd: string): string {
  return `Automated YAPA task-backlog reconciliation and task-accuracy audit for collection "${collection}" in "${cwd}". This is an unattended maintenance run. First call yapa_task_audit({ collection: "${collection}" }) and keep its report. For every drift class with items (and each decision-like review hint you can verify), reconcile or refuse what the evidence supports and make sure each gap you cannot resolve has a tracked task (or a decision when a person must choose); never silently ignore a drift item. Then load the yapa-reconcile skill and follow it: claim the cleanup:reconcile item with yapa_task_next({ collection: "${collection}", cleanup_key: "cleanup:reconcile", claim: true }), audit the batch of tasks it names against the repository and tests, close only with concrete evidence, and mark every audited task reviewed. After a batch, if another cleanup:reconcile item is available, claim and audit it too; audit up to ${RECONCILE_BATCHES_PER_RUN} batches in this run. Save a concise report to .cache/task-audit-${collection}-<YYYY-MM-DD>.md in the workspace (create .cache if needed) with the audit summary and what you closed, left tracked, or refused; include the report path in your final reply. Never delete a task. If no cleanup item is available, still finish the audit report and stop. Do not ask the user to confirm routine reviews; record a decision only when a person genuinely must decide.`;
}

/** Create the weekly reconciliation schedule once per collection. */
export async function ensureTaskReconcileSchedule(
  service: ScheduleServiceLike,
  options: { collection: string; cwd: string; sessionId: string; timeZone?: string },
): Promise<'created' | 'exists' | 'skipped'> {
  if (!options.collection || options.collection === 'global' || !options.cwd) return 'skipped';
  const title = reconcileScheduleTitle(options.collection);
  const prompt = reconcileSchedulePrompt(options.collection, options.cwd);
  try {
    for (let page = 0, offset = 0; page < MAX_PAGES; page++, offset += PAGE) {
      const r = await service.list({ active: true, limit: PAGE, offset });
      const existing = r.items.find(s => s.title === title);
      if (existing) {
        // Keep the stored prompt current after the schedule's wording changes.
        if (existing.id && existing.prompt !== prompt && typeof service.edit === 'function') {
          try {
            await service.edit({ id: existing.id, action: 'update', patch: { prompt } }, options.sessionId);
          } catch (e) {
            log(`task reconciliation schedule prompt not updated for ${options.collection}: ${e}`);
          }
        }
        return 'exists';
      }
      if (!r.items.length || offset + r.items.length >= (r.total ?? offset + r.items.length)) break;
    }
    await service.create({
      title,
      prompt,
      timing: {
        kind: 'weekly',
        weekly: {
          time: '09:00:00',
          time_zone: options.timeZone || 'UTC',
          weekdays: [1],
        },
      },
      target: { kind: 'new', create: { cwd: options.cwd } },
    }, options.sessionId);
    return 'created';
  } catch (e) {
    log(`task reconciliation schedule not created for ${options.collection}: ${e}`);
    return 'skipped';
  }
}

/**
 * Register the per-collection schedule. A direct human message in a project
 * workspace is enough to ensure it; once it exists, later sessions reuse it.
 */
export function registerTaskReconcileSchedule(ctx: Context, getResolved: () => ResolvedConfig): void {
  const attempted = new Set<string>();
  ctx.on('session/event', (session, event) => {
    void (async () => {
      try {
        if (!getResolved().tasksEnabled) return;
        const e = event as { type?: string; data?: Record<string, any> };
        if (e.type !== 'user/message' || e.data?.source?.kind !== 'user') return;
        const cwd = session.header?.cwd;
        if (!cwd) return;
        const { collection } = await detectCollection(cwd);
        if (!collection || collection === 'global') return;
        if (attempted.has(collection)) return;
        attempted.add(collection);
        try {
          const service = scheduleService(ctx);
          if (!service) { attempted.delete(collection); return; }
          const open = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(() => []);
          if (!open.length) { attempted.delete(collection); return; }
          const created = await ensureTaskReconcileSchedule(service, {
            collection,
            cwd,
            sessionId: session.id,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          });
          if (created === 'created') log(`Task reconciliation scheduled weekly for ${collection}`);
          if (created === 'skipped') attempted.delete(collection);
        } catch (e) {
          attempted.delete(collection);
          log(`task reconciliation schedule setup failed for ${collection}: ${e}`);
        }
      } catch (e) {
        log(`task reconciliation schedule listener failed (non-fatal): ${e}`);
      }
    })();
  });
}
