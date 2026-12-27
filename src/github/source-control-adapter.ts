/**
 * Outbound adapter implementing `SourceControlPort`, `RepoTreePort`, and
 * `RemoteRepoContentPort` over `@octokit/rest`.
 */

import type { Octokit } from '@octokit/rest';
import type {
  RemoteFileContentResult,
  RemoteRepoContentPort,
  RepoTreePort,
  RepoTreeResult,
  SourceControlPort,
} from '../ports/source-control.js';
import { FileReader } from './file-reader.js';
import { fetchPRContext } from './pr-context.js';
import { dismissPriorAgentReviews } from './prior-reviews.js';
import { fetchPriorReviewThreads } from './prior-review-threads.js';
import { postReview } from './review-poster.js';

export function createOctokitRepoTree(octokit: Octokit): RepoTreePort {
  return {
    async listTree(params): Promise<RepoTreeResult | null> {
      if (typeof octokit?.rest?.git?.getTree !== 'function') {
        return null;
      }
      const res = await octokit.rest.git.getTree({
        owner: params.owner,
        repo: params.repo,
        tree_sha: params.ref,
        recursive: params.recursive === false ? '0' : '1',
      });
      const tree = res.data?.tree;
      if (!Array.isArray(tree)) return null;
      const entries = tree
        .filter((e): e is { path: string; type?: string } => typeof e.path === 'string')
        .map((e) => ({
          path: e.path,
          type: (e.type === 'tree' ? 'tree' : 'blob') as 'blob' | 'tree',
        }));
      return res.data.truncated ? { entries, truncated: true } : { entries };
    },
  };
}

export function createOctokitRemoteRepoContent(octokit: Octokit): RemoteRepoContentPort {
  const repoTree = createOctokitRepoTree(octokit);
  return {
    async getTree(params) {
      const res = await repoTree.listTree(params);
      return res && !res.truncated ? res.entries : null;
    },
    async getFileContent(params): Promise<RemoteFileContentResult | null> {
      const headers: Record<string, string> = {};
      if (params.ifNoneMatch) headers['if-none-match'] = params.ifNoneMatch;
      if (params.ifModifiedSince) headers['if-modified-since'] = params.ifModifiedSince;
      try {
        const res = await octokit.rest.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path: params.path,
          ref: params.ref,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        });
        const data = res.data as { type?: string; content?: string; encoding?: string };
        if (Array.isArray(data) || data.type !== 'file' || typeof data.content !== 'string') {
          return null;
        }
        const content =
          data.encoding === 'base64'
            ? Buffer.from(data.content, 'base64').toString('utf-8')
            : data.content;
        const resHeaders = (res as { headers?: Record<string, string | undefined> }).headers;
        return {
          content,
          ...(resHeaders?.etag ? { etag: resHeaders.etag } : {}),
          ...(resHeaders?.['last-modified'] ? { lastModified: resHeaders['last-modified'] } : {}),
        };
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 304) return { content: '', notModified: true };
        if (status === 404) return null;
        throw err;
      }
    },
  };
}

export function createOctokitSourceControl(octokit: Octokit): SourceControlPort {
  const fileReader = new FileReader(octokit);
  const repoTree = createOctokitRepoTree(octokit);
  const remoteRepo = createOctokitRemoteRepoContent(octokit);
  return {
    fetchPRContext: (ref) => fetchPRContext(octokit, ref),
    fileReader,
    repoTree,
    remoteRepo,
    fetchPriorReviewThreads: (ref) => fetchPriorReviewThreads(octokit, ref),
    dismissPriorReviews: (ref, headSha) => dismissPriorAgentReviews(octokit, ref, headSha),
    postReview: (input) => postReview(octokit, input),
  };
}
