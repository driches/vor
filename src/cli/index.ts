/**
 * `vor` CLI entry point (composition root for local surfaces).
 * Bundled separately to dist/cli.js (never part of the GitHub Action bundle,
 * dist/index.js).
 */

import { Command } from 'commander';
import { pathToFileURL } from 'node:url';
import { createCliDeps } from '../composition/local.js';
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

export function buildProgram(): Command {
  const deps = createCliDeps();
  const program = new Command();
  program
    .name('vor')
    .description('VOR — local AI code review: review, dashboard, and MCP for your working tree')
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
  registerDashboard(program, () => deps.createDashboardDeps());
  registerMcp(program, () => deps.createMcpDeps());
  registerRefs(program, deps);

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
