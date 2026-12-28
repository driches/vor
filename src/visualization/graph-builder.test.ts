import { describe, expect, it, vi } from 'vitest';
import { resolveArchitectureSpec } from '../architecture/presets.js';
import type { BlastRadiusMap } from '../context/blast-radius.js';
import type { VisualizationWorkspacePort } from '../ports/visualization.js';
import type { PostedComment } from '../types.js';
import { aggregateGraph, buildArchitectureGraph } from './graph-builder.js';

const NOW = new Date('2026-12-26T12:00:00Z');

describe('buildArchitectureGraph', () => {
  it('builds a PR-scoped graph with 1-hop upstream/downstream neighbors and diff overlay', () => {
    const fileContents = new Map<string, string>([
      [
        'src/entry.ts',
        `import { serviceFn } from './service.js';\nexport const run = () => serviceFn();\n`,
      ],
      [
        'src/service.ts',
        `import { helper } from './helper.js';\nexport const serviceFn = () => helper();\n`,
      ],
      ['src/helper.ts', `export const helper = () => 1;\n`],
      ['src/unrelated.ts', `export const untouched = () => 2;\n`],
    ]);

    const graph = buildArchitectureGraph({
      fileContents,
      changedFiles: [
        {
          path: 'src/service.ts',
          status: 'modified',
          additions: 5,
          deletions: 2,
          addedLines: new Set([1]),
        },
      ],
      now: NOW,
    });

    expect(graph.scope).toBe('pr');
    expect(graph.granularity).toBe('file');
    expect(graph.generatedAt).toBe(NOW.toISOString());

    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toEqual(['src/entry.ts', 'src/helper.ts', 'src/service.ts']);
    expect(ids).not.toContain('src/unrelated.ts');

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get('src/service.ts')?.diffStatus).toBe('modified');
    expect(byId.get('src/service.ts')?.additions).toBe(5);
    expect(byId.get('src/service.ts')?.deletions).toBe(2);
    expect(byId.get('src/entry.ts')?.diffStatus).toBe('impacted');
    expect(byId.get('src/helper.ts')?.diffStatus).toBe('impacted');

    const addedEdge = graph.edges.find(
      (e) => e.from === 'src/service.ts' && e.to === 'src/helper.ts',
    );
    expect(addedEdge?.diffStatus).toBe('added');

    expect(graph.stats.changedFilesCount).toBe(1);
    expect(graph.stats.modifiedFilesCount).toBe(1);
    expect(graph.stats.impactedNeighborCount).toBe(2);
  });

  it('includes removed files even when absent from HEAD fileContents', () => {
    const graph = buildArchitectureGraph({
      fileContents: new Map([['src/app.ts', `export const ok = true;\n`]]),
      changedFiles: [
        {
          path: 'src/legacy.ts',
          status: 'removed',
          additions: 0,
          deletions: 40,
        },
      ],
      now: NOW,
    });

    const removed = graph.nodes.find((n) => n.id === 'src/legacy.ts');
    expect(removed).toBeDefined();
    expect(removed?.diffStatus).toBe('removed');
    expect(removed?.deletions).toBe(40);
    expect(graph.stats.removedFilesCount).toBe(1);
  });

  it('detects architecture violations, cycles, blast radius edges, and findings', () => {
    const spec = resolveArchitectureSpec({
      enabled: true,
      preset: 'custom',
      severity: 'important',
      llm_enforcement: false,
      deterministic_enforcement: true,
      ignore_tests: true,
      layers: {
        domain: { paths: ['src/domain/**'], can_import: ['domain'] },
        infra: { paths: ['src/infra/**'], can_import: ['infra', 'domain'] },
      },
    });

    const fileContents = new Map<string, string>([
      [
        'src/domain/a.ts',
        `import { b } from './b.js';\nimport { db } from '../infra/db.js';\nexport const a = () => b() + db;\n`,
      ],
      ['src/domain/b.ts', `import { a } from './a.js';\nexport const b = () => a();\n`],
      ['src/infra/db.ts', `export const db = 42;\n`],
    ]);

    const blastRadius: BlastRadiusMap = {
      truncated: false,
      entries: [
        {
          symbol: 'db',
          defined_in: 'src/infra/db.ts',
          reference_count: 1,
          referenced_by: [{ path: 'src/cli/main.ts', line: 12, excerpt: 'import { db }' }],
        },
      ],
    };

    const findings: PostedComment[] = [
      {
        severity: 'critical',
        file_path: 'src/domain/a.ts',
        line: 2,
        side: 'RIGHT',
        category: 'architecture',
        title: 'Domain imports infra',
        why_it_matters: 'Violates dependency inversion.',
        confidence: 'high',
      },
    ];

    const graph = buildArchitectureGraph({
      fileContents,
      spec,
      blastRadius,
      findings,
      scope: 'repo',
      now: NOW,
    });

    const violationEdge = graph.edges.find(
      (e) => e.from === 'src/domain/a.ts' && e.to === 'src/infra/db.ts' && e.kind === 'violation',
    );
    expect(violationEdge).toBeDefined();
    expect(graph.stats.violationEdgeCount).toBe(1);

    expect(graph.cycles).toHaveLength(1);
    expect(graph.cycles[0]?.nodes).toEqual(['src/domain/a.ts', 'src/domain/b.ts']);

    const domainA = graph.nodes.find((n) => n.id === 'src/domain/a.ts');
    expect(domainA?.inCycle).toBe(true);
    expect(domainA?.violationCount).toBeGreaterThanOrEqual(1);
    expect(domainA?.findingCount).toBe(1);
    expect(domainA?.highestFindingSeverity).toBe('critical');

    const blastEdge = graph.edges.find(
      (e) =>
        e.from === 'src/cli/main.ts' && e.to === 'src/infra/db.ts' && e.kind === 'blast_radius',
    );
    expect(blastEdge?.symbols).toEqual(['db']);
  });

  it('aggregates file nodes to module and layer granularity cleanly', () => {
    const fileContents = new Map<string, string>([
      ['src/api/routes.ts', `import { auth } from '../core/auth.js';\nexport const r = auth;\n`],
      [
        'src/api/middleware.ts',
        `import { auth } from '../core/auth.js';\nexport const m = auth;\n`,
      ],
      ['src/core/auth.ts', `export const auth = true;\n`],
    ]);

    const fileGraph = buildArchitectureGraph({
      fileContents,
      changedFiles: [{ path: 'src/api/routes.ts', status: 'added', additions: 10, deletions: 0 }],
      scope: 'repo',
      now: NOW,
    });

    const modGraph = aggregateGraph(fileGraph, 'module');
    expect(modGraph.granularity).toBe('module');
    expect(modGraph.nodes.map((n) => n.id)).toEqual(['mod:src/api', 'mod:src/core']);

    const apiNode = modGraph.nodes.find((n) => n.id === 'mod:src/api');
    expect(apiNode?.diffStatus).toBe('added');
    expect(apiNode?.memberCount).toBe(2);
    expect(apiNode?.additions).toBe(10);

    const edge = modGraph.edges.find((e) => e.from === 'mod:src/api' && e.to === 'mod:src/core');
    expect(edge?.weight).toBe(2);
  });

  it('supports optional external package nodes', () => {
    const fileContents = new Map<string, string>([
      ['src/util/parse.ts', `import { z } from 'zod';\nexport const s = z.string();\n`],
    ]);

    const graph = buildArchitectureGraph({
      fileContents,
      includeExternalPackages: true,
      scope: 'repo',
      now: NOW,
    });

    expect(graph.nodes.some((n) => n.id === 'pkg:zod' && n.kind === 'package')).toBe(true);
    expect(graph.edges.some((e) => e.from === 'src/util/parse.ts' && e.to === 'pkg:zod')).toBe(
      true,
    );
  });

  it('uses an injected VisualizationWorkspacePort without touching real filesystem', () => {
    const spec = resolveArchitectureSpec({
      enabled: true,
      preset: 'custom',
      severity: 'important',
      llm_enforcement: false,
      deterministic_enforcement: true,
      ignore_tests: true,
      layers: {
        domain: { paths: ['src/domain/**'], can_import: ['domain'] },
        infra: { paths: ['src/infra/**'], can_import: ['infra', 'domain'] },
      },
    });

    const files = new Map<string, string>([
      ['src/domain/a.ts', `import { db } from '../infra/db.js';\nexport const a = db;\n`],
      ['src/infra/db.ts', `export const db = 1;\n`],
    ]);

    const workspacePort: VisualizationWorkspacePort = {
      listFiles: vi.fn(() => [...files.keys()]),
      readTextFile: vi.fn((_dir, relPath) => files.get(relPath) ?? null),
      resolveSpec: vi.fn(() => spec),
    };

    const graph = buildArchitectureGraph({
      workspaceDir: '/virtual/repo',
      workspacePort,
      scope: 'repo',
      now: NOW,
    });

    expect(workspacePort.listFiles).toHaveBeenCalledWith('/virtual/repo');
    expect(workspacePort.resolveSpec).toHaveBeenCalledWith('/virtual/repo');
    expect(workspacePort.readTextFile).toHaveBeenCalledWith(
      '/virtual/repo',
      'src/domain/a.ts',
      expect.any(Number),
    );
    expect(graph.preset).toBe('custom');
    expect(graph.stats.violationEdgeCount).toBe(1);
    expect(graph.warnings).toEqual([]);
  });

  it('keeps sibling modules inside a shared layer distinct during module aggregation', () => {
    const spec = resolveArchitectureSpec({
      enabled: true,
      preset: 'custom',
      severity: 'important',
      llm_enforcement: false,
      deterministic_enforcement: true,
      ignore_tests: true,
      layers: {
        domain: { paths: ['src/domain/**'], can_import: ['domain'] },
      },
    });

    const fileContents = new Map<string, string>([
      [
        'src/domain/billing/invoice.ts',
        `import { order } from '../orders/order.js';\nexport const invoice = order;\n`,
      ],
      ['src/domain/orders/order.ts', `export const order = 1;\n`],
    ]);

    const fileGraph = buildArchitectureGraph({
      fileContents,
      spec,
      scope: 'repo',
      now: NOW,
    });

    const modGraph = aggregateGraph(fileGraph, 'module');
    expect(modGraph.nodes.map((n) => n.id)).toEqual([
      'mod:src/domain/billing',
      'mod:src/domain/orders',
    ]);
    expect(modGraph.nodes.every((n) => n.layer === 'domain')).toBe(true);
    expect(
      modGraph.edges.some(
        (e) => e.from === 'mod:src/domain/billing' && e.to === 'mod:src/domain/orders',
      ),
    ).toBe(true);

    const layerGraph = aggregateGraph(modGraph, 'layer');
    expect(layerGraph.nodes.map((n) => n.id)).toEqual(['layer:domain']);
    expect(layerGraph.edges).toEqual([]);
  });

  it('recomputes cycles on the retained PR subgraph when scoping splits a larger SCC', () => {
    const fileContents = new Map<string, string>([
      ['src/a.ts', `import { b } from './b.js';\nexport const a = () => b();\n`],
      [
        'src/b.ts',
        `import { a } from './a.js';\nimport { c } from './c.js';\nexport const b = () => a() + c();\n`,
      ],
      ['src/c.ts', `import { d } from './d.js';\nexport const c = () => d();\n`],
      ['src/d.ts', `import { b } from './b.js';\nexport const d = () => b();\n`],
    ]);

    const graph = buildArchitectureGraph({
      fileContents,
      changedFiles: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
      scope: 'pr',
      now: NOW,
    });

    expect(graph.nodes.map((n) => n.id)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(graph.cycles).toEqual([{ scope: 'file', nodes: ['src/a.ts', 'src/b.ts'] }]);
    expect(graph.stats.cycleCount).toBe(1);
    expect(graph.nodes.every((n) => n.inCycle)).toBe(true);
    expect(graph.edges.every((e) => e.isCycle)).toBe(true);
  });

  it('prioritizes changed files before applying the maxFiles scan cap', () => {
    const fileContents = new Map<string, string>([
      ['src/a.ts', `export const a = 1;\n`],
      ['src/z.ts', `import { a } from './a.js';\nexport const z = a;\n`],
    ]);

    const graph = buildArchitectureGraph({
      fileContents,
      changedFiles: [{ path: 'src/z.ts', status: 'modified', additions: 1, deletions: 0 }],
      scope: 'pr',
      maxFiles: 1,
      now: NOW,
    });

    expect(graph.stats.truncated).toBe(true);
    expect(graph.nodes.map((n) => n.id)).toEqual(['src/a.ts', 'src/z.ts']);
    expect(graph.edges.some((e) => e.from === 'src/z.ts' && e.to === 'src/a.ts')).toBe(true);
  });

  it('excludes blast_radius links from aggregated cycle detection', () => {
    const fileContents = new Map<string, string>([
      ['src/a/a.ts', `import { b } from '../b/b.js';\nexport const a = b;\n`],
      ['src/b/b.ts', `export const b = 1;\n`],
    ]);

    const blastRadius: BlastRadiusMap = {
      truncated: false,
      entries: [
        {
          symbol: 'a',
          defined_in: 'src/a/a.ts',
          reference_count: 1,
          referenced_by: [{ path: 'src/b/b.ts', line: 1, excerpt: 'a' }],
        },
      ],
    };

    const fileGraph = buildArchitectureGraph({
      fileContents,
      blastRadius,
      scope: 'repo',
      now: NOW,
    });

    expect(fileGraph.cycles).toEqual([]);
    expect(fileGraph.stats.cycleCount).toBe(0);

    const modGraph = aggregateGraph(fileGraph, 'module');
    expect(modGraph.cycles).toEqual([]);
    expect(modGraph.stats.cycleCount).toBe(0);
  });

  it('preserves test-file imports when architecture spec ignores tests', () => {
    const spec = resolveArchitectureSpec({
      enabled: true,
      preset: 'custom',
      severity: 'important',
      llm_enforcement: false,
      deterministic_enforcement: true,
      ignore_tests: true,
      layers: {
        domain: { paths: ['src/domain/**'], can_import: ['domain'] },
      },
    });

    const fileContents = new Map<string, string>([
      ['src/domain/service.ts', `export const runService = () => 1;\n`],
      [
        'src/domain/service.test.ts',
        `import { runService } from './service.js';\nexport const check = runService;\n`,
      ],
    ]);

    const prGraph = buildArchitectureGraph({
      fileContents,
      spec,
      changedFiles: [
        { path: 'src/domain/service.test.ts', status: 'modified', additions: 2, deletions: 0 },
      ],
      scope: 'pr',
      now: NOW,
    });

    expect(prGraph.nodes.map((n) => n.id)).toEqual([
      'src/domain/service.test.ts',
      'src/domain/service.ts',
    ]);
    expect(prGraph.nodes.find((n) => n.id === 'src/domain/service.ts')?.diffStatus).toBe(
      'impacted',
    );
    expect(
      prGraph.edges.some(
        (e) => e.from === 'src/domain/service.test.ts' && e.to === 'src/domain/service.ts',
      ),
    ).toBe(true);
    expect(prGraph.stats.violationEdgeCount).toBe(0);

    const repoGraph = buildArchitectureGraph({
      fileContents,
      spec,
      ignoreTests: false,
      scope: 'repo',
      now: NOW,
    });

    expect(
      repoGraph.edges.some(
        (e) => e.from === 'src/domain/service.test.ts' && e.to === 'src/domain/service.ts',
      ),
    ).toBe(true);
    expect(repoGraph.stats.violationEdgeCount).toBe(0);
  });

  it('recomputes inCycle and isCycle flags when aggregation introduces a module cycle', () => {
    const fileContents = new Map<string, string>([
      ['src/a/one.ts', `import { bOne } from '../b/one.js';\nexport const aOne = bOne;\n`],
      ['src/b/one.ts', `export const bOne = 1;\n`],
      ['src/b/two.ts', `import { aTwo } from '../a/two.js';\nexport const bTwo = aTwo;\n`],
      ['src/a/two.ts', `export const aTwo = 2;\n`],
    ]);

    const fileGraph = buildArchitectureGraph({
      fileContents,
      scope: 'repo',
      now: NOW,
    });

    expect(fileGraph.cycles).toEqual([]);
    expect(fileGraph.stats.cycleCount).toBe(0);
    expect(fileGraph.nodes.every((n) => !n.inCycle)).toBe(true);
    expect(fileGraph.edges.every((e) => !e.isCycle)).toBe(true);

    const modGraph = aggregateGraph(fileGraph, 'module');
    expect(modGraph.cycles).toEqual([{ scope: 'context', nodes: ['mod:src/a', 'mod:src/b'] }]);
    expect(modGraph.stats.cycleCount).toBe(1);
    expect(modGraph.nodes.every((n) => n.inCycle)).toBe(true);
    expect(modGraph.edges.every((e) => e.isCycle)).toBe(true);
  });

  it('promotes anchored edges to violation for graph-level barrel_depth violations', () => {
    const spec = resolveArchitectureSpec({
      enabled: true,
      preset: 'custom',
      severity: 'important',
      llm_enforcement: false,
      deterministic_enforcement: true,
      ignore_tests: true,
      barrel_depth: 1,
      layers: {
        domain: { paths: ['src/domain/**'], can_import: ['domain', 'shared'] },
        shared: { paths: ['src/shared/**'], can_import: ['shared', 'infra'] },
        infra: { paths: ['src/infra/**'], can_import: ['infra'] },
      },
    });

    const fileContents = new Map<string, string>([
      ['src/domain/a.ts', `import { db } from '../shared/index.js';\nexport const a = db;\n`],
      ['src/shared/index.ts', `export { db } from '../infra/db.js';\n`],
      ['src/infra/db.ts', `export const db = 1;\n`],
    ]);

    const graph = buildArchitectureGraph({
      fileContents,
      spec,
      scope: 'repo',
      now: NOW,
    });

    expect(graph.stats.violationEdgeCount).toBe(1);
    const edge = graph.edges.find(
      (e) => e.from === 'src/domain/a.ts' && e.to === 'src/shared/index.ts',
    );
    expect(edge?.kind).toBe('violation');
    expect(edge?.violationRuleId).toBeDefined();
    expect(graph.nodes.find((n) => n.id === 'src/domain/a.ts')?.violationCount).toBe(1);
  });

  it('warns when workspaceDir is provided without workspacePort or fileContents', () => {
    const graph = buildArchitectureGraph({
      workspaceDir: '/virtual/repo',
      scope: 'repo',
      now: NOW,
    });

    expect(graph.nodes).toEqual([]);
    expect(graph.warnings.some((w) => w.includes('VisualizationWorkspacePort'))).toBe(true);
  });
});
