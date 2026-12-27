import type { Command } from 'commander';
import type { DashboardDeps } from '../../dashboard/api.js';
import { startDashboard } from '../../dashboard/server.js';
import type { OpenExternalUrlPort } from '../../ports/pr-workbench.js';

export function registerDashboard(
  program: Command,
  createDeps: (opts?: { repo?: string; trustPrCode?: boolean }) => DashboardDeps,
  openUrl?: OpenExternalUrlPort,
): void {
  program
    .command('dashboard')
    .description('Start the local VOR dashboard (web UI for PRs, diffs, and running reviews)')
    .option('--port <n>', 'Port to listen on', '4310')
    .option('--host <host>', 'Host to bind to (loopback only)', '127.0.0.1')
    .option('--repo <owner/repo>', 'Override GitHub repository (defaults to origin remote)')
    .option('--no-open', 'Do not open a browser window')
    .option(
      '--trust-pr-code',
      'Allow checkout-executing scanners (eslint/tsc/coverage) to run on fetched PR checkouts',
      false,
    )
    .action(
      async (flags: {
        port: string;
        host: string;
        repo?: string;
        open: boolean;
        trustPrCode?: boolean;
      }) => {
        const port = Number.parseInt(flags.port, 10) || 4310;
        const deps = createDeps({
          ...(flags.repo !== undefined ? { repo: flags.repo } : {}),
          ...(flags.trustPrCode === true ? { trustPrCode: true } : {}),
        });
        await startDashboard({
          port,
          host: flags.host,
          open: flags.open,
          deps,
          ...(openUrl !== undefined ? { openUrl } : {}),
        });
      },
    );
}
