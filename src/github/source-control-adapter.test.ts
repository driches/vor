import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import type { RemoteRepoContentPort } from '../ports/source-control.js';
import { createReferenceLoader } from '../references/loader.js';
import {
  createOctokitRemoteRepoContent,
  createOctokitSourceControl,
} from './source-control-adapter.js';

describe('createOctokitSourceControl / createOctokitRemoteRepoContent', () => {
  it('forwards AbortSignal and preserves sha, mode, and truncated partial trees', async () => {
    const controller = new AbortController();
    const getTree = vi.fn(async () => ({
      data: {
        truncated: true,
        tree: [
          { path: 'docs/guide.md', type: 'blob', sha: 'abc123', mode: '100644' },
          { path: 'docs/link.md', type: 'blob', sha: 'def456', mode: '120000' },
          { path: 'docs', type: 'tree', sha: 'tree789', mode: '040000' },
        ],
      },
    }));
    // Partial Octokit test double: `repoTree.listTree` / `remoteRepo.getTree`
    // only read `rest.git.getTree`, so casting avoids stubbing unrelated endpoints.
    const octokit = { rest: { git: { getTree } } } as unknown as Octokit;
    const sc = createOctokitSourceControl(octokit);

    const res = await sc.repoTree.listTree({
      owner: 'acme',
      repo: 'app',
      ref: 'HEAD',
      recursive: true,
      signal: controller.signal,
    });

    expect(getTree).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      tree_sha: 'HEAD',
      recursive: '1',
      request: { signal: controller.signal },
    });
    expect(res).toEqual({
      truncated: true,
      entries: [
        { path: 'docs/guide.md', type: 'blob', sha: 'abc123', mode: '100644' },
        { path: 'docs/link.md', type: 'blob', sha: 'def456', mode: '120000' },
        { path: 'docs', type: 'tree', sha: 'tree789', mode: '040000' },
      ],
    });

    const remoteRes = await sc.remoteRepo.getTree({
      owner: 'acme',
      repo: 'app',
      ref: 'main',
      recursive: true,
      signal: controller.signal,
    });
    expect(remoteRes).toEqual(res);
  });

  it('falls back to git.getBlob when Contents API returns encoding: "none"', async () => {
    const payload = 'large-reference-content';
    const getContent = vi.fn(async () => ({
      data: {
        type: 'file',
        encoding: 'none',
        content: '',
        sha: 'blobsha1',
        size: payload.length,
      },
      headers: {
        etag: '"etag-1"',
        'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
      },
    }));
    const getBlob = vi.fn(async () => ({
      data: {
        content: Buffer.from(payload, 'utf-8').toString('base64'),
        encoding: 'base64',
        size: payload.length,
      },
    }));
    // Partial Octokit test double: `remoteRepo.getFileContent` only invokes
    // `rest.repos.getContent` and `rest.git.getBlob` on `encoding: 'none'` responses.
    const octokit = { rest: { repos: { getContent }, git: { getBlob } } } as unknown as Octokit;
    const remote = createOctokitRemoteRepoContent(octokit);

    const res = await remote.getFileContent({
      owner: 'acme',
      repo: 'app',
      path: 'docs/big.md',
      ref: 'main',
      ifNoneMatch: '"prev-etag"',
      maxBytes: 1024,
    });

    expect(getContent).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      path: 'docs/big.md',
      ref: 'main',
      headers: { 'if-none-match': '"prev-etag"' },
    });
    expect(getBlob).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      file_sha: 'blobsha1',
    });
    expect(res).toMatchObject({
      content: payload,
      sha: 'blobsha1',
      size: payload.length,
      etag: '"etag-1"',
      lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
    });
    expect(res?.rawBytes?.toString('utf-8')).toBe(payload);
  });

  it('returns tooLarge when encoding: "none" exceeds maxBytes without fetching blob', async () => {
    const getContent = vi.fn(async () => ({
      data: {
        type: 'file',
        encoding: 'none',
        content: '',
        sha: 'blobsha2',
        size: 10_000,
      },
      headers: {},
    }));
    const getBlob = vi.fn();
    // Partial Octokit test double: `remoteRepo.getFileContent` only invokes
    // `rest.repos.getContent` and `rest.git.getBlob` on `encoding: 'none'` responses.
    const octokit = { rest: { repos: { getContent }, git: { getBlob } } } as unknown as Octokit;
    const remote = createOctokitRemoteRepoContent(octokit);

    const res = await remote.getFileContent({
      owner: 'acme',
      repo: 'app',
      path: 'docs/huge.md',
      ref: 'main',
      maxBytes: 1024,
    });

    expect(getBlob).not.toHaveBeenCalled();
    expect(res).toEqual({
      content: '',
      size: 10_000,
      sha: 'blobsha2',
      tooLarge: true,
    });
  });

  it('createReferenceLoader preserves Title-Case conditional headers, truncated trees, and tooLarge responses', async () => {
    const getTree = vi.fn(async () => ({
      truncated: true,
      entries: [
        { path: 'docs/guide.md', type: 'blob' as const, sha: 'sha-guide', mode: '100644' },
        { path: 'docs/link.md', type: 'blob' as const, sha: 'sha-link', mode: '120000' },
      ],
    }));
    const getFileContent = vi.fn(async (params: { path: string; ifNoneMatch?: string }) => {
      if (params.path === 'docs/huge.md') {
        return { content: '', size: 10_000_000, sha: 'sha-huge', tooLarge: true };
      }
      return {
        content: '# Guide\n\nFollow hexagonal ports.',
        sha: 'sha-guide',
        etag: '"etag-guide"',
      };
    });
    const remoteRepo: RemoteRepoContentPort = { getTree, getFileContent };
    const loadRefs = createReferenceLoader();

    const corpus = await loadRefs({
      config: {
        ...DEFAULT_CONFIG.references,
        enabled: true,
        sources: [{ github: 'acme/app/docs/*.md@main' }, { github: 'acme/app/docs/huge.md@main' }],
        cache: { ...DEFAULT_CONFIG.references.cache, enabled: false },
      },
      remoteRepo,
    });

    expect(getTree).toHaveBeenCalledOnce();
    expect(corpus.docs.map((d) => d.source)).toEqual([
      'github:acme/app/docs/guide.md@main',
      'github:acme/app/docs/link.md@main',
    ]);
    expect(corpus.warnings.some((w) => w.includes('truncated'))).toBe(true);
    expect(corpus.warnings.some((w) => w.includes('exceeds max size'))).toBe(true);
    expect(getFileContent).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'docs/huge.md',
        maxBytes: 5 * 1024 * 1024,
      }),
    );
  });
});
