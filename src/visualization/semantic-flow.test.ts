import { describe, expect, it } from 'vitest';
import type { CompleteResponse, LLMProvider } from '../llm/types.js';
import { buildArchitectureGraph } from './graph-builder.js';
import { generateSemanticFlow, parseAndValidateSemanticFlow } from './semantic-flow.js';

describe('parseAndValidateSemanticFlow', () => {
  it('parses fenced JSON, strips unverified receipts, and drops dangling edges', () => {
    const raw = `\`\`\`json
{
  "diagramType": "component",
  "title": "Billing Webhook Pipeline",
  "summary": "Routes Stripe events through signature verification before persistence.",
  "nodes": [
    {
      "id": "hook",
      "label": "Webhook Route",
      "role": "entrypoint",
      "diffStatus": "added",
      "receipt": { "path": "src/billing/webhook.ts", "line": 14 }
    },
    {
      "id": "store",
      "label": "Ledger Store",
      "role": "store",
      "diffStatus": "modified",
      "receipt": { "path": "src/does-not-exist.ts", "line": 99 }
    }
  ],
  "edges": [
    { "from": "hook", "to": "store", "label": "persist", "kind": "writes", "isNew": true },
    { "from": "hook", "to": "ghost", "label": "dangling", "kind": "calls" }
  ]
}
\`\`\``;

    const flow = parseAndValidateSemanticFlow(raw, new Set(['src/billing/webhook.ts']));
    expect(flow.version).toBe(1);
    expect(flow.unverifiedReceiptCount).toBe(1);
    expect(flow.nodes[0]?.receipt).toEqual({ path: 'src/billing/webhook.ts', line: 14 });
    expect(flow.nodes[1]?.receipt).toBeUndefined();
    expect(flow.edges).toHaveLength(1);
    expect(flow.edges[0]).toMatchObject({ from: 'hook', to: 'store', kind: 'writes', isNew: true });
  });

  it('rejects malformed JSON and schema violations', () => {
    expect(() => parseAndValidateSemanticFlow('not json', new Set())).toThrow(/not valid JSON/);
    expect(() =>
      parseAndValidateSemanticFlow(JSON.stringify({ title: 'missing nodes' }), new Set()),
    ).toThrow(/schema validation failed/);
  });
});

describe('generateSemanticFlow', () => {
  it('calls the provided LLMProvider and reports token usage', async () => {
    const fakeResponse: CompleteResponse = {
      text: JSON.stringify({
        diagramType: 'dataflow',
        title: 'Graph Export',
        summary: 'Compiles graph IR into Mermaid.',
        nodes: [
          {
            id: 'builder',
            label: 'Graph Builder',
            role: 'module',
            diffStatus: 'added',
            receipt: { path: 'src/graph.ts', line: 1 },
          },
          {
            id: 'mermaid',
            label: 'Mermaid Compiler',
            role: 'service',
            diffStatus: 'added',
            receipt: { path: 'src/mermaid.ts', line: 1 },
          },
        ],
        edges: [{ from: 'builder', to: 'mermaid', label: 'IR', kind: 'calls', isNew: true }],
      }),
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 120,
        output_tokens: 80,
        cache_read_tokens: 20,
        cache_creation_tokens: 0,
      },
    };

    const provider: LLMProvider = {
      id: 'anthropic',
      async complete() {
        return fakeResponse;
      },
      inputTokensFullRate(usage) {
        return usage.input_tokens;
      },
    };

    const graph = buildArchitectureGraph({
      fileContents: new Map([
        ['src/graph.ts', 'export const g = 1;\n'],
        ['src/mermaid.ts', 'export const m = 2;\n'],
      ]),
      scope: 'repo',
    });

    const result = await generateSemanticFlow({
      provider,
      model: 'claude-test',
      graph,
      prTitle: 'Add visualization module',
    });

    expect(result.flow.title).toBe('Graph Export');
    expect(result.flow.unverifiedReceiptCount).toBe(0);
    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 20,
      cacheCreationTokens: 0,
    });
  });
});
