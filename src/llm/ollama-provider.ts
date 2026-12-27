/**
 * Ollama adapter implementing {@link LLMProvider} for both local Ollama daemons
 * (`http://localhost:11434/v1`) and Ollama Cloud (`https://ollama.com/v1`) via
 * Ollama's OpenAI-compatible Chat Completions endpoint (`/v1/chat/completions`).
 *
 * Reuses the bundled `openai` SDK with zero new dependencies.
 */

import OpenAI from 'openai';
import { logger } from '../util/logger.js';
import type {
  CanonicalMessage,
  CanonicalTool,
  CanonicalToolCall,
  CanonicalUsage,
  CompleteOptions,
  CompleteResponse,
  LLMProvider,
  StopReason,
  SystemPromptBlock,
} from './types.js';
import { inputTokensFullRateFor } from './types.js';

export const DEFAULT_OLLAMA_LOCAL_BASE_URL = 'http://localhost:11434/v1';
export const DEFAULT_OLLAMA_CLOUD_BASE_URL = 'https://ollama.com/v1';
export const DEFAULT_OLLAMA_TIMEOUT_MS = 300_000;
/** Per-request completion cap so high cumulative budgets don't exceed server limits. */
export const OLLAMA_MAX_PER_REQUEST_TOKENS = 32_768;

const BLOCKED_OLLAMA_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

function isBlockedOllamaHost(hostname: string): boolean {
  const unbracketed = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  const literal = unbracketed.split('%')[0] ?? unbracketed;
  // URL normalizes IPv4-mapped IPv6 literals to ::ffff:hhhh:hhhh. Apply
  // the identical IPv4 metadata/link-local block to that equivalent spelling.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(literal);
  const high = mapped ? Number.parseInt(mapped[1]!, 16) : 0;
  const low = mapped ? Number.parseInt(mapped[2]!, 16) : 0;
  const host = mapped ? `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}` : literal;
  if (BLOCKED_OLLAMA_METADATA_HOSTS.has(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  return false;
}

/**
 * Normalize an Ollama host or base URL to an OpenAI-compatible `/v1` base URL.
 * Rejects non-HTTP(S) schemes, embedded credentials, and cloud metadata hosts
 * as literal URL guards; this is not DNS resolution or rebinding protection.
 */
export function normalizeOllamaBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Ollama base URL cannot be empty.');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch (err) {
    throw new Error(`Invalid Ollama base URL "${raw}": ${(err as Error).message}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported Ollama URL protocol "${parsed.protocol}". Expected http: or https:.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials in Ollama base URL are not allowed.');
  }
  if (isBlockedOllamaHost(parsed.hostname)) {
    throw new Error(`Blocked Ollama host "${parsed.hostname}".`);
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/api')) {
    pathname = `${pathname.slice(0, -4)}/v1`;
  } else if (!pathname.endsWith('/v1')) {
    pathname = `${pathname}/v1`;
  }
  parsed.pathname = pathname || '/v1';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

/** True when a normalized Ollama URL targets hosted Ollama Cloud (`https://ollama.com/...`). */
export function isOllamaCloudUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(normalizeOllamaBaseUrl(baseUrl));
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'ollama.com' || parsed.hostname.endsWith('.ollama.com'))
    );
  } catch {
    return false;
  }
}

/**
 * Resolve the effective Ollama OpenAI-compatible base URL:
 *   1. Explicit `baseUrl` (`providers.ollama.base_url` / `--ollama-host` / `INPUT_OLLAMA_HOST`)
 *   2. `cloud === true` → `https://ollama.com/v1`
 *   3. `envHost` (`OLLAMA_HOST`)
 *   4. Non-empty `apiKey` (`OLLAMA_API_KEY`) unless `cloud === false` → `https://ollama.com/v1`
 *   5. Local default `http://localhost:11434/v1`
 */
export function resolveOllamaBaseUrl(opts: {
  baseUrl?: string;
  cloud?: boolean;
  envHost?: string;
  apiKey?: string;
}): string {
  if (opts.baseUrl?.trim()) {
    return normalizeOllamaBaseUrl(opts.baseUrl);
  }
  if (opts.cloud === true) {
    return DEFAULT_OLLAMA_CLOUD_BASE_URL;
  }
  if (opts.envHost?.trim()) {
    return normalizeOllamaBaseUrl(opts.envHost);
  }
  if (opts.cloud !== false && opts.apiKey?.trim()) {
    return DEFAULT_OLLAMA_CLOUD_BASE_URL;
  }
  return DEFAULT_OLLAMA_LOCAL_BASE_URL;
}

export function canonicalMessagesToChatMessages(
  messages: readonly CanonicalMessage[],
  system: string | readonly SystemPromptBlock[],
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  const systemText =
    typeof system === 'string'
      ? system.trim()
      : system
          .map((b) => b.text)
          .filter((t) => t.length > 0)
          .join('\n\n')
          .trim();
  if (systemText.length > 0) {
    out.push({ role: 'system', content: systemText });
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
      continue;
    }
    if (msg.role === 'assistant') {
      const toolCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] | undefined =
        msg.tool_calls && msg.tool_calls.length > 0
          ? msg.tool_calls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            }))
          : undefined;
      out.push({
        role: 'assistant',
        content: msg.text ?? (toolCalls ? null : ''),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    out.push({
      role: 'tool',
      tool_call_id: msg.tool_call_id,
      content: msg.content,
    });
  }

  return out;
}

export function canonicalToolsToChatTools(
  tools: readonly CanonicalTool[],
): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

function parseToolArguments(raw: string, toolName: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    void logger.warn(`ollama: tool "${toolName}" returned non-object arguments; defaulting to {}`);
    return {};
  } catch {
    void logger.warn(
      `ollama: failed to parse JSON tool arguments for "${toolName}"; defaulting to {}`,
    );
    return {};
  }
}

export function chatCompletionToCanonical(
  completion: OpenAI.Chat.Completions.ChatCompletion,
): CompleteResponse {
  const choice = completion.choices[0];
  const message = choice?.message;
  const text = message?.content ?? '';

  const toolCalls: CanonicalToolCall[] = [];
  const rawToolCalls = message?.tool_calls ?? [];
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const tc = rawToolCalls[i]!;
    if (tc.type !== 'function') continue;
    toolCalls.push({
      id: tc.id || `call_${i}`,
      name: tc.function.name,
      arguments: parseToolArguments(tc.function.arguments, tc.function.name),
    });
  }

  const finishReason = choice?.finish_reason;
  let stopReason: StopReason;
  if (toolCalls.length > 0 || finishReason === 'tool_calls') {
    stopReason = 'tool_calls';
  } else if (finishReason === 'length') {
    stopReason = 'max_tokens';
  } else if (finishReason === 'stop') {
    stopReason = 'end_turn';
  } else {
    stopReason = 'other';
  }

  const cachedTokens = completion.usage?.prompt_tokens_details?.cached_tokens;
  const usage: CanonicalUsage = {
    input_tokens: completion.usage?.prompt_tokens ?? 0,
    output_tokens: completion.usage?.completion_tokens ?? 0,
    ...(typeof cachedTokens === 'number' && cachedTokens > 0
      ? { cache_read_tokens: cachedTokens }
      : {}),
  };

  return {
    text,
    tool_calls: toolCalls,
    stop_reason: stopReason,
    usage,
  };
}

export interface OllamaProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  client?: OpenAI;
}

export class OllamaProvider implements LLMProvider {
  readonly id = 'ollama' as const;
  readonly baseUrl: string;
  private readonly client: OpenAI;

  constructor(opts: OllamaProviderOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_OLLAMA_LOCAL_BASE_URL;
    const effectiveKey = opts.apiKey?.trim() || 'ollama';
    this.client =
      opts.client ??
      new OpenAI({
        baseURL: this.baseUrl,
        apiKey: effectiveKey,
        timeout: opts.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS,
      });
  }

  async complete(
    messages: CanonicalMessage[],
    tools: CanonicalTool[],
    opts: CompleteOptions,
  ): Promise<CompleteResponse> {
    const chatMessages = canonicalMessagesToChatMessages(messages, opts.system);
    const chatTools = canonicalToolsToChatTools(tools);
    const completion = await this.client.chat.completions.create(
      {
        model: opts.model,
        messages: chatMessages,
        ...(chatTools.length > 0 ? { tools: chatTools } : {}),
        max_tokens: Math.min(opts.maxOutputTokens, OLLAMA_MAX_PER_REQUEST_TOKENS),
        temperature: opts.temperature ?? 0.5,
      },
      opts.abortSignal ? { signal: opts.abortSignal } : undefined,
    );
    return chatCompletionToCanonical(completion);
  }

  inputTokensFullRate(usage: CanonicalUsage): number {
    return inputTokensFullRateFor('ollama', usage);
  }
}
