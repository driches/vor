/**
 * Core-owned LLM, structured worker, vision, and OCR outbound ports.
 *
 * Zero vendor SDK imports (`@anthropic-ai/sdk`, `openai`, `tesseract.js`).
 * Concrete adapters live in `src/llm/`, `src/vision/`, and `src/ocr/`.
 */

import type { z } from 'zod';
import type { Budget } from '../util/budget.js';

/** Stable id for routing config + selecting an adapter at runtime. */
export type ProviderId = 'anthropic' | 'openai' | 'ollama';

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
  ollama?: OllamaCompleteOptions;
}

export interface OllamaCompleteOptions {
  base_url?: string;
  cloud?: boolean;
  timeout_ms?: number;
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
  // OpenAI and OpenAI-compatible (Ollama) report cached tokens inside prompt/input_tokens.
  return Math.max(
    0,
    usage.input_tokens - (usage.cache_read_tokens ?? 0) - (usage.cache_creation_tokens ?? 0),
  );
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
  if (model.endsWith(':cloud') || model.endsWith('-cloud') || model.includes(':')) return 'ollama';
  if (/^(gpt-|o\d|chatgpt-)/.test(model)) return 'openai';
  throw new Error(
    `Cannot infer provider from model "${model}". Set 'provider:' explicitly in .vor.yml.`,
  );
}

export interface CreateProviderInput {
  modelId: string;
  apiKey: string;
  providerHint?: ProviderId;
  ollama?: OllamaCompleteOptions;
}

export const DEFAULT_OLLAMA_LOCAL_BASE_URL = 'http://localhost:11434/v1';
export const DEFAULT_OLLAMA_CLOUD_BASE_URL = 'https://ollama.com/v1';

const BLOCKED_OLLAMA_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254', // AWS metadata uses a unique local IPv6 address (#5068878369).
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
  } catch {
    // Malformed URLs can still contain credentials.
    throw new Error('Invalid Ollama base URL.');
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
 *   2. `cloud === true` -> `https://ollama.com/v1`
 *   3. `envHost` (`OLLAMA_HOST`)
 *   4. Non-empty `apiKey` (`OLLAMA_API_KEY`) unless `cloud === false` -> `https://ollama.com/v1`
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
