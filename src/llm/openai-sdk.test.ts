import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaProvider } from './ollama-provider.js';
import { OpenAIProvider } from './openai-provider.js';
import type { CanonicalTool } from './types.js';

// Keep SDK serialization and response handling in the test. The two adapters
// share the client library but use different endpoints and tool formats.
function interceptRequest(payload: object) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(payload));
  vi.stubGlobal('fetch', fetch);
  return async () => {
    expect(fetch).toHaveBeenCalledOnce();
    const [input, init] = fetch.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.method).toBe('POST');
    return { url: request.url, body: await request.json() };
  };
}

const tool: CanonicalTool = {
  name: 'get_pr_diff',
  description: 'Fetch the diff',
  input_schema: { type: 'object', properties: {} },
};

describe('OpenAI SDK transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('keeps Responses requests stateless and returns the tool call ID', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://provider.example.test/v1');
    const request = interceptRequest({
      status: 'completed',
      output: [{ type: 'function_call', call_id: 'call_1', name: tool.name, arguments: '{}' }],
    });
    const result = await new OpenAIProvider('fixture').complete(
      [{ role: 'user', content: 'Review this' }],
      [tool],
      { model: 'gpt-4.1', maxOutputTokens: 512, system: 'Review code' },
    );
    expect(await request()).toMatchObject({
      url: 'https://provider.example.test/v1/responses',
      body: { store: false, tools: [{ type: 'function', name: tool.name }] },
    });
    expect(result.tool_calls).toEqual([{ id: 'call_1', name: tool.name, arguments: {} }]);
  });

  it('sends Ollama chat tools to the configured endpoint', async () => {
    const request = interceptRequest({
      choices: [{ message: { role: 'assistant', content: 'Reviewed' }, finish_reason: 'stop' }],
    });
    const result = await new OllamaProvider({ baseUrl: 'http://127.0.0.1:11434/v1' }).complete(
      [{ role: 'user', content: 'Review this' }],
      [tool],
      { model: 'local-model', maxOutputTokens: 512, system: 'Review code' },
    );
    expect(await request()).toMatchObject({
      url: 'http://127.0.0.1:11434/v1/chat/completions',
      body: { tools: [{ type: 'function', function: { name: tool.name } }] },
    });
    expect(result).toMatchObject({ text: 'Reviewed', stop_reason: 'end_turn' });
  });
});
