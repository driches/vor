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

export interface CodexGateSourceControlPort {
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
