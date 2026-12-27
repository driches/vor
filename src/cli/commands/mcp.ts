import type { Command } from 'commander';
import { startMcpServer } from '../../mcp/server.js';
import type { VorToolDeps } from '../../mcp/tools.js';

export function registerMcp(program: Command, createDeps: () => VorToolDeps): void {
  program
    .command('mcp')
    .description('Run VOR as an MCP server over stdio (for agents like Claude Code)')
    .action(async () => {
      await startMcpServer(createDeps());
    });
}
