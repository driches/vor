/**
 * Upserts a pinned architecture-diagram comment on a GitHub pull request using
 * the hidden `VOR_DIAGRAM_COMMENT_MARKER` so re-runs update in place instead of
 * spamming duplicate comments.
 */

import type { PrDiagramCommentPort } from '../ports/source-control.js';
import { GitHubApiError } from '../util/errors.js';
import { VOR_DIAGRAM_COMMENT_MARKER } from './types.js';

export interface PrCommentOctokit {
  rest: {
    issues: {
      listComments(params: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page: number;
        page: number;
      }): Promise<{
        data: Array<{ id: number; body?: string | null; html_url?: string }>;
      }>;
      createComment(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<{ data: { id: number; html_url?: string } }>;
      updateComment(params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }): Promise<{ data: { id: number; html_url?: string } }>;
    };
  };
}

export interface UpsertPrDiagramCommentInput {
  owner: string;
  repo: string;
  pullNumber: number;
  body: string;
}

export interface UpsertPrDiagramCommentResult {
  commentId: number;
  htmlUrl?: string;
  action: 'created' | 'updated';
}

export async function upsertPrDiagramComment(
  octokit: PrCommentOctokit,
  input: UpsertPrDiagramCommentInput,
): Promise<UpsertPrDiagramCommentResult> {
  const markedBody = input.body.includes(VOR_DIAGRAM_COMMENT_MARKER)
    ? input.body
    : `${VOR_DIAGRAM_COMMENT_MARKER}\n\n${input.body}`;

  let existingId: number | undefined;
  let page = 1;

  try {
    while (existingId === undefined) {
      const res = await octokit.rest.issues.listComments({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.pullNumber,
        per_page: 100,
        page,
      });

      const match = res.data.find((c) => (c.body ?? '').includes(VOR_DIAGRAM_COMMENT_MARKER));
      if (match) {
        existingId = match.id;
        break;
      }

      if (res.data.length < 100) break;
      page += 1;
    }

    if (existingId !== undefined) {
      const updated = await octokit.rest.issues.updateComment({
        owner: input.owner,
        repo: input.repo,
        comment_id: existingId,
        body: markedBody,
      });
      return {
        commentId: updated.data.id,
        ...(updated.data.html_url ? { htmlUrl: updated.data.html_url } : {}),
        action: 'updated',
      };
    }

    const created = await octokit.rest.issues.createComment({
      owner: input.owner,
      repo: input.repo,
      issue_number: input.pullNumber,
      body: markedBody,
    });
    return {
      commentId: created.data.id,
      ...(created.data.html_url ? { htmlUrl: created.data.html_url } : {}),
      action: 'created',
    };
  } catch (err) {
    const status = (err as { status?: number }).status;
    throw new GitHubApiError(
      `Failed to upsert architecture diagram comment on ${input.owner}/${input.repo}#${input.pullNumber}`,
      status,
      { cause: err },
    );
  }
}

export function createOctokitPrDiagramCommentPort(
  octokit: PrCommentOctokit,
): PrDiagramCommentPort {
  return {
    upsertDiagramComment: (input) => upsertPrDiagramComment(octokit, input),
  };
}
