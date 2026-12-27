import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGateEnv } from './codex-review-gate/domain.mjs';
import { createGitHubGateAdapter } from './codex-review-gate/github-adapter.mjs';
import { createStepSummaryAdapter } from './codex-review-gate/step-summary-adapter.mjs';
import { runCodexGateUseCase } from './codex-review-gate/use-case.mjs';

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
} from './codex-review-gate/domain.mjs';

export {
  createGitHubGateAdapter,
  fetchPullRequestSnapshot,
  listOpenPullRequestsForHead,
  postCommitStatus,
} from './codex-review-gate/github-adapter.mjs';

export { createStepSummaryAdapter } from './codex-review-gate/step-summary-adapter.mjs';
export { runCodexGateUseCase } from './codex-review-gate/use-case.mjs';

export async function runGate(env = process.env, deps = {}) {
  const config = parseGateEnv(env);
  const log = deps.log ?? ((msg) => process.stdout.write(`${msg}\n`));

  return runCodexGateUseCase(config, {
    sourceControl: createGitHubGateAdapter({
      fetchImpl: deps.fetchImpl,
      sleepImpl: deps.sleepImpl,
    }),
    summarySink: createStepSummaryAdapter(config.stepSummaryPath),
    logger: { info: log },
    maxPages: deps.maxPages,
  });
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  runGate().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`codex-review-gate error: ${message}\n`);
    process.exitCode = 1;
  });
}
