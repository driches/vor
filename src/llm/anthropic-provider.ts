/**
 * Anthropic adapter implementing the canonical `LLMProvider` surface.
 *
 * The runner calls `provider.complete()` through this adapter — vendor-shaped
 * payloads (cache_control breakpoints, Anthropic usage fields) are confined
 * to this module. It owns:
 *  1. The class adapter (`AnthropicProvider`) — the public surface for the
 *     runner and any future provider-agnostic caller.
 *  2. The cache-breakpoint helpers (`markLatestMessageForCaching`,
 *     `markLastBlockForCaching`) used internally by `complete()` to maintain
 *     the sliding-window cache_control on tool-result turns.
 *
 * The conversion helpers (canonicalMessagesToAnthropic, canonicalToolsToAnthropic,
 * anthropicResponseToCanonical) are exported as named exports so the unit tests
 * can pin their behavior directly. They are not part of the cross-module API
 * contract — only the AnthropicProvider class is intended for callers outside
 * src/llm/.
 */

import Anthropic from '@anthropic-ai/sdk';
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

/**
 * Anthropic SDK's hard ceiling on `max_tokens` when NOT using streaming.
 * Above this, `messages.create` throws "Streaming is strongly recommended
 * for operations that may take longer than 10 minutes." (the SDK's
 * 10-minute non-streaming timeout). Sonnet 4.6's per-request max is also
 * 8192 today, so this doubles as the model-side ceiling.
 *
 * Exported so tests can pin the cap behavior; bump in lockstep with the
 * SDK if Anthropic raises the threshold.
 */
export const SAFE_NON_STREAMING_MAX_TOKENS = 8192;

function ephemeralCacheControl(ttl?: '5m' | '1h'): Anthropic.CacheControlEphemeral {
  // `@anthropic-ai/sdk@0.39.0`'s `CacheControlEphemeral` type only declares
  // `{ type: 'ephemeral' }`, while Anthropic's Messages API accepts `ttl: '1h'`
  // on ephemeral cache breakpoints. Omit `ttl` for default `'5m'` so requests
  // stay byte-identical unless `'1h'` is explicitly configured.
  if (ttl === '1h') {
    return { type: 'ephemeral', ttl: '1h' } as unknown as Anthropic.CacheControlEphemeral;
  }
  return { type: 'ephemeral' };
}

/**
 * Convert a string or `[stable, volatile]` block list into Anthropic `system`
 * text blocks while keeping total system `cache_control` breakpoints <= 1
 * (so `1 (tools) + 1 (system) + 2 (messages) <= 4`).
 */
export function buildAnthropicSystemBlocks(
  system: string | readonly SystemPromptBlock[],
  promptCacheTtl?: '5m' | '1h',
): Anthropic.TextBlockParam[] {
  if (typeof system === 'string') {
    return [
      {
        type: 'text',
        text: system,
        cache_control: ephemeralCacheControl(promptCacheTtl),
      },
    ];
  }

  const nonEmpty = system.filter((b) => b.text.length > 0);
  if (nonEmpty.length === 0) {
    return [{ type: 'text', text: '' }];
  }

  let lastCachedIdx = -1;
  for (let i = nonEmpty.length - 1; i >= 0; i--) {
    if (nonEmpty[i]!.cache) {
      lastCachedIdx = i;
      break;
    }
  }

  return nonEmpty.map((block, idx) => ({
    type: 'text' as const,
    text: block.text,
    ...(idx === lastCachedIdx ? { cache_control: ephemeralCacheControl(promptCacheTtl) } : {}),
  }));
}

export class AnthropicProvider implements LLMProvider {
  readonly id = 'anthropic' as const;
  private client: Anthropic;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey });
  }

  async complete(
    messages: CanonicalMessage[],
    tools: CanonicalTool[],
    opts: CompleteOptions,
  ): Promise<CompleteResponse> {
    const promptCacheTtl = opts.anthropic?.prompt_cache_ttl;
    const anthropicMessages = canonicalMessagesToAnthropic(messages);
    // Sliding-window cache_control on the two most recent array-content user
    // messages (see markLatestMessageForCaching JSDoc for the 4-breakpoint
    // breakpoint budget math). These breakpoints intentionally stay at the
    // default `5m` TTL (1.25× write rate) even when `promptCacheTtl === '1h'`:
    // dynamic per-PR tool outputs are never shared across PRs, so writing them
    // at 1h (2×) would inflate cost without cross-PR reuse (Anthropic allows
    // longer TTLs on `tools`/`system` before shorter `messages` TTLs).
    markLatestMessageForCaching(anthropicMessages);
    // Sliding-window user messages carry explicit `cache_control` breakpoints at 5m;
    // when none are marked (turn 1), every breakpoint sent uses `promptCacheTtl`.
    const hasMessageCacheBreakpoint = anthropicMessages.some(
      (msg) =>
        msg.role === 'user' &&
        Array.isArray(msg.content) &&
        msg.content.some(
          (block) =>
            typeof block === 'object' &&
            block !== null &&
            'cache_control' in block &&
            block.cache_control != null,
        ),
    );
    // Apply any longer TTL (`1h`) to the preceding tool breakpoint as well:
    // Anthropic evaluates `tools -> system -> messages` and rejects longer
    // TTLs placed after shorter ones.
    const anthropicTools = canonicalToolsToAnthropic(tools, promptCacheTtl);

    const response = await this.client.messages.create(
      {
        model: opts.model,
        // Anthropic's SDK rejects non-streaming requests with max_tokens
        // above SAFE_NON_STREAMING_MAX_TOKENS (current threshold: 8192) —
        // the rationale is that responses at that size can take longer
        // than the SDK's 10-minute non-streaming timeout. Cap here so a
        // higher operator-configured `budget.max_output_tokens` (which the
        // Budget tracker still uses unmodified — that's a turn-cumulative
        // ceiling, not a per-request one) doesn't 400 on every call. PR
        // #20 CI fix after the maxOutputTokens forwarding fix in d116f2b.
        // OpenAI's Responses API doesn't have this limit; only Anthropic.
        max_tokens: Math.min(opts.maxOutputTokens, SAFE_NON_STREAMING_MAX_TOKENS),
        temperature: opts.temperature ?? 0.5,
        system: buildAnthropicSystemBlocks(opts.system, promptCacheTtl),
        messages: anthropicMessages,
        tools: anthropicTools,
      },
      opts.abortSignal ? { signal: opts.abortSignal } : undefined,
    );

    return anthropicResponseToCanonical(
      response,
      promptCacheTtl === '1h' && !hasMessageCacheBreakpoint
        ? { defaultCacheCreationTtl: '1h' }
        : undefined,
    );
  }

  /**
   * Full-rate input-token portion for the Budget accumulator. The runner
   * feeds the return value as `input_tokens` in an Anthropic-shape
   * `ModelUsage`; the accumulator's billable formula is
   * `input_tokens + cache_creation_input_tokens`, so what we return here
   * combines with the cache_creation_tokens that the runner forwards
   * separately to yield the correct total billable.
   *
   * For Anthropic, `usage.input_tokens` is already the non-cached input
   * portion (the API reports cache_read and cache_creation as separate
   * fields), so we return it unchanged.
   *
   * The combined `input + cache_creation` formula treats cache_creation
   * as billable input — Anthropic charges cache writes at 1.25× (5m) or 2× (1h)
   * input rate. Cache reads are deliberately excluded from
   * the budget gate (billed at 0.1× input, effectively free; on cached
   * runs the read count dominates and would saturate the 500K default
   * cap on turn 1).
   */
  inputTokensFullRate(usage: CanonicalUsage): number {
    return inputTokensFullRateFor('anthropic', usage);
  }
}

// ---------------------------------------------------------------------------
// Conversion helpers
// ---------------------------------------------------------------------------

/**
 * Translate canonical messages into Anthropic `MessageParam[]`.
 *
 *  - `user` (string content) round-trips unchanged.
 *  - `assistant` becomes a content array of `text` and/or `tool_use` blocks.
 *    `provider_state` is dropped — it's OpenAI's replay payload and Anthropic
 *    has no place to put it.
 *  - `tool` messages become `tool_result` blocks wrapped in a user message.
 *    CONSECUTIVE `tool` messages collapse into a SINGLE user message with
 *    multiple `tool_result` blocks, because Anthropic expects all tool
 *    results from one assistant turn in one user message — splitting them
 *    would either fail validation or get rejected as out-of-order role
 *    alternation.
 */
export function canonicalMessagesToAnthropic(
  messages: CanonicalMessage[],
): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;

    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
      i++;
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: Anthropic.ContentBlockParam[] = [];
      if (msg.text !== undefined && msg.text.length > 0) {
        blocks.push({ type: 'text', text: msg.text });
      }
      if (msg.tool_calls !== undefined) {
        for (const call of msg.tool_calls) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: call.arguments,
          });
        }
      }
      out.push({ role: 'assistant', content: blocks });
      i++;
      continue;
    }

    // role === 'tool' — consume this and any adjacent tool messages into a
    // single user-message wrapper.
    const toolBlocks: Anthropic.ToolResultBlockParam[] = [];
    while (i < messages.length && messages[i]!.role === 'tool') {
      const t = messages[i] as Extract<CanonicalMessage, { role: 'tool' }>;
      const block: Anthropic.ToolResultBlockParam = {
        type: 'tool_result',
        tool_use_id: t.tool_call_id,
        content: t.content,
      };
      // Strict equality: Anthropic treats presence-of-field as the error signal,
      // so omit the field entirely on false/undefined to avoid false positives.
      if (t.is_error === true) block.is_error = true;
      toolBlocks.push(block);
      i++;
    }
    out.push({ role: 'user', content: toolBlocks });
  }

  return out;
}

/**
 * Translate canonical tools into Anthropic `Tool[]`. The shape is already
 * compatible; the only material change is marking the LAST tool with
 * `cache_control: { type: 'ephemeral' }` so the ~2-3K token tool-schema
 * block reads from cache on every turn instead of re-billing at full input
 * rate (one of the 4 cache_control breakpoints budgeted per request — see
 * the breakpoint accounting in `markLatestMessageForCaching`).
 */
export function canonicalToolsToAnthropic(
  tools: CanonicalTool[],
  promptCacheTtl?: '5m' | '1h',
): Anthropic.Tool[] {
  return tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    ...(i === tools.length - 1 ? { cache_control: ephemeralCacheControl(promptCacheTtl) } : {}),
  }));
}

function readNonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * `@anthropic-ai/sdk@0.39.0`'s `Usage` type omits Anthropic's
 * `cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens }`
 * breakdown object. Narrow it via runtime checks so mixed 5m/1h turns get billed
 * at their true TTL rates instead of collapsing everything to 1.25×.
 */
function readCacheCreationBreakdown(
  usage: unknown,
): { ephemeral5m?: number; ephemeral1h?: number } | null {
  if (usage === null || typeof usage !== 'object' || !('cache_creation' in usage)) {
    return null;
  }
  const rawBreakdown = usage.cache_creation;
  if (rawBreakdown === null || typeof rawBreakdown !== 'object') {
    return null;
  }
  const ephemeral5m =
    'ephemeral_5m_input_tokens' in rawBreakdown
      ? readNonNegativeFinite(rawBreakdown.ephemeral_5m_input_tokens)
      : undefined;
  const ephemeral1h =
    'ephemeral_1h_input_tokens' in rawBreakdown
      ? readNonNegativeFinite(rawBreakdown.ephemeral_1h_input_tokens)
      : undefined;
  if (ephemeral5m === undefined && ephemeral1h === undefined) {
    return null;
  }
  return {
    ...(ephemeral5m !== undefined ? { ephemeral5m } : {}),
    ...(ephemeral1h !== undefined ? { ephemeral1h } : {}),
  };
}

function extractAnthropicCacheCreation(
  usage: Anthropic.Usage,
  defaultTtl?: '5m' | '1h',
): { total: number; ephemeral1h: number } {
  const rawTotal = readNonNegativeFinite(usage.cache_creation_input_tokens) ?? 0;
  const breakdown = readCacheCreationBreakdown(usage);
  if (breakdown !== null) {
    const c5m = breakdown.ephemeral5m ?? 0;
    const c1h = breakdown.ephemeral1h ?? 0;
    return { total: Math.max(rawTotal, c5m + c1h), ephemeral1h: c1h };
  }
  return {
    total: rawTotal,
    ephemeral1h: defaultTtl === '1h' ? rawTotal : 0,
  };
}

/**
 * Translate an Anthropic `Message` response back into a canonical
 * `CompleteResponse`. Collapses the provider's stop_reason taxonomy onto our
 * smaller `StopReason` union (anything besides end_turn/tool_use/max_tokens
 * becomes `'other'`), and renames cache token fields onto our canonical
 * names. `provider_state` is left undefined — Anthropic doesn't need a
 * replay blob (it's stateless wrt reasoning).
 */
export function anthropicResponseToCanonical(
  response: Anthropic.Message,
  opts?: { defaultCacheCreationTtl?: '5m' | '1h' },
): CompleteResponse {
  const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
  const toolUseBlocks = response.content.filter(
    (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
  );

  const text = textBlocks.map((t) => t.text).join('');
  const tool_calls: CanonicalToolCall[] = toolUseBlocks.map((u) => ({
    id: u.id,
    name: u.name,
    arguments: (u.input ?? {}) as Record<string, unknown>,
  }));

  let stop_reason: StopReason;
  switch (response.stop_reason) {
    case 'end_turn':
      stop_reason = 'end_turn';
      break;
    case 'tool_use':
      stop_reason = 'tool_calls';
      break;
    case 'max_tokens':
      stop_reason = 'max_tokens';
      break;
    default:
      stop_reason = 'other';
  }

  const usage: CanonicalUsage = {
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
  };
  // Leave cache_* fields undefined when 0 — matches OpenAI parity (their
  // adapter should also omit cache_read_tokens when nothing was cached) and
  // keeps downstream telemetry from logging noisy `cache_r=0` lines on first
  // turns. The pricing math already guards with `?? 0` so this can't NaN.
  const cacheRead = response.usage.cache_read_input_tokens ?? 0;
  if (cacheRead > 0) usage.cache_read_tokens = cacheRead;
  const { total: cacheCreation, ephemeral1h: cacheCreation1h } = extractAnthropicCacheCreation(
    response.usage,
    opts?.defaultCacheCreationTtl,
  );
  if (cacheCreation > 0) usage.cache_creation_tokens = cacheCreation;
  if (cacheCreation1h > 0) usage.cache_creation_1h_tokens = cacheCreation1h;

  return {
    text,
    tool_calls,
    stop_reason,
    usage,
    provider_state: undefined,
  };
}

// ---------------------------------------------------------------------------
// Cache-control helpers (called internally by AnthropicProvider.complete and
// exported only so the unit tests can pin behavior on edge cases)
// ---------------------------------------------------------------------------

/**
 * Maintain ephemeral cache_control breakpoints on the two most recent
 * array-content user messages and strip any older ones. Two breakpoints
 * (instead of one) keep a fallback cache anchor available for the prefix
 * from the previous turn: Anthropic's cache lookup backtracks a bounded
 * number of blocks from each breakpoint, so a high-fanout turn (e.g. many
 * parallel tool calls) could otherwise push the previous cache boundary out
 * of range when we move the single breakpoint to the new latest message.
 *
 * Two message breakpoints + the system breakpoint + the last-tool breakpoint
 * = 4 total, exactly at the API's per-request limit.
 *
 * Breakpoint count per turn (turn 1 is the initial user prompt before any
 * tool calls — that message has string content, not array, so it does not
 * count toward `userIndices`):
 *   - Turn 1: 0 message breakpoints (no array-content user messages yet).
 *   - Turn 2: 1 message breakpoint (the first tool_results push).
 *   - Turn 3+: 2 message breakpoints (latest + previous tool_results).
 *
 * We RE-mark the second-latest breakpoint explicitly each call rather than
 * relying on the carry-forward of a previous turn's marking, so the function
 * is obviously correct from a single-turn read without needing to trace
 * cross-turn state. Exported so the unit tests can exercise edge cases.
 *
 * Why we cache at all: each turn re-sends the entire prior conversation
 * (assistant turns + tool_results, which can include 100KB diffs and 500-line
 * file reads). Without breakpoints, every turn re-bills that growing prefix
 * at the full input rate. With them, the prefix reads from cache at the
 * cache_read rate and only the new turn's content is billed at full rate.
 */
export function markLatestMessageForCaching(messages: Anthropic.MessageParam[]): void {
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'user' && Array.isArray(msg.content)) userIndices.push(i);
  }
  if (userIndices.length === 0) return;

  const keep = new Set(userIndices.slice(-2));
  for (const i of userIndices) {
    if (keep.has(i)) continue;
    const content = messages[i]!.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block !== null && typeof block === 'object' && 'cache_control' in block) {
        delete (block as { cache_control?: unknown }).cache_control;
      }
    }
  }

  if (userIndices.length >= 2) {
    markLastBlockForCaching(messages[userIndices[userIndices.length - 2]!]!);
  }
  markLastBlockForCaching(messages[userIndices[userIndices.length - 1]!]!);
}

export function markLastBlockForCaching(message: Anthropic.MessageParam): void {
  if (!Array.isArray(message.content) || message.content.length === 0) return;
  const lastBlock = message.content[message.content.length - 1];
  if (lastBlock === undefined || typeof lastBlock !== 'object' || lastBlock === null) return;
  (lastBlock as { cache_control?: { type: 'ephemeral' } }).cache_control = { type: 'ephemeral' };
}
