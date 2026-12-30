export const STATUS_CONTEXT: 'codex-review-gate';
export const CODEX_BOT_LOGIN: 'chatgpt-codex-connector';
export const CODEX_BOT_USER_ID: 199175422;
export const TARGET_BASE_BRANCH: 'main';
export const DEFAULT_MAX_PAGES: 20;
export const MAX_SHARED_HEAD_PRS: 10;

export const FULL_SHA_RE: RegExp;
export const POSITIVE_PR_NUMBER_RE: RegExp;
export const REPO_FULL_NAME_RE: RegExp;

export interface GateActor {
  typename: string | null;
  login: string | null;
  databaseId: number | null;
}

export interface GateComment {
  databaseId: number;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastEditedAt: string | null;
  author: GateActor | null;
  editor: GateActor | null;
}

export interface GateReview {
  databaseId: number;
  state: string;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  submittedAt: string | null;
  lastEditedAt: string | null;
  commitOid: string | null;
  author: GateActor | null;
  editor: GateActor | null;
}

export interface PullRequestMeta {
  number: number;
  state: string;
  baseRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
}

export interface PullRequestSnapshot extends PullRequestMeta {
  comments: GateComment[];
  reviews: GateReview[];
  commentsTruncated: boolean;
  reviewsTruncated: boolean;
  timelineTruncated?: boolean;
  headPushedAt?: string | null;
  latestBaseRefChangedAt?: string | null;
  latestForcePushedAt?: string | null;
}

export type ReceiptParseResult =
  { matched: true; commitSha: string } | { matched: false; reason: string };

export interface SummarySectionActive {
  valid: true;
  active: true;
  commitSha: string | null;
  status: string | null;
  hasAnyFindings: boolean | null;
  hasUnresolvedFindings: boolean | null;
}

export interface SummarySectionInactive {
  valid: true;
  active: false;
}

export type SummaryParseResult =
  | { isSummary: false; valid: false }
  | { isSummary: true; valid: false; error: string }
  | {
      isSummary: true;
      valid: true;
      codeReview: SummarySectionActive;
      securityReview: SummarySectionActive | SummarySectionInactive;
    };

export interface NegativeIssueCheckResult {
  negative: boolean;
  commitShas: string[];
}

export type GateDecision =
  | { action: 'skip'; reason: string; description: string }
  | {
      action: 'status';
      state: 'success' | 'failure' | 'pending' | 'error';
      reason: string;
      description: string;
    };

export interface EvaluateOptions {
  eventAction?: string;
  targetBaseBranch?: string;
}

export interface PullRequestDecisionEntry {
  pullNumber: number;
  decision: GateDecision;
}

export interface CodexGateConfig {
  owner: string;
  repo: string;
  repository: string;
  pullNumber: number;
  token: string;
  targetBaseBranch: string;
  apiUrl: string;
  graphqlUrl: string;
  serverUrl: string;
  runId: string;
  targetUrl?: string;
  eventName: string;
  eventAction: string;
  fallbackHeadSha: string | null;
  previousHeadSha?: string | null;
  gateMode?: 'evaluate' | 'resolve' | 'reevaluate-sha';
  expectedHeadSha?: string | null;
  targetHeadSha?: string | null;
  previousBaseRef?: string | null;
  githubOutputPath?: string;
  stepSummaryPath?: string;
}

export function isTrustedCodexActor(actor: GateActor | null | undefined): boolean;
export function parseCodexReceiptComment(body: string): ReceiptParseResult;
export function parseCodexSummaryComment(body: string): SummaryParseResult;
export function isNegativeCodexIssueComment(body: string): NegativeIssueCheckResult;
export function truncateStatusDescription(text: string): string;
export function evaluateCodexGate(
  snapshot: PullRequestSnapshot,
  options?: EvaluateOptions,
): GateDecision;
export function aggregateHeadDecisions(evaluations: PullRequestDecisionEntry[]): GateDecision;
export function parseGateEnv(env?: Record<string, string | undefined>): CodexGateConfig;
