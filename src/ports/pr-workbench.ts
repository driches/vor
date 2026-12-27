/**
 * Core-owned ports and DTOs for the interactive PR workbench (terminal TUI and
 * local web dashboard).
 *
 * Pure contract module: zero I/O, zero vendor SDKs, and zero imports from
 * outbound adapters (`src/local/*` implementations, `src/github/*`, `src/llm/*`,
 * `src/references/loader.ts`) or composition roots.
 */

import type { ReviewConfig } from '../config/types.js';
import type { LocalRunRecord, ReviewTarget } from '../local/types.js';
import type {
  ChangedFile,
  LineRange,
  PostedComment,
  ReviewEvent,
  SummaryOnlyFinding,
} from '../types.js';

export type WorkbenchProviderId = 'anthropic' | 'openai' | 'ollama';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  /** Lowercase hostname when the remote is not github.com (e.g. GitHub Enterprise). */
  host?: string;
}

export type TokenSource = 'option' | 'GITHUB_TOKEN' | 'GH_TOKEN' | 'GH_ENTERPRISE_TOKEN' | 'gh-cli';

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
  baseSha?: string;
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

export interface PrServiceContext {
  workspace: string;
  repo: GitHubRepoRef | null;
  auth: {
    authenticated: boolean;
    source: TokenSource | null;
  };
  trustPrCodeDefault: boolean;
}

export interface PrWorkbenchPort {
  getContext(): PrServiceContext;
  listPullRequests(opts?: { state?: PrStateFilter; limit?: number }): Promise<PrListItem[]>;
  getPullRequestDetail(pullNumber: number): Promise<PrDetail>;
  runPrReview(
    pullNumber: number,
    opts?: {
      model?: string;
      provider?: WorkbenchProviderId;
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
    provider?: WorkbenchProviderId;
    ollamaHost?: string;
    save?: boolean;
    signal?: AbortSignal;
    onLog?: (entry: ReviewLogEntry) => void;
  }): Promise<LocalRunRecord>;
  listLocalRuns(limit?: number): LocalRunRecord[];
  getLocalRun(id: string): LocalRunRecord | null;
}

export type PrService = PrWorkbenchPort;

export interface LaunchTuiOptions {
  workspace: string;
  repo?: string;
  pr?: number;
  state?: PrStateFilter;
  model?: string;
  provider?: WorkbenchProviderId;
  ollamaHost?: string;
  configPath?: string;
  trustPrCode?: boolean;
}

export type LaunchTuiPort = (opts: LaunchTuiOptions) => Promise<void>;

export type OpenExternalUrlPort = (url: string) => void;

export interface DashboardReferencesPayload {
  enabled: boolean;
  corpus_digest?: string;
  total_inline_bytes?: number;
  total_bytes?: number;
  cache_dir?: string;
  cache_stats?: unknown;
  warnings?: string[];
  docs: unknown[];
}

export type LoadDashboardReferencesPort = (input: {
  workspaceDir: string;
  config: ReviewConfig['references'];
}) => Promise<DashboardReferencesPayload>;
