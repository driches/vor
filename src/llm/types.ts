/**
 * Provider-agnostic, canonical types shared by every LLM adapter (Anthropic,
 * OpenAI, future). The runner and tool layer speak only this vocabulary;
 * vendor-shaped payloads are confined to each provider's adapter.
 */

/** Stable id for routing config + selecting an adapter at runtime. */
export type ProviderId = 'anthropic' | 'openai' | 'ollama';

/**
 * One message in the conversation transcript. The shape varies by role
 * because each role has different fields the runner cares about:
 *  - `user`: a plain string prompt (we never need structured user content
 *    yet — file content gets injected as text).
 *  - `assistant`: optional `text` (visible reasoning / chat output) and
 *    optional `tool_calls` (the model wants the runner to invoke tools).
 *    May carry `provider_state` (see field doc) for stateless replay.
 *  - `tool`: a tool result the runner appends after executing a call.
 */
export type CanonicalMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      text?: string;
      tool_calls?: CanonicalToolCall[];
      /**
       * Opaque, provider-specific replay blob. The runner round-trips this
       * back into the next request unchanged and never interprets it.
       * OpenAI Responses API populates it with reasoning items so a follow-up
       * stateless call can preserve the model's chain-of-thought across
       * tool calls; Anthropic currently sets nothing here.
       */
      provider_state?: unknown;
    }
  | { role: 'tool'; tool_call_id: string; content: string; is_error?: boolean };

/** A single tool invocation the model has requested. */
export interface CanonicalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * The tool registry shape passed to every provider. Mirrors Anthropic's
 * `input_schema` because that's the simpler JSON-Schema-subset surface;
 * the OpenAI adapter rewrites it into Responses-API shape internally.
 */
export interface CanonicalTool {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

/** A contiguous slice of the system prompt with optional prefix-cache hint. */
export interface SystemPromptBlock {
  text: string;
  /**
   * Place an Anthropic `cache_control` breakpoint at the end of this block.
   * Trailing volatile sections leave this unset/false so per-PR edits don't
   * bust the stable prefix ahead of them.
   */
  cache?: boolean;
}

/** Per-turn knobs the runner passes into every `complete()` call. */
export interface CompleteOptions {
  model: string;
  maxOutputTokens: number;
  system: string | readonly SystemPromptBlock[];
  temperature?: number;
  abortSignal?: AbortSignal;
  /** Anthropic Messages API controls. Ignored by non-Anthropic providers. */
  anthropic?: AnthropicCompleteOptions;
  /** OpenAI Responses API controls. Ignored by non-OpenAI providers. */
  openai?: OpenAICompleteOptions;
  /** Ollama (local & Ollama Cloud) Chat Completions controls. Ignored by non-Ollama providers. */
  ollama?: OllamaCompleteOptions;
}

export interface OllamaCompleteOptions {
  base_url?: string;
  cloud?: boolean;
  timeout_ms?: number;
}

export interface AnthropicCompleteOptions {
  /** Prompt-cache TTL for the static prefix (`'5m'` default, `'1h'` for extended cross-PR caching). */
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
  /** Explicit, warned escape hatch for provider-documented future effort values. */
  unsafe_reasoning_effort_override: string;
};

export type OpenAICompleteOptions = OpenAICompleteOptionsBase &
  (SupportedOpenAIReasoningOptions | UnsafeOpenAIReasoningOptions);

/**
 * Token accounting normalized across vendors. Canonical naming drops the
 * `_input_` infix from Anthropic's `cache_read_input_tokens` /
 * `cache_creation_input_tokens` so both providers can populate the same
 * shape without an awkward rename.
 */
export interface CanonicalUsage {
  input_tokens: number;
  output_tokens: number;
  /**
   * Tokens served from a cache hit (cheaper than fresh `input_tokens`).
   * Both Anthropic and OpenAI report this; pricing differs but the field
   * name is shared.
   */
  cache_read_tokens?: number;
  /**
   * Total tokens written into the prompt cache across all TTLs (both the default
   * 5-minute rate and any `cache_creation_1h_tokens` subset). Both providers can
   * report these; pricing depends on the selected model and TTL bucket.
   */
  cache_creation_tokens?: number;
  /**
   * Subset of `cache_creation_tokens` written at Anthropic's 1-hour ephemeral
   * TTL (`2×` base input rate). Subtracted from `cache_creation_tokens` when
   * pricing the remaining 5-minute cache writes (`1.25×` base input rate).
   */
  cache_creation_1h_tokens?: number;
  /**
   * Hidden chain-of-thought tokens billed as output for OpenAI reasoning models.
   * Already included in `output_tokens` — surfaced separately for telemetry,
   * not for double-counting in cost math.
   */
  reasoning_tokens?: number;
}

/**
 * Why the provider stopped emitting tokens this turn. Normalized to a small
 * set the runner switches on; provider-specific values get collapsed:
 *  - `end_turn`: the model is done and produced a final assistant message
 *  - `tool_calls`: the model wants tools invoked before continuing
 *  - `max_tokens`: hit `maxOutputTokens` mid-stream
 *  - `other`: anything else (refusal, safety stop, content filter, etc.)
 */
export type StopReason = 'end_turn' | 'tool_calls' | 'max_tokens' | 'other';

/** One turn's worth of response normalized for the runner. */
export interface CompleteResponse {
  text: string;
  tool_calls: CanonicalToolCall[];
  stop_reason: StopReason;
  usage: CanonicalUsage;
  /** See CanonicalMessage.assistant.provider_state — same opaque blob. */
  provider_state?: unknown;
}

/**
 * Provider adapter contract. Every concrete adapter (Anthropic, OpenAI)
 * implements this so the runner has exactly one code path regardless of
 * which vendor is configured.
 */
/**
 * Single source of truth for the per-provider `inputTokensFullRate`
 * formula. Real adapters delegate here; FakeProviders in the test/eval
 * harness delegate here. Without this, the formula was duplicated in
 * four places (anthropic-provider, openai-provider, runner.test
 * FakeProvider, eval orchestrator-adapter FakeProvider) and any change
 * had to touch all four — PR #20 self-review #3300871789 caught this
 * after fix #3300684724 removed the runner's inline branch.
 *
 * Semantics: returns the input_tokens value to populate when feeding
 * an Anthropic-shape `ModelUsage` to the per-model Budget accumulator
 * (whose billable formula is `input_tokens + cache_creation_input_tokens`).
 *  - Anthropic: `usage.input_tokens` unchanged (already excludes cache_read).
 *  - OpenAI: `usage.input_tokens - cache_read_tokens - cache_creation_tokens`
 *    (both cache buckets are subsets of input_tokens charged separately).
 */
export function inputTokensFullRateFor(providerId: ProviderId, usage: CanonicalUsage): number {
  if (providerId === 'anthropic') return usage.input_tokens;
  // OpenAI and OpenAI-compatible (Ollama) report cached tokens inside prompt/input_tokens.
  return Math.max(
    0,
    usage.input_tokens - (usage.cache_read_tokens ?? 0) - (usage.cache_creation_tokens ?? 0),
  );
}

export interface LLMProvider {
  readonly id: ProviderId;
  complete(
    messages: CanonicalMessage[],
    tools: CanonicalTool[],
    opts: CompleteOptions,
  ): Promise<CompleteResponse>;
  /**
   * Returns the input-token count that should populate the `input_tokens`
   * field when feeding an Anthropic-shape `ModelUsage` to the per-model
   * Budget accumulator (whose billable formula is `input_tokens +
   * cache_creation_input_tokens`). The result is the portion of input
   * charged at the full per-token rate (excludes any cached/discounted
   * portion). Provider-specific math:
   *  - Anthropic returns `usage.input_tokens` unchanged — Anthropic's
   *    `input_tokens` field already EXCLUDES cache_read (which is reported
   *    as a separate field) and cache_creation is passed to Budget via its
   *    own `cache_creation_input_tokens` field.
   *  - OpenAI returns `usage.input_tokens - cache_read_tokens` — OpenAI's
   *    `input_tokens` INCLUDES cached tokens as a subset (charged at the
   *    discounted cache_read rate), so the full-rate portion is the
   *    difference.
   *
   * Centralizing this on the provider keeps the runner's budget accounting
   * vendor-neutral — the runner just calls this method and forwards the
   * result to Budget as `input_tokens`.
   *
   * The asymmetry above also fixes a related cost-computation bug for
   * OpenAI: `costFromUsage` charges `input_tokens * input_rate +
   * cache_read_tokens * cache_read_rate`. Without the subtraction, the
   * cached portion is double-charged (full rate + discounted rate). With
   * the subtraction, the math matches OpenAI's actual billing model.
   */
  inputTokensFullRate(usage: CanonicalUsage): number;
}
