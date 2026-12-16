/**
 * Impact measurement for DSH (docs/impact.md).
 *
 * Stamps this host and YAPA version onto core's local ledger, and records the
 * measured token usage of every completed model step. DSH reports exact
 * counts on each `assistant/message` event (`usage`), so no transcript
 * parsing is needed. YAPA's injected context and auxiliary calls record their
 * own events where they happen (injector.ts, llm-bridge.ts); memory and task
 * lifecycle counters are recorded by core.
 *
 * Only counts and opaque ids are recorded — never prompt text, memory
 * content or task titles.
 *
 * @module yapa/impact
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import { recordImpact, setImpactContext } from '@yapa/core';
import { VERSION } from './version.js';

interface StepUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/** A non-negative token count, whatever a malformed event carries. */
const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function registerImpact(ctx: Context): void {
  setImpactContext({ host: 'dsh', version: VERSION });
  ctx.effect(() => () => setImpactContext(undefined));

  ctx.on('session/event', (session, event) => {
    try {
      if (event.type !== 'assistant/message') return;
      const data = event.data as {
        usage?: StepUsage;
        message?: { source?: { provider?: unknown; model?: unknown } };
      };
      if (!data || typeof data !== 'object' || !data.usage || typeof data.usage !== 'object') return;
      const source = data.message?.source;
      const u = data.usage;
      recordImpact({
        kind: 'session.usage',
        session: session.id,
        ...(typeof source?.provider === 'string' ? { provider: source.provider } : {}),
        ...(typeof source?.model === 'string' ? { model: source.model } : {}),
        tokens: {
          input: count(u.inputTokens),
          output: count(u.outputTokens),
          ...(u.cacheReadTokens !== undefined ? { cache_read: count(u.cacheReadTokens) } : {}),
          ...(u.cacheWriteTokens !== undefined ? { cache_write: count(u.cacheWriteTokens) } : {}),
          ...(u.reasoningTokens !== undefined ? { reasoning: count(u.reasoningTokens) } : {}),
        },
      });
    } catch {
      // Measurement must never break the session event firehose.
    }
  });

  ctx.on('tools/result', (exec, _result) => {
    try {
      const name = (exec as { name?: unknown })?.name;
      if (typeof name !== 'string' || !name.startsWith('yapa_')) return;
      recordImpact({ kind: 'tool.called', tool: name });
    } catch {
      // Measurement must never break tool results.
    }
  });
}
