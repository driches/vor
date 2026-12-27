/**
 * Dashboard JSON API — pure request routing, independent of node:http so it can
 * be unit-tested directly. `handleApi` takes a method + path + parsed body and
 * returns a status/payload; server.ts adapts it to req/res.
 *
 * Routes:
 *   GET  /api/runs          → recent run summaries
 *   GET  /api/runs/:id      → one run summary
 *   POST /api/review        → run a review, persist it, return the summary
 *   GET  /api/config        → resolved .vor.yml
 *   GET  /api/architecture  → deterministic repo architecture check summary
 *   GET  /api/references    → configured reference docs catalog & cache stats
 */

import { z } from 'zod';
import { resolveWorkspaceArchitectureConfig } from '../architecture/loader.js';
import { resolveArchitectureSpec } from '../architecture/presets.js';
import { runRepoArchitectureCheck } from '../architecture/repo-scan.js';
import { createOctokit } from '../github/client.js';
import {
  NothingToReviewError,
  ReviewSkippedError,
  runLocalReview as defaultRunLocalReview,
} from '../local/review.js';
import {
  getRun as defaultGetRun,
  listRuns as defaultListRuns,
  saveRun as defaultSaveRun,
} from '../local/store.js';
import { summarizeRun } from '../local/summary.js';
import { loadReferences } from '../references/loader.js';
import { listReferenceCatalog } from '../references/search.js';
import { redact } from '../util/secrets.js';

export interface DashboardDeps {
  runLocalReview: typeof defaultRunLocalReview;
  saveRun: typeof defaultSaveRun;
  listRuns: typeof defaultListRuns;
  getRun: typeof defaultGetRun;
  workspace: string;
}

export function defaultDashboardDeps(workspace: string): DashboardDeps {
  return {
    runLocalReview: defaultRunLocalReview,
    saveRun: defaultSaveRun,
    listRuns: defaultListRuns,
    getRun: defaultGetRun,
    workspace,
  };
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

const safeGitRefSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((ref) => !ref.startsWith('-'), 'Git ref must not start with "-"')
  .refine((ref) => !/[\s\0-\x1f\x7f]/.test(ref), 'Git ref must not contain whitespace or control chars');

const reviewBody = z.object({
  target: z.enum(['auto', 'working-tree', 'range']).optional(),
  base: safeGitRefSchema.optional(),
  head: safeGitRefSchema.optional(),
  model: z.string().min(1).max(128).optional(),
});

function notFound(): ApiResponse {
  return { status: 404, body: { error: 'not_found' } };
}

export async function handleApi(
  method: string,
  pathname: string,
  body: unknown,
  deps: DashboardDeps,
): Promise<ApiResponse> {
  if (method === 'GET' && pathname === '/api/runs') {
    const runs = deps.listRuns(deps.workspace, { limit: 50 }).map(summarizeRun);
    return { status: 200, body: { runs } };
  }

  const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === 'GET' && runMatch) {
    let runId: string;
    try {
      runId = decodeURIComponent(runMatch[1]!);
    } catch {
      return {
        status: 400,
        body: { error: 'invalid_run_id', message: 'Invalid run identifier.' },
      };
    }
    const record = deps.getRun(deps.workspace, runId);
    if (!record) return notFound();
    return { status: 200, body: summarizeRun(record) };
  }

  if (method === 'GET' && pathname === '/api/config') {
    const resolved = resolveWorkspaceArchitectureConfig({
      workspaceDir: deps.workspace,
      strict: false,
    });
    return {
      status: 200,
      body: { ...resolved.reviewConfig, architecture: resolved.architecture },
    };
  }

  if (method === 'GET' && pathname === '/api/architecture') {
    try {
      const resolved = resolveWorkspaceArchitectureConfig({
        workspaceDir: deps.workspace,
        strict: false,
      });
      if (!resolved.architecture.enabled) {
        return { status: 200, body: { enabled: false } };
      }
      const spec = resolveArchitectureSpec(resolved.architecture);
      const result = await runRepoArchitectureCheck({
        workspaceDir: deps.workspace,
        spec,
        excludePaths: resolved.reviewConfig.exclude.paths,
        ignoreFilePath: resolved.reviewConfig.security.ignore_file,
      });
      const { all_fingerprints: _omitted, ...summary } = result;
      void _omitted;
      return { status: 200, body: { enabled: true, ...summary } };
    } catch (err) {
      return {
        status: 500,
        body: { error: 'architecture_failed', message: redact((err as Error).message) },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/references') {
    try {
      const resolved = resolveWorkspaceArchitectureConfig({
        workspaceDir: deps.workspace,
        strict: false,
      });
      if (!resolved.reviewConfig.references.enabled) {
        return { status: 200, body: { enabled: false, docs: [] } };
      }
      const token = process.env.GITHUB_TOKEN?.trim();
      const octokit = token ? createOctokit({ auth: token }) : undefined;
      const corpus = await loadReferences({
        config: resolved.reviewConfig.references,
        workspaceDir: deps.workspace,
        ...(octokit ? { octokit } : {}),
        forceRefresh: false,
      });
      return {
        status: 200,
        body: {
          enabled: true,
          corpus_digest: corpus.corpus_digest,
          total_inline_bytes: corpus.total_inline_bytes,
          total_bytes: corpus.total_bytes,
          cache_dir: corpus.cache_dir,
          cache_stats: corpus.cache_stats,
          warnings: corpus.warnings,
          docs: listReferenceCatalog(corpus),
        },
      };
    } catch (err) {
      return {
        status: 500,
        body: { error: 'references_failed', message: redact((err as Error).message) },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/review') {
    const parsed = reviewBody.safeParse(body ?? {});
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_request', detail: parsed.error.issues } };
    }
    try {
      const record = await deps.runLocalReview({
        workspace: deps.workspace,
        target: parsed.data.target ?? 'auto',
        ...(parsed.data.base !== undefined ? { base: parsed.data.base } : {}),
        ...(parsed.data.head !== undefined ? { head: parsed.data.head } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
      });
      deps.saveRun(record);
      return { status: 200, body: summarizeRun(record) };
    } catch (err) {
      if (err instanceof NothingToReviewError) {
        return { status: 422, body: { error: 'nothing_to_review', message: err.message } };
      }
      if (err instanceof ReviewSkippedError) {
        return { status: 400, body: { error: 'no_api_key', message: err.message } };
      }
      return {
        status: 500,
        body: { error: 'review_failed', message: redact((err as Error).message) },
      };
    }
  }

  return notFound();
}
