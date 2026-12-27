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

import {
  DEFAULT_OLLAMA_CLOUD_BASE_URL,
  DEFAULT_OLLAMA_LOCAL_BASE_URL,
  isOllamaCloudUrl,
  normalizeOllamaBaseUrl,
  resolveOllamaBaseUrl,
} from '../ports/llm.js';

export {
  DEFAULT_OLLAMA_CLOUD_BASE_URL,
  DEFAULT_OLLAMA_LOCAL_BASE_URL,
  isOllamaCloudUrl,
  normalizeOllamaBaseUrl,
  resolveOllamaBaseUrl,
};
export const DEFAULT_OLLAMA_TIMEOUT_MS = 300_000;
/** Per-request completion cap so high cumulative budgets don't exceed server limits. */
export const OLLAMA_MAX_PER_REQUEST_TOKENS = 32_768;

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
