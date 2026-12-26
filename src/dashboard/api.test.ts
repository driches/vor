import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrService } from '../local/pr-service.js';
import type { LocalRunRecord } from '../local/types.js';
import { NothingToReviewError, ReviewSkippedError } from '../local/review.js';
import { handleApi, type DashboardDeps, type ReviewJob } from './api.js';

function record(id: string): LocalRunRecord {
  return {
    id,
    timestamp: '2026-06-07T00:00:00.000Z',
    target: 'range',
    base: { ref: 'origin/main', sha: 'a'.repeat(40) },
    head: { ref: 'HEAD', sha: 'b'.repeat(40) },
    workspace: '/ws',
    project_slug: 'ws-1234abcd',
    config_path: '.vor.yml',
    files: 2,
    additions: 5,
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
}

function deps(overrides: Partial<DashboardDeps> = {}): DashboardDeps {
  return {
    runLocalReview: vi.fn(async () => record('new')),
    saveRun: vi.fn(() => '/p'),
    listRuns: vi.fn(() => [record('r1')]),
    getRun: vi.fn((_ws: string, id: string) => (id === 'r1' ? record('r1') : null)),
    workspace: '/ws',
    ...overrides,
  };
}

describe('dashboard API', () => {
  it('lists runs', async () => {
    const res = await handleApi('GET', '/api/runs', undefined, deps());
    expect(res.status).toBe(200);
    expect((res.body as { runs: unknown[] }).runs).toHaveLength(1);
  });

  it('gets a run and 404s on a missing one', async () => {
    expect((await handleApi('GET', '/api/runs/r1', undefined, deps())).status).toBe(200);
    expect((await handleApi('GET', '/api/runs/nope', undefined, deps())).status).toBe(404);
  });

  it('preserves multi-file architecture remediation in summarized run findings', async () => {
    const base = record('rem-1');
    const recWithRemediation: LocalRunRecord = {
      ...base,
      result: {
        ...base.result,
        comment_count: 1,
        kept_comments: [
          {
            severity: 'important',
            file_path: 'src/domain/order.ts',
            line: 12,
            side: 'RIGHT',
            category: 'architecture',
            title: 'Domain leaks infrastructure',
            why_it_matters: 'Direct DB client import couples business logic.',
            remediation: 'Extract OrderPort in domain/ and move adapter to infra/.',
            confidence: 'high',
          },
        ],
      },
    };
    const d = deps({
      getRun: vi.fn((_ws: string, id: string) => (id === 'rem-1' ? recWithRemediation : null)),
    });
    const res = await handleApi('GET', '/api/runs/rem-1', undefined, d);
    expect(res.status).toBe(200);
    expect((res.body as { findings: Array<{ remediation?: string }> }).findings[0]?.remediation).toBe(
      'Extract OrderPort in domain/ and move adapter to infra/.',
    );
  });

  it('runs a review on POST and persists it', async () => {
    const d = deps();
    const res = await handleApi('POST', '/api/review', { target: 'auto' }, d);
    expect(res.status).toBe(200);
    expect(d.runLocalReview).toHaveBeenCalledOnce();
    expect(d.saveRun).toHaveBeenCalledOnce();
  });

  it('rejects an invalid review body', async () => {
    const res = await handleApi('POST', '/api/review', { target: 'bogus' }, deps());
    expect(res.status).toBe(400);
  });

  it('maps NothingToReviewError to 422', async () => {
    const d = deps({
      runLocalReview: vi.fn(async () => {
        throw new NothingToReviewError('clean');
      }),
    });
    const res = await handleApi('POST', '/api/review', {}, d);
    expect(res.status).toBe(422);
  });

  it('maps ReviewSkippedError to 400 no_api_key', async () => {
    const d = deps({
      runLocalReview: vi.fn(async () => {
        throw new ReviewSkippedError('no key');
      }),
    });
    const res = await handleApi('POST', '/api/review', {}, d);
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe('no_api_key');
  });

  it('404s unknown routes', async () => {
    expect((await handleApi('GET', '/api/whatever', undefined, deps())).status).toBe(404);
  });

  it('merges external .vor/architecture.yml in GET /api/config', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-dash-cfg-'));
    try {
      mkdirSync(join(ws, '.vor'), { recursive: true });
      writeFileSync(join(ws, '.vor/architecture.yml'), 'preset: clean\nseverity: critical\n');
      const res = await handleApi('GET', '/api/config', undefined, deps({ workspace: ws }));
      expect(res.status).toBe(200);
      const body = res.body as { architecture: { enabled: boolean; preset: string; severity: string } };
      expect(body.architecture.enabled).toBe(true);
      expect(body.architecture.preset).toBe('clean');
      expect(body.architecture.severity).toBe('critical');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('returns empty prs gracefully when GitHub auth or repo is missing', async () => {
    const prService = {
      getContext: () => ({
        workspace: '/ws',
        repo: null,
        auth: { authenticated: false, source: null },
      }),
      getLocalWorkspaceStatus: () => ({
        branch: 'main',
        headSha: 'abc',
        dirty: false,
        files: [],
        additions: 0,
        deletions: 0,
      }),
    } as unknown as PrService;

    const ctxRes = await handleApi('GET', '/api/context', undefined, deps({ prService }));
    expect(ctxRes.status).toBe(200);
    expect((ctxRes.body as { localStatus: { branch: string } }).localStatus.branch).toBe('main');

    const prsRes = await handleApi('GET', '/api/prs', undefined, deps({ prService }));
    expect(prsRes.status).toBe(200);
    expect((prsRes.body as { prs: unknown[] }).prs).toEqual([]);
  });

  it('serves PR list, detail, async review job, submit, reply, and comment routes', async () => {
    const jobs = new Map<string, ReviewJob>();
    const prService = {
      getContext: () => ({
        workspace: '/ws',
        repo: { owner: 'driches', repo: 'vor' },
        auth: { authenticated: true, source: 'GITHUB_TOKEN' as const },
      }),
      getLocalWorkspaceStatus: () => ({
        branch: 'feat/tui',
        headSha: 'abc',
        dirty: true,
        files: [],
        additions: 2,
        deletions: 1,
      }),
      listPullRequests: vi.fn(async () => [{ number: 5, title: 'Demo PR' }]),
      getPullRequestDetail: vi.fn(async () => ({ number: 5, title: 'Demo PR', files: [] })),
      runPrReview: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        pullNumber: 5,
        headSha: 'sha',
        ranAt: '2026-06-07T00:00:00.000Z',
        ended: 'summary_posted',
        turns: 2,
        costUsd: 0.01,
        findings: [],
        logs: [],
      })),
      submitPrReview: vi.fn(async () => ({ reviewId: 99, commentCount: 0 })),
      replyToReviewThread: vi.fn(async () => ({ id: 12, body: 'reply' })),
      postIssueComment: vi.fn(async () => ({ id: 34, body: 'comment' })),
    } as unknown as PrService;

    const d = deps({ prService, jobs });

    const listRes = await handleApi(
      'GET',
      '/api/prs',
      undefined,
      d,
      new URLSearchParams('state=all&limit=10'),
    );
    expect(listRes.status).toBe(200);
    expect((listRes.body as { prs: Array<{ number: number }> }).prs[0]?.number).toBe(5);

    const detailRes = await handleApi('GET', '/api/prs/5', undefined, d);
    expect(detailRes.status).toBe(200);

    const asyncRes = await handleApi('POST', '/api/prs/5/review', { async: true }, d);
    expect(asyncRes.status).toBe(202);
    const jobId = (asyncRes.body as { jobId: string }).jobId;
    await new Promise((r) => setTimeout(r, 20));
    const jobRes = await handleApi('GET', `/api/jobs/${jobId}`, undefined, d);
    expect(jobRes.status).toBe(200);
    expect((jobRes.body as ReviewJob).status).toBe('done');

    const submitRes = await handleApi(
      'POST',
      '/api/prs/5/submit',
      { commitId: 'sha', event: 'APPROVE', body: 'LGTM', comments: [] },
      d,
    );
    expect(submitRes.status).toBe(200);

    const replyRes = await handleApi(
      'POST',
      '/api/prs/5/threads/10/reply',
      { body: 'Fixed!' },
      d,
    );
    expect(replyRes.status).toBe(200);

    const commentRes = await handleApi('POST', '/api/prs/5/comments', { body: 'Note' }, d);
    expect(commentRes.status).toBe(200);
  });
});
