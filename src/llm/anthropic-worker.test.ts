import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { Budget } from '../util/budget.js';
import { AnthropicStructuredWorker, createAnthropicSupportFactories } from './anthropic-worker.js';

describe('AnthropicStructuredWorker', () => {
  it('normalizes text and usage from Anthropic messages.create', async () => {
    const create = vi.fn(async () => ({
      content: [{ type: 'text', text: '{"ok":true}' }],
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 5,
      },
    }));
    const worker = new AnthropicStructuredWorker({ messages: { create } } as unknown as Anthropic);

    const res = await worker.completeText({
      model: 'claude-haiku-4-5',
      maxTokens: 256,
      temperature: 0,
      system: 'sys',
      user: 'usr',
    });

    expect(create).toHaveBeenCalledWith({
      model: 'claude-haiku-4-5',
      max_tokens: 256,
      temperature: 0,
      system: 'sys',
      messages: [{ role: 'user', content: 'usr' }],
    });
    expect(res).toEqual({
      text: '{"ok":true}',
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_tokens: 10,
        cache_creation_tokens: 5,
      },
    });
  });

  it('returns null text when no text block is present', async () => {
    const create = vi.fn(async () => ({
      content: [],
      usage: { input_tokens: 10, output_tokens: 0 },
    }));
    const worker = new AnthropicStructuredWorker({ messages: { create } } as unknown as Anthropic);

    const res = await worker.completeText({
      model: 'claude-haiku-4-5',
      maxTokens: 64,
      temperature: 0,
      system: 'sys',
      user: 'usr',
    });

    expect(res.text).toBeNull();
    expect(res.usage).toEqual({ input_tokens: 10, output_tokens: 0 });
  });
});

describe('createAnthropicSupportFactories', () => {
  it('returns undefined for non-anthropic providers', () => {
    const { workerFactory, visionFactory } = createAnthropicSupportFactories();
    const budget = new Budget({
      maxTurns: 5,
      warnFraction: 0.8,
      maxInputTokens: 10000,
      maxOutputTokens: 5000,
    });

    expect(
      workerFactory({ providerId: 'openai', apiKey: 'k', budget, model: 'claude-haiku-4-5' }),
    ).toBeUndefined();
    expect(
      visionFactory({ providerId: 'openai', apiKey: 'k', budget, model: 'claude-haiku-4-5' }),
    ).toBeUndefined();
  });
});
