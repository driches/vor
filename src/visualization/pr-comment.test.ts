import { describe, expect, it, vi } from 'vitest';
import { GitHubApiError } from '../util/errors.js';
import { VOR_DIAGRAM_COMMENT_MARKER } from './mermaid.js';
import {
  createOctokitPrDiagramCommentPort,
  upsertPrDiagramComment,
  type PrCommentOctokit,
} from './pr-comment.js';

describe('upsertPrDiagramComment', () => {
  it('creates a new marked comment when none exists', async () => {
    const createComment = vi.fn().mockResolvedValue({
      data: { id: 101, html_url: 'https://github.com/driches/vor/pull/1#issuecomment-101' },
    });
    const updateComment = vi.fn();
    const octokit: PrCommentOctokit = {
      rest: {
        users: {
          getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'vor-bot' } }),
        },
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [{ id: 1, body: 'Human comment', user: { login: 'alice' } }],
          }),
          createComment,
          updateComment,
        },
      },
    };

    const result = await upsertPrDiagramComment(octokit, {
      owner: 'driches',
      repo: 'vor',
      pullNumber: 1,
      body: '```mermaid\nflowchart LR\n  A-->B\n```',
    });

    expect(result).toEqual({
      commentId: 101,
      htmlUrl: 'https://github.com/driches/vor/pull/1#issuecomment-101',
      action: 'created',
    });
    expect(updateComment).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledWith({
      owner: 'driches',
      repo: 'vor',
      issue_number: 1,
      body: expect.stringContaining(VOR_DIAGRAM_COMMENT_MARKER),
    });
  });

  it('updates an existing marked comment on subsequent pages', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `Comment ${i}` }));
    const page2 = [
      {
        id: 250,
        body: `${VOR_DIAGRAM_COMMENT_MARKER}\n\nold diagram`,
        user: { login: 'VOR-BOT' },
      },
    ];
    const listComments = vi
      .fn()
      .mockResolvedValueOnce({ data: page1 })
      .mockResolvedValueOnce({ data: page2 });
    const updateComment = vi.fn().mockResolvedValue({
      data: { id: 250, html_url: 'https://github.com/driches/vor/pull/1#issuecomment-250' },
    });
    const createComment = vi.fn();
    const octokit: PrCommentOctokit = {
      rest: {
        users: {
          getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'vor-bot' } }),
        },
        issues: { listComments, createComment, updateComment },
      },
    };

    const result = await upsertPrDiagramComment(octokit, {
      owner: 'driches',
      repo: 'vor',
      pullNumber: 1,
      body: `${VOR_DIAGRAM_COMMENT_MARKER}\n\nnew diagram`,
    });

    expect(result).toEqual({
      commentId: 250,
      htmlUrl: 'https://github.com/driches/vor/pull/1#issuecomment-250',
      action: 'updated',
    });
    expect(listComments).toHaveBeenCalledTimes(2);
    expect(createComment).not.toHaveBeenCalled();
    expect(updateComment).toHaveBeenCalledWith({
      owner: 'driches',
      repo: 'vor',
      comment_id: 250,
      body: `${VOR_DIAGRAM_COMMENT_MARKER}\n\nnew diagram`,
    });
  });

  it('wraps Octokit errors in GitHubApiError', async () => {
    const octokit: PrCommentOctokit = {
      rest: {
        users: {
          getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'vor-bot' } }),
        },
        issues: {
          listComments: vi.fn().mockRejectedValue({ status: 403, message: 'Forbidden' }),
          createComment: vi.fn(),
          updateComment: vi.fn(),
        },
      },
    };

    await expect(
      upsertPrDiagramComment(octokit, {
        owner: 'driches',
        repo: 'vor',
        pullNumber: 1,
        body: 'diagram',
      }),
    ).rejects.toBeInstanceOf(GitHubApiError);
  });

  it('exposes a PrDiagramCommentPort adapter via createOctokitPrDiagramCommentPort', async () => {
    const createComment = vi.fn().mockResolvedValue({
      data: { id: 77, html_url: 'https://github.com/driches/vor/pull/2#issuecomment-77' },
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

    const port = createOctokitPrDiagramCommentPort(octokit);
    const res = await port.upsertDiagramComment({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 2,
      body: 'diagram body',
    });

    expect(res).toEqual({
      commentId: 77,
      htmlUrl: 'https://github.com/driches/vor/pull/2#issuecomment-77',
      action: 'created',
    });
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it('ignores marker comments authored by other users and creates its own comment', async () => {
    const createComment = vi.fn().mockResolvedValue({
      data: { id: 300, html_url: 'https://github.com/driches/vor/pull/3#issuecomment-300' },
    });
    const updateComment = vi.fn();
    const octokit: PrCommentOctokit = {
      rest: {
        users: {
          getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'vor-bot' } }),
        },
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [
              {
                id: 9,
                body: `${VOR_DIAGRAM_COMMENT_MARKER}\n\ncopied diagram`,
                user: { login: 'other-user' },
              },
            ],
          }),
          createComment,
          updateComment,
        },
      },
    };

    const res = await upsertPrDiagramComment(octokit, {
      owner: 'driches',
      repo: 'vor',
      pullNumber: 3,
      body: 'new diagram',
    });

    expect(res.action).toBe('created');
    expect(updateComment).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it('creates a new comment when publishing identity cannot be determined', async () => {
    const prevActions = process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_ACTIONS;
    try {
      const createComment = vi.fn().mockResolvedValue({
        data: { id: 301, html_url: 'https://github.com/driches/vor/pull/4#issuecomment-301' },
      });
      const updateComment = vi.fn();
      const listComments = vi.fn();
      const octokit: PrCommentOctokit = {
        rest: {
          users: {
            getAuthenticated: vi
              .fn()
              .mockRejectedValue({ status: 403, message: 'Resource not accessible' }),
          },
          issues: { listComments, createComment, updateComment },
        },
      };

      const res = await upsertPrDiagramComment(octokit, {
        owner: 'driches',
        repo: 'vor',
        pullNumber: 4,
        body: 'diagram',
      });

      expect(res.action).toBe('created');
      expect(listComments).not.toHaveBeenCalled();
      expect(updateComment).not.toHaveBeenCalled();
      expect(createComment).toHaveBeenCalledTimes(1);
    } finally {
      if (prevActions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prevActions;
    }
  });
});
