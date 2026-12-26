import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Command } from 'commander';
import type { ProviderId } from '../../llm/types.js';
import type { PrStateFilter } from '../../local/pr-service.js';
import type { LaunchTuiOptions } from '../../tui/launch.js';
import { status } from '../output.js';
import { workspace } from './shared.js';

export interface TuiFlags {
  repo?: string;
  pr?: string;
  state?: string;
  model?: string;
  provider?: ProviderId;
  ollamaHost?: string;
  config?: string;
  trustPrCode?: boolean;
}

const VALID_STATES = new Set<PrStateFilter>(['open', 'closed', 'all']);

async function loadLaunchTui(): Promise<(opts: LaunchTuiOptions) => Promise<void>> {
  // In the shipped CJS bundle (dist/cli.js), load the sibling ESM bundle
  // `dist/tui.mjs` dynamically so Ink and React never enter dist/cli.js.
  if (typeof require !== 'undefined') {
    const tuiUrl = pathToFileURL(join(__dirname, 'tui.mjs')).href;
    const mod = (await import(tuiUrl)) as { launchTui: (opts: LaunchTuiOptions) => Promise<void> };
    return mod.launchTui;
  }
  const mod = (await import('../../tui/launch.js')) as {
    launchTui: (opts: LaunchTuiOptions) => Promise<void>;
  };
  return mod.launchTui;
}

export async function runTuiCommand(flags: TuiFlags): Promise<void> {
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

  const launchTui = await loadLaunchTui();
  await launchTui({
    workspace: workspace(),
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

export function registerTui(program: Command): void {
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
      await runTuiCommand(flags);
    });
}
