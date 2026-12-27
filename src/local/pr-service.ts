/**
 * Shared PR workbench service powering both the interactive terminal dashboard
 * (`vor tui`) and the local web dashboard (`vor dashboard`). Handles GitHub PR
 * browsing, diff splitting, review thread reconstruction, live Vor review runs,
 * interactive review submission, and local working-tree inspection.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { createOctokit } from '../github/client.js';
import { parseUnifiedDiff } from '../github/diff-parser.js';
import { fetchPRContext } from '../github/pr-context.js';
import { AGENT_REVIEW_MARKER, INTERACTIVE_REVIEW_MARKER } from '../github/prior-reviews.js';
import { renderCommentBody } from '../github/review-poster.js';
import type { ProviderId } from '../llm/types.js';
import { runOrchestrator as defaultRunOrchestrator } from '../orchestrator.js';
import type {
  ChangedFile,
  LineRange,
  PostedComment,
  ReviewEvent,
  SummaryOnlyFinding,
} from '../types.js';
import { addLogListener, logger } from '../util/logger.js';
import {
  addDetachedWorktree,
  changedFiles,
  computeDiffFingerprint,
  git,
  hasWorkingTreeChanges,
  removeWorktree,
  repoRoot,
  unifiedDiff,
  workingTreeChanges,
} from './git.js';
import {
  detectGitHubRepo,
  resolveGitHubApiBaseUrl,
  resolveGitHubToken,
  type GitHubRepoRef,
  type TokenSource,
} from './github-auth.js';
import { ReviewSkippedError, runLocalReview as defaultRunLocalReview } from './review.js';
import {
  getRun as defaultGetRun,
  listRuns as defaultListRuns,
  saveRun as defaultSaveRun,
} from './store.js';
import type { LocalRunRecord, ReviewTarget } from './types.js';

export type PrStateFilter = 'open' | 'closed' | 'all';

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
  commentsCount: number;
  reviewCommentsCount: number;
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
  status: ChangedFile['status'];
  additions: number;
  deletions: number;
  language: string;
  isBinary: boolean;
  isGenerated: boolean;
  reviewableLines: LineRange[];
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
  mergeableState?: string;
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
  ranAt: string;
  ended: string;
  turns: number;
  costUsd: number;
  findings: PostedComment[];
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
  diffFingerprint?: string;
}

export { INTERACTIVE_REVIEW_MARKER };

export interface PrServiceContext {
  workspace: string;
  repo: GitHubRepoRef | null;
  auth: {
    authenticated: boolean;
    source: TokenSource | null;
  };
  trustPrCodeDefault: boolean;
}

export interface PrService {
  getContext(): PrServiceContext;
  listPullRequests(opts?: { state?: PrStateFilter; limit?: number }): Promise<PrListItem[]>;
  getPullRequestDetail(pullNumber: number): Promise<PrDetail>;
  runPrReview(
    pullNumber: number,
    opts?: {
      model?: string;
      provider?: ProviderId;
      ollamaHost?: string;
      maxTurns?: number;
      configPath?: string;
      trustPrCode?: boolean;
      signal?: AbortSignal;
      onLog?: (entry: ReviewLogEntry) => void;
    },
  ): Promise<PrReviewResult>;
  submitPrReview(input: {
    pullNumber: number;
    commitId: string;
    event: ReviewEvent;
    body: string;
    comments: PostedComment[];
    summaryFindings?: SummaryOnlyFinding[];
  }): Promise<{ reviewId: number; commentCount: number }>;
  replyToReviewThread(input: {
    pullNumber: number;
    commentId: number;
    body: string;
  }): Promise<PrReviewThreadComment>;
  postIssueComment(input: { pullNumber: number; body: string }): Promise<PrReviewThreadComment>;
  getLocalWorkspaceStatus(): LocalWorkspaceStatus;
  runLocalWorkspaceReview(opts?: {
    target?: ReviewTarget;
    base?: string;
    head?: string;
    model?: string;
    provider?: ProviderId;
    ollamaHost?: string;
    save?: boolean;
    signal?: AbortSignal;
    onLog?: (entry: ReviewLogEntry) => void;
  }): Promise<LocalRunRecord>;
  listLocalRuns(limit?: number): LocalRunRecord[];
  getLocalRun(id: string): LocalRunRecord | null;
}

export interface CreatePrServiceOptions {
  workspace?: string;
  repoOverride?: string;
  githubToken?: string;
  model?: string;
  provider?: ProviderId;
  ollamaHost?: string;
  configPath?: string;
  trustPrCode?: boolean;
  octokitFactory?: (opts: { auth: string; baseUrl?: string }) => Octokit;
  runOrchestratorImpl?: typeof defaultRunOrchestrator;
  runLocalReviewImpl?: typeof defaultRunLocalReview;
  listRunsImpl?: typeof defaultListRuns;
  getRunImpl?: typeof defaultGetRun;
  saveRunImpl?: typeof defaultSaveRun;
  execGhToken?: (host?: string) => string | null;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\t/g, '\t');
  }
  return trimmed;
}

function stripDiffPrefix(path: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(path);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffHeaderPaths(headerLine: string): { from: string; to: string } | null {
  const body = headerLine.slice('diff --git '.length);
  const quoted = body.match(/^("(?:\\.|[^"\\])*")\s+("(?:\\.|[^"\\])*")$/);
  if (quoted) {
    return {
      from: stripDiffPrefix(quoted[1]!, 'a/'),
      to: stripDiffPrefix(quoted[2]!, 'b/'),
    };
  }
  const simple = body.match(/^(\S+)\s+(\S+)$/);
  if (simple) {
    return {
      from: stripDiffPrefix(simple[1]!, 'a/'),
      to: stripDiffPrefix(simple[2]!, 'b/'),
    };
  }
  return null;
}

/**
 * Split a multi-file unified diff (`diff --git a/... b/...`) into per-file
 * patch blocks keyed by destination path (or source path for deleted files).
 */
export function splitUnifiedDiffByFile(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!diff.trim()) return out;

  const lines = diff.split('\n');
  let currentLines: string[] = [];
  let currentFrom = '';
  let currentTo = '';
  let inHunk = false;

  const flush = () => {
    if (currentLines.length === 0) return;
    const text = currentLines.join('\n').trimEnd();
    const key =
      currentTo && currentTo !== '/dev/null'
        ? currentTo
        : currentFrom && currentFrom !== '/dev/null'
          ? currentFrom
          : '';
    if (key) out.set(key, text);
    currentLines = [];
    currentFrom = '';
    currentTo = '';
    inHunk = false;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      const parsed = parseDiffHeaderPaths(line);
      if (parsed) {
        currentFrom = parsed.from;
        currentTo = parsed.to;
      }
      currentLines.push(line);
      continue;
    }
    if (currentLines.length > 0) {
      if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/.test(line)) {
        inHunk = true;
      } else if (!inHunk) {
        // Only treat `---` / `+++` as file headers before the first hunk so
        // added lines starting with `++ ` (e.g. C++ `++ x;`) cannot overwrite
        // the destination path. addressing #5062492454 (Codex review).
        if (line.startsWith('--- ')) {
          const fromPath = stripDiffPrefix(line.slice(4), 'a/');
          if (fromPath !== '/dev/null') currentFrom = fromPath;
        } else if (line.startsWith('+++ ')) {
          const toPath = stripDiffPrefix(line.slice(4), 'b/');
          if (toPath !== '/dev/null') currentTo = toPath;
        }
      }
      currentLines.push(line);
    }
  }
  flush();
  return out;
}

function toPrFileDiffs(files: ChangedFile[], diff: string): PrFileDiff[] {
  const patches = splitUnifiedDiffByFile(diff);
  return files.map((f) => ({
    path: f.path,
    ...(f.previous_path !== undefined ? { previousPath: f.previous_path } : {}),
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    language: f.language,
    isBinary: f.is_binary,
    isGenerated: f.is_generated,
    reviewableLines: f.reviewable_lines,
    patch: patches.get(f.path) ?? (f.previous_path ? (patches.get(f.previous_path) ?? '') : ''),
  }));
}

function missingKeyEnvVar(provider: string): string {
  if (provider === 'openai') return 'OPENAI_API_KEY';
  if (provider === 'ollama') return 'OLLAMA_API_KEY';
  return 'ANTHROPIC_API_KEY';
}

interface ReviewCommentLike {
  id: number;
  path: string;
  line: number | null;
  original_line?: number | null;
  side?: string | null;
  body: string;
  user: { login: string } | null;
  created_at: string;
  updated_at: string;
  html_url?: string;
  in_reply_to_id?: number | null;
  pull_request_review_id?: number | null;
}

function resolveRootId(start: ReviewCommentLike, byId: Map<number, ReviewCommentLike>): number {
  let current = start;
  const seen = new Set<number>();
  while (current.in_reply_to_id != null) {
    if (seen.has(current.id)) return current.id;
    seen.add(current.id);
    const parent = byId.get(current.in_reply_to_id);
    if (!parent) return current.in_reply_to_id;
    current = parent;
  }
  return current.id;
}

function buildReviewThreads(
  comments: ReviewCommentLike[],
  vorReviewIds: ReadonlySet<number>,
): PrReviewThread[] {
  const byId = new Map<number, ReviewCommentLike>();
  for (const c of comments) byId.set(c.id, c);

  const repliesByRoot = new Map<number, ReviewCommentLike[]>();
  const roots: ReviewCommentLike[] = [];

  for (const c of comments) {
    if (c.in_reply_to_id == null) {
      roots.push(c);
      continue;
    }
    const rootId = resolveRootId(c, byId);
    const list = repliesByRoot.get(rootId) ?? [];
    list.push(c);
    repliesByRoot.set(rootId, list);
  }

  return roots
    .sort((a, b) => a.id - b.id)
    .map((root) => {
      const replies = (repliesByRoot.get(root.id) ?? []).sort((a, b) => a.id - b.id);
      const threadComments = [root, ...replies].map(
        (c): PrReviewThreadComment => ({
          id: c.id,
          author: c.user?.login ?? 'unknown',
          body: c.body,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
          ...(c.in_reply_to_id != null ? { inReplyToId: c.in_reply_to_id } : {}),
          ...(c.html_url !== undefined ? { htmlUrl: c.html_url } : {}),
        }),
      );
      return {
        id: root.id,
        path: root.path,
        // Preserve null current line coordinates for outdated comments so diff
        // viewers never attach historical discussions to unrelated current lines.
        // addressing #5062951590 (Codex review).
        line: root.line ?? null,
        ...(root.original_line != null ? { originalLine: root.original_line } : {}),
        side: root.side === 'LEFT' ? 'LEFT' : 'RIGHT',
        outdated: root.line == null,
        isVorFinding:
          root.pull_request_review_id != null && vorReviewIds.has(root.pull_request_review_id),
        comments: threadComments,
      };
    });
}

async function paginateAll<T>(fetchPage: (page: number) => Promise<{ data: T[] }>): Promise<T[]> {
  const out: T[] = [];
  let page = 1;
  while (true) {
    const res = await fetchPage(page);
    out.push(...res.data);
    if (res.data.length < 100) break;
    page += 1;
  }
  return out;
}

/**
 * Format non-inline summary-only findings (binary OCR secrets, pure-rename
 * architecture violations) as markdown sections for GitHub review bodies.
 * addressing #5062882287 (Codex review).
 */
export function formatSummaryFindingsMarkdown(findings: readonly SummaryOnlyFinding[]): string {
  if (findings.length === 0) return '';
  const binary = findings.filter((f) => f.kind === 'binary');
  const unanchored = findings.filter((f) => f.kind === 'unanchored_rename');
  const sections: string[] = [];

  if (binary.length > 0) {
    const bullets = binary.map(
      (f) =>
        `- **[${f.severity.toUpperCase()} · ${f.category}]** \`${f.file_path}\` — ${f.title}: ${f.description}`,
    );
    sections.push(
      `### Security findings in binary files\n\n_GitHub can't anchor inline comments on binary files, so these are reported here._\n\n${bullets.join('\n')}`,
    );
  }
  if (unanchored.length > 0) {
    const bullets = unanchored.map(
      (f) =>
        `- **[${f.severity.toUpperCase()} · ${f.category}]** \`${f.file_path}\` — ${f.title}: ${f.description}`,
    );
    sections.push(
      `### Architecture findings on renamed files\n\n_GitHub can't anchor inline comments on untouched lines of pure file renames, so these are reported here._\n\n${bullets.join('\n')}`,
    );
  }
  return sections.join('\n\n');
}

async function preparePrReviewWorkspace(
  workspace: string,
  repo: GitHubRepoRef,
  pullNumber: number,
  headSha: string,
  trustPrCode: boolean,
): Promise<{ dir: string; cleanup: () => void }> {
  // Never materialize contributor-controlled PR code or run checkout-executing
  // scanners unless the user explicitly opted into PR code trust.
  // addressing #5062882280 (Codex review).
  if (!trustPrCode) {
    await logger.notice(
      `PR #${pullNumber}: running in untrusted PR mode (checkout-executing scanners disabled; pass --trust-pr-code to enable).`,
    );
    const tempDir = mkdtempSync(join(tmpdir(), 'vor-pr-review-'));
    return {
      dir: tempDir,
      cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
    };
  }

  await logger.notice(
    `PR #${pullNumber}: explicit PR code trust enabled; preparing detached worktree at ${headSha.slice(0, 7)}.`,
  );

  // Materialize an isolated detached worktree at `headSha` when the local
  // checkout matches the reviewed GitHub repo so disk-backed scanners (eslint,
  // tsc) and `grep_repo_at_ref` run against real repo files and node_modules.
  // addressing #5062492445 (Codex review).
  const localRepo = detectGitHubRepo(workspace);
  const sameRepo =
    localRepo !== null &&
    (localRepo.host ?? 'github.com') === (repo.host ?? 'github.com') &&
    localRepo.owner.toLowerCase() === repo.owner.toLowerCase() &&
    localRepo.repo.toLowerCase() === repo.repo.toLowerCase();

  if (sameRepo) {
    try {
      let hasCommit = false;
      try {
        git(['cat-file', '-e', `${headSha}^{commit}`], workspace);
        hasCommit = true;
      } catch {
        /* commit not present locally yet; attempt best-effort fetch */
      }
      if (!hasCommit) {
        try {
          git(['fetch', '--no-tags', 'origin', `refs/pull/${pullNumber}/head`], workspace);
        } catch {
          git(['fetch', '--no-tags', 'origin', headSha], workspace);
        }
      }
      const tree = addDetachedWorktree(workspace, headSha);
      return {
        dir: tree,
        cleanup: () => removeWorktree(workspace, tree),
      };
    } catch (err) {
      await logger.warn(
        `Could not prepare detached worktree for ${repo.owner}/${repo.repo}#${pullNumber} ` +
          `(${(err as Error).message}); falling back to empty temp directory.`,
      );
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'vor-pr-review-'));
  return {
    dir: tempDir,
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  };
}

export function createPrService(opts: CreatePrServiceOptions = {}): PrService {
  const workspace = repoRoot(opts.workspace ?? process.cwd());
  const octokitFactory = opts.octokitFactory ?? createOctokit;
  const runOrchestratorImpl = opts.runOrchestratorImpl ?? defaultRunOrchestrator;
  const runLocalReviewImpl = opts.runLocalReviewImpl ?? defaultRunLocalReview;
  const listRunsImpl = opts.listRunsImpl ?? defaultListRuns;
  const getRunImpl = opts.getRunImpl ?? defaultGetRun;
  const saveRunImpl = opts.saveRunImpl ?? defaultSaveRun;

  const resolveAuth = (host?: string) =>
    resolveGitHubToken({
      ...(opts.githubToken !== undefined ? { token: opts.githubToken } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(opts.execGhToken !== undefined ? { execGhToken: opts.execGhToken } : {}),
    });

  const resolveRepo = (): GitHubRepoRef | null => detectGitHubRepo(workspace, opts.repoOverride);

  const requireGitHub = (): { repo: GitHubRepoRef; token: string; octokit: Octokit } => {
    const repo = resolveRepo();
    if (!repo) {
      throw new Error(
        'No GitHub repository detected. Pass --repo owner/repo or configure a GitHub origin remote.',
      );
    }
    const auth = resolveAuth(repo.host);
    if (!auth) {
      if (repo.host) {
        throw new Error(
          `No GitHub token authorized for host "${repo.host}". Authenticate with \`gh auth login --hostname ${repo.host}\` or set GH_HOST=${repo.host} and GH_ENTERPRISE_TOKEN (GITHUB_TOKEN/GH_TOKEN are scoped to github.com).`,
        );
      }
      throw new Error(
        'No GitHub token found. Set GITHUB_TOKEN, GH_TOKEN, or sign in with `gh auth login`.',
      );
    }
    // Forward GitHub Enterprise base URL so API calls never hit github.com for
    // an enterprise origin. addressing #5062998792 (Codex review).
    const baseUrl = resolveGitHubApiBaseUrl(repo.host);
    return {
      repo,
      token: auth.token,
      octokit: octokitFactory({
        auth: auth.token,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
      }),
    };
  };

  return {
    getContext(): PrServiceContext {
      let repo: GitHubRepoRef | null = null;
      try {
        repo = resolveRepo();
      } catch {
        /* invalid repo override surfaces when GitHub operations run */
        repo = null;
      }
      const auth = resolveAuth(repo?.host);
      return {
        workspace,
        repo,
        auth: {
          authenticated: auth !== null,
          source: auth?.source ?? null,
        },
        trustPrCodeDefault: Boolean(opts.trustPrCode),
      };
    },

    async listPullRequests(req?: { state?: PrStateFilter; limit?: number }): Promise<PrListItem[]> {
      const { repo, octokit } = requireGitHub();
      const state = req?.state ?? 'open';
      const limit = Math.min(Math.max(req?.limit ?? 30, 1), 100);
      const res = await octokit.rest.pulls.list({
        owner: repo.owner,
        repo: repo.repo,
        state,
        sort: 'updated',
        direction: 'desc',
        per_page: limit,
      });
      return res.data.map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state === 'closed' ? 'closed' : 'open',
        merged: Boolean(pr.merged_at),
        draft: Boolean(pr.draft),
        author: pr.user?.login ?? 'unknown',
        headRef: pr.head.ref,
        baseRef: pr.base.ref,
        updatedAt: pr.updated_at,
        createdAt: pr.created_at,
        labels: pr.labels
          .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
          .filter((n) => n.length > 0),
        commentsCount: 0,
        reviewCommentsCount: 0,
        htmlUrl: pr.html_url,
      }));
    },

    async getPullRequestDetail(pullNumber: number): Promise<PrDetail> {
      const { repo, octokit } = requireGitHub();
      const ref = { owner: repo.owner, repo: repo.repo, pull_number: pullNumber };
      // Fetch comments/reviews alongside the snapshot, and refetch review
      // comments inside `fetchSnapshot` so retries never pair a new diff with
      // pre-push thread coordinates. Validate `pulls.get` AFTER `fetchPRContext`
      // completes (sandwiching the diff fetch between pre- and post-metadata
      // checks) and retry once if head/base moved during loading.
      // addressing #5062179376, #5066809943, #5066901016, #5066951914 (Codex review).
      const fetchSnapshot = async () => {
        const [ctx, reviewComments] = await Promise.all([
          fetchPRContext(octokit, ref),
          paginateAll((page) =>
            octokit.rest.pulls.listReviewComments({ ...ref, per_page: 100, page }),
          ),
        ]);
        const postGetRes = await octokit.rest.pulls.get(ref);
        return { ctx, reviewComments, prData: postGetRes.data };
      };
      const [initialSnapshot, reviewsData, issueCommentsData] = await Promise.all([
        fetchSnapshot(),
        paginateAll((page) => octokit.rest.pulls.listReviews({ ...ref, per_page: 100, page })),
        paginateAll((page) =>
          octokit.rest.issues.listComments({
            owner: repo.owner,
            repo: repo.repo,
            issue_number: pullNumber,
            per_page: 100,
            page,
          }),
        ),
      ]);

      let activePrContext = initialSnapshot.ctx;
      let activeReviewComments = initialSnapshot.reviewComments;
      let activePrData = initialSnapshot.prData;
      if (
        activePrContext.metadata.head_sha !== activePrData.head.sha ||
        activePrContext.metadata.base_sha !== activePrData.base.sha
      ) {
        const retrySnapshot = await fetchSnapshot();
        activePrContext = retrySnapshot.ctx;
        activeReviewComments = retrySnapshot.reviewComments;
        activePrData = retrySnapshot.prData;
        if (
          activePrContext.metadata.head_sha !== activePrData.head.sha ||
          activePrContext.metadata.base_sha !== activePrData.base.sha
        ) {
          throw new Error(
            `Pull request #${pullNumber} changed while loading (${activePrData.head.sha.slice(0, 7)} vs ${activePrContext.metadata.head_sha.slice(0, 7)}). Please refresh and try again.`,
          );
        }
      }
      const prData = activePrData;
      const reviewCommentsData = activeReviewComments;
      const vorReviewIds = new Set<number>();
      const reviews: PrReviewSummaryItem[] = reviewsData.map((r) => {
        const body = r.body ?? '';
        const isVor =
          body.includes(AGENT_REVIEW_MARKER) || body.includes(INTERACTIVE_REVIEW_MARKER);
        if (isVor) vorReviewIds.add(r.id);
        return {
          id: r.id,
          author: r.user?.login ?? 'unknown',
          state: r.state,
          body,
          submittedAt: r.submitted_at ?? '',
          isVor,
        };
      });

      // Narrow Octokit's full review-comment payload to the fields needed by thread grouping.
      const threads = buildReviewThreads(
        reviewCommentsData as unknown as ReviewCommentLike[],
        vorReviewIds,
      );

      const issueComments: PrReviewThreadComment[] = issueCommentsData.map((c) => ({
        id: c.id,
        author: c.user?.login ?? 'unknown',
        body: c.body ?? '',
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        htmlUrl: c.html_url,
      }));

      return {
        owner: repo.owner,
        repo: repo.repo,
        number: prData.number,
        title: prData.title,
        body: prData.body ?? '',
        state: prData.state === 'closed' ? 'closed' : 'open',
        merged: Boolean(prData.merged_at),
        draft: Boolean(prData.draft),
        author: prData.user?.login ?? 'unknown',
        baseRef: prData.base.ref,
        headRef: prData.head.ref,
        baseSha: prData.base.sha,
        headSha: prData.head.sha,
        labels: prData.labels
          .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
          .filter((n) => n.length > 0),
        additions: prData.additions,
        deletions: prData.deletions,
        changedFilesCount: prData.changed_files,
        htmlUrl: prData.html_url,
        ...(prData.mergeable_state ? { mergeableState: prData.mergeable_state } : {}),
        files: toPrFileDiffs(activePrContext.files, activePrContext.diff),
        threads,
        reviews,
        issueComments,
      };
    },

    async runPrReview(pullNumber, req) {
      const { repo, token, octokit } = requireGitHub();
      const prGet = await octokit.rest.pulls.get({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: pullNumber,
      });
      const headSha = prGet.data.head.sha;

      const logs: ReviewLogEntry[] = [];
      const unsubscribe = addLogListener((level, message) => {
        const entry: ReviewLogEntry = {
          ts: new Date().toISOString(),
          level,
          message,
        };
        logs.push(entry);
        req?.onLog?.(entry);
      });

      if (req?.signal?.aborted) {
        throw new Error('Review canceled.');
      }
      const trustPrCode = Boolean(req?.trustPrCode ?? opts.trustPrCode);
      const ranAt = new Date().toISOString();
      const model = req?.model ?? opts.model;
      const provider = req?.provider ?? opts.provider;
      const ollamaHost =
        req?.ollamaHost ??
        opts.ollamaHost ??
        (process.env.INPUT_OLLAMA_HOST ?? process.env.OLLAMA_HOST ?? '').trim();
      const ollamaApiKey = (process.env.OLLAMA_API_KEY ?? '').trim();

      let activeHeadSha = headSha;
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (req?.signal?.aborted) {
            throw new Error('Review canceled.');
          }
          const prepared = await preparePrReviewWorkspace(
            workspace,
            repo,
            pullNumber,
            activeHeadSha,
            trustPrCode,
          );
          try {
            const result = await runOrchestratorImpl({
              owner: repo.owner,
              repo: repo.repo,
              pull_number: pullNumber,
              anthropic_api_key: (process.env.ANTHROPIC_API_KEY ?? '').trim(),
              openai_api_key: (process.env.OPENAI_API_KEY ?? '').trim(),
              ...(ollamaApiKey ? { ollama_api_key: ollamaApiKey } : {}),
              ...(ollamaHost ? { ollama_host: ollamaHost } : {}),
              github_token: token,
              ...(model !== undefined ? { model_override: model } : {}),
              ...(provider !== undefined ? { provider_override: provider } : {}),
              ...(req?.maxTurns !== undefined ? { max_turns_override: req.maxTurns } : {}),
              config_path: req?.configPath ?? opts.configPath ?? '.vor.yml',
              config_fallback_dir: workspace,
              dry_run: true,
              workspace_dir: prepared.dir,
              allow_workspace_execution: trustPrCode,
              ...(req?.signal !== undefined ? { signal: req.signal } : {}),
              octokitFactory: () => octokit,
            });

            // If trusted PR code mode ran scanners against a stale checkout
            // because a push landed between pulls.get and fetchPRContext,
            // clean up the stale worktree and retry once on the reviewed SHA.
            // Reject a second mismatch instead of returning mixed findings.
            // addressing #5063349427, #5066660188 (Codex review).
            if (trustPrCode && result.head_sha && result.head_sha !== activeHeadSha) {
              if (attempt === 0) {
                await logger.notice(
                  `PR #${pullNumber}: head moved from ${activeHeadSha.slice(0, 7)} to ${result.head_sha.slice(0, 7)} mid-review; retrying on ${result.head_sha.slice(0, 7)}.`,
                );
                activeHeadSha = result.head_sha;
                continue;
              }
              throw new Error(
                `PR #${pullNumber} head SHA moved again during trusted review retry (checked out ${activeHeadSha.slice(0, 7)}, reviewed ${result.head_sha.slice(0, 7)}). Re-run once pushes settle.`,
              );
            }

            // Surface skipped draft and other skipped_* endings as explicit skips
            // instead of presenting them as a completed clean review.
            // addressing #5062882291 (Codex review).
            if (result.ended === 'skipped_draft') {
              throw new ReviewSkippedError(
                `Review skipped: PR #${pullNumber} is a draft. Mark it ready for review before running Vor.`,
              );
            }
            if (result.ended.startsWith('skipped_no_key_')) {
              const resolvedProvider = result.ended.slice('skipped_no_key_'.length);
              throw new ReviewSkippedError(
                `Review skipped: the resolved provider (${resolvedProvider}) has no API key. Set ${missingKeyEnvVar(resolvedProvider)} and retry.`,
              );
            }
            if (result.ended.startsWith('skipped_')) {
              throw new ReviewSkippedError(`Review skipped (${result.ended}).`);
            }

            return {
              owner: repo.owner,
              repo: repo.repo,
              pullNumber,
              // Prefer the exact head SHA fetched and reviewed by the orchestrator
              // so findings anchor to the reviewed revision if a push landed mid-flight.
              // addressing #5063349427 (Codex review).
              headSha: result.head_sha ?? activeHeadSha,
              ranAt,
              ended: result.ended,
              turns: result.turns,
              costUsd: result.cost_usd,
              findings: [...result.kept_comments],
              summaryFindings: [...(result.summary_findings ?? [])],
              ...(result.summary_body !== undefined ? { summaryBody: result.summary_body } : {}),
              logs,
            };
          } finally {
            prepared.cleanup();
          }
        }
        throw new Error(`PR #${pullNumber}: failed to stabilize review head SHA.`);
      } finally {
        unsubscribe();
      }
    },

    async submitPrReview(input) {
      const { repo, octokit } = requireGitHub();
      const summaryFindings = input.summaryFindings ?? [];
      const summaryMarkdown = formatSummaryFindingsMarkdown(summaryFindings);
      const userBody = input.body.trim();
      const combinedBody = [userBody, summaryMarkdown].filter(Boolean).join('\n\n');
      if (
        input.event === 'COMMENT' &&
        input.comments.length === 0 &&
        summaryFindings.length === 0 &&
        userBody.length === 0
      ) {
        throw new Error('A COMMENT review requires either a body or at least one finding.');
      }

      if (input.comments.length > 0 || summaryFindings.length > 0) {
        // Use INTERACTIVE_REVIEW_MARKER instead of AGENT_REVIEW_MARKER so human
        // APPROVE/REQUEST_CHANGES reviews submitted with Vor findings are never
        // automatically dismissed by sticky agent runs.
        // addressing #5062978357 (Codex review).
        const inlineComments = input.comments.map((c) => ({
          path: c.file_path,
          line: c.line,
          side: c.side,
          body: renderCommentBody(c),
          ...(c.start_line !== undefined ? { start_line: c.start_line, start_side: c.side } : {}),
        }));
        const res = await octokit.rest.pulls.createReview({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: input.pullNumber,
          commit_id: input.commitId,
          event: input.event,
          body: `${INTERACTIVE_REVIEW_MARKER}\n\n${combinedBody || 'VOR interactive review'}`,
          comments: inlineComments,
        });
        return { reviewId: res.data.id, commentCount: inlineComments.length };
      }

      // When posting no inline Vor findings, omit AGENT_REVIEW_MARKER so human
      // approvals/reviews are not dismissed as prior agent reviews.
      const res = await octokit.rest.pulls.createReview({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: input.pullNumber,
        commit_id: input.commitId,
        event: input.event,
        body: input.body,
      });
      return { reviewId: res.data.id, commentCount: 0 };
    },

    async replyToReviewThread(input) {
      const { repo, octokit } = requireGitHub();
      const body = input.body.trim();
      if (!body) {
        throw new Error('Reply body cannot be empty.');
      }
      const res = await octokit.rest.pulls.createReplyForReviewComment({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: input.pullNumber,
        comment_id: input.commentId,
        body,
      });
      return {
        id: res.data.id,
        author: res.data.user?.login ?? 'unknown',
        body: res.data.body,
        createdAt: res.data.created_at,
        updatedAt: res.data.updated_at,
        inReplyToId: res.data.in_reply_to_id ?? input.commentId,
        htmlUrl: res.data.html_url,
      };
    },

    async postIssueComment(input) {
      const { repo, octokit } = requireGitHub();
      const body = input.body.trim();
      if (!body) {
        throw new Error('Comment body cannot be empty.');
      }
      const res = await octokit.rest.issues.createComment({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: input.pullNumber,
        body,
      });
      return {
        id: res.data.id,
        author: res.data.user?.login ?? 'unknown',
        body: res.data.body ?? body,
        createdAt: res.data.created_at,
        updatedAt: res.data.updated_at,
        htmlUrl: res.data.html_url,
      };
    },

    getLocalWorkspaceStatus(): LocalWorkspaceStatus {
      let branch = 'HEAD';
      let headSha = '';
      try {
        branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], workspace).trim() || 'HEAD';
      } catch {
        /* non-git directory or unborn HEAD */
      }
      try {
        headSha = git(['rev-parse', 'HEAD'], workspace).trim();
      } catch {
        /* unborn HEAD */
      }

      let dirty = false;
      try {
        dirty = hasWorkingTreeChanges(workspace);
      } catch {
        /* non-git directory */
        return {
          branch,
          headSha,
          dirty: false,
          files: [],
          additions: 0,
          deletions: 0,
          diffFingerprint: computeDiffFingerprint(''),
        };
      }

      if (dirty) {
        const wt = workingTreeChanges(workspace);
        const parsed = parseUnifiedDiff(wt.diff);
        const additions = wt.files.reduce((sum, f) => sum + f.additions, 0);
        const deletions = wt.files.reduce((sum, f) => sum + f.deletions, 0);
        return {
          branch,
          headSha,
          dirty: true,
          files: toPrFileDiffs(parsed, wt.diff),
          additions,
          deletions,
          diffFingerprint: computeDiffFingerprint(wt.diff),
        };
      }

      try {
        const range = ['origin/main...HEAD'];
        const list = changedFiles(workspace, range);
        const diff = unifiedDiff(workspace, range);
        const parsed = parseUnifiedDiff(diff);
        const additions = list.reduce((sum, f) => sum + f.additions, 0);
        const deletions = list.reduce((sum, f) => sum + f.deletions, 0);
        return {
          branch,
          headSha,
          dirty: false,
          files: toPrFileDiffs(parsed, diff),
          additions,
          deletions,
          diffFingerprint: computeDiffFingerprint(diff),
        };
      } catch {
        /* origin/main may not exist locally */
        return {
          branch,
          headSha,
          dirty: false,
          files: [],
          additions: 0,
          deletions: 0,
          diffFingerprint: computeDiffFingerprint(''),
        };
      }
    },

    async runLocalWorkspaceReview(req) {
      const unsubscribe = addLogListener((level, message) => {
        req?.onLog?.({ ts: new Date().toISOString(), level, message });
      });
      try {
        const record = await runLocalReviewImpl({
          workspace,
          target: req?.target ?? 'auto',
          ...(req?.base !== undefined ? { base: req.base } : {}),
          ...(req?.head !== undefined ? { head: req.head } : {}),
          ...(req?.model !== undefined
            ? { model: req.model }
            : opts.model !== undefined
              ? { model: opts.model }
              : {}),
          ...(req?.provider !== undefined
            ? { provider: req.provider }
            : opts.provider !== undefined
              ? { provider: opts.provider }
              : {}),
          ...(req?.ollamaHost !== undefined
            ? { ollamaHost: req.ollamaHost }
            : opts.ollamaHost !== undefined
              ? { ollamaHost: opts.ollamaHost }
              : {}),
          ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
          ...(req?.signal !== undefined ? { signal: req.signal } : {}),
        });
        if (req?.save !== false && !req?.signal?.aborted) saveRunImpl(record);
        return record;
      } finally {
        unsubscribe();
      }
    },

    listLocalRuns(limit = 50): LocalRunRecord[] {
      return listRunsImpl(workspace, { limit });
    },

    getLocalRun(id: string): LocalRunRecord | null {
      return getRunImpl(workspace, id);
    },
  };
}
