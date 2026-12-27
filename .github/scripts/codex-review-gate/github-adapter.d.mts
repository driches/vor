import type { PullRequestSnapshot } from './domain.mjs';
import type {
  CodexGateSourceControlPort,
  FetchSnapshotArgs,
  ListOpenPullRequestsForHeadArgs,
  ListOpenPullRequestsResult,
  PostCommitStatusArgs,
} from './ports.d.mts';

export interface GitHubAdapterDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export function fetchPullRequestSnapshot(
  args: FetchSnapshotArgs & GitHubAdapterDeps,
): Promise<PullRequestSnapshot>;

export function listOpenPullRequestsForHead(
  args: ListOpenPullRequestsForHeadArgs & GitHubAdapterDeps,
): Promise<ListOpenPullRequestsResult>;

export function postCommitStatus(args: PostCommitStatusArgs & GitHubAdapterDeps): Promise<unknown>;

export function createGitHubGateAdapter(deps?: GitHubAdapterDeps): CodexGateSourceControlPort;
