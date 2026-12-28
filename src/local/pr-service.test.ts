import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { AGENT_REVIEW_MARKER } from '../github/prior-reviews.js';
import type { OrchestratorOutput } from '../orchestrator.js';
import { logger } from '../util/logger.js';
import {
  INTERACTIVE_REVIEW_MARKER,
  createPrService,
  splitUnifiedDiffByFile,
} from './pr-service.js';
import { ReviewSkippedError } from './review.js';
import type { LocalRunRecord } from './types.js';

function mockOctokit() {
  const createReview = vi.fn(async (_args: { body: string; comments?: unknown[] }) => ({
    data: { id: 901 },
  }));
  const createReplyForReviewComment = vi.fn(async () => ({
    data: {
      id: 77,
      body: 'Thanks, fixed',
      user: { login: 'octocat' },
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z',
      in_reply_to_id: 10,
      html_url: 'https://github.com/driches/vor/pull/1#discussion_r77',
    },
  }));
  const createIssueComment = vi.fn(async () => ({
    data: {
      id: 88,
      body: 'Looks good',
      user: { login: 'octocat' },
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z',
      html_url: 'https://github.com/driches/vor/pull/1#issuecomment-88',
    },
  }));

  const diffText = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,3 @@',
    ' export const a = 1;',
    '+export const b = 2;',
    ' export const c = 3;',
  ].join('\n');

  const octokit = {
    rest: {
      pulls: {
        list: vi.fn(async () => ({
          data: [
            {
              number: 42,
              title: 'Add interactive dashboard',
              state: 'open',
              merged_at: null,
              draft: false,
              user: { login: 'driches' },
              head: { ref: 'feat/tui' },
              base: { ref: 'main' },
              updated_at: '2026-06-01T12:00:00Z',
              created_at: '2026-06-01T10:00:00Z',
              labels: [{ name: 'enhancement' }],
              html_url: 'https://github.com/driches/vor/pull/42',
            },
          ],
        })),
        get: vi.fn(async (args: { mediaType?: { format?: string } }) => {
          if (args.mediaType?.format === 'diff') {
            return { data: diffText };
          }
          return {
            data: {
              number: 42,
              title: 'Add interactive dashboard',
              body: 'PR body',
              state: 'open',
              merged_at: null,
              draft: false,
              user: { login: 'driches' },
              base: { sha: 'base-sha', ref: 'main' },
              head: { sha: 'head-sha', ref: 'feat/tui' },
              labels: [{ name: 'enhancement' }],
              changed_files: 1,
              additions: 1,
              deletions: 0,
              html_url: 'https://github.com/driches/vor/pull/42',
              mergeable_state: 'clean',
            },
          };
        }),
        listFiles: vi.fn(async () => ({
          data: [
            {
              filename: 'src/a.ts',
              changes: 1,
              status: 'modified',
              patch:
                '@@ -1,2 +1,3 @@\n export const a = 1;\n+export const b = 2;\n export const c = 3;',
            },
          ],
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 500,
              user: { login: 'vor-bot' },
              state: 'COMMENTED',
              body: `${AGENT_REVIEW_MARKER}\n\nSummary`,
              submitted_at: '2026-06-01T11:00:00Z',
            },
            {
              id: 501,
              user: { login: 'alice' },
              state: 'APPROVED',
              body: 'LGTM',
              submitted_at: '2026-06-01T11:30:00Z',
            },
          ],
        })),
        listReviewComments: vi.fn(async () => ({
          data: [
            {
              id: 10,
              path: 'src/a.ts',
              line: 2,
              side: 'RIGHT',
              body: 'Vor finding body',
              user: { login: 'vor-bot' },
              created_at: '2026-06-01T11:00:00Z',
              updated_at: '2026-06-01T11:00:00Z',
              pull_request_review_id: 500,
            },
            {
              id: 11,
              path: 'src/a.ts',
              line: 2,
              side: 'RIGHT',
              body: 'Acknowledged',
              user: { login: 'driches' },
              created_at: '2026-06-01T11:10:00Z',
              updated_at: '2026-06-01T11:10:00Z',
              in_reply_to_id: 10,
            },
          ],
        })),
        createReview,
        createReplyForReviewComment,
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 1,
              body: 'General comment',
              user: { login: 'bob' },
              created_at: '2026-06-01T10:30:00Z',
              updated_at: '2026-06-01T10:30:00Z',
              html_url: 'https://github.com/driches/vor/pull/42#issuecomment-1',
            },
          ],
        })),
        createComment: createIssueComment,
      },
    },
    // Minimal Octokit stub implements only the rest.pulls/rest.issues methods exercised by PR service tests.
  } as unknown as Octokit;

  return { octokit, createReview, createReplyForReviewComment, createIssueComment };
}

describe('splitUnifiedDiffByFile', () => {
  it('keeps a quoted backslash followed by t distinct from a tab', () => {
    const diff = [
      String.raw`diff --git "a/a\\test" "b/a\\test"`,
      String.raw`diff --git "a/a\ttest" "b/a\ttest"`,
      String.raw`diff --git "a/a\"test" "b/a\"test"`,
    ].join('\n');
    expect([...splitUnifiedDiffByFile(diff).keys()]).toEqual(['a\\test', 'a\ttest', 'a"test']);
  });

  it('splits multi-file diffs including deleted files', () => {
    const diff = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/src/deleted.ts b/src/deleted.ts',
      'deleted file mode 100644',
      '--- a/src/deleted.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n');

    const map = splitUnifiedDiffByFile(diff);
    expect(map.get('src/foo.ts')).toContain('+new');
    expect(map.get('src/deleted.ts')).toContain('-gone');
  });

  it('ignores +++ lines inside diff hunks so added C++ increments keep the real filename', () => {
    const diff = [
      'diff --git a/src/a.cpp b/src/a.cpp',
      '--- a/src/a.cpp',
      '+++ b/src/a.cpp',
      '@@ -1,1 +1,2 @@',
      ' int x = 0;',
      '+++ x;',
    ].join('\n');

    const map = splitUnifiedDiffByFile(diff);
    expect([...map.keys()]).toEqual(['src/a.cpp']);
    expect(map.get('src/a.cpp')).toContain('+++ x;');
  });
});

describe('createPrService', () => {
  it('lists PRs and builds PR details with Vor thread detection and per-file patches', async () => {
    const { octokit } = mockOctokit();
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    const prs = await service.listPullRequests({ state: 'open' });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.number).toBe(42);

    const detail = await service.getPullRequestDetail(42);
    expect(detail.files[0]?.patch).toContain('+export const b = 2;');
    expect(detail.threads).toHaveLength(1);
    expect(detail.threads[0]?.isVorFinding).toBe(true);
    expect(detail.threads[0]?.comments).toHaveLength(2);
    expect(detail.reviews.map((r) => r.isVor)).toEqual([true, false]);
    expect(detail.issueComments).toHaveLength(1);
  });

  it('submits reviews with marker when inline comments exist and without marker otherwise', async () => {
    const { octokit, createReview } = mockOctokit();
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    await expect(
      service.submitPrReview({
        pullNumber: 42,
        commitId: 'head-sha',
        event: 'COMMENT',
        body: '   ',
        comments: [],
      }),
    ).rejects.toThrow(/requires either a body/);

    await service.submitPrReview({
      pullNumber: 42,
      commitId: 'head-sha',
      event: 'APPROVE',
      body: 'Looks great',
      comments: [],
    });
    expect(createReview).toHaveBeenCalledTimes(1);
    const approveCall = createReview.mock.calls[0]![0];
    expect(approveCall.body).not.toContain(AGENT_REVIEW_MARKER);

    await service.submitPrReview({
      pullNumber: 42,
      commitId: 'head-sha',
      event: 'COMMENT',
      body: 'Selected findings',
      comments: [
        {
          severity: 'important',
          file_path: 'src/a.ts',
          line: 2,
          side: 'RIGHT',
          category: 'bug',
          title: 'Example issue',
          why_it_matters: 'Because reasons.',
          confidence: 'high',
        },
      ],
    });
    const inlineCall = createReview.mock.calls[1]![0];
    expect(inlineCall.body).toContain(INTERACTIVE_REVIEW_MARKER);
    expect(inlineCall.body).not.toContain(AGENT_REVIEW_MARKER);
    expect(inlineCall.comments).toHaveLength(1);
  });

  it('replies to review threads and posts issue comments', async () => {
    const { octokit, createReplyForReviewComment, createIssueComment } = mockOctokit();
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    const reply = await service.replyToReviewThread({
      pullNumber: 42,
      commentId: 10,
      body: 'Thanks, fixed',
    });
    expect(reply.id).toBe(77);
    expect(createReplyForReviewComment).toHaveBeenCalledOnce();

    const comment = await service.postIssueComment({ pullNumber: 42, body: 'Looks good' });
    expect(comment.id).toBe(88);
    expect(createIssueComment).toHaveBeenCalledOnce();
  });

  it('runs PR review in dry-run mode and surfaces skipped_no_key as ReviewSkippedError', async () => {
    const { octokit } = mockOctokit();
    const output: OrchestratorOutput = {
      comment_count: 1,
      ended: 'summary_posted',
      turns: 3,
      cost_usd: 0.05,
      dry_run: true,
      kept_comments: [
        {
          severity: 'minor',
          file_path: 'src/a.ts',
          line: 2,
          side: 'RIGHT',
          category: 'readability',
          title: 'Consider renaming',
          why_it_matters: 'Short name.',
          confidence: 'medium',
        },
      ],
    };

    const runOrchestratorImpl = vi.fn(async () => output);
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl,
    });

    const result = await service.runPrReview(42);
    expect(result.findings).toHaveLength(1);
    expect(result.headSha).toBe('head-sha');
    expect(runOrchestratorImpl).toHaveBeenCalledWith(expect.objectContaining({ dry_run: true }));

    const skippedService = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl: async () => ({
        comment_count: 0,
        ended: 'skipped_no_key_anthropic',
        turns: 0,
        cost_usd: 0,
        dry_run: true,
        kept_comments: [],
      }),
    });
    await expect(skippedService.runPrReview(42)).rejects.toThrow(ReviewSkippedError);

    let remoteHeadSha = 'head-sha';
    const origGet = octokit.rest.pulls.get;
    octokit.rest.pulls.get = vi.fn(
      async (args: Parameters<typeof origGet>[0]) => {
        const base = await origGet(args);
        return { data: { ...base.data, head: { ...base.data.head, sha: remoteHeadSha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;
    const movedHeadService = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl: async () => {
        remoteHeadSha = 'new-pushed-sha';
        return {
          comment_count: 0,
          ended: 'summary_posted',
          turns: 1,
          cost_usd: 0,
          dry_run: true,
          head_sha: 'new-pushed-sha',
          kept_comments: [],
        };
      },
    });
    const movedResult = await movedHeadService.runPrReview(42);
    expect(movedResult.headSha).toBe('new-pushed-sha');
  });

  it('retries once when trusted PR review head SHA moves mid-flight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-retry-sha-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:driches/vor.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      writeFileSync(join(dir, 'hello.ts'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'commit A'], { cwd: dir, stdio: 'ignore' });
      const shaA = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      writeFileSync(join(dir, 'hello.ts'), 'export const v = 2;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'commit B'], { cwd: dir, stdio: 'ignore' });
      const shaB = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      const { octokit } = mockOctokit();
      let remoteHeadSha = shaA;
      const origGet = octokit.rest.pulls.get;
      octokit.rest.pulls.get = vi.fn(
        async (args: Parameters<typeof origGet>[0]) => {
          const base = await origGet(args);
          return { data: { ...base.data, head: { ...base.data.head, sha: remoteHeadSha } } };
        },
        // Restore Octokit's overloaded get signature after wrapping in vi.fn.
      ) as unknown as typeof origGet;

      const observedShas: string[] = [];
      const runOrchestratorImpl = vi.fn(async (input: { workspace_dir: string }) => {
        const checkedOutSha = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: input.workspace_dir,
          encoding: 'utf-8',
        }).trim();
        observedShas.push(checkedOutSha);
        remoteHeadSha = shaB;
        return {
          comment_count: 0,
          ended: 'summary_posted',
          turns: 1,
          cost_usd: 0,
          dry_run: true,
          head_sha: shaB,
          kept_comments: [],
        };
      });

      const service = createPrService({
        workspace: dir,
        repoOverride: 'driches/vor',
        githubToken: 'ghp_TestToken123456',
        octokitFactory: () => octokit,
        runOrchestratorImpl,
      });

      const res = await service.runPrReview(42, { trustPrCode: true });
      expect(observedShas).toEqual([shaA, shaB]);
      expect(res.headSha).toBe(shaB);
      expect(runOrchestratorImpl).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when trusted PR review head SHA moves again on the retry attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-retry-fail-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:driches/vor.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      writeFileSync(join(dir, 'hello.ts'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'commit A'], { cwd: dir, stdio: 'ignore' });
      const shaA = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      writeFileSync(join(dir, 'hello.ts'), 'export const v = 2;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'commit B'], { cwd: dir, stdio: 'ignore' });
      const shaB = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      writeFileSync(join(dir, 'hello.ts'), 'export const v = 3;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'commit C'], { cwd: dir, stdio: 'ignore' });
      const shaC = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      const { octokit } = mockOctokit();
      const origGet = octokit.rest.pulls.get;
      octokit.rest.pulls.get = vi.fn(
        async (args: Parameters<typeof origGet>[0]) => {
          const base = await origGet(args);
          return { data: { ...base.data, head: { ...base.data.head, sha: shaA } } };
        },
        // Restore Octokit's overloaded get signature after wrapping in vi.fn.
      ) as unknown as typeof origGet;

      let callCount = 0;
      const runOrchestratorImpl = vi.fn(async () => {
        callCount += 1;
        return {
          comment_count: 0,
          ended: 'summary_posted',
          turns: 1,
          cost_usd: 0,
          dry_run: true,
          head_sha: callCount === 1 ? shaB : shaC,
          kept_comments: [],
        };
      });

      const service = createPrService({
        workspace: dir,
        repoOverride: 'driches/vor',
        githubToken: 'ghp_TestToken123456',
        octokitFactory: () => octokit,
        runOrchestratorImpl,
      });

      await expect(service.runPrReview(42, { trustPrCode: true })).rejects.toThrow(
        /moved again during trusted review retry/,
      );
      expect(runOrchestratorImpl).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports unconfigured context and throws clearly when repo or token is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-no-gh-'));
    const origGithub = process.env.GITHUB_TOKEN;
    const origGh = process.env.GH_TOKEN;
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;

      const service = createPrService({ workspace: dir, execGhToken: () => null });
      expect(service.getContext()).toEqual({
        workspace: expect.any(String),
        repo: null,
        auth: { authenticated: false, source: null },
        trustPrCodeDefault: false,
      });
      await expect(service.listPullRequests()).rejects.toThrow(/No GitHub repository/);
    } finally {
      if (origGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origGithub;
      if (origGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = origGh;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects whitespace-only replies and issue comments', async () => {
    const { octokit } = mockOctokit();
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });
    await expect(
      service.replyToReviewThread({ pullNumber: 42, commentId: 10, body: '   ' }),
    ).rejects.toThrow(/cannot be empty/);
    await expect(service.postIssueComment({ pullNumber: 42, body: '\n\t' })).rejects.toThrow(
      /cannot be empty/,
    );
  });

  it('reads dirty local workspace status and streams logs when running local review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-local-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'file.ts'), 'export const x = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'file.ts'), 'export const x = 2;\n');

      const fakeRecord: LocalRunRecord = {
        id: 'run-1',
        timestamp: '2026-06-01T00:00:00Z',
        target: 'working-tree',
        base: { ref: 'HEAD', sha: 'a' },
        head: { ref: 'working-tree', sha: null },
        workspace: dir,
        project_slug: 'test-1234',
        config_path: '.vor.yml',
        files: 1,
        additions: 1,
        deletions: 1,
        result: {
          comment_count: 0,
          ended: 'summary_posted',
          turns: 1,
          cost_usd: 0,
          dry_run: true,
          kept_comments: [],
        },
      };

      const saveRunImpl = vi.fn(() => '/tmp/run-1.json');
      const runLocalReviewImpl = vi.fn(async () => {
        await logger.info('local review progress');
        return fakeRecord;
      });
      const service = createPrService({
        workspace: dir,
        runLocalReviewImpl,
        saveRunImpl,
      });

      const status = service.getLocalWorkspaceStatus();
      expect(status.dirty).toBe(true);
      expect(status.files.map((f) => f.path)).toEqual(['file.ts']);
      expect(status.files[0]?.patch).toContain('+export const x = 2;');

      const seenLogs: string[] = [];
      const rec = await service.runLocalWorkspaceReview({
        onLog: (entry) => seenLogs.push(entry.message),
      });
      expect(rec.id).toBe('run-1');
      expect(saveRunImpl).toHaveBeenCalledOnce();
      expect(seenLogs).toContain('local review progress');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('paginates reviews, review comments, and issue comments beyond 100 items', async () => {
    const { octokit } = mockOctokit();
    const listReviews = vi.fn(async ({ page }: { page?: number }) => {
      if ((page ?? 1) === 1) {
        return {
          data: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            user: { login: 'reviewer' },
            state: 'COMMENTED',
            body: `Review ${i + 1}`,
            submitted_at: '2026-06-01T10:00:00Z',
          })),
        };
      }
      return {
        data: [
          {
            id: 201,
            user: { login: 'vor-bot' },
            state: 'COMMENTED',
            body: `${AGENT_REVIEW_MARKER}\n\nPage 2 Vor review`,
            submitted_at: '2026-06-01T12:00:00Z',
          },
        ],
      };
    });
    const listReviewComments = vi.fn(async ({ page }: { page?: number }) => {
      if ((page ?? 1) === 1) {
        return {
          data: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            path: 'src/a.ts',
            line: 1,
            side: 'RIGHT',
            body: `Comment ${i + 1}`,
            user: { login: 'alice' },
            created_at: '2026-06-01T10:00:00Z',
            updated_at: '2026-06-01T10:00:00Z',
            pull_request_review_id: 1,
          })),
        };
      }
      return {
        data: [
          {
            id: 301,
            path: 'src/a.ts',
            line: 2,
            side: 'RIGHT',
            body: 'Page 2 Vor finding',
            user: { login: 'vor-bot' },
            created_at: '2026-06-01T12:00:00Z',
            updated_at: '2026-06-01T12:00:00Z',
            pull_request_review_id: 201,
          },
          {
            id: 302,
            path: 'src/a.ts',
            line: 2,
            side: 'RIGHT',
            body: 'Page 2 reply',
            user: { login: 'driches' },
            created_at: '2026-06-01T12:05:00Z',
            updated_at: '2026-06-01T12:05:00Z',
            in_reply_to_id: 301,
          },
        ],
      };
    });
    const listIssueComments = vi.fn(async ({ page }: { page?: number }) => {
      if ((page ?? 1) === 1) {
        return {
          data: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            body: `Issue comment ${i + 1}`,
            user: { login: 'bob' },
            created_at: '2026-06-01T10:00:00Z',
            updated_at: '2026-06-01T10:00:00Z',
            html_url: `https://github.com/driches/vor/pull/42#issuecomment-${i + 1}`,
          })),
        };
      }
      return {
        data: [
          {
            id: 101,
            body: 'Page 2 issue comment',
            user: { login: 'driches' },
            created_at: '2026-06-01T12:10:00Z',
            updated_at: '2026-06-01T12:10:00Z',
            html_url: 'https://github.com/driches/vor/pull/42#issuecomment-101',
          },
        ],
      };
    });

    const paginatedOctokit = {
      ...octokit,
      rest: {
        ...octokit.rest,
        pulls: {
          ...octokit.rest.pulls,
          listReviews,
          listReviewComments,
        },
        issues: {
          ...octokit.rest.issues,
          listComments: listIssueComments,
        },
      },
      // Extends the minimal Octokit stub above with paginated list mocks.
    } as unknown as Octokit;

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => paginatedOctokit,
    });

    const detail = await service.getPullRequestDetail(42);
    expect(listReviews).toHaveBeenCalledTimes(2);
    expect(listReviewComments).toHaveBeenCalledTimes(2);
    expect(listIssueComments).toHaveBeenCalledTimes(2);
    expect(detail.reviews).toHaveLength(101);
    expect(detail.issueComments).toHaveLength(101);
    const page2Thread = detail.threads.find((t) => t.id === 301);
    expect(page2Thread?.isVorFinding).toBe(true);
    expect(page2Thread?.comments.map((c) => c.id)).toEqual([301, 302]);
  });

  it('populates a detached worktree at headSha when the local repo matches the PR repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-wt-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:driches/vor.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      writeFileSync(join(dir, 'hello.ts'), 'export const hello = "world";\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf-8',
      }).trim();

      const { octokit } = mockOctokit();
      const origGet = octokit.rest.pulls.get;
      // Narrow override on the stubbed Octokit pulls.get method to return the temp repo's HEAD SHA.
      (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
        async (args: { mediaType?: { format?: string } }) => {
          if (args.mediaType?.format === 'diff') return origGet(args as never);
          const base = (await origGet(args as never)) as { data: { head: { sha: string } } };
          return { data: { ...base.data, head: { ...base.data.head, sha } } };
        },
        // Restore Octokit's overloaded get signature after wrapping in vi.fn.
      ) as unknown as typeof origGet;

      let observedWorkspace = '';
      let hadFileDuringReview = false;
      let observedAllowExec: boolean | undefined;
      const runOrchestratorImpl = vi.fn(
        async (input: { workspace_dir: string; allow_workspace_execution?: boolean }) => {
          observedWorkspace = input.workspace_dir;
          observedAllowExec = input.allow_workspace_execution;
          hadFileDuringReview = existsSync(join(input.workspace_dir, 'hello.ts'));
          return {
            comment_count: 0,
            ended: 'summary_posted',
            turns: 1,
            cost_usd: 0,
            dry_run: true,
            kept_comments: [],
          };
        },
      );

      const service = createPrService({
        workspace: dir,
        repoOverride: 'driches/vor',
        githubToken: 'ghp_TestToken123456',
        octokitFactory: () => octokit,
        runOrchestratorImpl,
      });

      // Default untrusted mode must NOT materialize PR code into the workspace.
      await service.runPrReview(42);
      expect(observedAllowExec).toBe(false);
      expect(hadFileDuringReview).toBe(false);
      expect(observedWorkspace).not.toBe(dir);
      expect(existsSync(observedWorkspace)).toBe(false);

      // Explicit trustPrCode enables detached worktree checkout and workspace execution.
      await service.runPrReview(42, { trustPrCode: true });
      expect(observedAllowExec).toBe(true);
      expect(hadFileDuringReview).toBe(true);
      expect(observedWorkspace).not.toBe(dir);
      expect(existsSync(observedWorkspace)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws ReviewSkippedError when runOrchestrator ends with skipped_draft', async () => {
    const { octokit } = mockOctokit();
    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl: vi.fn(async () => ({
        comment_count: 0,
        ended: 'skipped_draft',
        turns: 0,
        cost_usd: 0,
        dry_run: true,
        kept_comments: [],
      })),
    });

    await expect(service.runPrReview(42)).rejects.toThrow(/draft/i);
  });

  it('preserves summary-only findings and submits them even without inline comments', async () => {
    const { octokit, createReview } = mockOctokit();
    const summaryFinding = {
      kind: 'binary' as const,
      scanner: 'image-ocr' as const,
      rule_id: 'ocr:secret',
      file_path: 'docs/screen.png',
      severity: 'critical' as const,
      category: 'security' as const,
      title: 'API key in screenshot',
      description: 'Detected token prefix sk_live_ in PNG image.',
      confidence: 'high' as const,
    };

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl: vi.fn(async () => ({
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0.02,
        dry_run: true,
        kept_comments: [],
        summary_findings: [summaryFinding],
        summary_body: '### Security findings in binary files',
      })),
    });

    const result = await service.runPrReview(42);
    expect(result.findings).toEqual([]);
    expect(result.summaryFindings).toEqual([summaryFinding]);
    expect(result.summaryBody).toContain('binary files');

    const submitted = await service.submitPrReview({
      pullNumber: 42,
      commitId: 'sha123',
      event: 'COMMENT',
      body: '',
      comments: [],
      summaryFindings: [summaryFinding],
    });
    expect(submitted.commentCount).toBe(0);
    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'COMMENT',
        body: expect.stringContaining('API key in screenshot'),
      }),
    );
  });

  it('preserves null current line and stores originalLine separately for outdated threads', async () => {
    const { octokit } = mockOctokit();
    const listReviewComments = vi.fn(async () => ({
      data: [
        {
          id: 901,
          path: 'src/a.ts',
          line: null,
          original_line: 10,
          side: 'RIGHT',
          body: 'Old comment on replaced code',
          user: { login: 'reviewer' },
          created_at: '2026-06-01T10:00:00Z',
          updated_at: '2026-06-01T10:00:00Z',
          html_url: 'https://github.com/driches/vor/pull/42#discussion_r901',
        },
      ],
    }));
    const outdatedOctokit = {
      ...octokit,
      rest: {
        ...octokit.rest,
        pulls: {
          ...octokit.rest.pulls,
          listReviewComments,
        },
      },
      // Extends the minimal Octokit stub with an outdated review comment payload.
    } as unknown as Octokit;

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => outdatedOctokit,
    });

    const detail = await service.getPullRequestDetail(42);
    expect(detail.threads).toHaveLength(1);
    expect(detail.threads[0]).toMatchObject({
      id: 901,
      path: 'src/a.ts',
      line: null,
      originalLine: 10,
      outdated: true,
    });
  });

  it('uses INTERACTIVE_REVIEW_MARKER instead of AGENT_REVIEW_MARKER on human submissions and exposes trustPrCodeDefault', async () => {
    const { octokit, createReview } = mockOctokit();
    const defaultService = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });
    expect(defaultService.getContext().trustPrCodeDefault).toBe(false);

    const trustedService = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      trustPrCode: true,
      octokitFactory: () => octokit,
    });
    expect(trustedService.getContext().trustPrCodeDefault).toBe(true);

    await defaultService.submitPrReview({
      pullNumber: 42,
      commitId: 'sha123',
      event: 'REQUEST_CHANGES',
      body: 'Please address this before merge.',
      comments: [
        {
          severity: 'important',
          file_path: 'src/a.ts',
          line: 10,
          side: 'RIGHT',
          category: 'security',
          title: 'Unsafe input',
          why_it_matters: 'Allows injection.',
          confidence: 'high',
        },
      ],
    });

    const call = createReview.mock.calls[0]?.[0] as { body: string; event: string };
    expect(call.event).toBe('REQUEST_CHANGES');
    expect(call.body).toContain('<!-- vor-interactive-review -->');
    expect(call.body).not.toContain('<!-- driches/vor: agent-review v1 -->');
  });

  it('passes Enterprise API baseUrl and hostname to octokitFactory and execGhToken', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-ghe-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'git@ghe.example.com:acme/widget.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      const { octokit } = mockOctokit();
      const octokitFactory = vi.fn(() => octokit);
      const execGhToken = vi.fn(() => 'ghe-token-123');
      const prevGithub = process.env.GITHUB_TOKEN;
      const prevGh = process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
      try {
        const service = createPrService({
          workspace: dir,
          octokitFactory,
          execGhToken,
        });
        await service.listPullRequests();
        expect(execGhToken).toHaveBeenCalledWith('ghe.example.com');
        expect(octokitFactory).toHaveBeenCalledWith({
          auth: 'ghe-token-123',
          baseUrl: 'https://ghe.example.com/api/v3',
        });
      } finally {
        if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = prevGithub;
        if (prevGh === undefined) delete process.env.GH_TOKEN;
        else process.env.GH_TOKEN = prevGh;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards config_fallback_dir as the original workspace when running isolated PR reviews', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-cfg-fallback-'));
    try {
      const { octokit } = mockOctokit();
      const runOrchestratorImpl = vi.fn(async () => ({
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0,
        dry_run: true,
        kept_comments: [],
      }));
      const service = createPrService({
        workspace: dir,
        repoOverride: 'driches/vor',
        githubToken: 'ghp_TestToken123456',
        configPath: '.vor.local.yml',
        octokitFactory: () => octokit,
        runOrchestratorImpl,
      });

      await service.runPrReview(42);
      expect(runOrchestratorImpl).toHaveBeenCalledWith(
        expect.objectContaining({
          config_path: '.vor.local.yml',
          config_fallback_dir: dir,
          allow_workspace_execution: false,
        }),
      );
      const mockArgs = runOrchestratorImpl.mock.calls.at(0) as
        [{ workspace_dir: string }] | undefined;
      expect(mockArgs?.[0].workspace_dir).not.toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to forward github.com env tokens to non-github.com origin hosts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-pr-gitlab-'));
    const prevGithub = process.env.GITHUB_TOKEN;
    const prevGh = process.env.GH_TOKEN;
    const prevGhHost = process.env.GH_HOST;
    const prevGhEnt = process.env.GH_ENTERPRISE_TOKEN;
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://gitlab.example/org/project.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      process.env.GITHUB_TOKEN = 'ghp_dotcom_secret';
      process.env.GH_TOKEN = 'ghp_dotcom_secret_2';
      delete process.env.GH_HOST;
      delete process.env.GH_ENTERPRISE_TOKEN;
      const octokitFactory = vi.fn(() => mockOctokit().octokit);
      const service = createPrService({
        workspace: dir,
        octokitFactory,
        execGhToken: () => null,
      });

      expect(service.getContext().auth.authenticated).toBe(false);
      await expect(service.listPullRequests()).rejects.toThrow(/gitlab\.example/);
      expect(octokitFactory).not.toHaveBeenCalled();
    } finally {
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithub;
      if (prevGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGh;
      if (prevGhHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = prevGhHost;
      if (prevGhEnt === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
      else process.env.GH_ENTERPRISE_TOKEN = prevGhEnt;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries getPullRequestDetail when head SHA mismatches between metadata and diff', async () => {
    const { octokit } = mockOctokit();
    const origGet = octokit.rest.pulls.get;
    let nonDiffCalls = 0;
    // Simulate a concurrent push observed by the first fetchPRContext/pulls.get pair.
    (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
      async (args: { mediaType?: { format?: string } }) => {
        if (args.mediaType?.format === 'diff') return origGet(args as never);
        const callNum = ++nonDiffCalls;
        const base = (await origGet(args as never)) as {
          data: { head: { sha: string }; base: { sha: string } };
        };
        // Call 1 (fetchPRContext attempt 1) -> sha-1; Call 2 (pulls.get attempt 1) -> sha-2;
        // Calls 3 & 4 (retry) -> both sha-2.
        const sha = callNum === 1 ? 'sha-1111111' : 'sha-2222222';
        return { data: { ...base.data, head: { ...base.data.head, sha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    const detail = await service.getPullRequestDetail(42);
    expect(detail.headSha).toBe('sha-2222222');
    expect(nonDiffCalls).toBe(4);
  });

  it('throws from getPullRequestDetail when metadata and diff still mismatch after retry', async () => {
    const { octokit } = mockOctokit();
    const origGet = octokit.rest.pulls.get;
    let nonDiffCalls = 0;
    (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
      async (args: { mediaType?: { format?: string } }) => {
        if (args.mediaType?.format === 'diff') return origGet(args as never);
        const callNum = ++nonDiffCalls;
        const base = (await origGet(args as never)) as {
          data: { head: { sha: string }; base: { sha: string } };
        };
        const sha = callNum % 2 === 1 ? 'sha-aaaaaaa' : 'sha-bbbbbbb';
        return { data: { ...base.data, head: { ...base.data.head, sha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    await expect(service.getPullRequestDetail(42)).rejects.toThrow(/changed while loading/i);
  });

  it('validates PR head SHA after fetching the diff so mid-diff pushes trigger a retry', async () => {
    const { octokit } = mockOctokit();
    const origGet = octokit.rest.pulls.get;
    const sequence: string[] = [];
    let currentSha = 'sha-1111111';
    (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
      async (args: { mediaType?: { format?: string } }) => {
        if (args.mediaType?.format === 'diff') {
          sequence.push('diff');
          // Simulate a push landing while the diff request is in flight.
          currentSha = 'sha-2222222';
          return origGet(args as never);
        }
        sequence.push(`meta:${currentSha}`);
        const base = (await origGet(args as never)) as {
          data: { head: { sha: string }; base: { sha: string } };
        };
        return { data: { ...base.data, head: { ...base.data.head, sha: currentSha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
    });

    const detail = await service.getPullRequestDetail(42);
    expect(detail.headSha).toBe('sha-2222222');
    expect(octokit.rest.pulls.listReviewComments).toHaveBeenCalledTimes(2);
    expect(sequence).toEqual([
      'meta:sha-1111111',
      'diff',
      'meta:sha-2222222',
      'meta:sha-2222222',
      'diff',
      'meta:sha-2222222',
    ]);
  });

  it('retries runPrReview when a push lands between orchestrator metadata and diff fetch', async () => {
    const { octokit } = mockOctokit();
    const origGet = octokit.rest.pulls.get;
    let currentSha = 'sha-aaaaaaa';
    (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
      async (args: { mediaType?: { format?: string } }) => {
        if (args.mediaType?.format === 'diff') return origGet(args as never);
        const base = (await origGet(args as never)) as {
          data: { head: { sha: string }; base: { sha: string } };
        };
        return { data: { ...base.data, head: { ...base.data.head, sha: currentSha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;

    const runOrchestratorImpl = vi.fn(async () => {
      const attempt = runOrchestratorImpl.mock.calls.length;
      // Attempt 1 sees head_sha=A, but a push to B lands before post-review check.
      if (attempt === 1) {
        currentSha = 'sha-bbbbbbb';
        return {
          comment_count: 0,
          ended: 'summary_posted',
          turns: 1,
          cost_usd: 0.01,
          dry_run: true,
          head_sha: 'sha-aaaaaaa',
          kept_comments: [],
        } satisfies OrchestratorOutput;
      }
      return {
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0.01,
        dry_run: true,
        head_sha: 'sha-bbbbbbb',
        kept_comments: [],
      } satisfies OrchestratorOutput;
    });

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl,
    });

    const review = await service.runPrReview(42, { trustPrCode: false });
    expect(runOrchestratorImpl).toHaveBeenCalledTimes(2);
    expect(review.headSha).toBe('sha-bbbbbbb');
  });

  it('throws from runPrReview when head SHA keeps moving across retry', async () => {
    const { octokit } = mockOctokit();
    const origGet = octokit.rest.pulls.get;
    let currentSha = 'sha-1111111';
    (octokit.rest.pulls as unknown as { get: typeof origGet }).get = vi.fn(
      async (args: { mediaType?: { format?: string } }) => {
        if (args.mediaType?.format === 'diff') return origGet(args as never);
        const base = (await origGet(args as never)) as {
          data: { head: { sha: string }; base: { sha: string } };
        };
        return { data: { ...base.data, head: { ...base.data.head, sha: currentSha } } };
      },
      // Restore Octokit's overloaded get signature after wrapping in vi.fn.
    ) as unknown as typeof origGet;

    const runOrchestratorImpl = vi.fn(async () => {
      const reviewed = currentSha;
      currentSha = currentSha === 'sha-1111111' ? 'sha-2222222' : 'sha-3333333';
      return {
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0.01,
        dry_run: true,
        head_sha: reviewed,
        kept_comments: [],
      } satisfies OrchestratorOutput;
    });

    const service = createPrService({
      repoOverride: 'driches/vor',
      githubToken: 'ghp_TestToken123456',
      octokitFactory: () => octokit,
      runOrchestratorImpl,
    });

    await expect(service.runPrReview(42, { trustPrCode: false })).rejects.toThrow(
      /moved again during review retry/i,
    );
  });
});
