import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalRunRecord } from '../local/types.js';
import { NothingToReviewError, ReviewSkippedError } from '../local/review.js';
import { _clearRegisteredSecrets, registerSecret } from '../util/secrets.js';
import { handleApi, type DashboardDeps } from './api.js';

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

  it('returns 400 on malformed percent-encoding in GET /api/runs/:id', async () => {
    const res = await handleApi('GET', '/api/runs/%E0%A4%A', undefined, deps());
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe('invalid_run_id');
  });

  it('redacts registered secrets from 500 error responses', async () => {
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

  it('serves GET /api/architecture (disabled and enabled without all_fingerprints)', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-dash-arch-'));
    try {
      const disabled = await handleApi('GET', '/api/architecture', undefined, deps({ workspace: ws }));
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

      const enabled = await handleApi('GET', '/api/architecture', undefined, deps({ workspace: ws }));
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
      const disabled = await handleApi('GET', '/api/references', undefined, deps({ workspace: ws }));
      expect(disabled.status).toBe(200);
      expect(disabled.body).toEqual({ enabled: false, docs: [] });

      mkdirSync(join(ws, 'docs'), { recursive: true });
      writeFileSync(join(ws, 'docs/std.md'), '# Standard\nAlways validate inputs.\n');
      writeFileSync(
        join(ws, '.vor.yml'),
        `references:\n  enabled: true\n  sources:\n    - docs/std.md\n  cache:\n    dir: "${cacheDir}"\n`,
      );

      const enabled = await handleApi('GET', '/api/references', undefined, deps({ workspace: ws }));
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
      const firstRun = (runsRes.body as { runs: Array<{ architecture_findings?: number; reference_docs_read?: number }> }).runs[0];
      expect(firstRun?.architecture_findings).toBe(1);
      expect(firstRun?.reference_docs_read).toBe(1);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
