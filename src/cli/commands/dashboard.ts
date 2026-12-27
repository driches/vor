import type { Command } from 'commander';
import type { DashboardDeps } from '../../dashboard/api.js';
import { startDashboard } from '../../dashboard/server.js';
import type { OpenExternalUrlPort } from '../../ports/pr-workbench.js';

function parsePort(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
}

export function registerDashboard(
  program: Command,
  createDeps: (opts?: { repo?: string; trustPrCode?: boolean }) => DashboardDeps,
  openUrl?: OpenExternalUrlPort,
): void {
  program
    .command('dashboard')
    .description('Start the local VOR dashboard (web UI for PRs, diffs, and running reviews)')
    .option('--port <n>', 'Port to listen on (0 for an ephemeral port)', '4310')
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
        const port = parsePort(flags.port);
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
