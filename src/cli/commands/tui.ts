import type { Command } from 'commander';
import type {
  LaunchTuiPort,
  PrStateFilter,
  WorkbenchProviderId,
} from '../../ports/pr-workbench.js';
import { status } from '../output.js';

export interface TuiFlags {
  repo?: string;
  pr?: string;
  state?: string;
  model?: string;
  provider?: WorkbenchProviderId;
  ollamaHost?: string;
  config?: string;
  trustPrCode?: boolean;
}

export interface TuiCommandDeps {
  workspace: () => string;
  launchTui: LaunchTuiPort;
}

const VALID_STATES = new Set<PrStateFilter>(['open', 'closed', 'all']);

export async function runTuiCommand(flags: TuiFlags, deps: TuiCommandDeps): Promise<void> {
  let prNumber: number | undefined;
  if (flags.pr !== undefined) {
    const parsed = Number.parseInt(flags.pr, 10);
    if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== flags.pr.trim()) {
      status(`Invalid --pr value "${flags.pr}". Expected a positive integer.`);
      process.exitCode = 1;
      return;
    }
    prNumber = parsed;
  }

  let state: PrStateFilter | undefined;
  if (flags.state !== undefined) {
    if (!VALID_STATES.has(flags.state as PrStateFilter)) {
      status(`Invalid --state value "${flags.state}". Expected open, closed, or all.`);
      process.exitCode = 1;
      return;
    }
    state = flags.state as PrStateFilter;
  }

  await deps.launchTui({
    workspace: deps.workspace(),
    ...(flags.repo !== undefined ? { repo: flags.repo } : {}),
    ...(prNumber !== undefined ? { pr: prNumber } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(flags.model !== undefined ? { model: flags.model } : {}),
    ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
    ...(flags.ollamaHost !== undefined ? { ollamaHost: flags.ollamaHost } : {}),
    ...(flags.config !== undefined ? { configPath: flags.config } : {}),
    ...(flags.trustPrCode === true ? { trustPrCode: true } : {}),
  });
}

export function registerTui(program: Command, deps: TuiCommandDeps): void {
  program
    .command('tui')
    .description('Open the full-screen interactive terminal dashboard for PRs and local reviews')
    .option('--repo <owner/repo>', 'Override GitHub repository (defaults to origin remote)')
    .option('--pr <number>', 'Open directly to a specific pull request number')
    .option('--state <state>', 'Initial PR state filter (open | closed | all)', 'open')
    .option('--model <id>', 'Override the review model')
    .option('--provider <id>', 'Override the LLM provider (anthropic | openai | ollama)')
    .option('--ollama-host <url>', 'Override the Ollama base URL')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)')
    .option(
      '--trust-pr-code',
      'Allow checkout-executing scanners (eslint/tsc/coverage) to run on fetched PR checkouts',
      false,
    )
    .action(async (flags: TuiFlags) => {
      await runTuiCommand(flags, deps);
    });
}
