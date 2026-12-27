/**
 * Provider adapter router. Callers inside composition roots go through
 * `createProvider()` and receive an `LLMProvider` port implementation.
 */

import {
  inferProviderFromModel,
  type CreateProviderInput,
  type LLMProvider,
} from '../ports/llm.js';
import { AnthropicProvider } from './anthropic-provider.js';
import { OllamaProvider, resolveOllamaBaseUrl } from './ollama-provider.js';
import { OpenAIProvider } from './openai-provider.js';

export * from '../ports/llm.js';

/**
 * Factory. Uses `providerHint` when supplied (config has the final say),
 * otherwise infers from the model id.
 */
export function createProvider(input: CreateProviderInput): LLMProvider {
  const id = input.providerHint ?? inferProviderFromModel(input.modelId);
  switch (id) {
    case 'anthropic':
      return new AnthropicProvider(input.apiKey);
    case 'openai':
      return new OpenAIProvider(input.apiKey);
    case 'ollama': {
      const baseUrl = resolveOllamaBaseUrl({
        baseUrl: input.ollama?.base_url,
        cloud: input.ollama?.cloud,
        envHost: process.env.OLLAMA_HOST?.trim() || undefined,
        apiKey: input.apiKey,
      });
      return new OllamaProvider({
        apiKey: input.apiKey,
        baseUrl,
        ...(input.ollama?.timeout_ms !== undefined ? { timeoutMs: input.ollama.timeout_ms } : {}),
      });
    }
    default: {
      const _exhaustive: never = id;
      throw new Error(
        `Unknown provider "${String(_exhaustive)}". Valid: anthropic | openai | ollama.`,
      );
    }
  }
}
