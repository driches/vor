import { describe, expect, it, vi } from 'vitest';
import type { PrDiagramCommentPort } from '../ports/visualization.js';
import { buildArchitectureGraph } from './graph-builder.js';
import { publishPrDiagram } from './publish.js';
import { VOR_DIAGRAM_COMMENT_MARKER } from './types.js';

describe('publishPrDiagram', () => {
  it('renders Mermaid Markdown and upserts through PrDiagramCommentPort', async () => {
    const upsertDiagramComment = vi.fn().mockResolvedValue({
      commentId: 42,
      htmlUrl: 'https://github.com/driches/vor/pull/7#issuecomment-42',
      action: 'created',
    });
    const diagramComments: PrDiagramCommentPort = { upsertDiagramComment };

    const graph = buildArchitectureGraph({
      fileContents: new Map([['src/a.ts', 'export const a = 1;\n']]),
      changedFiles: [{ path: 'src/a.ts', status: 'added', additions: 1, deletions: 0 }],
      repo: { owner: 'driches', repo: 'vor', headSha: 'abc1234' },
    });

    const result = await publishPrDiagram(
      {
        owner: 'driches',
        repo: 'vor',
        pullNumber: 7,
        graph,
        title: 'Custom Change Map',
      },
      { diagramComments },
    );

    expect(result.commentId).toBe(42);
    expect(result.action).toBe('created');
    expect(result.markdown).toContain(VOR_DIAGRAM_COMMENT_MARKER);
    expect(result.markdown).toContain('Custom Change Map');
    expect(result.markdown).toContain('```mermaid');
    expect(upsertDiagramComment).toHaveBeenCalledWith({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 7,
      body: result.markdown,
    });
  });
});
