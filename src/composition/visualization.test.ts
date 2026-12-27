import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrCommentOctokit } from '../visualization/pr-comment.js';
import { VOR_DIAGRAM_COMMENT_MARKER } from '../visualization/types.js';
import {
  buildWorkspaceArchitectureGraph,
  createPublishPrDiagramPort,
} from './visualization.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vor-vis-comp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('visualization composition root', () => {
  it('auto-discovers .vor/architecture.yml and detects violations in a real workspace', () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.vor'), { recursive: true });
    mkdirSync(join(dir, 'src/domain'), { recursive: true });
    mkdirSync(join(dir, 'src/infra'), { recursive: true });
    writeFileSync(
      join(dir, '.vor/architecture.yml'),
      [
        'enabled: true',
        'preset: custom',
        'severity: important',
        'layers:',
        '  domain:',
        '    paths: ["src/domain/**"]',
        '    can_import: [domain]',
        '  infra:',
        '    paths: ["src/infra/**"]',
        '    can_import: [infra, domain]',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(dir, 'src/domain/a.ts'),
      `import { db } from '../infra/db.js';\nexport const a = db;\n`,
      'utf-8',
    );
    writeFileSync(join(dir, 'src/infra/db.ts'), `export const db = 42;\n`, 'utf-8');

    const graph = buildWorkspaceArchitectureGraph({
      workspaceDir: dir,
      scope: 'repo',
    });

    expect(graph.preset).toBe('custom');
    expect(graph.stats.violationEdgeCount).toBe(1);
    expect(graph.nodes.find((n) => n.id === 'src/domain/a.ts')?.layer).toBe('domain');
    expect(graph.nodes.find((n) => n.id === 'src/infra/db.ts')?.layer).toBe('infra');
  });

  it('wires createPublishPrDiagramPort over an Octokit client', async () => {
    const createComment = vi.fn().mockResolvedValue({
      data: { id: 99, html_url: 'https://github.com/driches/vor/pull/9#issuecomment-99' },
    });
    const octokit: PrCommentOctokit = {
      rest: {
        issues: {
          listComments: vi.fn().mockResolvedValue({ data: [] }),
          createComment,
          updateComment: vi.fn(),
        },
      },
    };

    const publish = createPublishPrDiagramPort(octokit);
    const graph = buildWorkspaceArchitectureGraph({
      fileContents: new Map([['src/a.ts', 'export const a = 1;\n']]),
      changedFiles: [{ path: 'src/a.ts', status: 'added', additions: 1, deletions: 0 }],
    });

    const res = await publish({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 9,
      graph,
    });

    expect(res.action).toBe('created');
    expect(res.commentId).toBe(99);
    expect(res.markdown).toContain(VOR_DIAGRAM_COMMENT_MARKER);
    expect(createComment).toHaveBeenCalledTimes(1);
  });
});
