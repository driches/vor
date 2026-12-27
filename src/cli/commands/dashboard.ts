import type { Command } from 'commander';
import { startDashboard } from '../../dashboard/server.js';

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 1 and 65535.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 1 and 65535.`);
  }
  return parsed;
}

export function registerDashboard(program: Command): void {
  program
    .command('dashboard')
    .description('Start the local VOR dashboard (web UI for browsing and running reviews)')
    .option('--port <n>', 'Port to listen on', '4310')
    .option('--host <host>', 'Host to bind to (loopback only)', '127.0.0.1')
    .option('--no-open', 'Do not open a browser window')
    .action(async (flags: { port: string; host: string; open: boolean }) => {
      const port = parsePort(flags.port);
      await startDashboard({ port, host: flags.host, open: flags.open });
    });
}
