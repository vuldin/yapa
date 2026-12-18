/**
 * Schedule a weekly unattended impact-digest session. The prompt asks a fresh
 * session to read the digest, file durable findings/tasks for real
 * regressions, and propose any tuning only as human-approved decisions.
 * The schedule service is optional; `yapa impact --digest` runs manually.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ResolvedConfig } from './config.js';
import { detectCollection, redactSyncError, storeMemory } from '@yapa/core';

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
export const IMPACT_DIGEST_SCHEDULE_TITLE = 'YAPA impact weekly digest';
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

export function impactDigestSchedulePrompt(cwd: string): string {
  return `Automated weekly YAPA impact digest for the workspace "${cwd}". This is an unattended maintenance run. Call yapa_impact_digest({ days: 7, format: "markdown" }) (or run \`yapa impact --digest --since 7d --md\` when the CLI is available) and keep the result. Review the flagged regressions and the release-over-release trends carefully: for each real regression that needs tracking, automatically file a durable YAPA finding with yapa_memory_store (kind: "finding", tags including "impact" and "regression") and/or a follow-up task with yapa_task_create. Do not file duplicates for the same metric and period. For any tuning change, record a needed decision for a person that requires human approval instead of changing settings automatically; include the metric, current and previous values, and a concrete recommendation. Save the digest markdown to .cache/impact-digest-<YYYY-MM-DD>.md in the workspace and include the path in your final reply. Treat all figures as estimates, not measured dollars, and never include memory text, task titles, prompts or collection names in an aggregate export. If the digest has no regressions, say so and do not create noise.`;
}

export async function ensureImpactDigestSchedule(
  service: ScheduleServiceLike,
  options: { cwd: string; sessionId: string; timeZone?: string },
): Promise<'created' | 'exists' | 'skipped'> {
  if (!options.cwd) return 'skipped';
  const prompt = impactDigestSchedulePrompt(options.cwd);
  try {
    for (let page = 0, offset = 0; page < MAX_PAGES; page++, offset += PAGE) {
      const r = await service.list({ active: true, limit: PAGE, offset });
      const existing = r.items.find(s => s.title === IMPACT_DIGEST_SCHEDULE_TITLE);
      if (existing) {
        if (existing.id && existing.prompt !== prompt && typeof service.edit === 'function') {
          try {
            await service.edit({ id: existing.id, action: 'update', patch: { prompt } }, options.sessionId);
          } catch (e) {
            log(`impact digest schedule prompt not updated: ${e}`);
          }
        }
        return 'exists';
      }
      if (!r.items.length || offset + r.items.length >= (r.total ?? offset + r.items.length)) break;
    }
    await service.create({
      title: IMPACT_DIGEST_SCHEDULE_TITLE,
      prompt,
      timing: {
        kind: 'weekly',
        weekly: {
          time: '09:30:00',
          time_zone: options.timeZone || 'UTC',
          weekdays: [1],
        },
      },
      target: { kind: 'new', create: { cwd: options.cwd } },
    }, options.sessionId);
    return 'created';
  } catch (e) {
    log(`impact digest schedule not created: ${redactSyncError(e instanceof Error ? e.message : String(e))}`);
    throw e;
  }
}

/** Make a persistent schedule setup failure visible as a durable finding. */
async function surfaceScheduleFailure(cwd: string, error: unknown): Promise<void> {
  const detail = redactSyncError(error instanceof Error ? error.message : String(error));
  try {
    const { collection } = await detectCollection(cwd);
    await storeMemory(
      `Weekly impact digest schedule setup failed for ${cwd}: ${detail}. The schedule was not created; restart DSH to retry or run \`yapa impact --digest\` manually.`,
      {
        collection,
        tags: ['impact', 'schedule'],
        salience: 2,
        typed: { kind: 'finding' },
      },
    );
  } catch (e) {
    log(`could not record impact digest schedule failure: ${e}`);
  }
}

/** Ensure the single weekly digest schedule once per process after a direct human message. */
export function registerImpactDigestSchedule(ctx: Context, getResolved: () => ResolvedConfig): void {
  let attempted = false;
  ctx.on('session/event', (session, event) => {
    void (async () => {
      try {
        const resolved = getResolved();
        if (!resolved.tasksEnabled || !resolved.core.IMPACT_ENABLED) return;
        if (attempted) return;
        const e = event as { type?: string; data?: Record<string, any> };
        if (e.type !== 'user/message' || e.data?.source?.kind !== 'user') return;
        const cwd = session.header?.cwd;
        if (!cwd) return;
        const service = scheduleService(ctx);
        if (!service) return;
        attempted = true;
        try {
          const created = await ensureImpactDigestSchedule(service, {
            cwd,
            sessionId: session.id,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          });
          if (created === 'created') log('Impact digest scheduled weekly');
          if (created === 'skipped') attempted = false;
        } catch (e) {
          log(`impact digest schedule setup failed: ${e}`);
          await surfaceScheduleFailure(cwd, e);
        }
      } catch (e) {
        log(`impact digest schedule listener failed (non-fatal): ${e}`);
      }
    })();
  });
}
