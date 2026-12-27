/**
 * Worker client — single-shot structured calls invoked by the agent's tool
 * handlers via the core-owned {@link StructuredWorkerPort}.
 *
 * Workers do ONE thing: receive text, return JSON. No tool loop, no nested
 * delegation. Zero vendor SDK imports (`@anthropic-ai/sdk`).
 */

import type { z } from 'zod';
import type {
  StructuredWorkerClient,
  StructuredWorkerPort,
  WorkerInvocation,
  WorkerResult,
} from '../ports/llm.js';
import type { Budget } from '../util/budget.js';
import { logger } from '../util/logger.js';

export type { WorkerInvocation, WorkerResult };

export class WorkerClient implements StructuredWorkerClient {
  constructor(
    private readonly port: StructuredWorkerPort,
    private readonly budget: Budget,
    private readonly model = 'claude-haiku-4-5',
  ) {}

  async invoke<Schema extends z.ZodTypeAny>(
    inv: WorkerInvocation<Schema>,
  ): Promise<WorkerResult<z.infer<Schema>>> {
    const response = await this.port.completeText({
      model: this.model,
      maxTokens: inv.maxTokens,
      temperature: 0,
      system: inv.systemPrompt,
      user: inv.userPrompt,
    });

    this.budget.addUsage(this.model, {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
      cache_read_input_tokens: response.usage.cache_read_tokens ?? 0,
      cache_creation_input_tokens: response.usage.cache_creation_tokens ?? 0,
    });

    if (response.text === null) {
      throw new Error(`Worker '${inv.task}' returned no text block`);
    }

    const rawText = response.text;
    const json = stripJsonFence(rawText);

    let unvalidated: unknown;
    try {
      unvalidated = JSON.parse(json);
    } catch (err) {
      await logger.warn(`Worker '${inv.task}' produced non-JSON output: ${rawText.slice(0, 200)}`);
      throw new Error(`Worker '${inv.task}' returned non-JSON: ${(err as Error).message}`);
    }

    const validation = inv.responseSchema.safeParse(unvalidated);
    if (!validation.success) {
      await logger.warn(
        `Worker '${inv.task}' returned JSON that failed schema validation: ${validation.error.message}`,
      );
      throw new Error(`Worker '${inv.task}' response failed schema: ${validation.error.message}`);
    }

    return {
      parsed: validation.data as z.infer<Schema>,
      rawText,
      usage: response.usage,
    };
  }
}

/**
 * Strips a leading ```json fence and trailing ``` from worker output.
 */
function stripJsonFence(text: string): string {
  let s = text.trim();
  if (s.startsWith('```json')) s = s.slice('```json'.length);
  else if (s.startsWith('```')) s = s.slice(3);
  if (s.endsWith('```')) s = s.slice(0, -3);
  return s.trim();
}
