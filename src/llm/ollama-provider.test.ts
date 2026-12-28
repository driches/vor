import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import {
  DEFAULT_OLLAMA_CLOUD_BASE_URL,
  DEFAULT_OLLAMA_LOCAL_BASE_URL,
  OLLAMA_MAX_PER_REQUEST_TOKENS,
  OllamaProvider,
  canonicalMessagesToChatMessages,
  canonicalToolsToChatTools,
  chatCompletionToCanonical,
  isOllamaCloudUrl,
  normalizeOllamaBaseUrl,
  resolveOllamaBaseUrl,
} from './ollama-provider.js';

describe('normalizeOllamaBaseUrl', () => {
  it('appends /v1 to bare hostnames and origin URLs', () => {
    expect(normalizeOllamaBaseUrl('http://localhost:11434')).toBe(DEFAULT_OLLAMA_LOCAL_BASE_URL);
    expect(normalizeOllamaBaseUrl('http://localhost:11434/')).toBe(DEFAULT_OLLAMA_LOCAL_BASE_URL);
    expect(normalizeOllamaBaseUrl('localhost:11434')).toBe(DEFAULT_OLLAMA_LOCAL_BASE_URL);
    expect(normalizeOllamaBaseUrl('https://ollama.com')).toBe(DEFAULT_OLLAMA_CLOUD_BASE_URL);
    expect(normalizeOllamaBaseUrl('https://ollama.com/v1/')).toBe(DEFAULT_OLLAMA_CLOUD_BASE_URL);
    expect(normalizeOllamaBaseUrl('https://ollama.com/api')).toBe(DEFAULT_OLLAMA_CLOUD_BASE_URL);
  });

  it('rejects empty or non-HTTP URLs', () => {
    expect(() => normalizeOllamaBaseUrl('')).toThrow(/cannot be empty/);
    expect(() => normalizeOllamaBaseUrl('file:///etc/passwd')).toThrow(/protocol/);
    expect(() => normalizeOllamaBaseUrl('http://user:pass@bad host/')).toThrow(
      /^Invalid Ollama base URL\.$/,
    );
  });

  it('blocks the IPv6 metadata literal while allowing private Ollama servers', () => {
    for (const host of ['fd00:ec2::254', 'FD00:0EC2:0000:0000:0000:0000:0000:0254']) {
      expect(() => normalizeOllamaBaseUrl(`http://[${host}]/v1`)).toThrow(/Blocked Ollama host/);
    }
    expect(normalizeOllamaBaseUrl('http://[fd00::1]:11434')).toBe('http://[fd00::1]:11434/v1');
  });

  it('rejects embedded credentials and cloud metadata hosts', () => {
    expect(() => normalizeOllamaBaseUrl('https://user:pass@ollama.com/v1')).toThrow(/credentials/);
    expect(() => normalizeOllamaBaseUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      /Blocked Ollama host/,
    );
    expect(() => normalizeOllamaBaseUrl('http://metadata.google.internal/computeMetadata')).toThrow(
      /Blocked Ollama host/,
    );
    expect(() => normalizeOllamaBaseUrl('http://[fe80::1]/v1')).toThrow(/Blocked Ollama host/);
    for (const mapped of ['::ffff:a9fe:a9fe', '::ffff:169.254.170.2', '::ffff:6464:64c8']) {
      expect(() => normalizeOllamaBaseUrl(`http://[${mapped}]/v1`)).toThrow(/Blocked Ollama host/);
    }
    expect(normalizeOllamaBaseUrl('http://[::ffff:127.0.0.1]:11434')).toBe(
      'http://[::ffff:7f00:1]:11434/v1',
    );
  });
});

describe('isOllamaCloudUrl', () => {
  it('detects ollama.com cloud endpoints vs local or self-hosted endpoints', () => {
    expect(isOllamaCloudUrl('https://ollama.com')).toBe(true);
    expect(isOllamaCloudUrl('https://api.ollama.com/v1')).toBe(true);
    expect(isOllamaCloudUrl('http://localhost:11434/v1')).toBe(false);
    expect(isOllamaCloudUrl('http://ollama.com/v1')).toBe(false);
    expect(isOllamaCloudUrl('https://gpu-box.internal:11434/v1')).toBe(false);
  });
});

describe('resolveOllamaBaseUrl', () => {
  it('follows precedence: baseUrl > cloud > envHost > apiKey > local default', () => {
    expect(resolveOllamaBaseUrl({})).toBe(DEFAULT_OLLAMA_LOCAL_BASE_URL);
    expect(resolveOllamaBaseUrl({ apiKey: 'ollama-cloud-key' })).toBe(
      DEFAULT_OLLAMA_CLOUD_BASE_URL,
    );
    expect(
      resolveOllamaBaseUrl({
        envHost: 'http://192.168.1.50:11434',
        apiKey: 'ollama-cloud-key',
      }),
    ).toBe('http://192.168.1.50:11434/v1');
    expect(
      resolveOllamaBaseUrl({
        cloud: true,
        envHost: 'http://192.168.1.50:11434',
      }),
    ).toBe(DEFAULT_OLLAMA_CLOUD_BASE_URL);
    expect(
      resolveOllamaBaseUrl({
        baseUrl: 'https://custom-ollama.example.com/v1',
        cloud: true,
      }),
    ).toBe('https://custom-ollama.example.com/v1');
    expect(
      resolveOllamaBaseUrl({
        cloud: false,
        apiKey: 'ollama-key',
      }),
    ).toBe(DEFAULT_OLLAMA_LOCAL_BASE_URL);
  });
});

describe('message & tool conversions', () => {
  it('maps system blocks, user, assistant tool_calls, and tool results into Chat Completions format', () => {
    const msgs = canonicalMessagesToChatMessages(
      [
        { role: 'user', content: 'Review PR' },
        {
          role: 'assistant',
          text: 'Reading diff.',
          tool_calls: [{ id: 'tc_1', name: 'get_pr_diff', arguments: {} }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: '{"diff":"..."}' },
      ],
      [{ text: 'Rule 1', cache: true }, { text: 'Rule 2' }],
    );

    expect(msgs[0]).toEqual({ role: 'system', content: 'Rule 1\n\nRule 2' });
    expect(msgs[1]).toEqual({ role: 'user', content: 'Review PR' });
    expect(msgs[2]).toEqual({
      role: 'assistant',
      content: 'Reading diff.',
      tool_calls: [
        {
          id: 'tc_1',
          type: 'function',
          function: { name: 'get_pr_diff', arguments: '{}' },
        },
      ],
    });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'tc_1', content: '{"diff":"..."}' });
  });

  it('converts canonical tool schemas to Chat Completions function tools', () => {
    const tools = canonicalToolsToChatTools([
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ]);
    expect(tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
    ]);
  });
});

describe('chatCompletionToCanonical', () => {
  it('parses tool calls even when finish_reason is stop and extracts cached_tokens', () => {
    const completion = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'qwen3.8:27b-mlx',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          logprobs: null,
          message: {
            role: 'assistant',
            content: '',
            refusal: null,
            tool_calls: [
              {
                id: '',
                type: 'function',
                function: { name: 'get_pr_metadata', arguments: '{"verbose":true}' },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 25,
        total_tokens: 145,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    } as unknown as OpenAI.Chat.Completions.ChatCompletion;

    const canonical = chatCompletionToCanonical(completion);
    expect(canonical.stop_reason).toBe('tool_calls');
    expect(canonical.tool_calls).toEqual([
      { id: 'call_0', name: 'get_pr_metadata', arguments: { verbose: true } },
    ]);
    expect(canonical.usage).toEqual({
      input_tokens: 120,
      output_tokens: 25,
      cache_read_tokens: 40,
    });
  });

  it('falls back to {} on malformed tool arguments instead of crashing', () => {
    const completion = {
      id: 'chatcmpl-2',
      object: 'chat.completion',
      created: 1,
      model: 'north-mini-code-1.0:mlx-mxfp8',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: null,
            refusal: null,
            tool_calls: [
              {
                id: 'tc_bad',
                type: 'function',
                function: { name: 'get_pr_diff', arguments: '{not valid json' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    } as unknown as OpenAI.Chat.Completions.ChatCompletion;

    const canonical = chatCompletionToCanonical(completion);
    expect(canonical.stop_reason).toBe('tool_calls');
    expect(canonical.tool_calls).toEqual([{ id: 'tc_bad', name: 'get_pr_diff', arguments: {} }]);
  });
});

describe('OllamaProvider', () => {
  it('calls client.chat.completions.create and normalizes usage', async () => {
    const createMock = vi.fn(async (_params: Record<string, unknown>) => ({
      id: 'chatcmpl-ok',
      object: 'chat.completion',
      created: 1,
      model: 'qwen3.8:27b-mlx',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          logprobs: null,
          message: { role: 'assistant', content: 'Review complete.', refusal: null },
        },
      ],
      usage: {
        prompt_tokens: 200,
        completion_tokens: 30,
        total_tokens: 230,
        prompt_tokens_details: { cached_tokens: 50 },
      },
    }));
    const fakeClient = {
      chat: { completions: { create: createMock } },
    } as unknown as OpenAI;

    const provider = new OllamaProvider({
      baseUrl: 'http://localhost:11434/v1',
      client: fakeClient,
    });
    const res = await provider.complete([{ role: 'user', content: 'Hi' }], [], {
      model: 'qwen3.8:27b-mlx',
      maxOutputTokens: 1024,
      system: 'Be thorough.',
      temperature: 0.2,
    });

    expect(createMock).toHaveBeenCalledOnce();
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({ max_tokens: 1024 });
    expect(res.text).toBe('Review complete.');
    expect(res.stop_reason).toBe('end_turn');
    expect(provider.inputTokensFullRate(res.usage)).toBe(150);

    await provider.complete([{ role: 'user', content: 'Hi' }], [], {
      model: 'qwen3.8:27b-mlx',
      maxOutputTokens: 250_000,
      system: 'Be thorough.',
    });
    expect(createMock.mock.calls[1]?.[0]).toMatchObject({
      max_tokens: OLLAMA_MAX_PER_REQUEST_TOKENS,
    });
  });
});
