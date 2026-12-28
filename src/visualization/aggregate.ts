/**
 * Pure domain graph aggregation and helper utilities for architecture and
 * PR-change graphs (zero I/O, zero vendor SDKs).
 */

import { normalizePath } from '../architecture/glob.js';
import { findStronglyConnectedComponents } from '../architecture/graph.js';
import { SEVERITY_RANK, type ChangedFile, type Severity } from '../types.js';
import type {
  ArchitectureGraphIR,
  DiffStatus,
  GraphCluster,
  GraphCycle,
  GraphEdge,
  GraphEdgeKind,
  GraphNode,
  GraphStats,
  VisualizationChangedFile,
} from './types.js';

const MAX_MEMBER_PATHS = 50;

const DIFF_STATUS_PRIORITY: Record<DiffStatus, number> = {
  added: 6,
  modified: 5,
  removed: 4,
  renamed: 3,
  impacted: 2,
  unchanged: 1,
};

export function deriveModuleGroup(filePath: string): string {
  const norm = normalizePath(filePath);
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  // Keep up to 3 directory segments (e.g. `src/domain/billing` vs `src/domain/orders`)
  // so sibling modules inside a shared layer stay distinct during module aggregation.
  return parts.slice(0, -1).slice(0, 3).join('/');
}

export function changedFileToVisualizationInput(file: ChangedFile): VisualizationChangedFile {
  return {
    path: file.path,
    ...(file.previous_path !== undefined ? { previousPath: file.previous_path } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    addedLines: file.added_lines,
  };
}

export function higherSeverity(
  a: Severity | undefined,
  b: Severity | undefined,
): Severity | undefined {
  if (!a) return b;
  if (!b) return a;
  return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}

export function higherDiffStatus(a: DiffStatus, b: DiffStatus): DiffStatus {
  return DIFF_STATUS_PRIORITY[b] > DIFF_STATUS_PRIORITY[a] ? b : a;
}

export function compareEdgeKindPriority(kind: GraphEdgeKind): number {
  switch (kind) {
    case 'violation':
      return 5;
    case 'import':
      return 4;
    case 'reexport':
      return 3;
    case 'blast_radius':
      return 2;
    case 'type_import':
      return 1;
  }
}

export function computeFanCounts(nodes: GraphNode[], edges: readonly GraphEdge[]): void {
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    let out = fanOut.get(edge.from);
    if (!out) {
      out = new Set();
      fanOut.set(edge.from, out);
    }
    out.add(edge.to);

    let incoming = fanIn.get(edge.to);
    if (!incoming) {
      incoming = new Set();
      fanIn.set(edge.to, incoming);
    }
    incoming.add(edge.from);
  }
  for (const node of nodes) {
    node.fanIn = fanIn.get(node.id)?.size ?? 0;
    node.fanOut = fanOut.get(node.id)?.size ?? 0;
  }
}

export function buildClusters(nodes: readonly GraphNode[]): GraphCluster[] {
  const byGroup = new Map<string, { kind: GraphCluster['kind']; nodes: GraphNode[] }>();
  for (const node of nodes) {
    const groupKey = node.kind === 'package' ? 'external' : node.group;
    const kind: GraphCluster['kind'] =
      node.kind === 'package'
        ? 'directory'
        : node.layer
          ? 'layer'
          : node.context
            ? 'context'
            : 'directory';
    let entry = byGroup.get(groupKey);
    if (!entry) {
      entry = { kind, nodes: [] };
      byGroup.set(groupKey, entry);
    }
    entry.nodes.push(node);
  }

  const clusters: GraphCluster[] = [];
  for (const [label, entry] of [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sortedIds = entry.nodes.map((n) => n.id).sort();
    const changedCount = entry.nodes.filter(
      (n) =>
        n.diffStatus === 'added' ||
        n.diffStatus === 'modified' ||
        n.diffStatus === 'removed' ||
        n.diffStatus === 'renamed',
    ).length;
    const violationCount = entry.nodes.reduce((sum, n) => sum + n.violationCount, 0);
    clusters.push({
      id: `${entry.kind}:${label}`,
      label,
      kind: entry.kind,
      nodeIds: sortedIds,
      changedCount,
      violationCount,
    });
  }
  return clusters;
}

/**
 * Collapse a file-level graph into module- or layer-level nodes while
 * preserving diff status priority, violation markers, and edge weights.
 */
export function aggregateGraph(
  graph: ArchitectureGraphIR,
  targetGranularity: 'module' | 'layer',
): ArchitectureGraphIR {
  const keyForNode = (
    node: GraphNode,
  ): { id: string; label: string; kind: GraphNode['kind']; group: string } => {
    if (node.kind === 'package') {
      return { id: node.id, label: node.label, kind: 'package', group: 'external' };
    }
    if (targetGranularity === 'layer') {
      const label = node.layer ?? node.context ?? node.group;
      return { id: `layer:${label}`, label, kind: 'layer', group: label };
    }
    // Derive module aggregation keys from file paths rather than `node.group`
    // (which prefers architecture layer) so sibling modules inside a shared layer
    // remain distinct; addressing #206 (review 5069159479).
    const modLabel = node.path ? deriveModuleGroup(node.path) : node.group;
    return {
      id: `mod:${modLabel}`,
      label: modLabel,
      kind: 'module',
      group: node.layer ?? node.context ?? modLabel,
    };
  };

  const nodeToGroupId = new Map<string, string>();
  const groupNodes = new Map<string, GraphNode>();

  for (const node of graph.nodes) {
    const target = keyForNode(node);
    nodeToGroupId.set(node.id, target.id);

    const existing = groupNodes.get(target.id);
    if (!existing) {
      groupNodes.set(target.id, {
        id: target.id,
        label: target.label,
        kind: target.kind,
        ...(node.layer ? { layer: node.layer } : {}),
        ...(node.context ? { context: node.context } : {}),
        group: target.group,
        diffStatus: node.diffStatus,
        additions: node.additions,
        deletions: node.deletions,
        findingCount: node.findingCount,
        ...(node.highestFindingSeverity
          ? { highestFindingSeverity: node.highestFindingSeverity }
          : {}),
        violationCount: node.violationCount,
        inCycle: false,
        fanIn: 0,
        fanOut: 0,
        memberCount: node.memberCount ?? 1,
        memberPaths: node.memberPaths ? [...node.memberPaths] : node.path ? [node.path] : [],
      });
    } else {
      if (targetGranularity === 'module' && existing.layer !== node.layer) {
        delete existing.layer;
        existing.group = existing.context ?? existing.label;
      }
      existing.diffStatus = higherDiffStatus(existing.diffStatus, node.diffStatus);
      existing.additions += node.additions;
      existing.deletions += node.deletions;
      existing.findingCount += node.findingCount;
      existing.highestFindingSeverity = higherSeverity(
        existing.highestFindingSeverity,
        node.highestFindingSeverity,
      );
      existing.violationCount += node.violationCount;
      existing.memberCount = (existing.memberCount ?? 0) + (node.memberCount ?? 1);
      const nextPaths = new Set([
        ...(existing.memberPaths ?? []),
        ...(node.memberPaths ?? (node.path ? [node.path] : [])),
      ]);
      existing.memberPaths = [...nextPaths].sort().slice(0, MAX_MEMBER_PATHS);
    }
  }

  const aggEdgeMap = new Map<string, GraphEdge>();
  const aggDependencyAdj = new Map<string, Set<string>>();
  const aggDependencyPairs = new Set<string>();
  for (const edge of graph.edges) {
    const from = nodeToGroupId.get(edge.from);
    const to = nodeToGroupId.get(edge.to);
    if (!from || !to || from === to) continue;

    const pairId = `${from}->${to}`;

    // Build SCC adjacency from dependency edges only (excluding `blast_radius`
    // caller hints before pairwise merging) so aggregated cycle detection
    // matches file-level semantics; addressing #206 (review 5069243231).
    if (edge.kind !== 'blast_radius') {
      let set = aggDependencyAdj.get(from);
      if (!set) {
        set = new Set();
        aggDependencyAdj.set(from, set);
      }
      set.add(to);
      aggDependencyPairs.add(pairId);
    }

    const existing = aggEdgeMap.get(pairId);
    if (!existing) {
      aggEdgeMap.set(pairId, {
        id: pairId,
        from,
        to,
        kind: edge.kind,
        diffStatus: edge.diffStatus,
        isCycle: false,
        ...(edge.violationRuleId ? { violationRuleId: edge.violationRuleId } : {}),
        ...(edge.violationSeverity ? { violationSeverity: edge.violationSeverity } : {}),
        ...(edge.symbols ? { symbols: [...edge.symbols] } : {}),
        weight: edge.weight,
      });
    } else {
      if (compareEdgeKindPriority(edge.kind) > compareEdgeKindPriority(existing.kind)) {
        existing.kind = edge.kind;
      }
      if (edge.diffStatus === 'added') existing.diffStatus = 'added';
      else if (edge.diffStatus === 'removed' && existing.diffStatus === 'unchanged') {
        existing.diffStatus = 'removed';
      }
      if (edge.violationRuleId && !existing.violationRuleId) {
        existing.violationRuleId = edge.violationRuleId;
      }
      existing.violationSeverity = higherSeverity(
        existing.violationSeverity,
        edge.violationSeverity,
      );
      if (edge.symbols && edge.symbols.length > 0) {
        existing.symbols = [...new Set([...(existing.symbols ?? []), ...edge.symbols])].sort();
      }
      existing.weight += edge.weight;
    }
  }

  const aggSccs = findStronglyConnectedComponents(aggDependencyAdj);
  const aggCycles: GraphCycle[] = aggSccs.map((scc) => ({
    scope: targetGranularity === 'layer' ? 'layer' : 'context',
    nodes: scc,
  }));

  // Recompute node/edge cycle flags from aggregated SCC membership so they
  // match `aggCycles` (and Mermaid truncation priority); addressing #206
  // (review 5069439155).
  const aggNodeToScc = new Map<string, number>();
  aggSccs.forEach((scc, idx) => {
    for (const nodeId of scc) aggNodeToScc.set(nodeId, idx);
  });
  for (const node of groupNodes.values()) {
    node.inCycle = aggNodeToScc.has(node.id);
  }
  for (const edge of aggEdgeMap.values()) {
    const fromScc = aggNodeToScc.get(edge.from);
    const toScc = aggNodeToScc.get(edge.to);
    edge.isCycle = fromScc !== undefined && fromScc === toScc && aggDependencyPairs.has(edge.id);
  }

  const nodes = [...groupNodes.values()].sort((a, b) => a.id.localeCompare(b.id));
  const edges = [...aggEdgeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  computeFanCounts(nodes, edges);

  const clusters = buildClusters(nodes);
  const stats: GraphStats = {
    ...graph.stats,
    impactedNeighborCount: nodes.filter((n) => n.diffStatus === 'impacted').length,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    violationEdgeCount: edges.filter((e) => e.kind === 'violation').length,
    cycleCount: aggCycles.length,
  };

  return {
    ...graph,
    granularity: targetGranularity,
    nodes,
    edges,
    clusters,
    cycles: aggCycles,
    stats,
  };
}
