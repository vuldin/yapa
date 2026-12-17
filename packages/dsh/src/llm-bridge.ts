/**
 * Routes yapa's auxiliary LLM calls (capture extraction, follow-through,
 * janitor, compaction, findings sweep, summary harvest) through the harness's
 * own model registry (`ctx.llm`): provider
 * routes, credentials, and retry policy all come from the deployment instead
 * of separate `YAPA_*_API_KEY` config.
 *
 * Route selection: the harness's `agent-default-model` settings value → a
 * clear, actionable error. Reasoning: `off` when the exact model offers it,
 * else its lowest effort, else none (JSON aux work). The harness rejects an
 * explicit effort the model does not declare before any provider I/O, so the
 * effort is chosen from the model's own metadata through `prepareCall`.
 *
 * @module yapa/llm-bridge
 */
import type { Context } from '@deepseek-ai/cordis';
import type { LlmCallControls, LlmResolvedModelInfo, Message } from '@deepseek-ai/dsh-llm';
import { ReasoningEffortId, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
// Loads the Context `settings` augmentation used by the default-route lookup.
import type {} from '@deepseek-ai/dsh-settings';
import { recordImpact, setHostLLMCaller, type LLMRequestOptions } from '@yapa/core';

/** Auxiliary calls produce JSON; keep reasoning off where the model allows it. */
const AUX_REASONING_EFFORT = 'off';

/**
 * Minimum output cap for an auxiliary call. Core sizes `max_tokens` for the
 * visible JSON (700-1024 for most purposes), but a model that thinks by
 * default (adaptive thinking on Anthropic gateways, where `off` cannot be
 * requested) spends part of the same cap on thinking and truncates the JSON:
 * a spec check on adp/claude-opus-5-5 used exactly its 800-token cap. The
 * floor costs nothing unless the model uses it.
 */
export const AUX_MIN_OUTPUT_TOKENS = 4096;

/**
 * Concrete controls for one auxiliary call on an exact model. `off` when the
 * model declares it; otherwise the lowest declared effort (efforts are listed
 * least to greatest); and no effort at all for a model that declares none (a
 * hand-declared gateway model), which the harness would otherwise reject
 * before dispatch. `temperature` is never sent: the harness route owns
 * sampling, as it does for the main agent, and newer models reject the
 * parameter outright ("`temperature` is deprecated for this model").
 */
export function auxCallControls(
  controls: Readonly<LlmCallControls>,
  model: Readonly<Pick<LlmResolvedModelInfo, 'reasoning'>>,
): LlmCallControls {
  const efforts = (model.reasoning?.efforts ?? []).map(e => String(e.id));
  const { reasoningEffort: _requested, temperature: _temperature, ...rest } = controls;
  if (!efforts.length) return rest;
  if (efforts.includes(AUX_REASONING_EFFORT)) return { ...rest, reasoningEffort: ReasoningEffortId(AUX_REASONING_EFFORT) };
  return { ...rest, reasoningEffort: ReasoningEffortId(efforts[0]) };
}

/** Short, secret-free description of a harness LLM failure (code, HTTP status, message). */
export function describeLlmFailure(failure: unknown): string {
  const f = (failure ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof f.code === 'string' && f.code) parts.push(f.code);
  if (typeof f.status === 'number') parts.push(`HTTP ${f.status}`);
  const message = typeof f.message === 'string' ? f.message.replace(/\s+/g, ' ').trim() : '';
  const head = parts.join(', ');
  const text = head && message ? `${head}: ${message}` : head || message || 'no failure details';
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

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
    // reasoning pass can spend the whole output cap and return no text, so keep
    // reasoning as low as the exact model allows (see auxCallControls).
    const where = `${route.provider}/${route.model}`;
    let text = '';
    let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } | undefined;
    let ok = true;
    const started = Date.now();
    try {
      let prepared;
      try {
        prepared = await ctx.llm.prepareCall(
          {
            provider: route.provider,
            model: route.model,
            maxTokens: Math.max(options.max_tokens ?? 8192, AUX_MIN_OUTPUT_TOKENS),
          },
          undefined,
          auxCallControls,
        );
      } catch (e) {
        throw new Error(`YAPA auxiliary LLM call to ${where} could not be prepared (${describeLlmFailure(e)})`);
      }
      const { reasoningEffort, temperature, maxTokens, stop } = prepared.config;
      const stream = prepared.stream({
        provider: route.provider,
        model: route.model,
        messages,
        ...(systemParts.length && { system: systemParts.join('\n\n') }),
        ...(reasoningEffort !== undefined && { reasoningEffort }),
        ...(temperature !== undefined && { temperature }),
        ...(maxTokens !== undefined && { maxTokens }),
        ...(stop !== undefined && { stop: [...stop] }),
      });
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text;
        if (chunk.type === 'usage') usage = chunk.usage;
        if (chunk.type === 'finish' && !text) {
          const reason = chunk.reason as { kind?: string; failure?: unknown } | undefined;
          const kind = reason?.kind ?? JSON.stringify(chunk.reason);
          const detail = reason?.failure !== undefined ? `; ${describeLlmFailure(reason.failure)}` : '';
          throw new Error(`YAPA auxiliary LLM call to ${where} finished without content (finish reason: ${kind}${detail})`);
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
