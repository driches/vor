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

const DEFAULT_MAX_REMOTE_BYTES = 5 * 1024 * 1024;

function createOctokitRepoTree(octokit: Octokit): RepoTreePort {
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
        ...(params.signal ? { request: { signal: params.signal } } : {}),
      });
      const tree = res.data?.tree;
      if (!Array.isArray(tree)) return null;
      const entries = tree
        .filter(
          (e): e is { path: string; type?: string; sha?: string; mode?: string } =>
            typeof e.path === 'string',
        )
        .map((e) => ({
          path: e.path,
          type: (e.type === 'tree' ? 'tree' : 'blob') as 'blob' | 'tree',
          ...(typeof e.sha === 'string' ? { sha: e.sha } : {}),
          ...(typeof e.mode === 'string' ? { mode: e.mode } : {}),
        }));
      return res.data.truncated ? { entries, truncated: true } : { entries };
    },
  };
}

export function createOctokitRemoteRepoContent(octokit: Octokit): RemoteRepoContentPort {
  const repoTree = createOctokitRepoTree(octokit);
  return {
    async getTree(params) {
      // Return partial entries alongside `truncated: true` so callers can still
      // expand matching documents while skipping complete-tree caching.
      return repoTree.listTree(params);
    },
    async getFileContent(params): Promise<RemoteFileContentResult | null> {
      const maxBytes = params.maxBytes ?? DEFAULT_MAX_REMOTE_BYTES;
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
        const data = res.data as {
          type?: string;
          content?: string;
          encoding?: string;
          sha?: string;
          size?: number;
        };
        if (Array.isArray(data) || data.type !== 'file') {
          return null;
        }
        let buf: Buffer;
        if (data.encoding === 'base64' && typeof data.content === 'string') {
          buf = Buffer.from(data.content, 'base64');
        } else if (data.encoding && data.encoding !== 'none' && typeof data.content === 'string') {
          buf = Buffer.from(data.content, data.encoding as BufferEncoding);
        } else {
          // GitHub Contents API omits inline content (>1 MiB) and returns
          // `encoding: 'none'`; fall back to the Git Blobs API with size caps.
          if (typeof data.size === 'number' && data.size > maxBytes) {
            return {
              content: '',
              size: data.size,
              ...(data.sha ? { sha: data.sha } : {}),
              tooLarge: true,
            };
          }
          if (!data.sha || typeof octokit?.rest?.git?.getBlob !== 'function') {
            return null;
          }
          const blob = await octokit.rest.git.getBlob({
            owner: params.owner,
            repo: params.repo,
            file_sha: data.sha,
          });
          if (typeof blob.data.size === 'number' && blob.data.size > maxBytes) {
            return {
              content: '',
              size: blob.data.size,
              ...(data.sha ? { sha: data.sha } : {}),
              tooLarge: true,
            };
          }
          buf = Buffer.from(blob.data.content, (blob.data.encoding || 'base64') as BufferEncoding);
        }
        const resHeaders = (res as { headers?: Record<string, string | undefined> }).headers;
        return {
          content: buf.toString('utf-8'),
          rawBytes: buf,
          ...(data.sha ? { sha: data.sha } : {}),
          ...(typeof data.size === 'number' ? { size: data.size } : { size: buf.length }),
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
