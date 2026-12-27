/**
 * Core-owned LLM, structured worker, vision, and OCR outbound ports.
 *
 * Zero vendor SDK imports (`@anthropic-ai/sdk`, `openai`, `tesseract.js`).
 * Concrete adapters live in `src/llm/`, `src/vision/`, and `src/ocr/`.
 */

import type { z } from 'zod';
import type { Budget } from '../util/budget.js';

/** Stable id for routing config + selecting an adapter at runtime. */
export type ProviderId = 'anthropic' | 'openai';

/**
 * One message in the conversation transcript.
 */
export type CanonicalMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      text?: string;
      tool_calls?: CanonicalToolCall[];
      provider_state?: unknown;
    }
  | { role: 'tool'; tool_call_id: string; content: string; is_error?: boolean };

/** A single tool invocation the model has requested. */
export interface CanonicalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Tool schema shape passed to every LLM provider adapter. */
export interface CanonicalTool {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

/** A contiguous slice of the system prompt with optional prefix-cache hint. */
export interface SystemPromptBlock {
  text: string;
  cache?: boolean;
}

/** Per-turn knobs passed into every `complete()` call. */
export interface CompleteOptions {
  model: string;
  maxOutputTokens: number;
  system: string | readonly SystemPromptBlock[];
  temperature?: number;
  abortSignal?: AbortSignal;
  anthropic?: AnthropicCompleteOptions;
  openai?: OpenAICompleteOptions;
}

export interface AnthropicCompleteOptions {
  prompt_cache_ttl?: '5m' | '1h';
}

interface OpenAICompleteOptionsBase {
  service_tier?: 'auto' | 'default' | 'flex';
  prompt_cache_key?: string;
  prompt_cache_retention?: 'in_memory' | '24h';
  text_verbosity?: 'low' | 'medium' | 'high';
}

type SupportedOpenAIReasoningOptions = {
  reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  unsafe_reasoning_effort_override?: never;
};

type UnsafeOpenAIReasoningOptions = {
  reasoning_effort?: never;
  unsafe_reasoning_effort_override: string;
};

export type OpenAICompleteOptions = OpenAICompleteOptionsBase &
  (SupportedOpenAIReasoningOptions | UnsafeOpenAIReasoningOptions);

/** Token accounting normalized across vendors. */
export interface CanonicalUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  cache_creation_1h_tokens?: number;
  reasoning_tokens?: number;
}

/** Why the provider stopped emitting tokens this turn. */
export type StopReason = 'end_turn' | 'tool_calls' | 'max_tokens' | 'other';

/** One turn's worth of response normalized for the agent runner. */
export interface CompleteResponse {
  text: string;
  tool_calls: CanonicalToolCall[];
  stop_reason: StopReason;
  usage: CanonicalUsage;
  provider_state?: unknown;
}

/**
 * Single source of truth for per-provider `inputTokensFullRate` math.
 */
export function inputTokensFullRateFor(providerId: ProviderId, usage: CanonicalUsage): number {
  if (providerId === 'anthropic') return usage.input_tokens;
  return usage.input_tokens - (usage.cache_read_tokens ?? 0) - (usage.cache_creation_tokens ?? 0);
}

/** Core LLM provider outbound port. */
export interface LLMProvider {
  readonly id: ProviderId;
  complete(
    messages: CanonicalMessage[],
    tools: CanonicalTool[],
    opts: CompleteOptions,
  ): Promise<CompleteResponse>;
  inputTokensFullRate(usage: CanonicalUsage): number;
}

/**
 * Best-effort provider inference from a model id.
 */
export function inferProviderFromModel(model: string): ProviderId {
  if (model.startsWith('claude-')) return 'anthropic';
  if (/^(gpt-|o\d|chatgpt-)/.test(model)) return 'openai';
  throw new Error(
    `Cannot infer provider from model "${model}". Set 'provider:' explicitly in .vor.yml.`,
  );
}

export interface CreateProviderInput {
  modelId: string;
  apiKey: string;
  providerHint?: ProviderId;
}

export type LLMProviderFactory = (input: CreateProviderInput) => LLMProvider;

// ---------------------------------------------------------------------------
// Single-shot structured worker port (preflight & usage-claim verification)
// ---------------------------------------------------------------------------

export interface StructuredCompletionRequest {
  model: string;
  maxTokens: number;
  temperature: number;
  system: string;
  user: string;
}

export interface StructuredCompletionResponse {
  text: string | null;
  usage: CanonicalUsage;
}

export interface StructuredWorkerPort {
  completeText(req: StructuredCompletionRequest): Promise<StructuredCompletionResponse>;
}

export interface WorkerInvocation<Schema extends z.ZodTypeAny> {
  task: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  responseSchema: Schema;
}

export interface WorkerResult<T> {
  parsed: T;
  rawText: string;
  usage: CanonicalUsage;
}

export interface StructuredWorkerClient {
  invoke<Schema extends z.ZodTypeAny>(
    inv: WorkerInvocation<Schema>,
  ): Promise<WorkerResult<z.infer<Schema>>>;
}

export type StructuredWorkerFactory = (opts: {
  providerId: ProviderId;
  apiKey: string;
  budget: Budget;
  model: string;
}) => StructuredWorkerPort | undefined;

// ---------------------------------------------------------------------------
// Vision & OCR outbound ports
// ---------------------------------------------------------------------------

export type VisionMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface VisionDescription {
  description: string;
}

export interface VisionClient {
  describe(image: Buffer, mediaType: VisionMediaType): Promise<VisionDescription>;
}

export type VisionClientFactory = (opts: {
  providerId: ProviderId;
  apiKey: string;
  budget: Budget;
  model: string;
}) => VisionClient | undefined;

export function mediaTypeForPath(filePath: string): VisionMediaType | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return undefined;
}

export interface OcrResult {
  text: string;
  confidence: number;
}

export interface OcrEngine {
  recognize(image: Buffer): Promise<OcrResult>;
  terminate(): Promise<void>;
}

export type OcrEngineFactory = (opts?: {
  assetsDir?: string;
  languages?: readonly string[];
  maxImageBytes?: number;
}) => OcrEngine;

export type OcrOnceFn = (
  image: Buffer,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    assetsDir?: string;
    languages?: readonly string[];
    maxImageBytes?: number;
  },
) => Promise<OcrResult>;
