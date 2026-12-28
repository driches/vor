export {
  semanticFlowEdgeSchema,
  semanticFlowInputSchema,
  semanticFlowNodeSchema,
  semanticFlowReceiptSchema,
  VOR_DIAGRAM_COMMENT_MARKER,
} from './types.js';
export type {
  ArchitectureGraphIR,
  DiffStatus,
  GraphCluster,
  GraphCycle,
  GraphEdge,
  GraphEdgeKind,
  GraphGranularity,
  GraphNode,
  GraphNodeKind,
  GraphRepoMetadata,
  GraphScope,
  GraphStats,
  SemanticFlowDiagramType,
  SemanticFlowEdge,
  SemanticFlowEdgeKind,
  SemanticFlowIR,
  SemanticFlowNode,
  SemanticFlowReceipt,
  SemanticFlowRole,
  VisualizationChangedFile,
} from './types.js';

export { aggregateGraph, changedFileToVisualizationInput } from './aggregate.js';

export {
  compileGraphToMermaid,
  compileSemanticFlowToMermaid,
  renderPrDiagramMarkdown,
} from './mermaid.js';
export type {
  CompiledMermaidResult,
  MermaidCompileOptions,
  RenderPrDiagramOptions,
} from './mermaid.js';

export type {
  BuildArchitectureGraphInput,
  BuildArchitectureGraphPort,
  BuildArchitectureGraphPorts,
  ChangedFileSummary,
  GenerateSemanticFlowInput,
  GenerateSemanticFlowPort,
  GenerateSemanticFlowResult,
  PrDiagramCommentPort,
  PublishPrDiagramInput,
  PublishPrDiagramPort,
  PublishPrDiagramResult,
  VisualizationWorkspacePort,
} from '../ports/visualization.js';

export { buildArchitectureGraph } from './graph-builder.js';
export type { BuildArchitectureGraphOptions } from './graph-builder.js';

export { generateSemanticFlow, parseAndValidateSemanticFlow } from './semantic-flow.js';
export type { GenerateSemanticFlowOptions } from './semantic-flow.js';

export { publishPrDiagram } from './publish.js';
export type { PublishPrDiagramPorts } from './publish.js';

export { createNodeVisualizationWorkspacePort } from './workspace-adapter.js';

export { createOctokitPrDiagramCommentPort, upsertPrDiagramComment } from './pr-comment.js';
export type {
  PrCommentOctokit,
  UpsertPrDiagramCommentInput,
  UpsertPrDiagramCommentResult,
} from './pr-comment.js';

export {
  buildWorkspaceArchitectureGraph,
  createPublishPrDiagramPort,
  createWorkspaceVisualizationPorts,
} from '../composition/visualization.js';
