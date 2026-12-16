import { spawn } from 'node:child_process';
import { getConfig, getCurationModel, setConfig } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMRequestOptions {
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  /** Request JSON output where the provider supports it (OpenAI-compatible only). */
  json_mode?: boolean;
  /** What the call is for (capture, resolver, janitor, ...); recorded in the impact ledger when a host reports usage. */
  purpose?: string;
}

/**
 * Host-installed override for the curation/auxiliary LLM. A host harness
 * (e.g. the DSH plugin) routes these calls through its own model registry —
 * provider routes, credentials, and retries included — instead of yapa's
 * per-provider HTTP config. Capture extraction, follow-through, the janitor,
 * findings sweep, compaction and summary harvest all funnel through
 * `callCurationLLM`, so this one override covers every auxiliary call.
 */
export type HostLLMCaller = (options: LLMRequestOptions) => Promise<string>;

let hostCaller: HostLLMCaller | undefined;

/** Install (or clear, with `undefined`) the host LLM caller. */
export function setHostLLMCaller(caller: HostLLMCaller | undefined): void {
  hostCaller = caller;
}

/**
 * Subscription users have no API key: route the default `anthropic` provider
 * through `claude -p` (haiku unless a model is set). A host-installed caller
 * still wins at call time.
 */
export function useSubscriptionModelIfNoKey(): void {
  const config = getConfig();
  if (config.CURATION_LLM_PROVIDER === 'anthropic' && !config.ANTHROPIC_API_KEY) {
    setConfig({ ...config, CURATION_LLM_PROVIDER: 'claude-cli', CURATION_MODEL: config.CURATION_MODEL || 'haiku' });
  }
}

/**
 * Call the configured curation LLM and return raw text content.
 * Follows the same switch pattern as src/embeddings.ts.
 */
export async function callCurationLLM(options: LLMRequestOptions): Promise<string> {
  if (hostCaller) return hostCaller(options);
  const model = getCurationModel();
  switch (getConfig().CURATION_LLM_PROVIDER) {
    case 'fireworks':
      return fetchOpenAICompatible(
        'https://api.fireworks.ai/inference/v1/chat/completions',
        getConfig().FIREWORKS_API_KEY,
        model,
        options,
      );
    case 'openai':
      return fetchOpenAICompatible(
        'https://api.openai.com/v1/chat/completions',
        getConfig().OPENAI_API_KEY,
        model,
        options,
      );
    case 'anthropic':
      return fetchAnthropic(getConfig().ANTHROPIC_API_KEY, model, options);
    case 'ollama':
      return fetchOllama(getConfig().OLLAMA_URL, model, options);
    case 'claude-cli':
      return callClaudeCli(model, options);
    default:
      throw new Error(`Unknown curation LLM provider: ${getConfig().CURATION_LLM_PROVIDER}`);
  }
}

async function fetchOpenAICompatible(
  url: string,
  apiKey: string,
  model: string,
  options: LLMRequestOptions,
): Promise<string> {
  if (!apiKey) throw new Error(`Missing API key for ${getConfig().CURATION_LLM_PROVIDER}`);
  const body: Record<string, any> = {
    model,
    messages: options.messages,
    temperature: options.temperature ?? 0,
    max_tokens: options.max_tokens ?? 4096,
  };
  if (options.json_mode) body.response_format = { type: 'json_object' };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`LLM API error: ${response.status} ${await response.text()}`);
  }

  const data: any = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error(`Unexpected LLM response shape: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return content;
}

async function fetchAnthropic(
  apiKey: string,
  model: string,
  options: LLMRequestOptions,
): Promise<string> {
  if (!apiKey) throw new Error('Missing getConfig().ANTHROPIC_API_KEY for curation');

  // Anthropic separates the system prompt from the messages array.
  const systemMsgs = options.messages.filter(m => m.role === 'system').map(m => m.content);
  const chatMsgs = options.messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role, content: m.content }));

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: options.max_tokens ?? 4096,
      temperature: options.temperature ?? 0,
      system: systemMsgs.join('\n\n') || undefined,
      messages: chatMsgs,
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic API error: ${response.status} ${await response.text()}`);
  }

  const data: any = await response.json();
  const block = data.content?.[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error(`Unexpected Anthropic response shape: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return block.text;
}

async function fetchOllama(
  ollamaUrl: string,
  model: string,
  options: LLMRequestOptions,
): Promise<string> {
  const response = await fetch(`${ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: options.messages,
      stream: false,
      options: {
        temperature: options.temperature ?? 0,
        num_predict: options.max_tokens ?? 4096,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Ollama API error: ${response.status} ${await response.text()}`);
  }

  const data: any = await response.json();
  if (typeof data.message?.content !== 'string') {
    throw new Error(`Unexpected Ollama response shape: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.message.content;
}

/** Env marker set on aux `claude -p` children so YAPA's own hooks no-op there. */
export const HOOK_CHILD_ENV = 'YAPA_HOOK_CHILD';

const CLAUDE_CLI_TIMEOUT_MS = 120_000;

/**
 * Run the aux call through the local Claude Code CLI, so subscription users
 * need no separate API key. `--safe-mode` drops hooks, plugins, MCP servers and
 * CLAUDE.md (auth is kept, unlike `--bare`), `--tools ""` makes it a pure
 * completion, and HOOK_CHILD_ENV is a second guard against hook recursion.
 */
export function buildClaudeCliArgs(model: string, system: string): string[] {
  const args = ['-p', '--safe-mode', '--model', model, '--tools', '', '--no-session-persistence', '--output-format', 'text'];
  if (system) args.push('--system-prompt', system);
  return args;
}

async function callClaudeCli(model: string, options: LLMRequestOptions): Promise<string> {
  const system = options.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const prompt = options.messages
    .filter(m => m.role !== 'system')
    .map(m => (m.role === 'assistant' ? `Assistant: ${m.content}` : m.content))
    .join('\n\n');

  return new Promise((resolve, reject) => {
    const child = spawn('claude', buildClaudeCliArgs(model, system), {
      env: { ...process.env, [HOOK_CHILD_ENV]: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`claude -p timed out after ${CLAUDE_CLI_TIMEOUT_MS}ms`));
    }, CLAUDE_CLI_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`claude -p exited ${code}: ${err.trim().slice(0, 300)}`));
    });
    child.stdin.end(prompt);
  });
}
