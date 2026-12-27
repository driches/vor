// Client for the dashboard JSON API. Shapes mirror src/local/summary.ts and src/local/pr-service.ts.

export interface RunFinding {
  severity: 'critical' | 'important' | 'minor' | 'nit' | string;
  file: string;
  line: number;
  category: string;
  title: string;
  why: string;
  suggestion?: string;
  remediation?: string;
}

export interface RunSummary {
  id: string;
  timestamp: string;
  target: 'working-tree' | 'range';
  base: { ref: string; sha: string | null };
  head: { ref: string; sha: string | null };
  files: number;
  additions: number;
  deletions: number;
  ended: string;
  turns: number;
  cost_usd: number;
  architecture_findings?: number;
  reference_docs_read?: number;
  findings: RunFinding[];
}

export interface PostedFinding {
  severity: 'critical' | 'important' | 'minor' | 'nit';
  file_path: string;
  line: number;
  start_line?: number;
  side: 'LEFT' | 'RIGHT';
  category: string;
  title: string;
  why_it_matters: string;
  suggestion?: string;
  remediation?: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface SummaryOnlyFinding {
  kind: 'binary' | 'unanchored_rename';
  scanner: string;
  rule_id: string;
  file_path: string;
  line?: number;
  severity: 'critical' | 'important' | 'minor' | 'nit';
  category: string;
  title: string;
  description: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface PrListItem {
  number: number;
  title: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  author: string;
  headRef: string;
  baseRef: string;
  updatedAt: string;
  createdAt: string;
  labels: string[];
  htmlUrl: string;
}

export interface PrReviewThreadComment {
  id: number;
  author: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  inReplyToId?: number;
  htmlUrl?: string;
}

export interface PrReviewThread {
  id: number;
  path: string;
  line: number | null;
  originalLine?: number | null;
  side: 'LEFT' | 'RIGHT';
  outdated: boolean;
  isVorFinding: boolean;
  comments: PrReviewThreadComment[];
}

export interface PrReviewSummaryItem {
  id: number;
  author: string;
  state: string;
  body: string;
  submittedAt: string;
  isVor: boolean;
}

export interface PrFileDiff {
  path: string;
  previousPath?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  language: string;
  isBinary: boolean;
  isGenerated: boolean;
  patch: string;
}

export interface PrDetail {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  author: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  labels: string[];
  additions: number;
  deletions: number;
  changedFilesCount: number;
  htmlUrl: string;
  files: PrFileDiff[];
  threads: PrReviewThread[];
  reviews: PrReviewSummaryItem[];
  issueComments: PrReviewThreadComment[];
}

export interface ReviewLogEntry {
  ts: string;
  level: string;
  message: string;
}

export interface PrReviewResult {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha?: string;
  ranAt: string;
  ended: string;
  turns: number;
  costUsd: number;
  findings: PostedFinding[];
  summaryFindings: SummaryOnlyFinding[];
  summaryBody?: string;
  logs: ReviewLogEntry[];
}

export interface LocalWorkspaceStatus {
  branch: string;
  headSha: string;
  dirty: boolean;
  files: PrFileDiff[];
  additions: number;
  deletions: number;
}

export interface DashboardContext {
  workspace: string;
  repo: { owner: string; repo: string } | null;
  auth: { authenticated: boolean; source: string | null };
  trustPrCodeDefault?: boolean;
  localStatus: LocalWorkspaceStatus;
}

export interface ReviewJob {
  id: string;
  kind: 'local' | 'pr';
  target: string;
  status: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
  logs: ReviewLogEntry[];
  result?: RunSummary | PrReviewResult;
  error?: string;
  code?: string;
}

export interface ArchViolation {
  rule_id: string;
  file_path: string;
  line: number;
  severity: string;
  title: string;
  description: string;
  specifier: string;
}

export interface ArchitectureStatus {
  enabled: boolean;
  preset?: string;
  files_scanned?: number;
  layers_matched?: number;
  contexts_matched?: number;
  unclassified_files_count?: number;
  unclassified_dirs?: Array<{ dir: string; count: number }>;
  suppressed_by_ignore?: number;
  suppressed_by_baseline?: number;
  stale_baseline_count?: number;
  warnings?: string[];
  violations?: ArchViolation[];
  passed?: boolean;
  fail_on?: string;
  duration_ms?: number;
}

export interface ReferenceCatalogItem {
  id: string;
  title: string;
  kind: 'repo' | 'url' | 'github';
  placement: 'inline' | 'on_demand';
  byte_length: number;
  applies_to?: string[];
}

export interface ReferencesStatus {
  enabled: boolean;
  corpus_digest?: string;
  total_inline_bytes?: number;
  total_bytes?: number;
  cache_dir?: string;
  cache_stats?: {
    hits: number;
    revalidated: number;
    misses: number;
    stale_fallbacks: number;
    uncached: number;
  };
  warnings?: string[];
  docs: ReferenceCatalogItem[];
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      detail = body.message ?? body.error ?? detail;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export function getContext(): Promise<DashboardContext> {
  return fetch('api/context').then((r) => json<DashboardContext>(r));
}

export function getLocalStatus(): Promise<LocalWorkspaceStatus> {
  return fetch('api/local/status').then((r) => json<LocalWorkspaceStatus>(r));
}

export async function listRuns(): Promise<RunSummary[]> {
  const data = await json<{ runs: RunSummary[] }>(await fetch('api/runs'));
  return data.runs;
}

export function getRun(id: string): Promise<RunSummary> {
  return fetch(`api/runs/${encodeURIComponent(id)}`).then((r) => json<RunSummary>(r));
}

export interface ReviewRequest {
  target?: 'auto' | 'working-tree' | 'range';
  base?: string;
  head?: string;
  model?: string;
  async?: boolean;
}

export function review(req: ReviewRequest): Promise<RunSummary> {
  return fetch('api/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  }).then((r) => json<RunSummary>(r));
}

export function startLocalReviewAsync(req: ReviewRequest): Promise<{ jobId: string }> {
  return fetch('api/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...req, async: true }),
  }).then((r) => json<{ jobId: string }>(r));
}

export function listPrs(
  state: 'open' | 'closed' | 'all' = 'open',
): Promise<{
  repo: { owner: string; repo: string } | null;
  authenticated: boolean;
  authSource: string | null;
  prs: PrListItem[];
}> {
  return fetch(`api/prs?state=${encodeURIComponent(state)}&limit=50`).then((r) => json(r));
}

export function getPrDetail(pullNumber: number): Promise<PrDetail> {
  return fetch(`api/prs/${pullNumber}`).then((r) => json<PrDetail>(r));
}

export function startPrReview(
  pullNumber: number,
  opts?: { trustPrCode?: boolean },
): Promise<{ jobId: string }> {
  return fetch(`api/prs/${pullNumber}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      async: true,
      ...(opts?.trustPrCode !== undefined ? { trustPrCode: opts.trustPrCode } : {}),
    }),
  }).then((r) => json<{ jobId: string }>(r));
}

export function getJob(jobId: string): Promise<ReviewJob> {
  return fetch(`api/jobs/${encodeURIComponent(jobId)}`).then((r) => json<ReviewJob>(r));
}

export function submitPrReview(
  pullNumber: number,
  payload: {
    commitId: string;
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
    body: string;
    comments: PostedFinding[];
    summaryFindings?: SummaryOnlyFinding[];
  },
): Promise<{ reviewId: number; commentCount: number }> {
  return fetch(`api/prs/${pullNumber}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then((r) => json<{ reviewId: number; commentCount: number }>(r));
}

export function replyToThread(
  pullNumber: number,
  commentId: number,
  body: string,
): Promise<PrReviewThreadComment> {
  return fetch(`api/prs/${pullNumber}/threads/${commentId}/reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  }).then((r) => json<PrReviewThreadComment>(r));
}

export function postPrComment(pullNumber: number, body: string): Promise<PrReviewThreadComment> {
  return fetch(`api/prs/${pullNumber}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  }).then((r) => json<PrReviewThreadComment>(r));
}

export function getArchitecture(): Promise<ArchitectureStatus> {
  return fetch('api/architecture').then((r) => json<ArchitectureStatus>(r));
}

export function getReferences(): Promise<ReferencesStatus> {
  return fetch('api/references').then((r) => json<ReferencesStatus>(r));
}
