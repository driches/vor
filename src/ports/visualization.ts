/**
 * Core-owned visualization ports and use-case contracts.
 *
 * Pure contract module: zero I/O, zero vendor SDKs, and zero imports from
 * application or adapter implementations.
 */

import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import type { BlastRadiusMap } from '../context/blast-radius.js';
import type { PostedComment } from '../types.js';
import type {
  ArchitectureGraphIR,
  GraphGranularity,
  GraphRepoMetadata,
  GraphScope,
  SemanticFlowDiagramType,
  SemanticFlowIR,
  VisualizationChangedFile,
} from '../visualization/types.js';
import type { LLMProvider } from './llm.js';
import type { WorkspaceResolveLoader } from './runtime.js';
import type { PrDiagramCommentPort } from './source-control.js';

export type { PrDiagramCommentPort };

/**
 * Outbound workspace port injected into `buildArchitectureGraph` so the
 * visualization application layer remains free of `node:fs` and
 * `node:child_process`.
 */
export interface VisualizationWorkspacePort {
  listFiles(workspaceDir: string): string[];
  readTextFile(workspaceDir: string, relPath: string, maxBytes: number): string | null;
  resolveSpec?(workspaceDir: string): ResolvedArchitectureSpec | undefined;
}

export interface BuildArchitectureGraphInput {
  /** Workspace root on disk. Optional when `fileContents` supplies an in-memory snapshot. */
  workspaceDir?: string;
  /** Optional in-memory file map (path -> UTF-8 content). Takes precedence over workspace reads. */
  fileContents?: ReadonlyMap<string, string>;
  /** Resolved architecture spec. Auto-discovered via `workspacePort.resolveSpec` when omitted. */
  spec?: ResolvedArchitectureSpec;
  /** Changed files to overlay with diff status, +/- stats, and 1-hop PR scoping. */
  changedFiles?: readonly VisualizationChangedFile[];
  /** Review findings to aggregate onto matching file nodes. */
  findings?: readonly PostedComment[];
  /** Precomputed cross-file symbol blast radius map. */
  blastRadius?: BlastRadiusMap;
  /** Defaults to `'pr'` when `changedFiles` is non-empty, otherwise `'repo'`. */
  scope?: GraphScope;
  /** Output node granularity. Defaults to `'file'`. */
  granularity?: GraphGranularity;
  /** Include external package dependencies as `kind: 'package'` nodes. Defaults to `false`. */
  includeExternalPackages?: boolean;
  /** Additional glob patterns to exclude from scanning. */
  excludePaths?: readonly string[];
  /** Skip test files unless explicitly changed in `changedFiles`. */
  ignoreTests?: boolean;
  /** Safety cap on scanned files. Defaults to `2500`. */
  maxFiles?: number;
  /** Optional repository metadata used by Mermaid click links. */
  repo?: GraphRepoMetadata;
  /** Override clock for deterministic output in tests. */
  now?: Date;
}

export interface BuildArchitectureGraphPorts {
  workspacePort?: VisualizationWorkspacePort;
  workspaceResolveLoader?: WorkspaceResolveLoader;
}

export type BuildArchitectureGraphPort = (
  input: BuildArchitectureGraphInput,
) => ArchitectureGraphIR;

export interface ChangedFileSummary {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  snippet?: string;
}

export interface GenerateSemanticFlowInput {
  model: string;
  graph: ArchitectureGraphIR;
  prTitle?: string;
  prDescription?: string;
  changedFileSummaries?: readonly ChangedFileSummary[];
  diagramType?: SemanticFlowDiagramType;
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
  knownPaths?: ReadonlySet<string>;
}

export interface GenerateSemanticFlowResult {
  flow: SemanticFlowIR;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
}

export type GenerateSemanticFlowPort = (
  input: GenerateSemanticFlowInput & { provider: LLMProvider },
) => Promise<GenerateSemanticFlowResult>;

export interface PublishPrDiagramInput {
  owner: string;
  repo: string;
  pullNumber: number;
  graph: ArchitectureGraphIR;
  semanticFlow?: SemanticFlowIR;
  collapsible?: boolean;
  title?: string;
}

export interface PublishPrDiagramResult {
  commentId: number;
  htmlUrl?: string;
  action: 'created' | 'updated';
  markdown: string;
}

export type PublishPrDiagramPort = (
  input: PublishPrDiagramInput,
) => Promise<PublishPrDiagramResult>;
