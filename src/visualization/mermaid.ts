/**
 * Deterministic, injection-safe GitHub Mermaid compiler for architecture &
 * PR-change graphs and LLM-generated semantic flow diagrams.
 */

import { aggregateGraph } from './aggregate.js';
import {
  VOR_DIAGRAM_COMMENT_MARKER,
  type ArchitectureGraphIR,
  type GraphEdge,
  type GraphGranularity,
  type GraphNode,
  type GraphRepoMetadata,
  type SemanticFlowIR,
  type SemanticFlowNode,
} from './types.js';

export { VOR_DIAGRAM_COMMENT_MARKER };

export interface MermaidCompileOptions {
  direction?: 'LR' | 'TD';
  maxNodes?: number;
  includeClickLinks?: boolean;
  includeClusters?: boolean;
  includeTypeImports?: boolean;
}

export interface CompiledMermaidResult {
  mermaid: string;
  effectiveGranularity: GraphGranularity;
  nodeCount: number;
  edgeCount: number;
  autoCollapsed: boolean;
  omittedNodes: number;
}

export interface RenderPrDiagramOptions {
  graph: ArchitectureGraphIR;
  semanticFlow?: SemanticFlowIR;
  mermaidOptions?: MermaidCompileOptions;
  collapsible?: boolean;
  includeMarker?: boolean;
  title?: string;
}

/**
 * Strip characters that could terminate Mermaid labels, introduce directives
 * (`%%{...}%%`), or inject HTML/Markdown tags.
 */
function sanitizeMermaidText(raw: string, maxLen = 72): string {
  const cleaned = raw
    .replace(/%%/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["<>[\]{}()`|;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Strictly validate a repo-relative file path before turning it into a GitHub
 * blob `click` link so untrusted paths cannot inject URLs or escape the repo.
 */
function isSafeGitHubBlobPath(rawPath: string | undefined): rawPath is string {
  if (!rawPath) return false;
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return false;
  if (rawPath.includes('://') || /^javascript:/i.test(rawPath) || /^data:/i.test(rawPath)) {
    return false;
  }
  if (/[\r\n\t"'<>\\]/.test(rawPath)) return false;
  const segments = rawPath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return true;
}

function buildGitHubBlobUrl(
  repo: GraphRepoMetadata,
  relPath: string,
  line?: number,
): string | null {
  if (!repo.headSha || !isSafeGitHubBlobPath(relPath)) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(repo.owner) || !/^[A-Za-z0-9_.-]+$/.test(repo.repo)) return null;
  if (!/^[A-Za-z0-9_./-]+$/.test(repo.headSha)) return null;

  const encodedPath = relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const anchor = line !== undefined && Number.isInteger(line) && line > 0 ? `#L${line}` : '';
  return `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/blob/${encodeURIComponent(repo.headSha)}/${encodedPath}${anchor}`;
}

function nodePriority(node: GraphNode): number {
  let score = 0;
  if (node.violationCount > 0) score += 1000;
  if (node.findingCount > 0) score += 500 + node.findingCount * 10;
  if (node.inCycle) score += 400;
  switch (node.diffStatus) {
    case 'added':
      score += 300;
      break;
    case 'modified':
      score += 280;
      break;
    case 'removed':
      score += 260;
      break;
    case 'renamed':
      score += 240;
      break;
    case 'impacted':
      score += 120;
      break;
    case 'unchanged':
      break;
  }
  score += Math.min(80, node.fanIn + node.fanOut);
  return score;
}

function formatNodeLabel(node: GraphNode): string {
  const base = sanitizeMermaidText(node.label, 48);
  const parts: string[] = [base];

  if (node.memberCount !== undefined && node.memberCount > 1) {
    parts.push(`${node.memberCount} files`);
  }

  if (node.diffStatus === 'added') {
    parts.push(node.additions > 0 ? `+${node.additions} new` : 'new');
  } else if (node.diffStatus === 'removed') {
    parts.push(node.deletions > 0 ? `-${node.deletions} del` : 'del');
  } else if (node.diffStatus === 'modified' || node.diffStatus === 'renamed') {
    if (node.additions > 0 || node.deletions > 0) {
      parts.push(`+${node.additions}/-${node.deletions}`);
    } else if (node.diffStatus === 'renamed') {
      parts.push('renamed');
    }
  }

  if (node.violationCount > 0) {
    parts.push(`!${node.violationCount} rule`);
  } else if (node.findingCount > 0) {
    parts.push(`!${node.findingCount} finding`);
  }

  return sanitizeMermaidText(parts.join(' · '), 76);
}

function formatEdgeLine(edge: GraphEdge, fromId: string, toId: string): string {
  const labelParts: string[] = [];
  if (edge.kind === 'violation') {
    labelParts.push(
      edge.violationRuleId ? `violation: ${edge.violationRuleId}` : 'violation',
    );
  } else if (edge.kind === 'blast_radius') {
    labelParts.push(
      edge.symbols && edge.symbols.length > 0
        ? `calls: ${edge.symbols.slice(0, 2).join(', ')}`
        : 'calls',
    );
  } else if (edge.diffStatus === 'added') {
    labelParts.push('new');
  } else if (edge.kind === 'reexport') {
    labelParts.push('re-export');
  } else if (edge.kind === 'type_import') {
    labelParts.push('type');
  }

  if (edge.weight > 1) {
    labelParts.push(`x${edge.weight}`);
  }

  const label = labelParts.length > 0 ? sanitizeMermaidText(labelParts.join(' · '), 44) : '';
  const arrow =
    edge.kind === 'violation' || edge.diffStatus === 'added'
      ? '==>'
      : edge.kind === 'blast_radius' || edge.kind === 'type_import'
        ? '-.->'
        : '-->';

  if (!label) return `  ${fromId} ${arrow} ${toId}`;
  return `  ${fromId} ${arrow}|"${label}"| ${toId}`;
}

export function compileGraphToMermaid(
  graph: ArchitectureGraphIR,
  opts: MermaidCompileOptions = {},
): CompiledMermaidResult {
  const direction = opts.direction ?? 'LR';
  const maxNodes = opts.maxNodes ?? 30;
  const includeClusters = opts.includeClusters ?? true;
  const includeTypeImports = opts.includeTypeImports ?? true;
  const includeClickLinks =
    opts.includeClickLinks ?? Boolean(graph.repo?.owner && graph.repo?.repo && graph.repo?.headSha);

  let working = graph;
  let autoCollapsed = false;

  if (working.nodes.length > maxNodes && working.granularity === 'file') {
    working = aggregateGraph(graph, 'module');
    autoCollapsed = true;
  }
  if (working.nodes.length > maxNodes && working.granularity === 'module') {
    // Aggregate directly from the original graph so mixed-layer directories
    // still map each file to its own layer.
    working = aggregateGraph(graph, 'layer');
    autoCollapsed = true;
  }

  let visibleNodes = working.nodes;
  let omittedNodes = 0;
  if (visibleNodes.length > maxNodes) {
    const ranked = [...visibleNodes].sort((a, b) => {
      const diff = nodePriority(b) - nodePriority(a);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
    const keptSet = new Set(ranked.slice(0, maxNodes).map((n) => n.id));
    omittedNodes = visibleNodes.length - keptSet.size;
    visibleNodes = visibleNodes.filter((n) => keptSet.has(n.id));
  }

  const idMap = new Map<string, string>();
  visibleNodes.forEach((node, idx) => {
    idMap.set(node.id, `n${idx}`);
  });

  const visibleEdges = working.edges.filter((e) => {
    if (!idMap.has(e.from) || !idMap.has(e.to)) return false;
    if (!includeTypeImports && e.kind === 'type_import') return false;
    return true;
  });

  const lines: string[] = [`flowchart ${direction}`];

  const renderNodeDecl = (node: GraphNode, indent: string): string => {
    const mId = idMap.get(node.id)!;
    const label = formatNodeLabel(node);
    if (node.kind === 'package') return `${indent}${mId}[["${label}"]]`;
    if (node.kind === 'layer') return `${indent}${mId}(["${label}"])`;
    return `${indent}${mId}["${label}"]`;
  };

  if (includeClusters && working.clusters.length > 0) {
    const clusteredNodeIds = new Set<string>();
    working.clusters.forEach((cluster, cIdx) => {
      const members = cluster.nodeIds
        .map((id) => visibleNodes.find((n) => n.id === id))
        .filter((n): n is GraphNode => n !== undefined);
      if (members.length === 0) return;
      const title = sanitizeMermaidText(cluster.label, 48);
      lines.push(`  subgraph c${cIdx}["${title}"]`);
      for (const node of members) {
        clusteredNodeIds.add(node.id);
        lines.push(renderNodeDecl(node, '    '));
      }
      lines.push('  end');
    });
    for (const node of visibleNodes) {
      if (!clusteredNodeIds.has(node.id)) {
        lines.push(renderNodeDecl(node, '  '));
      }
    }
  } else {
    for (const node of visibleNodes) {
      lines.push(renderNodeDecl(node, '  '));
    }
  }

  for (const edge of visibleEdges) {
    const fromId = idMap.get(edge.from)!;
    const toId = idMap.get(edge.to)!;
    lines.push(formatEdgeLine(edge, fromId, toId));
  }

  // Class definitions tuned for both GitHub light and dark themes.
  lines.push('  classDef added fill:#dcfce7,stroke:#16a34a,color:#14532d,stroke-width:2px');
  lines.push('  classDef modified fill:#fef3c7,stroke:#d97706,color:#78350f,stroke-width:2px');
  lines.push('  classDef removed fill:#fee2e2,stroke:#dc2626,color:#7f1d1d,stroke-dasharray:4 2');
  lines.push('  classDef renamed fill:#e0e7ff,stroke:#4f46e5,color:#312e81');
  lines.push('  classDef impacted fill:#dbeafe,stroke:#2563eb,color:#1e3a8a');
  lines.push('  classDef unchanged fill:#f1f5f9,stroke:#64748b,color:#0f172a');
  lines.push('  classDef violation stroke:#dc2626,stroke-width:3px');

  const byClass = new Map<string, string[]>();
  const addToClass = (cls: string, mId: string): void => {
    const list = byClass.get(cls) ?? [];
    list.push(mId);
    byClass.set(cls, list);
  };

  for (const node of visibleNodes) {
    const mId = idMap.get(node.id)!;
    addToClass(node.diffStatus, mId);
    if (node.violationCount > 0) addToClass('violation', mId);
  }
  for (const [cls, ids] of byClass) {
    lines.push(`  class ${ids.join(',')} ${cls}`);
  }

  if (includeClickLinks && working.repo?.headSha) {
    for (const node of visibleNodes) {
      if (node.kind !== 'file' || !node.path || node.diffStatus === 'removed') continue;
      const url = buildGitHubBlobUrl(working.repo, node.path);
      if (!url) continue;
      const mId = idMap.get(node.id)!;
      lines.push(`  click ${mId} "${url}"`);
    }
  }

  return {
    mermaid: lines.join('\n'),
    effectiveGranularity: working.granularity,
    nodeCount: visibleNodes.length,
    edgeCount: visibleEdges.length,
    autoCollapsed,
    omittedNodes,
  };
}

function renderSemanticShape(mId: string, node: SemanticFlowNode): string {
  const label = sanitizeMermaidText(node.label, 52);
  switch (node.role) {
    case 'store':
      return `${mId}[("${label}")]`;
    case 'entrypoint':
      return `${mId}(["${label}"])`;
    case 'external':
      return `${mId}{{"${label}"}}`;
    case 'ui':
    case 'service':
    case 'module':
      return `${mId}["${label}"]`;
  }
}

export function compileSemanticFlowToMermaid(
  flow: SemanticFlowIR,
  opts: { repo?: GraphRepoMetadata; includeClickLinks?: boolean } = {},
): string {
  const idMap = new Map<string, string>();
  flow.nodes.forEach((node, idx) => {
    idMap.set(node.id, `s${idx}`);
  });

  if (flow.diagramType === 'sequence') {
    const lines: string[] = ['sequenceDiagram'];
    for (const node of flow.nodes) {
      const mId = idMap.get(node.id)!;
      const label = sanitizeMermaidText(node.label, 48);
      lines.push(`  participant ${mId} as ${label}`);
    }
    for (const edge of flow.edges) {
      const fromId = idMap.get(edge.from);
      const toId = idMap.get(edge.to);
      if (!fromId || !toId) continue;
      const arrow = edge.kind === 'emits' ? '-->>' : '->>';
      const label = edge.label ? sanitizeMermaidText(edge.label, 48) : edge.kind;
      lines.push(`  ${fromId}${arrow}${toId}: ${label}`);
    }
    return lines.join('\n');
  }

  const lines: string[] = ['flowchart LR'];
  const groups = new Map<string, SemanticFlowNode[]>();
  const ungrouped: SemanticFlowNode[] = [];
  for (const node of flow.nodes) {
    if (node.group) {
      const list = groups.get(node.group) ?? [];
      list.push(node);
      groups.set(node.group, list);
    } else {
      ungrouped.push(node);
    }
  }

  let gIdx = 0;
  for (const [groupName, members] of groups) {
    lines.push(`  subgraph sg${gIdx}["${sanitizeMermaidText(groupName, 48)}"]`);
    for (const node of members) {
      lines.push(`    ${renderSemanticShape(idMap.get(node.id)!, node)}`);
    }
    lines.push('  end');
    gIdx += 1;
  }
  for (const node of ungrouped) {
    lines.push(`  ${renderSemanticShape(idMap.get(node.id)!, node)}`);
  }

  for (const edge of flow.edges) {
    const fromId = idMap.get(edge.from);
    const toId = idMap.get(edge.to);
    if (!fromId || !toId) continue;
    const arrow = edge.isNew ? '==>' : edge.kind === 'emits' ? '-.->' : '-->';
    const label = edge.label ? sanitizeMermaidText(edge.label, 44) : '';
    if (label) lines.push(`  ${fromId} ${arrow}|"${label}"| ${toId}`);
    else lines.push(`  ${fromId} ${arrow} ${toId}`);
  }

  lines.push('  classDef added fill:#dcfce7,stroke:#16a34a,color:#14532d,stroke-width:2px');
  lines.push('  classDef modified fill:#fef3c7,stroke:#d97706,color:#78350f,stroke-width:2px');
  lines.push('  classDef removed fill:#fee2e2,stroke:#dc2626,color:#7f1d1d,stroke-dasharray:4 2');
  lines.push('  classDef unchanged fill:#f1f5f9,stroke:#64748b,color:#0f172a');

  const byClass = new Map<string, string[]>();
  for (const node of flow.nodes) {
    const mId = idMap.get(node.id)!;
    const list = byClass.get(node.diffStatus) ?? [];
    list.push(mId);
    byClass.set(node.diffStatus, list);
  }
  for (const [cls, ids] of byClass) {
    lines.push(`  class ${ids.join(',')} ${cls}`);
  }

  const includeClickLinks =
    opts.includeClickLinks ?? Boolean(opts.repo?.owner && opts.repo?.repo && opts.repo?.headSha);
  if (includeClickLinks && opts.repo?.headSha) {
    for (const node of flow.nodes) {
      if (!node.receipt || node.diffStatus === 'removed') continue;
      const url = buildGitHubBlobUrl(opts.repo, node.receipt.path, node.receipt.line);
      if (!url) continue;
      lines.push(`  click ${idMap.get(node.id)!} "${url}"`);
    }
  }

  return lines.join('\n');
}

export function renderPrDiagramMarkdown(opts: RenderPrDiagramOptions): string {
  const { graph, semanticFlow } = opts;
  const collapsible = opts.collapsible ?? true;
  const includeMarker = opts.includeMarker ?? true;
  const title = opts.title ?? 'Architecture & Change Map';

  const compiled = compileGraphToMermaid(graph, opts.mermaidOptions);
  const parts: string[] = [];

  if (includeMarker) {
    parts.push(VOR_DIAGRAM_COMMENT_MARKER);
  }

  const metrics: string[] = [
    `${graph.stats.changedFilesCount} changed`,
    `${graph.stats.impactedNeighborCount} impacted`,
    `${graph.stats.violationEdgeCount} violation${graph.stats.violationEdgeCount === 1 ? '' : 's'}`,
    `${graph.stats.cycleCount} cycle${graph.stats.cycleCount === 1 ? '' : 's'}`,
  ];
  const metricsLine = metrics.join(' · ');

  const notes: string[] = [];
  if (compiled.autoCollapsed) {
    notes.push(`auto-collapsed to \`${compiled.effectiveGranularity}\` view`);
  }
  if (compiled.omittedNodes > 0) {
    notes.push(`${compiled.omittedNodes} lower-priority node(s) omitted`);
  }
  const noteSuffix = notes.length > 0 ? ` _(${notes.join('; ')})_` : '';

  const bodyBlocks: string[] = [];
  bodyBlocks.push(`${metricsLine}${noteSuffix}`);
  bodyBlocks.push(`\`\`\`mermaid\n${compiled.mermaid}\n\`\`\``);
  bodyBlocks.push(
    '_Legend: green = added · amber = modified · red dashed = removed · blue = impacted neighbor · thick red arrow = architecture violation · dashed arrow = blast radius / type import_',
  );

  if (semanticFlow) {
    const flowMermaid = compileSemanticFlowToMermaid(semanticFlow, {
      ...(graph.repo ? { repo: graph.repo } : {}),
      ...(opts.mermaidOptions?.includeClickLinks !== undefined
        ? { includeClickLinks: opts.mermaidOptions.includeClickLinks }
        : {}),
    });
    const receiptNote =
      semanticFlow.unverifiedReceiptCount > 0
        ? ` _(${semanticFlow.unverifiedReceiptCount} unverified source receipt(s) stripped)_`
        : '';
    bodyBlocks.push(`#### ${sanitizeMermaidText(semanticFlow.title, 100)}`);
    bodyBlocks.push(`${semanticFlow.summary}${receiptNote}`);
    bodyBlocks.push(`\`\`\`mermaid\n${flowMermaid}\n\`\`\``);
  }

  if (collapsible) {
    parts.push(`<details>\n<summary><strong>${title}</strong> (${metricsLine})</summary>\n`);
    parts.push(bodyBlocks.join('\n\n'));
    parts.push('</details>');
  } else {
    parts.push(`### ${title}`);
    parts.push(bodyBlocks.join('\n\n'));
  }

  return parts.join('\n\n');
}
