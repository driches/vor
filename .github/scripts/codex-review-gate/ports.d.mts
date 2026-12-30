import type {
  CodexGateConfig,
  GateDecision,
  PullRequestMeta,
  PullRequestSnapshot,
} from './domain.mjs';

export interface FetchSnapshotArgs {
  owner: string;
  repo: string;
  pullNumber: number;
  token: string;
  graphqlUrl?: string;
  maxPages?: number;
  onHeadResolved?: (meta: PullRequestMeta) => void;
}

export interface ListOpenPullRequestsForHeadArgs {
  owner: string;
  repo: string;
  sha: string;
  targetBaseBranch: string;
  token: string;
  apiUrl?: string;
  maxPages?: number;
}

export interface ListOpenPullRequestsResult {
  pullNumbers: number[];
  truncated: boolean;
}

export interface PostCommitStatusArgs {
  owner: string;
  repo: string;
  sha: string;
  state: 'success' | 'failure' | 'pending' | 'error';
  description: string;
  targetUrl?: string;
  context?: string;
  token: string;
  apiUrl?: string;
}

export interface FetchPullRequestHeadArgs {
  owner: string;
  repo: string;
  pullNumber: number;
  token: string;
  apiUrl?: string;
}

export interface PullRequestHeadInfo {
  number: number;
  state: string;
  baseRefName: string;
  headRefOid: string;
}

export interface ResolveTargetsResult {
  headSha: string;
  beforeSha: string;
  shouldRun: boolean;
}

export interface ReevaluateShaResult {
  decision: GateDecision;
  posted: boolean;
}

export interface CodexGateSourceControlPort {
  fetchPullRequestHead?(args: FetchPullRequestHeadArgs): Promise<PullRequestHeadInfo>;
  fetchPullRequestSnapshot(args: FetchSnapshotArgs): Promise<PullRequestSnapshot>;
  listOpenPullRequestsForHead(
    args: ListOpenPullRequestsForHeadArgs,
  ): Promise<ListOpenPullRequestsResult>;
  postCommitStatus(args: PostCommitStatusArgs): Promise<unknown>;
}

export interface GateSummarySinkPort {
  writeSummary(lines: string[]): void;
}

export interface GateLoggerPort {
  info(message: string): void;
}

export interface RunGatePorts {
  sourceControl: CodexGateSourceControlPort;
  summarySink: GateSummarySinkPort;
  logger: GateLoggerPort;
  maxPages?: number;
}

export interface RunGateResult {
  decision: GateDecision;
  snapshot: PullRequestSnapshot;
  posted: boolean;
}

export type { CodexGateConfig };
