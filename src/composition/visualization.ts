/**
 * Visualization composition root.
 *
 * Wires concrete outbound adapters (`createNodeVisualizationWorkspacePort`,
 * `loadWorkspaceResolveContext`, `resolveWorkspaceArchitectureConfig`, and
 * `createOctokitPrDiagramCommentPort`) into the visualization application use
 * cases.
 *
 * NEVER imports `src/local/`, `src/cli/`, `src/dashboard/`, `src/mcp/`,
 * `src/tui/`, or `src/eval/` so it remains safe for both the GitHub Action
 * bundle and local surfaces.
 */

import { resolveWorkspaceArchitectureConfig } from '../architecture/loader.js';
import {
  resolveArchitectureSpec,
  type ResolvedArchitectureSpec,
} from '../architecture/presets.js';
import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import type {
  BuildArchitectureGraphPorts,
  PublishPrDiagramPort,
  VisualizationWorkspacePort,
} from '../ports/visualization.js';
import {
  buildArchitectureGraph,
  type BuildArchitectureGraphOptions,
} from '../visualization/graph-builder.js';
import {
  createOctokitPrDiagramCommentPort,
  type PrCommentOctokit,
} from '../visualization/pr-comment.js';
import { publishPrDiagram } from '../visualization/publish.js';
import type { ArchitectureGraphIR } from '../visualization/types.js';
import { createNodeVisualizationWorkspacePort } from '../visualization/workspace-adapter.js';

function resolveWorkspaceSpec(workspaceDir: string): ResolvedArchitectureSpec | undefined {
  try {
    const resolved = resolveWorkspaceArchitectureConfig({
      workspaceDir,
      strict: false,
    });
    if (!resolved.architecture.enabled) return undefined;
    return resolveArchitectureSpec(resolved.architecture);
  } catch {
    // Missing or malformed architecture config degrades to directory-grouped graph.
    return undefined;
  }
}

export function createWorkspaceVisualizationPorts(): Required<BuildArchitectureGraphPorts> {
  const basePort = createNodeVisualizationWorkspacePort();
  const workspacePort: VisualizationWorkspacePort = {
    ...basePort,
    resolveSpec: resolveWorkspaceSpec,
  };
  return {
    workspacePort,
    workspaceResolveLoader: loadWorkspaceResolveContext,
  };
}

export function buildWorkspaceArchitectureGraph(
  opts: BuildArchitectureGraphOptions,
): ArchitectureGraphIR {
  if (!opts.workspaceDir) {
    return buildArchitectureGraph(opts);
  }
  const defaults = createWorkspaceVisualizationPorts();
  return buildArchitectureGraph({
    ...opts,
    workspacePort: opts.workspacePort ?? defaults.workspacePort,
    workspaceResolveLoader: opts.workspaceResolveLoader ?? defaults.workspaceResolveLoader,
  });
}

export function createPublishPrDiagramPort(octokit: PrCommentOctokit): PublishPrDiagramPort {
  const diagramComments = createOctokitPrDiagramCommentPort(octokit);
  return (input) => publishPrDiagram(input, { diagramComments });
}
