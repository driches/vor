/**
 * Re-exports canonical LLM port types from `src/ports/llm.ts` for backward
 * compatibility with adapter modules and existing tests.
 */

export {
  inputTokensFullRateFor,
  type AnthropicCompleteOptions,
  type CanonicalMessage,
  type CanonicalTool,
  type CanonicalToolCall,
  type CanonicalUsage,
  type CompleteOptions,
  type CompleteResponse,
  type LLMProvider,
  type OllamaCompleteOptions,
  type OpenAICompleteOptions,
  type ProviderId,
  type StopReason,
  type SystemPromptBlock,
} from '../ports/llm.js';
