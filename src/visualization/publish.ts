/**
 * Application use case: renders a PR architecture diagram to GitHub-safe
 * Markdown and upserts it through the `PrDiagramCommentPort` outbound port.
 */

import type {
  PrDiagramCommentPort,
  PublishPrDiagramInput,
  PublishPrDiagramResult,
} from '../ports/visualization.js';
import { renderPrDiagramMarkdown } from './mermaid.js';

export interface PublishPrDiagramPorts {
  diagramComments: PrDiagramCommentPort;
}

export async function publishPrDiagram(
  input: PublishPrDiagramInput,
  ports: PublishPrDiagramPorts,
): Promise<PublishPrDiagramResult> {
  const markdown = renderPrDiagramMarkdown({
    graph: input.graph,
    ...(input.semanticFlow !== undefined ? { semanticFlow: input.semanticFlow } : {}),
    collapsible: input.collapsible ?? true,
    includeMarker: true,
    ...(input.title !== undefined ? { title: input.title } : {}),
  });

  const result = await ports.diagramComments.upsertDiagramComment({
    owner: input.owner,
    repo: input.repo,
    pullNumber: input.pullNumber,
    body: markdown,
  });

  return {
    ...result,
    markdown,
  };
}
