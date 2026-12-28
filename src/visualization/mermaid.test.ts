import { describe, expect, it } from 'vitest';
import { buildArchitectureGraph } from './graph-builder.js';
import {
  compileGraphToMermaid,
  compileSemanticFlowToMermaid,
  renderPrDiagramMarkdown,
  VOR_DIAGRAM_COMMENT_MARKER,
} from './mermaid.js';
import type { ArchitectureGraphIR, SemanticFlowIR } from './types.js';

const NOW = new Date('2026-12-26T12:00:00Z');

describe('compileGraphToMermaid', () => {
  it('emits valid flowchart syntax with subgraphs, diff classes, and safe GitHub click links', () => {
    const graph = buildArchitectureGraph({
      fileContents: new Map([
        [
          'src/api/handler.ts',
          `import { store } from '../db/store.js';\nexport const h = store;\n`,
        ],
        ['src/db/store.ts', `export const store = {};\n`],
      ]),
      changedFiles: [
        { path: 'src/api/handler.ts', status: 'modified', additions: 12, deletions: 3 },
      ],
      repo: { owner: 'driches', repo: 'vor', headSha: 'abcdef1234567' },
      now: NOW,
    });

    const compiled = compileGraphToMermaid(graph);
    expect(compiled.effectiveGranularity).toBe('file');
    expect(compiled.autoCollapsed).toBe(false);
    expect(compiled.mermaid).toContain('flowchart LR');
    expect(compiled.mermaid).toContain('subgraph ');
    expect(compiled.mermaid).toContain('handler.ts · +12/-3');
    expect(compiled.mermaid).toContain('classDef added');
    expect(compiled.mermaid).toContain(
      'click n0 "https://github.com/driches/vor/blob/abcdef1234567/src/api/handler.ts"',
    );
  });

  it('auto-collapses large file graphs to stay under maxNodes', () => {
    const fileContents = new Map<string, string>();
    for (let i = 0; i < 12; i++) {
      const mod = i < 6 ? 'alpha' : 'beta';
      fileContents.set(`src/${mod}/file${i}.ts`, `export const v${i} = ${i};\n`);
    }
    const graph = buildArchitectureGraph({ fileContents, scope: 'repo', now: NOW });

    const compiled = compileGraphToMermaid(graph, { maxNodes: 6 });
    expect(compiled.autoCollapsed).toBe(true);
    expect(compiled.effectiveGranularity).toBe('module');
    expect(compiled.nodeCount).toBe(2);
    expect(compiled.omittedNodes).toBe(0);
  });

  it('sanitizes injection characters in labels and refuses unsafe click paths', () => {
    const malicious: ArchitectureGraphIR = {
      version: 1,
      scope: 'pr',
      granularity: 'file',
      generatedAt: NOW.toISOString(),
      repo: { owner: 'driches', repo: 'vor', headSha: 'abc123' },
      nodes: [
        {
          id: 'evil',
          label: 'bad"%%{init:{}}%%\n<script>',
          kind: 'file',
          path: 'javascript:alert(1)',
          group: 'src"bad',
          diffStatus: 'added',
          additions: 1,
          deletions: 0,
          findingCount: 0,
          violationCount: 0,
          inCycle: false,
          fanIn: 0,
          fanOut: 0,
        },
        {
          id: 'traversal',
          label: 'secret.ts',
          kind: 'file',
          path: '../etc/passwd',
          group: 'src',
          diffStatus: 'unchanged',
          additions: 0,
          deletions: 0,
          findingCount: 0,
          violationCount: 0,
          inCycle: false,
          fanIn: 0,
          fanOut: 0,
        },
      ],
      edges: [],
      clusters: [],
      cycles: [],
      stats: {
        totalFilesScanned: 2,
        changedFilesCount: 1,
        addedFilesCount: 1,
        modifiedFilesCount: 0,
        removedFilesCount: 0,
        impactedNeighborCount: 0,
        nodeCount: 2,
        edgeCount: 0,
        violationEdgeCount: 0,
        cycleCount: 0,
        truncated: false,
      },
      warnings: [],
    };

    const compiled = compileGraphToMermaid(malicious);
    expect(compiled.mermaid).not.toContain('%%{');
    expect(compiled.mermaid).not.toContain('<script>');
    expect(compiled.mermaid).not.toContain('javascript:');
    expect(compiled.mermaid).not.toContain('../etc/passwd');
    expect(compiled.mermaid).not.toContain('click ');
  });
});

describe('compileSemanticFlowToMermaid', () => {
  it('renders sequence diagrams and component flowcharts with line-anchored receipts', () => {
    const seq: SemanticFlowIR = {
      version: 1,
      diagramType: 'sequence',
      title: 'Auth Flow',
      summary: 'Adds token refresh.',
      nodes: [
        { id: 'client', label: 'Client', role: 'ui', diffStatus: 'unchanged' },
        { id: 'api', label: 'Auth API', role: 'service', diffStatus: 'modified' },
      ],
      edges: [{ from: 'client', to: 'api', label: 'POST /refresh', kind: 'calls', isNew: true }],
      unverifiedReceiptCount: 0,
    };
    const seqMermaid = compileSemanticFlowToMermaid(seq);
    expect(seqMermaid).toContain('sequenceDiagram');
    expect(seqMermaid).toContain('s0->>s1: POST /refresh');

    const comp: SemanticFlowIR = {
      ...seq,
      diagramType: 'component',
      nodes: [
        {
          id: 'api',
          label: 'Auth API',
          role: 'service',
          diffStatus: 'modified',
          receipt: { path: 'src/auth.ts', line: 42 },
        },
        { id: 'db', label: 'Sessions', role: 'store', diffStatus: 'unchanged' },
      ],
      edges: [{ from: 'api', to: 'db', label: 'reads session', kind: 'reads' }],
    };
    const compMermaid = compileSemanticFlowToMermaid(comp, {
      repo: { owner: 'driches', repo: 'vor', headSha: 'abc123' },
    });
    expect(compMermaid).toContain('s1[("Sessions")]');
    expect(compMermaid).toContain('#L42"');
  });
});

describe('renderPrDiagramMarkdown', () => {
  it('wraps Mermaid blocks in a marked collapsible PR section with legend', () => {
    const graph = buildArchitectureGraph({
      fileContents: new Map([['src/a.ts', 'export const a = 1;\n']]),
      changedFiles: [{ path: 'src/a.ts', status: 'added', additions: 1, deletions: 0 }],
      now: NOW,
    });

    const md = renderPrDiagramMarkdown({ graph });
    expect(md.startsWith(VOR_DIAGRAM_COMMENT_MARKER)).toBe(true);
    expect(md).toContain('<details>');
    expect(md).toContain('```mermaid');
    expect(md).toContain('1 changed · 0 impacted · 0 violations · 0 cycles');
    expect(md).toContain('Legend:');
  });
});
