import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalDashboardDeps } from '../composition/workbench.js';
import type { LocalRunRecord } from '../local/types.js';
import type { PrService } from '../ports/pr-workbench.js';
import { NothingToReviewError, ReviewSkippedError } from '../util/errors.js';
import { _clearRegisteredSecrets, registerSecret } from '../util/secrets.js';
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

  it('rejects leading-dash git refs in POST /api/review', async () => {
    const baseRes = await handleApi('POST', '/api/review', { base: '--output=/tmp/x' }, deps());
    expect(baseRes.status).toBe(400);
    const headRes = await handleApi('POST', '/api/review', { head: '-v' }, deps());
    expect(headRes.status).toBe(400);
  });

  it('returns 400 on malformed percent-encoding in /api/runs/:id and /api/jobs/:id', async () => {
    const runRes = await handleApi('GET', '/api/runs/%E0%A4%A', undefined, deps());
    expect(runRes.status).toBe(400);
    expect((runRes.body as { error: string }).error).toBe('invalid_run_id');

    const jobRes = await handleApi('GET', '/api/jobs/%E0%A4%A', undefined, deps());
    expect(jobRes.status).toBe(400);
    expect((jobRes.body as { error: string }).error).toBe('invalid_job_id');
  });

  it('redacts registered secrets from error responses', async () => {
    const secret = 'sk-super-secret-value-987654321';
    registerSecret(secret);
    try {
      const d = deps({
        runLocalReview: vi.fn(async () => {
          throw new Error(`upstream failed with ${secret}`);
        }),
      });
      const res = await handleApi('POST', '/api/review', {}, d);
      expect(res.status).toBe(500);
      expect((res.body as { message: string }).message).not.toContain(secret);
      expect((res.body as { message: string }).message).toContain('***');
    } finally {
      _clearRegisteredSecrets();
    }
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
    // Partial stub implements only the methods exercised by /api/context and /api/prs.
    const prService = {
      getContext: () => ({
        workspace: '/ws',
        repo: null,
        auth: { authenticated: false, source: null },
        trustPrCodeDefault: false,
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
    expect((ctxRes.body as { trustPrCodeDefault: boolean }).trustPrCodeDefault).toBe(false);

    const trustedCtxRes = await handleApi(
      'GET',
      '/api/context',
      undefined,
      deps({ prService, trustPrCode: true }),
    );
    expect((trustedCtxRes.body as { trustPrCodeDefault: boolean }).trustPrCodeDefault).toBe(true);

    const prsRes = await handleApi('GET', '/api/prs', undefined, deps({ prService }));
    expect(prsRes.status).toBe(200);
    expect((prsRes.body as { prs: unknown[] }).prs).toEqual([]);
  });

  it('serves PR list, detail, async review job, submit, reply, and comment routes', async () => {
    const jobs = new Map<string, ReviewJob>();
    // Partial stub omits unrelated local-workspace methods not hit by these routes.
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
        summaryFindings: [],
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

  it('forwards trustPrCode, returns skipped_draft error code, and validates summaryFindings', async () => {
    const runPrReview = vi
      .fn()
      .mockRejectedValueOnce(new ReviewSkippedError('Review skipped: PR #5 is a draft.'));
    const submitPrReview = vi.fn(async () => ({ reviewId: 101, commentCount: 0 }));
    // Partial stub implements only the methods exercised by /review and /submit.
    const prService = {
      runPrReview,
      submitPrReview,
    } as unknown as PrService;

    const d = deps({ prService });
    const draftRes = await handleApi('POST', '/api/prs/5/review', { trustPrCode: true }, d);
    expect(runPrReview).toHaveBeenCalledWith(5, expect.objectContaining({ trustPrCode: true }));
    expect(draftRes.status).toBe(400);
    expect((draftRes.body as { error: string }).error).toBe('skipped_draft');

    const summaryFinding = {
      kind: 'binary' as const,
      scanner: 'image-ocr' as const,
      rule_id: 'ocr:secret',
      file_path: 'docs/screen.png',
      severity: 'critical' as const,
      category: 'security' as const,
      title: 'Secret in screenshot',
      description: 'Found token in image.',
      confidence: 'high' as const,
    };
    const submitRes = await handleApi(
      'POST',
      '/api/prs/5/submit',
      {
        commitId: 'sha',
        event: 'COMMENT',
        body: '',
        comments: [],
        summaryFindings: [summaryFinding],
      },
      d,
    );
    expect(submitRes.status).toBe(200);
    expect(submitPrReview).toHaveBeenCalledWith(
      expect.objectContaining({ summaryFindings: [summaryFinding] }),
    );
  });

  it('serves GET /api/architecture (disabled and enabled without all_fingerprints)', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-dash-arch-'));
    try {
      const disabled = await handleApi(
        'GET',
        '/api/architecture',
        undefined,
        deps({ workspace: ws }),
      );
      expect(disabled.status).toBe(200);
      expect(disabled.body).toEqual({ enabled: false });

      mkdirSync(join(ws, 'src/domain'), { recursive: true });
      mkdirSync(join(ws, 'src/adapters/out'), { recursive: true });
      writeFileSync(join(ws, 'src/adapters/out/db.ts'), 'export const db = {};\n');
      writeFileSync(
        join(ws, 'src/domain/order.ts'),
        "import { db } from '../adapters/out/db';\nexport const x = db;\n",
      );
      writeFileSync(join(ws, '.vor.yml'), 'architecture:\n  enabled: true\n  preset: hexagonal\n');

      const enabled = await handleApi(
        'GET',
        '/api/architecture',
        undefined,
        deps({ workspace: ws }),
      );
      expect(enabled.status).toBe(200);
      const body = enabled.body as {
        enabled: boolean;
        passed: boolean;
        violations: Array<{ rule_id: string }>;
      };
      expect(body.enabled).toBe(true);
      expect(body.passed).toBe(false);
      expect(body.violations[0]?.rule_id).toBe('arch:layer:domain-to-adapters_out');
      expect(body).not.toHaveProperty('all_fingerprints');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('serves GET /api/references (disabled and enabled) and surfaces arch/ref counts on /api/runs', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-dash-refs-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'vor-dash-refcache-'));
    try {
      const disabled = await handleApi(
        'GET',
        '/api/references',
        undefined,
        deps({ workspace: ws }),
      );
      expect(disabled.status).toBe(200);
      expect(disabled.body).toEqual({ enabled: false, docs: [] });

      mkdirSync(join(ws, 'docs'), { recursive: true });
      writeFileSync(join(ws, 'docs/std.md'), '# Standard\nAlways validate inputs.\n');
      writeFileSync(
        join(ws, '.vor.yml'),
        `references:\n  enabled: true\n  sources:\n    - docs/std.md\n  cache:\n    dir: "${cacheDir}"\n`,
      );

      const enabled = await handleApi(
        'GET',
        '/api/references',
        undefined,
        deps({
          workspace: ws,
          ...(createLocalDashboardDeps(ws).loadReferences
            ? { loadReferences: createLocalDashboardDeps(ws).loadReferences }
            : {}),
        }),
      );
      expect(enabled.status).toBe(200);
      const body = enabled.body as {
        enabled: boolean;
        docs: Array<{ id: string }>;
        cache_stats: { misses: number };
      };
      expect(body.enabled).toBe(true);
      expect(body.docs.map((d) => d.id)).toEqual(['docs/std.md']);
      expect(body.cache_stats.misses).toBe(1);

      const baseRec = record('arch-ref-1');
      const richRec: LocalRunRecord = {
        ...baseRec,
        result: {
          ...baseRec.result,
          kept_comments: [
            {
              severity: 'important',
              file_path: 'src/domain/a.ts',
              line: 1,
              side: 'RIGHT',
              category: 'architecture',
              title: 'Layer breach',
              why_it_matters: 'Violates hexagonal core.',
              confidence: 'high',
            },
          ],
          telemetry: {
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_creation_tokens: 0,
              cache_creation_1h_tokens: 0,
              cache_read_tokens: 0,
              cost_usd: 0.001,
            },
            tool_calls: {
              total: 1,
              by_tool: { read_reference_doc: 1 },
              reference_doc_reads: ['docs/std.md'],
            },
          },
        },
      };
      const runsRes = await handleApi(
        'GET',
        '/api/runs',
        undefined,
        deps({ workspace: ws, listRuns: vi.fn(() => [richRec]) }),
      );
      const firstRun = (
        runsRes.body as {
          runs: Array<{ architecture_findings?: number; reference_docs_read?: number }>;
        }
      ).runs[0];
      expect(firstRun?.architecture_findings).toBe(1);
      expect(firstRun?.reference_docs_read).toBe(1);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('rejects malformed percent-encoding, unsafe git refs, and redacts secrets in 500s', async () => {
    const badRunId = await handleApi('GET', '/api/runs/%E0%A4%A', undefined, deps());
    expect(badRunId.status).toBe(400);

    const badJobId = await handleApi('GET', '/api/jobs/%E0%A4%A', undefined, deps());
    expect(badJobId.status).toBe(400);

    const badRef = await handleApi(
      'POST',
      '/api/review',
      { target: 'range', base: '--output=/tmp/pwn' },
      deps(),
    );
    expect(badRef.status).toBe(400);

    const { registerSecret } = await import('../util/secrets.js');
    const secret = 'sk-ant-dashboard-redact-test-123456789';
    registerSecret(secret);
    const leaked = await handleApi(
      'POST',
      '/api/review',
      {},
      deps({
        runLocalReview: vi.fn(async () => {
          throw new Error(`upstream failed with ${secret}`);
        }),
      }),
    );
    expect(leaked.status).toBe(500);
    expect((leaked.body as { message: string }).message).not.toContain(secret);
  });
});
