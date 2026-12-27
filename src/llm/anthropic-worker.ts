/**
 * Outbound adapter implementing `StructuredWorkerPort` and shared Anthropic
 * client wiring for worker delegation and vision sub-calls.
 *
 * Keeps a single lazy `Anthropic` SDK client instance per run so worker,
 * pre-flight, and vision share one connection pool (PR #20 #3300755081).
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  StructuredCompletionRequest,
  StructuredCompletionResponse,
  StructuredWorkerFactory,
  StructuredWorkerPort,
  VisionClientFactory,
} from '../ports/llm.js';
import { logger } from '../util/logger.js';
import { AnthropicVisionClient } from '../vision/describe-image.js';

export class AnthropicStructuredWorker implements StructuredWorkerPort {
  constructor(private readonly client: Anthropic) {}

  async completeText(req: StructuredCompletionRequest): Promise<StructuredCompletionResponse> {
    const response = await this.client.messages.create({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: req.temperature,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
    });

    const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
    return {
      text: textBlock ? textBlock.text : null,
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        ...(response.usage.cache_read_input_tokens !== undefined &&
        response.usage.cache_read_input_tokens !== null
          ? { cache_read_tokens: response.usage.cache_read_input_tokens }
          : {}),
        ...(response.usage.cache_creation_input_tokens !== undefined &&
        response.usage.cache_creation_input_tokens !== null
          ? { cache_creation_tokens: response.usage.cache_creation_input_tokens }
          : {}),
      },
    };
  }
}

export function createAnthropicSupportFactories(): {
  workerFactory: StructuredWorkerFactory;
  visionFactory: VisionClientFactory;
} {
  let sharedClient: Anthropic | undefined;
  let sharedApiKey: string | undefined;

  const getClient = (apiKey: string): Anthropic => {
    if (!sharedClient || sharedApiKey !== apiKey) {
      sharedClient = new Anthropic({ apiKey });
      sharedApiKey = apiKey;
    }
    return sharedClient;
  };

  const workerFactory: StructuredWorkerFactory = ({ providerId, apiKey }) => {
    if (providerId !== 'anthropic') {
      void logger.warn(
        `experimental.worker_delegation.enabled is true but resolved provider is ${providerId}. Worker delegation is Anthropic-only; disabling for this run.`,
      );
      return undefined;
    }
    return new AnthropicStructuredWorker(getClient(apiKey));
  };

  const visionFactory: VisionClientFactory = ({ providerId, apiKey, budget, model }) => {
    if (providerId !== 'anthropic') {
      void logger.warn(
        `image_understanding.enabled is true but resolved provider is ${providerId}. ` +
          'Visual understanding is Anthropic-only; describe_image_at_ref will return OCR only.',
      );
      return undefined;
    }
    return new AnthropicVisionClient(getClient(apiKey), budget, model);
  };

  return { workerFactory, visionFactory };
}
