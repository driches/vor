/**
 * Dashboard JSON API — pure request routing, independent of node:http so it can
 * be unit-tested directly. `handleApi` takes a method + path + parsed body and
 * returns a status/payload; server.ts adapts it to req/res.
 *
 * Routes:
 *   GET  /api/context                       → repo/auth context + local status
 *   GET  /api/local/status                  → local branch & working-tree diff
 *   GET  /api/runs                          → recent run summaries
 *   GET  /api/runs/:id                      → one run summary
 *   POST /api/review                        → run a local review (sync or async job)
 *   GET  /api/config                        → resolved .vor.yml
 *   GET  /api/architecture                  → deterministic repo architecture check summary
 *   GET  /api/references                    → configured reference docs catalog & cache stats
 *   GET  /api/prs                           → list GitHub pull requests
 *   GET  /api/prs/:number                   → PR detail (files, diffs, threads, reviews)
 *   POST /api/prs/:number/review            → run Vor review on PR (sync or async job)
 *   POST /api/prs/:number/submit            → submit review + selected inline/summary findings
 *   POST /api/prs/:number/threads/:id/reply → reply to a review thread
 *   POST /api/prs/:number/comments          → post a general PR comment
 *   GET  /api/jobs/:id                      → poll async review job status & logs
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveWorkspaceArchitectureConfig } from '../architecture/loader.js';
import { resolveArchitectureSpec } from '../architecture/presets.js';
import { runRepoArchitectureCheck } from '../architecture/repo-scan.js';
import type { LocalReviewOptions, LocalRunRecord } from '../local/types.js';
import { summarizeRun, type RunSummary } from '../local/summary.js';
import type {
  LoadDashboardReferencesPort,
  PrReviewResult,
  PrService,
  PrStateFilter,
  ReviewLogEntry,
} from '../ports/pr-workbench.js';
import type { WorkspaceResolveLoader } from '../ports/runtime.js';
import { CATEGORIES, type PostedComment, type SummaryOnlyFinding } from '../types.js';
import { NothingToReviewError, ReviewSkippedError } from '../util/errors.js';
import { redact } from '../util/secrets.js';

export type ReviewJob =
  | {
      id: string;
      kind: 'local' | 'pr';
      target: string;
      status: 'running';
      startedAt: string;
      logs: ReviewLogEntry[];
    }
  | {
      id: string;
      kind: 'local';
      target: string;
      status: 'done';
      startedAt: string;
      finishedAt: string;
      logs: ReviewLogEntry[];
      result: RunSummary;
    }
  | {
      id: string;
      kind: 'pr';
      target: string;
      status: 'done';
      startedAt: string;
      finishedAt: string;
      logs: ReviewLogEntry[];
      result: PrReviewResult;
    }
  | {
      id: string;
      kind: 'local' | 'pr';
      target: string;
      status: 'error';
      startedAt: string;
      finishedAt: string;
      logs: ReviewLogEntry[];
      error: string;
      code?: string;
    };

export interface DashboardDeps {
  runLocalReview: (opts?: LocalReviewOptions) => Promise<LocalRunRecord>;
  saveRun: (record: LocalRunRecord) => string;
  listRuns: (workspace: string, opts?: { limit?: number }) => LocalRunRecord[];
  getRun: (workspace: string, id: string) => LocalRunRecord | null;
  workspace: string;
  workspaceResolveLoader?: WorkspaceResolveLoader;
  prService?: PrService;
  loadReferences?: LoadDashboardReferencesPort;
  jobs?: Map<string, ReviewJob>;
  trustPrCode?: boolean;
}

const MAX_JOBS = 50;
export interface ApiResponse {
  status: number;
  body: unknown;
}

const providerSchema = z.enum(['anthropic', 'openai', 'ollama']);

const safeGitRefSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((ref) => !ref.startsWith('-'), 'Git ref must not start with "-"')
  .refine(
    (ref) => !/[\s\0-\x1f\x7f]/.test(ref),
    'Git ref must not contain whitespace or control chars',
  );

const reviewBody = z.object({
  target: z.enum(['auto', 'working-tree', 'range']).optional(),
  base: safeGitRefSchema.optional(),
  head: safeGitRefSchema.optional(),
  model: z.string().min(1).max(128).optional(),
  provider: providerSchema.optional(),
  ollamaHost: z.string().optional(),
  async: z.boolean().optional(),
});

const prReviewBody = z.object({
  model: z.string().min(1).max(128).optional(),
  provider: providerSchema.optional(),
  ollamaHost: z.string().optional(),
  maxTurns: z.number().int().positive().max(100).optional(),
  trustPrCode: z.boolean().optional(),
  async: z.boolean().optional(),
});

const scannerIdSchema = z.enum([
  'dependency-cve',
  'secrets',
  'sast',
  'container-cve',
  'coverage-delta',
  'debris',
  'migration-safety',
  'dependency-hygiene',
  'conventions',
  'image-ocr',
  'architecture',
]);

const summaryFindingSchema = z.object({
  kind: z.enum(['binary', 'unanchored_rename']),
  scanner: scannerIdSchema,
  rule_id: z.string().min(1),
  file_path: z.string().min(1),
  line: z.number().int().positive().optional(),
  severity: z.enum(['critical', 'important', 'minor', 'nit']),
  category: z.enum(CATEGORIES),
  title: z.string().min(1),
  description: z.string().min(1),
  confidence: z.enum(['high', 'medium', 'low']),
});

const findingSchema = z.object({
  severity: z.enum(['critical', 'important', 'minor', 'nit']),
  file_path: z.string().min(1),
  line: z.number().int().positive(),
  start_line: z.number().int().positive().optional(),
  side: z.enum(['LEFT', 'RIGHT']),
  category: z.enum(CATEGORIES),
  title: z.string().min(1),
  why_it_matters: z.string().min(1),
  suggestion: z.string().optional(),
  remediation: z.string().optional(),
  confidence: z.enum(['high', 'medium', 'low']),
  source: z
    .union([
      z.object({ kind: z.literal('agent'), model: z.string() }),
      z.object({
        kind: z.literal('scanner'),
        scanner: z.enum([
          'dependency-cve',
          'secrets',
          'sast',
          'container-cve',
          'coverage-delta',
          'debris',
          'migration-safety',
          'dependency-hygiene',
          'conventions',
          'image-ocr',
          'architecture',
        ]),
        rule_id: z.string().optional(),
        cve_id: z.string().optional(),
        ghsa_id: z.string().optional(),
      }),
    ])
    .optional(),
});

const submitBody = z.object({
  commitId: z.string().min(1),
  event: z.enum(['APPROVE', 'COMMENT', 'REQUEST_CHANGES']),
  body: z.string(),
  comments: z.array(findingSchema),
  summaryFindings: z.array(summaryFindingSchema).optional(),
});

const commentBody = z.object({
  body: z.string().trim().min(1),
});

function notFound(): ApiResponse {
  return { status: 404, body: { error: 'not_found' } };
}

function prServiceUnavailable(): ApiResponse {
  return {
    status: 503,
    body: { error: 'pr_service_unavailable', message: 'PR workbench service is not configured.' },
  };
}

function getOrCreateJobs(deps: DashboardDeps): Map<string, ReviewJob> {
  if (deps.jobs) return deps.jobs;
  const fallback = new Map<string, ReviewJob>();
  deps.jobs = fallback;
  return fallback;
}

function recordJob(jobs: Map<string, ReviewJob>, job: ReviewJob): void {
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value;
    if (oldest === undefined) break;
    jobs.delete(oldest);
  }
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function skippedErrorCode(err: Error): string {
  if (/draft/i.test(err.message)) return 'skipped_draft';
  if (/api key/i.test(err.message)) return 'no_api_key';
  return 'review_skipped';
}

function errorStatusForPr(err: Error): number {
  if (err instanceof ReviewSkippedError) return 400;
  if (/No GitHub (repository|token)/i.test(err.message)) return 400;
  return 500;
}

export async function handleApi(
  method: string,
  pathname: string,
  body: unknown,
  deps: DashboardDeps,
  searchParams?: URLSearchParams,
): Promise<ApiResponse> {
  const prService = deps.prService;
  const jobs = getOrCreateJobs(deps);

  if (method === 'GET' && pathname === '/api/context') {
    if (!prService) return prServiceUnavailable();
    const context = prService.getContext();
    return {
      status: 200,
      body: {
        ...context,
        trustPrCodeDefault: Boolean(deps.trustPrCode ?? context.trustPrCodeDefault),
        localStatus: prService.getLocalWorkspaceStatus(),
      },
    };
  }

  if (method === 'GET' && pathname === '/api/local/status') {
    if (!prService) return prServiceUnavailable();
    return { status: 200, body: prService.getLocalWorkspaceStatus() };
  }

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
      /* malformed percent-encoding */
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

  const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobMatch) {
    let jobId: string;
    try {
      jobId = decodeURIComponent(jobMatch[1]!);
    } catch {
      /* malformed percent-encoding */
      return {
        status: 400,
        body: { error: 'invalid_job_id', message: 'Invalid job identifier.' },
      };
    }
    const job = jobs.get(jobId);
    if (!job) return notFound();
    return { status: 200, body: job };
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
        ...(deps.workspaceResolveLoader
          ? { workspaceResolveLoader: deps.workspaceResolveLoader }
          : {}),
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
      if (!deps.loadReferences) {
        return {
          status: 503,
          body: {
            error: 'references_unavailable',
            message: 'Reference loader is not configured.',
          },
        };
      }
      const payload = await deps.loadReferences({
        workspaceDir: deps.workspace,
        config: resolved.reviewConfig.references,
      });
      return { status: 200, body: payload };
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
    if (parsed.data.async) {
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      const logs: ReviewLogEntry[] = [];
      recordJob(jobs, {
        id,
        kind: 'local',
        target: parsed.data.target ?? 'auto',
        status: 'running',
        startedAt,
        logs,
      });
      const runAsync = prService
        ? prService.runLocalWorkspaceReview({
            target: parsed.data.target ?? 'auto',
            ...(parsed.data.base !== undefined ? { base: parsed.data.base } : {}),
            ...(parsed.data.head !== undefined ? { head: parsed.data.head } : {}),
            ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
            ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
            ...(parsed.data.ollamaHost !== undefined ? { ollamaHost: parsed.data.ollamaHost } : {}),
            save: true,
            onLog: (entry) => logs.push(entry),
          })
        : deps
            .runLocalReview({
              workspace: deps.workspace,
              target: parsed.data.target ?? 'auto',
              ...(parsed.data.base !== undefined ? { base: parsed.data.base } : {}),
              ...(parsed.data.head !== undefined ? { head: parsed.data.head } : {}),
              ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
              ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
              ...(parsed.data.ollamaHost !== undefined
                ? { ollamaHost: parsed.data.ollamaHost }
                : {}),
            })
            .then((rec) => {
              deps.saveRun(rec);
              return rec;
            });
      void runAsync
        .then((record) => {
          recordJob(jobs, {
            id,
            kind: 'local',
            target: parsed.data.target ?? 'auto',
            status: 'done',
            startedAt,
            finishedAt: new Date().toISOString(),
            logs,
            result: summarizeRun(record),
          });
        })
        .catch((err: Error) => {
          recordJob(jobs, {
            id,
            kind: 'local',
            target: parsed.data.target ?? 'auto',
            status: 'error',
            startedAt,
            finishedAt: new Date().toISOString(),
            logs,
            error: redact(err.message),
            code:
              err instanceof NothingToReviewError
                ? 'nothing_to_review'
                : err instanceof ReviewSkippedError
                  ? 'no_api_key'
                  : 'review_failed',
          });
        });
      return { status: 202, body: { jobId: id } };
    }

    try {
      const record = await deps.runLocalReview({
        workspace: deps.workspace,
        target: parsed.data.target ?? 'auto',
        ...(parsed.data.base !== undefined ? { base: parsed.data.base } : {}),
        ...(parsed.data.head !== undefined ? { head: parsed.data.head } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
        ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
        ...(parsed.data.ollamaHost !== undefined ? { ollamaHost: parsed.data.ollamaHost } : {}),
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

  if (method === 'GET' && pathname === '/api/prs') {
    if (!prService) return prServiceUnavailable();
    const ctx = prService.getContext();
    if (!ctx.repo || !ctx.auth.authenticated) {
      return {
        status: 200,
        body: {
          repo: ctx.repo,
          authenticated: ctx.auth.authenticated,
          authSource: ctx.auth.source,
          prs: [],
        },
      };
    }
    const rawState = searchParams?.get('state') ?? 'open';
    const state: PrStateFilter =
      rawState === 'closed' || rawState === 'all' ? rawState : 'open';
    const rawLimit = searchParams?.get('limit');
    const limit = rawLimit ? (parsePositiveInt(rawLimit) ?? 30) : 30;
    try {
      const prs = await prService.listPullRequests({ state, limit });
      return {
        status: 200,
        body: {
          repo: ctx.repo,
          authenticated: true,
          authSource: ctx.auth.source,
          prs,
        },
      };
    } catch (err) {
      return {
        status: errorStatusForPr(err as Error),
        body: { error: 'prs_list_failed', message: redact((err as Error).message) },
      };
    }
  }

  const prDetailMatch = pathname.match(/^\/api\/prs\/([^/]+)$/);
  if (method === 'GET' && prDetailMatch) {
    if (!prService) return prServiceUnavailable();
    const pullNumber = parsePositiveInt(prDetailMatch[1]!);
    if (!pullNumber) {
      return { status: 400, body: { error: 'invalid_pr_number', message: 'Invalid PR number.' } };
    }
    try {
      const detail = await prService.getPullRequestDetail(pullNumber);
      return { status: 200, body: detail };
    } catch (err) {
      return {
        status: errorStatusForPr(err as Error),
        body: { error: 'pr_detail_failed', message: redact((err as Error).message) },
      };
    }
  }

  const prReviewMatch = pathname.match(/^\/api\/prs\/([^/]+)\/review$/);
  if (method === 'POST' && prReviewMatch) {
    if (!prService) return prServiceUnavailable();
    const pullNumber = parsePositiveInt(prReviewMatch[1]!);
    if (!pullNumber) {
      return { status: 400, body: { error: 'invalid_pr_number', message: 'Invalid PR number.' } };
    }
    const parsed = prReviewBody.safeParse(body ?? {});
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_request', detail: parsed.error.issues } };
    }
    const reviewOpts = {
      ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
      ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
      ...(parsed.data.ollamaHost !== undefined ? { ollamaHost: parsed.data.ollamaHost } : {}),
      ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
      ...(parsed.data.trustPrCode !== undefined
        ? { trustPrCode: parsed.data.trustPrCode }
        : deps.trustPrCode === true
          ? { trustPrCode: true }
          : {}),
    };

    if (parsed.data.async) {
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      const logs: ReviewLogEntry[] = [];
      recordJob(jobs, {
        id,
        kind: 'pr',
        target: `#${pullNumber}`,
        status: 'running',
        startedAt,
        logs,
      });
      void prService
        .runPrReview(pullNumber, {
          ...reviewOpts,
          onLog: (entry) => logs.push(entry),
        })
        .then((result) => {
          recordJob(jobs, {
            id,
            kind: 'pr',
            target: `#${pullNumber}`,
            status: 'done',
            startedAt,
            finishedAt: new Date().toISOString(),
            logs,
            result,
          });
        })
        .catch((err: Error) => {
          recordJob(jobs, {
            id,
            kind: 'pr',
            target: `#${pullNumber}`,
            status: 'error',
            startedAt,
            finishedAt: new Date().toISOString(),
            logs,
            error: redact(err.message),
            code: err instanceof ReviewSkippedError ? skippedErrorCode(err) : 'review_failed',
          });
        });
      return { status: 202, body: { jobId: id } };
    }

    try {
      const result = await prService.runPrReview(pullNumber, reviewOpts);
      return { status: 200, body: result };
    } catch (err) {
      if (err instanceof ReviewSkippedError) {
        return { status: 400, body: { error: skippedErrorCode(err), message: err.message } };
      }
      return {
        status: errorStatusForPr(err as Error),
        body: { error: 'review_failed', message: redact((err as Error).message) },
      };
    }
  }

  const prSubmitMatch = pathname.match(/^\/api\/prs\/([^/]+)\/submit$/);
  if (method === 'POST' && prSubmitMatch) {
    if (!prService) return prServiceUnavailable();
    const pullNumber = parsePositiveInt(prSubmitMatch[1]!);
    if (!pullNumber) {
      return { status: 400, body: { error: 'invalid_pr_number', message: 'Invalid PR number.' } };
    }
    const parsed = submitBody.safeParse(body ?? {});
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_request', detail: parsed.error.issues } };
    }
    try {
      const result = await prService.submitPrReview({
        pullNumber,
        commitId: parsed.data.commitId,
        event: parsed.data.event,
        body: parsed.data.body,
        comments: parsed.data.comments as PostedComment[],
        ...(parsed.data.summaryFindings !== undefined
          ? { summaryFindings: parsed.data.summaryFindings as SummaryOnlyFinding[] }
          : {}),
      });
      return { status: 200, body: result };
    } catch (err) {
      return {
        status: 400,
        body: { error: 'submit_failed', message: redact((err as Error).message) },
      };
    }
  }

  const prReplyMatch = pathname.match(/^\/api\/prs\/([^/]+)\/threads\/([^/]+)\/reply$/);
  if (method === 'POST' && prReplyMatch) {
    if (!prService) return prServiceUnavailable();
    const pullNumber = parsePositiveInt(prReplyMatch[1]!);
    const commentId = parsePositiveInt(prReplyMatch[2]!);
    if (!pullNumber || !commentId) {
      return {
        status: 400,
        body: { error: 'invalid_id', message: 'Invalid PR number or thread comment id.' },
      };
    }
    const parsed = commentBody.safeParse(body ?? {});
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_request', detail: parsed.error.issues } };
    }
    try {
      const reply = await prService.replyToReviewThread({
        pullNumber,
        commentId,
        body: parsed.data.body,
      });
      return { status: 200, body: reply };
    } catch (err) {
      return {
        status: errorStatusForPr(err as Error),
        body: { error: 'reply_failed', message: redact((err as Error).message) },
      };
    }
  }

  const prCommentMatch = pathname.match(/^\/api\/prs\/([^/]+)\/comments$/);
  if (method === 'POST' && prCommentMatch) {
    if (!prService) return prServiceUnavailable();
    const pullNumber = parsePositiveInt(prCommentMatch[1]!);
    if (!pullNumber) {
      return { status: 400, body: { error: 'invalid_pr_number', message: 'Invalid PR number.' } };
    }
    const parsed = commentBody.safeParse(body ?? {});
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_request', detail: parsed.error.issues } };
    }
    try {
      const comment = await prService.postIssueComment({
        pullNumber,
        body: parsed.data.body,
      });
      return { status: 200, body: comment };
    } catch (err) {
      return {
        status: errorStatusForPr(err as Error),
        body: { error: 'comment_failed', message: redact((err as Error).message) },
      };
    }
  }

  return notFound();
}
