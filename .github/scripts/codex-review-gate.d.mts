import type { RunGateResult } from './codex-review-gate/ports.d.mts';

export {
  CODEX_BOT_LOGIN,
  CODEX_BOT_USER_ID,
  DEFAULT_MAX_PAGES,
  MAX_SHARED_HEAD_PRS,
  STATUS_CONTEXT,
  TARGET_BASE_BRANCH,
  aggregateHeadDecisions,
  evaluateCodexGate,
  isNegativeCodexIssueComment,
  isTrustedCodexActor,
  parseCodexReceiptComment,
  parseCodexSummaryComment,
  parseGateEnv,
  truncateStatusDescription,
  type CodexGateConfig,
  type EvaluateOptions,
  type GateActor,
  type GateComment,
  type GateDecision,
  type GateReview,
  type NegativeIssueCheckResult,
  type PullRequestDecisionEntry,
  type PullRequestMeta,
  type PullRequestSnapshot,
  type ReceiptParseResult,
  type SummaryParseResult,
  type SummarySectionActive,
  type SummarySectionInactive,
} from './codex-review-gate/domain.mjs';

export {
  createGitHubGateAdapter,
  fetchPullRequestHead,
  fetchPullRequestSnapshot,
  listOpenPullRequestsForHead,
  postCommitStatus,
  type GitHubAdapterDeps,
} from './codex-review-gate/github-adapter.mjs';

export { createStepSummaryAdapter } from './codex-review-gate/step-summary-adapter.mjs';
export {
  resolveGateTargetsUseCase,
  runCodexGateUseCase,
  runReevaluateShaUseCase,
} from './codex-review-gate/use-case.mjs';

export type {
  CodexGateSourceControlPort,
  FetchPullRequestHeadArgs,
  FetchSnapshotArgs,
  GateLoggerPort,
  GateSummarySinkPort,
  ListOpenPullRequestsForHeadArgs,
  ListOpenPullRequestsResult,
  PostCommitStatusArgs,
  PullRequestHeadInfo,
  ReevaluateShaResult,
  ResolveTargetsResult,
  RunGatePorts,
  RunGateResult,
} from './codex-review-gate/ports.d.mts';

export interface RunGateDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  maxPages?: number;
  log?: (message: string) => void;
}

export function runGate(
  env?: Record<string, string | undefined>,
  deps?: RunGateDeps,
): Promise<RunGateResult>;
