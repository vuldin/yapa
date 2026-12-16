/**
 * Routes yapa's auxiliary LLM calls (capture extraction, follow-through,
 * janitor, compaction, findings sweep, summary harvest) through the harness's
 * own model registry (`ctx.llm`): provider
 * routes, credentials, and retry policy all come from the deployment instead
 * of separate `YAPA_*_API_KEY` config.
 *
 * Route selection: the harness's `agent-default-model` settings value → a
 * clear, actionable error. Reasoning effort defaults to `off` (JSON aux work).
 *
 * @module yapa/llm-bridge
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/dsh-llm';
import { ReasoningEffortId, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
// Loads the Context `settings` augmentation used by the default-route lookup.
import type {} from '@deepseek-ai/dsh-settings';
import { recordImpact, setHostLLMCaller, type LLMRequestOptions } from '@yapa/core';

/** Auxiliary calls produce JSON; keep reasoning off. */
const AUX_REASONING_EFFORT = 'off';

/** A non-negative token count, whatever a malformed stream chunk carries. */
const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Read the deployment's default agent route from the live settings form. */
function defaultRoute(ctx: Context): { provider?: string; model?: string } {
  try {
    const entry = ctx.settings.describe().find(d => d.ns === 'agent-default-model');
    const v = entry?.value as { provider?: unknown; model?: unknown } | undefined;
    return {
      provider: typeof v?.provider === 'string' ? v.provider : undefined,
      model: typeof v?.model === 'string' ? v.model : undefined,
    };
  } catch (e) {
    // Keep the diagnostic: a broken settings read must not look like "no route".
    process.stderr.write(`[yapa] could not read the harness default model route from settings: ${e}\n`);
    return {};
  }
}

/**
 * Install the core host-LLM caller backed by `ctx.llm`. The returned disposer
 * (effect-scoped) clears the override so HMR/reload never leaks a stale route.
 */
export function installLlmBridge(ctx: Context): void {
  setHostLLMCaller(async (options: LLMRequestOptions): Promise<string> => {
    const fallback = defaultRoute(ctx);
    const route = {
      provider: fallback.provider,
      model: fallback.model,
    };
    if (!route.provider || !route.model) {
      throw new Error(
        'YAPA auxiliary LLM has no route: configure the harness default model.',
      );
    }

    // System-role content rides the dedicated system slot; the conversation
    // carries user/assistant messages only (per the GenerateOptions contract).
    const systemParts: string[] = [];
    const messages: Message[] = [];
    for (const m of options.messages) {
      if (m.role === 'system') {
        systemParts.push(m.content);
      } else if (m.role === 'user') {
        messages.push(createUserMessage({
          content: [{ type: 'text', text: m.content }],
          source: { kind: 'aux' },
        }));
      } else {
        messages.push(createAssistantMessage({
          content: [{ type: 'text', text: m.content }],
          source: { provider: route.provider, model: route.model },
        }));
      }
    }

    // Aux calls produce JSON for extraction, follow-through and maintenance. A
    // reasoning pass can spend the whole output cap and return no text (the
    // "finished without content" failure), so keep reasoning off.
    let text = '';
    let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } | undefined;
    let ok = true;
    const started = Date.now();
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      messages,
      ...(systemParts.length && { system: systemParts.join('\n\n') }),
      temperature: options.temperature ?? 0,
      maxTokens: options.max_tokens ?? 8192,
      reasoningEffort: ReasoningEffortId(AUX_REASONING_EFFORT),
    });
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text;
        if (chunk.type === 'usage') usage = chunk.usage;
        if (chunk.type === 'finish' && !text) {
          const reason = (chunk.reason as { kind?: string } | undefined)?.kind ?? JSON.stringify(chunk.reason);
          throw new Error(`YAPA auxiliary LLM call finished without content (finish reason: ${reason})`);
        }
      }
    } catch (e) {
      ok = false;
      throw e;
    } finally {
      // Measured usage of the auxiliary call, by purpose (capture, resolver,
      // janitor, ...). A call that throws is recorded as failed; the ledger
      // never blocks or changes the call's outcome.
      recordImpact({
        kind: 'aux.call',
        purpose: options.purpose ?? 'aux',
        provider: route.provider,
        model: route.model,
        ok,
        duration_ms: Date.now() - started,
        ...(usage ? {
          tokens: {
            input: count(usage.inputTokens),
            output: count(usage.outputTokens),
            ...(usage.cacheReadTokens !== undefined ? { cache_read: count(usage.cacheReadTokens) } : {}),
            ...(usage.cacheWriteTokens !== undefined ? { cache_write: count(usage.cacheWriteTokens) } : {}),
            ...(usage.reasoningTokens !== undefined ? { reasoning: count(usage.reasoningTokens) } : {}),
          },
        } : {}),
      });
    }
    return text;
  });

  ctx.effect(() => () => setHostLLMCaller(undefined));
}
