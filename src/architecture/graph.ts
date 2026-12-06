/**
 * Whole-repo dependency graph analysis:
 *   1. Tarjan strongly connected component (SCC) cycle detection across contexts,
 *      layers, and files (`O(V + E)`).
 *   2. Bounded (1–2 hop) barrel `export ... from` / `pub use` re-export tracing.
 *   3. Optional per-layer and per-context `max_fan_out` / `max_fan_in` coupling budgets.
 *
 * Pure module with zero disk or network I/O; operates strictly on edges
 * collected during `runRepoArchitectureCheck`.
 */

import type { Severity } from '../types.js';
import {
  classifyLayer,
  evaluateResolvedImportRules,
  fingerprintOf,
  isPermittedContextFacade,
  isSharedContextRoot,
  type ArchViolation,
  type LayerMatch,
} from './evaluator.js';
import { extractContext, normalizePath, type ContextMatch } from './glob.js';
import { detectArchLanguage } from './imports.js';
import type { ResolvedArchitectureSpec } from './presets.js';

export interface ArchEdge {
  fromFile: string;
  toFile: string;
  line: number;
  specifier: string;
  snippet: string;
  isReExport: boolean;
  isTypeOnly: boolean;
}

/**
 * Iterative Tarjan strongly connected component finder returning all SCCs with
 * at least two distinct vertices, sorted deterministically by node identifier.
 */
export function findStronglyConnectedComponents(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  const vertices = new Set<string>();
  for (const [u, neighbors] of adjacency) {
    vertices.add(u);
    for (const v of neighbors) vertices.add(v);
  }
  const orderedVertices = [...vertices].sort();
  const sortedAdj = new Map<string, string[]>();
  for (const v of orderedVertices) {
    sortedAdj.set(v, [...(adjacency.get(v) ?? [])].sort());
  }

  let nextIndex = 0;
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const sccs: string[][] = [];

  interface Frame {
    node: string;
    neighbors: string[];
    cursor: number;
  }

  for (const start of orderedVertices) {
    if (indexMap.has(start)) continue;

    indexMap.set(start, nextIndex);
    lowlink.set(start, nextIndex);
    nextIndex += 1;
    onStack.add(start);
    tarjanStack.push(start);

    const callStack: Frame[] = [{ node: start, neighbors: sortedAdj.get(start) ?? [], cursor: 0 }];

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      const u = frame.node;
      if (frame.cursor < frame.neighbors.length) {
        const w = frame.neighbors[frame.cursor]!;
        frame.cursor += 1;
        if (!indexMap.has(w)) {
          indexMap.set(w, nextIndex);
          lowlink.set(w, nextIndex);
          nextIndex += 1;
          onStack.add(w);
          tarjanStack.push(w);
          callStack.push({ node: w, neighbors: sortedAdj.get(w) ?? [], cursor: 0 });
        } else if (onStack.has(w)) {
          const curLow = lowlink.get(u)!;
          const wIdx = indexMap.get(w)!;
          if (wIdx < curLow) lowlink.set(u, wIdx);
        }
        continue;
      }

      if (lowlink.get(u) === indexMap.get(u)) {
        const component: string[] = [];
        while (tarjanStack.length > 0) {
          const w = tarjanStack.pop()!;
          onStack.delete(w);
          component.push(w);
          if (w === u) break;
        }
        if (component.length >= 2) {
          component.sort();
          sccs.push(component);
        }
      }

      callStack.pop();
      if (callStack.length > 0) {
        const parent = callStack[callStack.length - 1]!;
        const parentLow = lowlink.get(parent.node)!;
        const childLow = lowlink.get(u)!;
        if (childLow < parentLow) lowlink.set(parent.node, childLow);
      }
    }
  }

  sccs.sort((a, b) => a[0]!.localeCompare(b[0]!));
  return sccs;
}

function findShortestCycleInScc(
  scc: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const start = scc[0]!;
  const memberSet = new Set(scc);
  const parent = new Map<string, string>();
  const queue: string[] = [];

  const firstNeighbors = [...(adjacency.get(start) ?? [])]
    .filter((n) => n !== start && memberSet.has(n))
    .sort();
  for (const n of firstNeighbors) {
    parent.set(n, start);
    queue.push(n);
  }

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    const neighbors = [...(adjacency.get(cur) ?? [])].filter((n) => memberSet.has(n)).sort();
    for (const next of neighbors) {
      if (next === start) {
        const path: string[] = [start];
        let step: string | undefined = cur;
        const rev: string[] = [];
        while (step && step !== start) {
          rev.push(step);
          step = parent.get(step);
        }
        rev.reverse();
        path.push(...rev, start);
        return path;
      }
      if (!parent.has(next)) {
        parent.set(next, cur);
        queue.push(next);
      }
    }
  }

  return [...scc, start];
}

function compareEdgeOrder(a: ArchEdge, b: ArchEdge): number {
  const fromDiff = a.fromFile.localeCompare(b.fromFile);
  if (fromDiff !== 0) return fromDiff;
  if (a.line !== b.line) return a.line - b.line;
  return a.toFile.localeCompare(b.toFile);
}

function findCycleAnchorEdge(
  cycleNodes: readonly string[],
  scc: readonly string[],
  repEdge: ReadonlyMap<string, ArchEdge>,
): { fromNode: string; toNode: string; edge: ArchEdge } | undefined {
  const firstFrom = cycleNodes[0];
  const firstTo = cycleNodes[1];
  if (firstFrom !== undefined && firstTo !== undefined) {
    const direct = repEdge.get(`${firstFrom}->${firstTo}`);
    if (direct) return { fromNode: firstFrom, toNode: firstTo, edge: direct };
  }
  const sccSet = new Set(scc);
  // When BFS falls back without closing at cycleNodes[0]->cycleNodes[1], derive
  // source/target labels directly from the matched SCC edge key; addressing #4819259252 (review).
  for (const [key, edge] of repEdge.entries()) {
    const sep = key.indexOf('->');
    if (sep === -1) continue;
    const fromNode = key.slice(0, sep);
    const toNode = key.slice(sep + 2);
    if (sccSet.has(fromNode) && sccSet.has(toNode)) {
      return { fromNode, toNode, edge };
    }
  }
  return undefined;
}

/**
 * Run Tarjan SCC detection over resolved internal dependency edges for
 * configured `cycles.contexts`, `cycles.layers`, and `cycles.files`.
 */
export function detectCycleViolations(
  edges: readonly ArchEdge[],
  spec: ResolvedArchitectureSpec,
): ArchViolation[] {
  const cyclesCfg = spec.cycles;
  if (!cyclesCfg || (!cyclesCfg.contexts && !cyclesCfg.layers && !cyclesCfg.files)) {
    return [];
  }

  const ignoreTypes = cyclesCfg.ignore_type_imports === true;
  const severity: Severity = cyclesCfg.severity ?? spec.severity;
  const activeEdges = (ignoreTypes ? edges.filter((e) => !e.isTypeOnly) : edges)
    .slice()
    .sort(compareEdgeOrder);

  const violations: ArchViolation[] = [];

  if (cyclesCfg.contexts && spec.contexts) {
    const adj = new Map<string, Set<string>>();
    const repEdge = new Map<string, ArchEdge>();
    const contextLabels = new Map<string, string>();

    const ctxCache = new Map<string, ContextMatch | null>();
    const getCtx = (filePath: string): ContextMatch | null => {
      if (!ctxCache.has(filePath)) {
        ctxCache.set(filePath, extractContext(filePath, spec.contexts!.pattern));
      }
      return ctxCache.get(filePath)!;
    };

    for (const edge of activeEdges) {
      const fromCtx = getCtx(edge.fromFile);
      const toCtx = getCtx(edge.toFile);
      if (!fromCtx || !toCtx || fromCtx.contextRoot === toCtx.contextRoot) continue;
      if (
        isSharedContextRoot(fromCtx.contextRoot, spec) ||
        isSharedContextRoot(toCtx.contextRoot, spec)
      ) {
        continue;
      }
      contextLabels.set(fromCtx.contextRoot, fromCtx.context);
      contextLabels.set(toCtx.contextRoot, toCtx.context);
      let targets = adj.get(fromCtx.contextRoot);
      if (!targets) {
        targets = new Set();
        adj.set(fromCtx.contextRoot, targets);
      }
      targets.add(toCtx.contextRoot);
      const pairKey = `${fromCtx.contextRoot}->${toCtx.contextRoot}`;
      if (!repEdge.has(pairKey)) repEdge.set(pairKey, edge);
    }

    const leafCounts = new Map<string, number>();
    for (const leaf of contextLabels.values()) {
      leafCounts.set(leaf, (leafCounts.get(leaf) ?? 0) + 1);
    }
    const labelOf = (root: string): string => {
      const leaf = contextLabels.get(root) ?? root;
      return (leafCounts.get(leaf) ?? 0) > 1 ? root : leaf;
    };

    for (const scc of findStronglyConnectedComponents(adj)) {
      const cycleRoots = findShortestCycleInScc(scc, adj);
      const cycleLabels = cycleRoots.map(labelOf);
      const chainText = cycleLabels.join(' -> ');
      const anchor = findCycleAnchorEdge(cycleRoots, scc, repEdge);
      if (!anchor) continue;
      const rule_id = 'arch:cycle:context';
      const canonicalSpec = scc.join('->');
      violations.push({
        rule_id,
        file_path: anchor.edge.fromFile,
        line: anchor.edge.line,
        severity,
        title: `Circular dependency between bounded contexts (${chainText})`,
        description:
          `Bounded contexts form a dependency cycle: \`${chainText}\`. Break the cycle via ` +
          `shared kernel contracts, domain events, or an orchestrator module (sample import at \`${anchor.edge.fromFile}:${anchor.edge.line}\`).`,
        fingerprint: fingerprintOf(rule_id, anchor.edge.fromFile, canonicalSpec, 0),
        specifier: anchor.edge.specifier,
        snippet: anchor.edge.snippet,
        source_context: labelOf(anchor.fromNode),
        target_context: labelOf(anchor.toNode),
      });
    }
  }

  if (cyclesCfg.layers) {
    const adj = new Map<string, Set<string>>();
    const repEdge = new Map<string, ArchEdge>();
    const layerCache = new Map<string, LayerMatch | null>();
    const getLayer = (filePath: string): LayerMatch | null => {
      if (!layerCache.has(filePath)) {
        layerCache.set(filePath, classifyLayer(filePath, spec));
      }
      return layerCache.get(filePath)!;
    };

    for (const edge of activeEdges) {
      const fromLayer = getLayer(edge.fromFile);
      const toLayer = getLayer(edge.toFile);
      if (!fromLayer || !toLayer || fromLayer.name === toLayer.name) continue;
      let targets = adj.get(fromLayer.name);
      if (!targets) {
        targets = new Set();
        adj.set(fromLayer.name, targets);
      }
      targets.add(toLayer.name);
      const pairKey = `${fromLayer.name}->${toLayer.name}`;
      if (!repEdge.has(pairKey)) repEdge.set(pairKey, edge);
    }

    for (const scc of findStronglyConnectedComponents(adj)) {
      const cycleLayers = findShortestCycleInScc(scc, adj);
      const chainText = cycleLayers.join(' -> ');
      const anchor = findCycleAnchorEdge(cycleLayers, scc, repEdge);
      if (!anchor) continue;
      const rule_id = 'arch:cycle:layer';
      const canonicalSpec = scc.join('->');
      violations.push({
        rule_id,
        file_path: anchor.edge.fromFile,
        line: anchor.edge.line,
        severity,
        title: `Circular dependency between architecture layers (${chainText})`,
        description:
          `Architecture layers form a dependency cycle: \`${chainText}\`. Layer dependencies ` +
          `must form a DAG (sample import at \`${anchor.edge.fromFile}:${anchor.edge.line}\`).`,
        fingerprint: fingerprintOf(rule_id, anchor.edge.fromFile, canonicalSpec, 0),
        specifier: anchor.edge.specifier,
        snippet: anchor.edge.snippet,
        source_layer: anchor.fromNode,
        target_layer: anchor.toNode,
      });
    }
  }

  if (cyclesCfg.files) {
    const adj = new Map<string, Set<string>>();
    const repEdge = new Map<string, ArchEdge>();

    for (const edge of activeEdges) {
      if (edge.fromFile === edge.toFile) continue;
      let targets = adj.get(edge.fromFile);
      if (!targets) {
        targets = new Set();
        adj.set(edge.fromFile, targets);
      }
      targets.add(edge.toFile);
      const pairKey = `${edge.fromFile}->${edge.toFile}`;
      if (!repEdge.has(pairKey)) repEdge.set(pairKey, edge);
    }

    for (const scc of findStronglyConnectedComponents(adj)) {
      const cycleFiles = findShortestCycleInScc(scc, adj);
      const chainText = cycleFiles.join(' -> ');
      const anchorEdge =
        repEdge.get(`${cycleFiles[0]!}->${cycleFiles[1]!}`) ??
        [...repEdge.entries()].find(([k]) => k.startsWith(`${scc[0]!}->`))?.[1];
      if (!anchorEdge) continue;
      const rule_id = 'arch:cycle:file';
      const canonicalSpec = scc.join('->');
      violations.push({
        rule_id,
        file_path: anchorEdge.fromFile,
        line: anchorEdge.line,
        severity,
        title: `Circular file dependency (${scc[0]!} -> ${cycleFiles[1]!})`,
        description: `Files form an import cycle: \`${chainText}\`. Extract shared types/contracts or invert the dependency to keep module initialization acyclic.`,
        fingerprint: fingerprintOf(rule_id, anchorEdge.fromFile, canonicalSpec, 0),
        specifier: anchorEdge.specifier,
        snippet: anchorEdge.snippet,
      });
    }
  }

  return violations;
}

/**
 * Propagate up to `spec.barrel_depth` (1–2) hops along re-export (`export ... from` /
 * `pub use`) edges so transitive violations routed through unmapped helpers or
 * intermediate facades are surfaced cleanly without duplicate direct findings.
 */
export function detectBarrelViolations(
  edges: readonly ArchEdge[],
  spec: ResolvedArchitectureSpec,
  directViolations: readonly ArchViolation[],
): ArchViolation[] {
  const maxDepth = Math.min(Math.max(spec.barrel_depth ?? 0, 0), 2);
  if (maxDepth === 0 || edges.length === 0) return [];

  const reExportsByFile = new Map<string, ArchEdge[]>();
  for (const edge of edges) {
    if (!edge.isReExport || edge.fromFile === edge.toFile) continue;
    let list = reExportsByFile.get(edge.fromFile);
    if (!list) {
      list = [];
      reExportsByFile.set(edge.fromFile, list);
    }
    list.push(edge);
  }
  if (reExportsByFile.size === 0) return [];

  const seenViolationKeys = new Set<string>();
  for (const v of directViolations) {
    seenViolationKeys.add(
      `${v.rule_id}|${v.file_path}|${v.line}|${v.specifier}|${v.target_layer ?? v.target_context ?? ''}`,
    );
  }

  const out: ArchViolation[] = [];
  const occCounts = new Map<string, number>();
  const layerCache = new Map<string, LayerMatch | null>();
  const ctxCache = new Map<string, ContextMatch | null>();

  const getLayer = (filePath: string): LayerMatch | null => {
    if (!layerCache.has(filePath)) layerCache.set(filePath, classifyLayer(filePath, spec));
    return layerCache.get(filePath)!;
  };
  const getCtx = (filePath: string): ContextMatch | null => {
    if (!spec.contexts) return null;
    if (!ctxCache.has(filePath)) {
      ctxCache.set(filePath, extractContext(filePath, spec.contexts.pattern));
    }
    return ctxCache.get(filePath)!;
  };

  for (const edge of edges) {
    if (edge.fromFile === edge.toFile) continue;
    if (!reExportsByFile.has(edge.toFile)) continue;

    const sourceLayer = getLayer(edge.fromFile);
    const sourceCtx = getCtx(edge.fromFile);
    const lang = detectArchLanguage(edge.fromFile) ?? 'typescript';

    interface TraversalNode {
      file: string;
      hop: number;
      chain: string[];
      isTypeOnly: boolean;
      visited: Set<string>;
      /** Target contexts legitimately entered via their `public_api` facade along this chain. */
      enteredPublicContexts: Set<string>;
    }

    const initialPublicContexts = new Set<string>();
    if (sourceCtx) {
      const facadeCtx = isPermittedContextFacade(sourceCtx, edge.toFile, spec);
      if (facadeCtx) initialPublicContexts.add(facadeCtx.contextRoot);
    }

    const queue: TraversalNode[] = [
      {
        file: edge.toFile,
        hop: 1,
        chain: [edge.toFile],
        isTypeOnly: edge.isTypeOnly,
        visited: new Set([edge.fromFile, edge.toFile]),
        enteredPublicContexts: initialPublicContexts,
      },
    ];

    for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!;
      const reEdges = reExportsByFile.get(node.file);
      if (!reEdges) continue;

      for (const reEdge of reEdges) {
        if (node.visited.has(reEdge.toFile)) continue;
        const nextChain = [...node.chain, reEdge.toFile];
        const nextTypeOnly = node.isTypeOnly || reEdge.isTypeOnly;
        const chainLabel = nextChain.join(' -> ');

        // Preserve bounded-context facade encapsulation: if the consumer imported
        // through context `B`'s allowed public API (or transitively entered `B`'s
        // public API), internal re-exports inside `B` do not violate `B`'s public API;
        // addressing #4819240466 (review).
        const targetCtx = getCtx(reEdge.toFile);
        const skipContextBoundary =
          targetCtx !== null && node.enteredPublicContexts.has(targetCtx.contextRoot);

        evaluateResolvedImportRules({
          normFile: edge.fromFile,
          sourceLayer,
          sourceCtx,
          resolved: {
            specifier: edge.specifier,
            line: edge.line,
            snippet: edge.snippet,
            language: lang,
            resolvedPath: reEdge.toFile,
            ...(nextTypeOnly ? { isTypeOnly: true } : {}),
          },
          spec,
          viaChain: chainLabel,
          skipContextBoundary,
          emitViolation: (v) => {
            const dedupKey = `${v.rule_id}|${v.file_path}|${v.line}|${v.specifier}|${v.target_layer ?? v.target_context ?? ''}`;
            if (seenViolationKeys.has(dedupKey)) return;
            seenViolationKeys.add(dedupKey);
            const occKey = `${v.rule_id}:${edge.fromFile}:${edge.specifier}:${reEdge.toFile}`;
            const occ = occCounts.get(occKey) ?? 0;
            occCounts.set(occKey, occ + 1);
            out.push({
              ...v,
              fingerprint: fingerprintOf(
                v.rule_id,
                edge.fromFile,
                `${edge.specifier}->${reEdge.toFile}`,
                occ,
              ),
            });
          },
        });

        if (node.hop < maxDepth) {
          const nextPublicContexts = new Set(node.enteredPublicContexts);
          if (sourceCtx) {
            const enteredFacade = isPermittedContextFacade(sourceCtx, reEdge.toFile, spec);
            if (enteredFacade) nextPublicContexts.add(enteredFacade.contextRoot);
          }
          queue.push({
            file: reEdge.toFile,
            hop: node.hop + 1,
            chain: nextChain,
            isTypeOnly: nextTypeOnly,
            visited: new Set([...node.visited, reEdge.toFile]),
            enteredPublicContexts: nextPublicContexts,
          });
        }
      }
    }
  }

  return out;
}

/**
 * Check optional `max_fan_out` and `max_fan_in` budgets declared on layers or contexts.
 */
export function detectCouplingBudgetViolations(
  edges: readonly ArchEdge[],
  scannedFiles: readonly string[],
  spec: ResolvedArchitectureSpec,
): ArchViolation[] {
  const hasLayerBudgets = Object.values(spec.layers).some(
    (def) => def.max_fan_out !== undefined || def.max_fan_in !== undefined,
  );
  const hasContextBudgets =
    spec.contexts !== undefined &&
    (spec.contexts.max_fan_out !== undefined || spec.contexts.max_fan_in !== undefined);

  if (!hasLayerBudgets && !hasContextBudgets) return [];

  const violations: ArchViolation[] = [];
  const layerCache = new Map<string, LayerMatch | null>();
  const getLayer = (filePath: string): LayerMatch | null => {
    const norm = normalizePath(filePath);
    if (!layerCache.has(norm)) layerCache.set(norm, classifyLayer(norm, spec));
    return layerCache.get(norm)!;
  };

  if (hasLayerBudgets) {
    const fileFanOut = new Map<string, Set<string>>();
    const firstOutEdge = new Map<string, ArchEdge>();
    const fileFanIn = new Map<string, Set<string>>();

    for (const edge of edges) {
      if (edge.fromFile === edge.toFile) continue;
      const fromLayer = getLayer(edge.fromFile);
      const toLayer = getLayer(edge.toFile);

      if (!edge.isTypeOnly || fromLayer?.def.allow_type_imports !== true) {
        let outSet = fileFanOut.get(edge.fromFile);
        if (!outSet) {
          outSet = new Set();
          fileFanOut.set(edge.fromFile, outSet);
        }
        outSet.add(edge.toFile);
        if (!firstOutEdge.has(edge.fromFile)) firstOutEdge.set(edge.fromFile, edge);
      }

      if (!edge.isTypeOnly || toLayer?.def.allow_type_imports !== true) {
        let inSet = fileFanIn.get(edge.toFile);
        if (!inSet) {
          inSet = new Set();
          fileFanIn.set(edge.toFile, inSet);
        }
        inSet.add(edge.fromFile);
      }
    }

    for (const normFile of scannedFiles) {
      const layer = getLayer(normFile);
      if (!layer) continue;

      if (layer.def.max_fan_out !== undefined) {
        const outCount = fileFanOut.get(normFile)?.size ?? 0;
        if (outCount > layer.def.max_fan_out) {
          const anchor = firstOutEdge.get(normFile);
          const rule_id = 'arch:coupling:fan-out';
          violations.push({
            rule_id,
            file_path: normFile,
            line: anchor?.line ?? 1,
            severity: layer.def.severity ?? spec.severity,
            title: `File exceeds '${layer.name}' max_fan_out budget (${outCount} > ${layer.def.max_fan_out})`,
            description:
              `\`${normFile}\` (layer \`${layer.name}\`) depends on ${outCount} internal files/modules, ` +
              `exceeding \`max_fan_out: ${layer.def.max_fan_out}\`. Split responsibilities or introduce a facade.`,
            fingerprint: fingerprintOf(rule_id, normFile, layer.name, 0),
            specifier: anchor?.specifier ?? normFile,
            snippet: anchor?.snippet ?? normFile,
            source_layer: layer.name,
          });
        }
      }

      if (layer.def.max_fan_in !== undefined) {
        const inCount = fileFanIn.get(normFile)?.size ?? 0;
        if (inCount > layer.def.max_fan_in) {
          const rule_id = 'arch:coupling:fan-in';
          violations.push({
            rule_id,
            file_path: normFile,
            line: 1,
            severity: layer.def.severity ?? spec.severity,
            title: `File exceeds '${layer.name}' max_fan_in budget (${inCount} > ${layer.def.max_fan_in})`,
            description:
              `\`${normFile}\` (layer \`${layer.name}\`) is imported by ${inCount} internal files, ` +
              `exceeding \`max_fan_in: ${layer.def.max_fan_in}\`. Decompose high-coupling modules to limit blast radius.`,
            fingerprint: fingerprintOf(rule_id, normFile, layer.name, 0),
            specifier: normFile,
            snippet: normFile,
            source_layer: layer.name,
          });
        }
      }
    }
  }

  if (hasContextBudgets && spec.contexts) {
    const ignoreCtxTypes = spec.contexts.allow_type_imports === true;
    const ctxFanOut = new Map<string, Set<string>>();
    const ctxFanIn = new Map<string, Set<string>>();
    const ctxOutAnchor = new Map<string, ArchEdge>();
    const ctxInAnchor = new Map<string, ArchEdge>();
    const ctxLabel = new Map<string, string>();
    const ctxCache = new Map<string, ContextMatch | null>();

    const getCtx = (filePath: string): ContextMatch | null => {
      if (!ctxCache.has(filePath)) {
        ctxCache.set(filePath, extractContext(filePath, spec.contexts!.pattern));
      }
      return ctxCache.get(filePath)!;
    };

    for (const edge of edges.slice().sort(compareEdgeOrder)) {
      if (ignoreCtxTypes && edge.isTypeOnly) continue;
      const fromCtx = getCtx(edge.fromFile);
      const toCtx = getCtx(edge.toFile);
      if (!fromCtx || !toCtx || fromCtx.contextRoot === toCtx.contextRoot) continue;
      if (
        isSharedContextRoot(fromCtx.contextRoot, spec) ||
        isSharedContextRoot(toCtx.contextRoot, spec)
      ) {
        continue;
      }

      ctxLabel.set(fromCtx.contextRoot, fromCtx.context);
      ctxLabel.set(toCtx.contextRoot, toCtx.context);

      let outSet = ctxFanOut.get(fromCtx.contextRoot);
      if (!outSet) {
        outSet = new Set();
        ctxFanOut.set(fromCtx.contextRoot, outSet);
      }
      outSet.add(toCtx.contextRoot);
      if (!ctxOutAnchor.has(fromCtx.contextRoot)) ctxOutAnchor.set(fromCtx.contextRoot, edge);

      let inSet = ctxFanIn.get(toCtx.contextRoot);
      if (!inSet) {
        inSet = new Set();
        ctxFanIn.set(toCtx.contextRoot, inSet);
      }
      inSet.add(fromCtx.contextRoot);
      if (!ctxInAnchor.has(toCtx.contextRoot)) ctxInAnchor.set(toCtx.contextRoot, edge);
    }

    const ctxSeverity = spec.contexts.severity ?? spec.severity;
    if (spec.contexts.max_fan_out !== undefined) {
      for (const [ctxRoot, deps] of [...ctxFanOut.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        if (deps.size > spec.contexts.max_fan_out) {
          const anchor = ctxOutAnchor.get(ctxRoot)!;
          const label = ctxLabel.get(ctxRoot) ?? ctxRoot;
          const rule_id = 'arch:coupling:context-fan-out';
          violations.push({
            rule_id,
            file_path: anchor.fromFile,
            line: anchor.line,
            severity: ctxSeverity,
            title: `Context '${label}' exceeds max_fan_out budget (${deps.size} > ${spec.contexts.max_fan_out})`,
            description:
              `Bounded context \`${label}\` depends on ${deps.size} other contexts (${[...deps]
                .sort()
                .map((d) => `\`${ctxLabel.get(d) ?? d}\``)
                .join(', ')}), ` +
              `exceeding \`contexts.max_fan_out: ${spec.contexts.max_fan_out}\`.`,
            fingerprint: fingerprintOf(rule_id, ctxRoot, 'context-fan-out', 0),
            specifier: anchor.specifier,
            snippet: anchor.snippet,
            source_context: label,
          });
        }
      }
    }

    if (spec.contexts.max_fan_in !== undefined) {
      for (const [ctxRoot, callers] of [...ctxFanIn.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        if (callers.size > spec.contexts.max_fan_in) {
          const anchor = ctxInAnchor.get(ctxRoot)!;
          const label = ctxLabel.get(ctxRoot) ?? ctxRoot;
          const rule_id = 'arch:coupling:context-fan-in';
          violations.push({
            rule_id,
            file_path: anchor.toFile,
            line: 1,
            severity: ctxSeverity,
            title: `Context '${label}' exceeds max_fan_in budget (${callers.size} > ${spec.contexts.max_fan_in})`,
            description:
              `Bounded context \`${label}\` is imported by ${callers.size} other contexts (${[
                ...callers,
              ]
                .sort()
                .map((c) => `\`${ctxLabel.get(c) ?? c}\``)
                .join(', ')}), ` +
              `exceeding \`contexts.max_fan_in: ${spec.contexts.max_fan_in}\`.`,
            fingerprint: fingerprintOf(rule_id, ctxRoot, 'context-fan-in', 0),
            specifier: anchor.toFile,
            snippet: anchor.toFile,
            target_context: label,
          });
        }
      }
    }
  }

  return violations;
}
