import type { PullRequestSnapshot } from './domain.mjs';
import type {
  CodexGateSourceControlPort,
  FetchPullRequestHeadArgs,
  FetchSnapshotArgs,
  ListOpenPullRequestsForHeadArgs,
  ListOpenPullRequestsResult,
  PostCommitStatusArgs,
  PullRequestHeadInfo,
} from './ports.d.mts';

export interface GitHubAdapterDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export function fetchPullRequestHead(
  args: FetchPullRequestHeadArgs & GitHubAdapterDeps,
): Promise<PullRequestHeadInfo>;

export function fetchPullRequestSnapshot(
  args: FetchSnapshotArgs & GitHubAdapterDeps,
): Promise<PullRequestSnapshot>;

export function listOpenPullRequestsForHead(
  args: ListOpenPullRequestsForHeadArgs & GitHubAdapterDeps,
): Promise<ListOpenPullRequestsResult>;

export function postCommitStatus(args: PostCommitStatusArgs & GitHubAdapterDeps): Promise<unknown>;

export function createGitHubGateAdapter(deps?: GitHubAdapterDeps): CodexGateSourceControlPort;
