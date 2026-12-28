/**
 * Deterministic, zero-token architecture & PR-change graph builder.
 *
 * Reuses `src/architecture/*` for multi-language import extraction, layer /
 * bounded-context classification, Tarjan SCC cycle detection, and rule
 * violations, plus `BlastRadiusMap` for cross-file symbol caller links.
 */

import {
  classifyLayer,
  evaluateFileArchitectureDetailed,
  type ArchViolation,
} from '../architecture/evaluator.js';
import {
  detectBarrelViolations,
  detectCouplingBudgetViolations,
  detectCycleViolations,
  findStronglyConnectedComponents,
  type ArchEdge,
} from '../architecture/graph.js';
import { extractContext, isTestFile, matchesAnyGlob, normalizePath } from '../architecture/glob.js';
import {
  detectArchLanguage,
  extractImports,
  resolveImports,
  type WorkspaceResolveContext,
} from '../architecture/imports.js';
import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import type {
  BuildArchitectureGraphInput,
  BuildArchitectureGraphPorts,
  VisualizationWorkspacePort,
} from '../ports/visualization.js';
import {
  aggregateGraph,
  buildClusters,
  changedFileToVisualizationInput,
  computeFanCounts,
  deriveModuleGroup,
  higherDiffStatus,
  higherSeverity,
} from './aggregate.js';
import type {
  ArchitectureGraphIR,
  DiffStatus,
  GraphCycle,
  GraphEdge,
  GraphEdgeKind,
  GraphGranularity,
  GraphNode,
  GraphScope,
  GraphStats,
  VisualizationChangedFile,
} from './types.js';

export { aggregateGraph, changedFileToVisualizationInput };
export type {
  BuildArchitectureGraphInput,
  BuildArchitectureGraphPorts,
  VisualizationWorkspacePort,
};

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 2500;

export interface BuildArchitectureGraphOptions
  extends BuildArchitectureGraphInput, BuildArchitectureGraphPorts {}

function basenameOf(filePath: string): string {
  const norm = normalizePath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? norm : norm.slice(idx + 1);
}

function computeStats(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  cycles: readonly GraphCycle[],
  changedMap: ReadonlyMap<string, VisualizationChangedFile>,
  totalFilesScanned: number,
  truncated: boolean,
): GraphStats {
  let addedFilesCount = 0;
  let modifiedFilesCount = 0;
  let removedFilesCount = 0;
  for (const cf of changedMap.values()) {
    if (cf.status === 'added') addedFilesCount += 1;
    else if (cf.status === 'removed') removedFilesCount += 1;
    else modifiedFilesCount += 1;
  }
  const impactedNeighborCount = nodes.filter((n) => n.diffStatus === 'impacted').length;
  const violationEdgeCount = edges.filter((e) => e.kind === 'violation').length;
  return {
    totalFilesScanned,
    changedFilesCount: changedMap.size,
    addedFilesCount,
    modifiedFilesCount,
    removedFilesCount,
    impactedNeighborCount,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    violationEdgeCount,
    cycleCount: cycles.length,
    truncated,
  };
}

function resolveOptionalSpec(
  opts: BuildArchitectureGraphOptions,
): ResolvedArchitectureSpec | undefined {
  if (opts.spec) return opts.spec;
  if (!opts.workspaceDir) return undefined;
  return opts.workspacePort?.resolveSpec?.(opts.workspaceDir);
}

function buildEdgeKey(from: string, to: string, kind: GraphEdgeKind): string {
  return `${from}->${to}::${kind}`;
}

export function buildArchitectureGraph(opts: BuildArchitectureGraphOptions): ArchitectureGraphIR {
  const warnings: string[] = [];
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const includeExternalPackages = opts.includeExternalPackages ?? false;
  const spec = resolveOptionalSpec(opts);
  const excludePaths = [...(opts.excludePaths ?? []), ...(spec?.exclude ?? [])];
  const ignoreTests = opts.ignoreTests ?? spec?.ignore_tests ?? true;

  const changedMap = new Map<string, VisualizationChangedFile>();
  for (const cf of opts.changedFiles ?? []) {
    const norm = normalizePath(cf.path);
    if (!norm) continue;
    changedMap.set(norm, { ...cf, path: norm });
  }

  const scope: GraphScope = opts.scope ?? (changedMap.size > 0 ? 'pr' : 'repo');
  const granularity: GraphGranularity = opts.granularity ?? 'file';

  // Normalize optional in-memory file snapshot.
  const memoryFiles = new Map<string, string>();
  if (opts.fileContents) {
    for (const [rawPath, content] of opts.fileContents) {
      const norm = normalizePath(rawPath);
      if (norm) memoryFiles.set(norm, content);
    }
  }

  const candidatePathSet = new Set<string>(memoryFiles.keys());
  if (opts.workspaceDir) {
    if (opts.workspacePort) {
      for (const rel of opts.workspacePort.listFiles(opts.workspaceDir)) {
        candidatePathSet.add(normalizePath(rel));
      }
    } else if (memoryFiles.size === 0) {
      warnings.push(
        'workspaceDir was provided without a VisualizationWorkspacePort; pass workspacePort or use buildWorkspaceArchitectureGraph from src/composition/visualization.ts.',
      );
    }
  }
  const allPaths = [...candidatePathSet].sort();
  const knownFiles = new Set<string>(allPaths);

  const resolveCtx: WorkspaceResolveContext = opts.workspaceResolveLoader
    ? opts.workspaceResolveLoader(opts.workspaceDir, { knownFiles })
    : { ...(opts.workspaceDir ? { workspaceDir: opts.workspaceDir } : {}), knownFiles };

  // Scan changed files before unchanged files so `maxFiles` truncation cannot
  // skip analyzing a PR's own imports and violations; addressing #206 (review 5069243229).
  const scanPaths = [
    ...allPaths.filter((p) => changedMap.has(p)),
    ...allPaths.filter((p) => !changedMap.has(p)),
  ];

  const readableFiles: Array<{ path: string; content: string }> = [];
  let truncated = false;

  for (const relPath of scanPaths) {
    if (detectArchLanguage(relPath) === null) continue;
    if (matchesAnyGlob(relPath, excludePaths)) continue;
    const isChanged = changedMap.has(relPath);
    if (ignoreTests && !isChanged && isTestFile(relPath)) continue;

    if (readableFiles.length >= maxFiles) {
      truncated = true;
      warnings.push(
        `Visualization graph scan capped at ${maxFiles} source files; narrow scope or excludePaths to include remaining files.`,
      );
      break;
    }

    let content: string | undefined;
    if (memoryFiles.has(relPath)) {
      content = memoryFiles.get(relPath);
    } else if (opts.workspaceDir && opts.workspacePort) {
      content =
        opts.workspacePort.readTextFile(opts.workspaceDir, relPath, MAX_FILE_BYTES) ?? undefined;
    }

    if (content === undefined) continue;
    readableFiles.push({ path: relPath, content });
  }

  const fileNodes = new Map<string, GraphNode>();
  const archEdges: ArchEdge[] = [];
  const edgeMap = new Map<string, GraphEdge>();
  const directViolations: ArchViolation[] = [];
  const scannedFilePaths: string[] = [];
  const archScannedFilePaths: string[] = [];

  const ensureFileNode = (
    filePath: string,
    override?: { layer?: string; context?: string; diffStatus?: DiffStatus },
  ): GraphNode => {
    const norm = normalizePath(filePath);
    const existing = fileNodes.get(norm);
    if (existing) {
      if (override?.layer && !existing.layer) existing.layer = override.layer;
      if (override?.context && !existing.context) existing.context = override.context;
      if (override?.diffStatus) {
        existing.diffStatus = higherDiffStatus(existing.diffStatus, override.diffStatus);
      }
      return existing;
    }

    const cf = changedMap.get(norm);
    const layer = override?.layer ?? (spec ? classifyLayer(norm, spec)?.name : undefined);
    const context =
      override?.context ??
      (spec?.contexts ? extractContext(norm, spec.contexts.pattern)?.context : undefined);
    const language = detectArchLanguage(norm) ?? undefined;
    const diffStatus: DiffStatus = cf ? cf.status : (override?.diffStatus ?? 'unchanged');

    const node: GraphNode = {
      id: norm,
      label: basenameOf(norm),
      kind: 'file',
      path: norm,
      ...(cf?.previousPath !== undefined ? { previousPath: cf.previousPath } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(layer !== undefined ? { layer } : {}),
      ...(context !== undefined ? { context } : {}),
      group: layer ?? context ?? deriveModuleGroup(norm),
      diffStatus,
      additions: cf?.additions ?? 0,
      deletions: cf?.deletions ?? 0,
      findingCount: 0,
      violationCount: 0,
      inCycle: false,
      fanIn: 0,
      fanOut: 0,
    };
    fileNodes.set(norm, node);
    return node;
  };

  const upsertEdge = (edge: Omit<GraphEdge, 'id'>): GraphEdge => {
    const id = buildEdgeKey(edge.from, edge.to, edge.kind);
    const existing = edgeMap.get(id);
    if (existing) {
      if (edge.diffStatus === 'added') existing.diffStatus = 'added';
      else if (edge.diffStatus === 'removed' && existing.diffStatus === 'unchanged') {
        existing.diffStatus = 'removed';
      }
      if (edge.line !== undefined && (existing.line === undefined || edge.line < existing.line)) {
        existing.line = edge.line;
      }
      if (edge.isCycle) existing.isCycle = true;
      if (edge.violationRuleId && !existing.violationRuleId) {
        existing.violationRuleId = edge.violationRuleId;
      }
      if (edge.violationSeverity) {
        existing.violationSeverity = higherSeverity(
          existing.violationSeverity,
          edge.violationSeverity,
        );
      }
      if (edge.symbols && edge.symbols.length > 0) {
        const merged = new Set([...(existing.symbols ?? []), ...edge.symbols]);
        existing.symbols = [...merged].sort();
      }
      existing.weight += edge.weight;
      return existing;
    }
    const created: GraphEdge = { id, ...edge };
    edgeMap.set(id, created);
    return created;
  };

  for (const { path: filePath, content } of readableFiles) {
    scannedFilePaths.push(filePath);
    const cf = changedMap.get(filePath);

    let layerName: string | undefined;
    let contextName: string | undefined;
    let resolvedList: ReturnType<typeof resolveImports>;
    let fileViolations: ArchViolation[] = [];

    // When `spec.ignore_tests` is true, `evaluateFileArchitectureDetailed`
    // short-circuits test files with empty imports. Extract graph imports
    // directly for admitted test files while keeping them out of `archEdges`
    // so graph-level rule checks still respect `ignore_tests`; addressing #206
    // (review 5069422605).
    const skippedByArchSpec = Boolean(spec && spec.ignore_tests && isTestFile(filePath));
    if (spec && !skippedByArchSpec) {
      archScannedFilePaths.push(filePath);
      const detailed = evaluateFileArchitectureDetailed({
        filePath,
        content,
        spec,
        resolveCtx,
      });
      layerName = detailed.sourceLayer?.name;
      contextName = detailed.sourceContext?.context;
      resolvedList = detailed.resolvedImports;
      fileViolations = detailed.violations;
    } else {
      const { imports, meta } = extractImports(filePath, content);
      resolvedList = resolveImports(imports, filePath, resolveCtx, meta);
    }

    ensureFileNode(filePath, {
      ...(layerName !== undefined ? { layer: layerName } : {}),
      ...(contextName !== undefined ? { context: contextName } : {}),
    });

    for (const v of fileViolations) {
      directViolations.push(v);
    }

    const violationByLineAndSpec = new Map<string, ArchViolation>();
    for (const v of fileViolations) {
      violationByLineAndSpec.set(`${v.line}::${v.specifier}`, v);
    }

    for (const imp of resolvedList) {
      const matchedViolation = violationByLineAndSpec.get(`${imp.line}::${imp.specifier}`);
      const isAddedLine =
        cf?.status === 'added' || (cf?.addedLines !== undefined && cf.addedLines.has(imp.line));

      if (imp.resolvedPath) {
        const targetPath = normalizePath(imp.resolvedPath);
        ensureFileNode(targetPath);

        if (!skippedByArchSpec) {
          archEdges.push({
            fromFile: filePath,
            toFile: targetPath,
            line: imp.line,
            specifier: imp.specifier,
            snippet: imp.snippet,
            isReExport: imp.isReExport === true,
            isTypeOnly: imp.isTypeOnly === true,
          });
        }

        const kind: GraphEdgeKind = matchedViolation
          ? 'violation'
          : imp.isReExport
            ? 'reexport'
            : imp.isTypeOnly
              ? 'type_import'
              : 'import';

        upsertEdge({
          from: filePath,
          to: targetPath,
          kind,
          diffStatus: isAddedLine ? 'added' : 'unchanged',
          specifier: imp.specifier,
          line: imp.line,
          isCycle: false,
          ...(matchedViolation
            ? {
                violationRuleId: matchedViolation.rule_id,
                violationSeverity: matchedViolation.severity,
              }
            : {}),
          weight: 1,
        });
      } else if (includeExternalPackages && imp.packageName) {
        const pkgId = `pkg:${imp.packageName}`;
        if (!fileNodes.has(pkgId)) {
          fileNodes.set(pkgId, {
            id: pkgId,
            label: imp.packageName,
            kind: 'package',
            group: 'external',
            diffStatus: 'unchanged',
            additions: 0,
            deletions: 0,
            findingCount: 0,
            violationCount: 0,
            inCycle: false,
            fanIn: 0,
            fanOut: 0,
          });
        }
        upsertEdge({
          from: filePath,
          to: pkgId,
          kind: matchedViolation ? 'violation' : 'import',
          diffStatus: isAddedLine ? 'added' : 'unchanged',
          specifier: imp.specifier,
          line: imp.line,
          isCycle: false,
          ...(matchedViolation
            ? {
                violationRuleId: matchedViolation.rule_id,
                violationSeverity: matchedViolation.severity,
              }
            : {}),
          weight: 1,
        });
      }
    }
  }

  // Ensure removed/renamed/added changed files appear even if absent from HEAD content.
  for (const cf of changedMap.values()) {
    ensureFileNode(cf.path);
  }

  // Overlay graph-level architecture violations when a spec is active.
  const graphViolations: ArchViolation[] = [];
  if (spec) {
    graphViolations.push(
      ...detectCycleViolations(archEdges, spec),
      ...detectBarrelViolations(archEdges, spec, directViolations),
      ...detectCouplingBudgetViolations(archEdges, archScannedFilePaths, spec),
    );
  }
  const allViolations: ArchViolation[] = [...directViolations, ...graphViolations];

  // Promote anchored edges for graph-level violations (e.g. `barrel_depth`,
  // cycle, and coupling rules) to `kind: 'violation'` so `stats.violationEdgeCount`
  // and Mermaid rendering reflect them; addressing #206 (review 5069463711).
  if (graphViolations.length > 0) {
    const archEdgesByAnchor = new Map<string, ArchEdge[]>();
    for (const ae of archEdges) {
      const key = `${ae.fromFile}::${ae.line}::${ae.specifier}`;
      const list = archEdgesByAnchor.get(key) ?? [];
      list.push(ae);
      archEdgesByAnchor.set(key, list);
    }
    for (const v of graphViolations) {
      const normFrom = normalizePath(v.file_path);
      const anchored = archEdgesByAnchor.get(`${normFrom}::${v.line}::${v.specifier}`) ?? [];
      for (const ae of anchored) {
        const baseKind: GraphEdgeKind = ae.isReExport
          ? 'reexport'
          : ae.isTypeOnly
            ? 'type_import'
            : 'import';
        const existingKey = buildEdgeKey(ae.fromFile, ae.toFile, baseKind);
        const violationKey = buildEdgeKey(ae.fromFile, ae.toFile, 'violation');
        const baseEdge = edgeMap.get(existingKey);
        if (baseEdge) {
          edgeMap.delete(existingKey);
          upsertEdge({
            from: baseEdge.from,
            to: baseEdge.to,
            kind: 'violation',
            diffStatus: baseEdge.diffStatus,
            ...(baseEdge.specifier !== undefined ? { specifier: baseEdge.specifier } : {}),
            ...(baseEdge.line !== undefined ? { line: baseEdge.line } : {}),
            isCycle: baseEdge.isCycle,
            violationRuleId: v.rule_id,
            violationSeverity: v.severity,
            ...(baseEdge.symbols !== undefined ? { symbols: baseEdge.symbols } : {}),
            weight: baseEdge.weight,
          });
        } else {
          const existingViolation = edgeMap.get(violationKey);
          if (existingViolation) {
            if (!existingViolation.violationRuleId) existingViolation.violationRuleId = v.rule_id;
            existingViolation.violationSeverity = higherSeverity(
              existingViolation.violationSeverity,
              v.severity,
            );
          }
        }
      }
    }
  }

  for (const v of allViolations) {
    const sourceNode = fileNodes.get(normalizePath(v.file_path));
    if (sourceNode) sourceNode.violationCount += 1;
  }

  // Overlay blast-radius cross-file caller edges.
  if (opts.blastRadius) {
    for (const entry of opts.blastRadius.entries) {
      const targetPath = normalizePath(entry.defined_in);
      if (!targetPath) continue;
      ensureFileNode(targetPath);
      for (const ref of entry.referenced_by) {
        const callerPath = normalizePath(ref.path);
        if (!callerPath || callerPath === targetPath) continue;
        ensureFileNode(callerPath, { diffStatus: 'impacted' });
        upsertEdge({
          from: callerPath,
          to: targetPath,
          kind: 'blast_radius',
          diffStatus: 'unchanged',
          line: ref.line,
          isCycle: false,
          symbols: [entry.symbol],
          weight: 1,
        });
      }
    }
  }

  // Overlay review findings onto matching file nodes.
  for (const finding of opts.findings ?? []) {
    const node = fileNodes.get(normalizePath(finding.file_path));
    if (!node) continue;
    node.findingCount += 1;
    node.highestFindingSeverity = higherSeverity(node.highestFindingSeverity, finding.severity);
  }

  // Scope filtering: PR scope keeps changed seeds + 1-hop upstream/downstream neighbors.
  let keptNodeIds: Set<string>;
  if (scope === 'pr' && changedMap.size > 0) {
    keptNodeIds = new Set<string>(changedMap.keys());
    const neighborIds = new Set<string>();
    for (const edge of edgeMap.values()) {
      const fromChanged = changedMap.has(edge.from);
      const toChanged = changedMap.has(edge.to);
      if (fromChanged && !toChanged) neighborIds.add(edge.to);
      if (toChanged && !fromChanged) neighborIds.add(edge.from);
    }
    for (const nid of neighborIds) {
      keptNodeIds.add(nid);
      const node = fileNodes.get(nid);
      if (node && node.diffStatus === 'unchanged') {
        node.diffStatus = 'impacted';
      }
    }
  } else {
    keptNodeIds = new Set<string>(fileNodes.keys());
  }

  const keptNodes = [...keptNodeIds]
    .map((id) => fileNodes.get(id))
    .filter((n): n is GraphNode => n !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id));

  const keptEdges = [...edgeMap.values()]
    .filter((e) => keptNodeIds.has(e.from) && keptNodeIds.has(e.to))
    .sort((a, b) => a.id.localeCompare(b.id));

  // Compute file-level SCCs on the retained subgraph so PR scoping preserves
  // cycles still present among kept nodes and never marks acyclic slices as
  // cyclic; addressing #206 (review 5069180009).
  const keptFileAdj = new Map<string, Set<string>>();
  for (const edge of keptEdges) {
    if (edge.from === edge.to || edge.kind === 'blast_radius') continue;
    const fromNode = fileNodes.get(edge.from);
    const toNode = fileNodes.get(edge.to);
    if (!fromNode || !toNode || fromNode.kind !== 'file' || toNode.kind !== 'file') continue;
    let set = keptFileAdj.get(edge.from);
    if (!set) {
      set = new Set();
      keptFileAdj.set(edge.from, set);
    }
    set.add(edge.to);
  }

  const keptFileSccs = findStronglyConnectedComponents(keptFileAdj);
  const keptCycles: GraphCycle[] = keptFileSccs
    .map((scc): GraphCycle => ({ scope: 'file', nodes: scc }))
    .sort((a, b) => a.nodes[0]!.localeCompare(b.nodes[0]!));
  const nodeToSccIndex = new Map<string, number>();
  keptFileSccs.forEach((scc, idx) => {
    for (const nodeId of scc) {
      nodeToSccIndex.set(nodeId, idx);
      const node = fileNodes.get(nodeId);
      if (node) node.inCycle = true;
    }
  });
  for (const edge of keptEdges) {
    if (edge.kind === 'blast_radius') continue;
    const fromScc = nodeToSccIndex.get(edge.from);
    const toScc = nodeToSccIndex.get(edge.to);
    if (fromScc !== undefined && fromScc === toScc) {
      edge.isCycle = true;
    }
  }

  computeFanCounts(keptNodes, keptEdges);
  const clusters = buildClusters(keptNodes);
  const stats = computeStats(
    keptNodes,
    keptEdges,
    keptCycles,
    changedMap,
    scannedFilePaths.length,
    truncated,
  );

  const fileGraph: ArchitectureGraphIR = {
    version: 1,
    scope,
    granularity: 'file',
    generatedAt: (opts.now ?? new Date()).toISOString(),
    ...(spec ? { preset: spec.preset } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    nodes: keptNodes,
    edges: keptEdges,
    clusters,
    cycles: keptCycles,
    stats,
    warnings,
  };

  if (granularity === 'module' || granularity === 'layer') {
    return aggregateGraph(fileGraph, granularity);
  }
  return fileGraph;
}
