/**
 * Typed JSON Intermediate Representation (IR) for software architecture and
 * PR-change visualizations, shared by the local dashboard, CLI, and GitHub PR
 * Mermaid compiler.
 */

import { z } from 'zod';
import type { Severity } from '../types.js';

/** Hidden HTML marker used to identify and upsert Vor's PR architecture-diagram comment. */
export const VOR_DIAGRAM_COMMENT_MARKER = '<!-- driches/vor: architecture-diagram v1 -->';

export type DiffStatus = 'added' | 'modified' | 'removed' | 'renamed' | 'impacted' | 'unchanged';

export type GraphScope = 'pr' | 'repo';

export type GraphGranularity = 'file' | 'module' | 'layer';

export type GraphNodeKind = 'file' | 'module' | 'layer' | 'package';

export type GraphEdgeKind = 'import' | 'reexport' | 'type_import' | 'blast_radius' | 'violation';

/**
 * Narrow changed-file input compatible with both `ChangedFile` (`src/types.ts`)
 * and `PrFileDiff` (`src/local/pr-service.ts`).
 */
export interface VisualizationChangedFile {
  path: string;
  previousPath?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  addedLines?: ReadonlySet<number>;
}

export interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  path?: string;
  previousPath?: string;
  language?: string;
  layer?: string;
  context?: string;
  group: string;
  diffStatus: DiffStatus;
  additions: number;
  deletions: number;
  findingCount: number;
  highestFindingSeverity?: Severity;
  violationCount: number;
  inCycle: boolean;
  fanIn: number;
  fanOut: number;
  memberCount?: number;
  memberPaths?: string[];
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: GraphEdgeKind;
  diffStatus: 'added' | 'removed' | 'unchanged';
  specifier?: string;
  line?: number;
  isCycle: boolean;
  violationRuleId?: string;
  violationSeverity?: Severity;
  symbols?: string[];
  weight: number;
}

export interface GraphCluster {
  id: string;
  label: string;
  kind: 'layer' | 'context' | 'directory';
  nodeIds: string[];
  changedCount: number;
  violationCount: number;
}

export interface GraphCycle {
  scope: 'file' | 'layer' | 'context';
  nodes: string[];
}

export interface GraphStats {
  totalFilesScanned: number;
  changedFilesCount: number;
  addedFilesCount: number;
  modifiedFilesCount: number;
  removedFilesCount: number;
  impactedNeighborCount: number;
  nodeCount: number;
  edgeCount: number;
  violationEdgeCount: number;
  cycleCount: number;
  truncated: boolean;
}

export interface GraphRepoMetadata {
  owner: string;
  repo: string;
  headSha?: string;
  baseRef?: string;
  headRef?: string;
  pullNumber?: number;
}

export interface ArchitectureGraphIR {
  version: 1;
  scope: GraphScope;
  granularity: GraphGranularity;
  generatedAt: string;
  preset?: string;
  repo?: GraphRepoMetadata;
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: GraphCluster[];
  cycles: GraphCycle[];
  stats: GraphStats;
  warnings: string[];
}

export type SemanticFlowDiagramType = 'component' | 'sequence' | 'dataflow';

export type SemanticFlowRole = 'entrypoint' | 'service' | 'store' | 'external' | 'ui' | 'module';

export type SemanticFlowEdgeKind = 'calls' | 'reads' | 'writes' | 'emits' | 'depends';

export interface SemanticFlowReceipt {
  path: string;
  line?: number;
}

export interface SemanticFlowNode {
  id: string;
  label: string;
  role: SemanticFlowRole;
  group?: string;
  diffStatus: 'added' | 'modified' | 'removed' | 'unchanged';
  receipt?: SemanticFlowReceipt;
}

export interface SemanticFlowEdge {
  from: string;
  to: string;
  label?: string;
  kind: SemanticFlowEdgeKind;
  isNew?: boolean;
}

export interface SemanticFlowIR {
  version: 1;
  diagramType: SemanticFlowDiagramType;
  title: string;
  summary: string;
  nodes: SemanticFlowNode[];
  edges: SemanticFlowEdge[];
  unverifiedReceiptCount: number;
}

export const semanticFlowReceiptSchema = z.object({
  path: z.string().min(1).max(300),
  line: z.number().int().positive().max(1_000_000).optional(),
});

export const semanticFlowNodeSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  role: z.enum(['entrypoint', 'service', 'store', 'external', 'ui', 'module']).default('module'),
  group: z.string().min(1).max(64).optional(),
  diffStatus: z.enum(['added', 'modified', 'removed', 'unchanged']).default('unchanged'),
  receipt: semanticFlowReceiptSchema.optional(),
});

export const semanticFlowEdgeSchema = z.object({
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  label: z.string().min(1).max(80).optional(),
  kind: z.enum(['calls', 'reads', 'writes', 'emits', 'depends']).default('calls'),
  isNew: z.boolean().optional(),
});

export const semanticFlowInputSchema = z.object({
  diagramType: z.enum(['component', 'sequence', 'dataflow']).default('component'),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  nodes: z.array(semanticFlowNodeSchema).min(1).max(20),
  edges: z.array(semanticFlowEdgeSchema).max(40).default([]),
});
