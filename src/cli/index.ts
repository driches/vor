/**
 * `vor` CLI entry point (composition root for local surfaces).
 * Bundled separately to dist/cli.js (never part of the GitHub Action bundle,
 * dist/index.js).
 */

import { Command } from 'commander';
import { pathToFileURL } from 'node:url';
import { createCliDeps } from '../composition/local.js';
import { createWorkbenchCliDeps } from '../composition/workbench.js';
import { useStderr } from '../util/logger.js';
import { packageVersion } from '../util/package-version.js';
import { status } from './output.js';
import { registerArch } from './commands/arch.js';
import { registerConfig } from './commands/config.js';
import { registerDashboard } from './commands/dashboard.js';
import { registerMcp } from './commands/mcp.js';
import { registerRefs } from './commands/refs.js';
import { registerReview } from './commands/review.js';
import { registerRuns } from './commands/runs.js';
import { registerTui, runTuiCommand } from './commands/tui.js';

export function buildProgram(): Command {
  const deps = createCliDeps();
  const workbenchDeps = createWorkbenchCliDeps();
  const tuiDeps = {
    workspace: workbenchDeps.workspace,
    launchTui: workbenchDeps.launchTui,
  };

  const program = new Command();
  program
    .name('vor')
    .description('VOR — local AI code review: interactive PR dashboard, review, and MCP')
    .version(packageVersion(), '-v, --version');

  registerArch(program, {
    workspace: deps.workspace,
    workspaceResolveLoader: deps.workspaceResolveLoader,
  });
  registerReview(program, {
    workspace: deps.workspace,
    runLocalReview: deps.runLocalReview,
    runStore: deps.runStore,
  });
  registerRuns(program, {
    workspace: deps.workspace,
    runStore: deps.runStore,
  });
  registerConfig(program, { workspace: deps.workspace });
  registerDashboard(program, workbenchDeps.createDashboardDeps, workbenchDeps.openUrl);
  registerMcp(program, () => deps.createMcpDeps());
  registerRefs(program, deps);
  registerTui(program, tuiDeps);

  program.action(async () => {
    if (process.stdout.isTTY && process.stdin.isTTY) {
      await runTuiCommand({}, tuiDeps);
      return;
    }
    program.outputHelp();
  });

  return program;
}

export async function main(): Promise<void> {
  useStderr();
  const program = buildProgram();
  await program.parseAsync(process.argv);
}

function invokedDirectly(): boolean {
  if (typeof require !== 'undefined' && typeof module !== 'undefined') {
    return require.main === module;
  }
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((err: Error) => {
    status(err.stack ?? err.message);
    process.exit(1);
  });
}
