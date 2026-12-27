import type { Command } from 'commander';
import { isLoopbackHost } from '../../mcp/http-security.js';
import { startHttpMcpServer } from '../../mcp/http-server.js';
import { startMcpServer } from '../../mcp/server.js';
import type { VorToolDeps } from '../../mcp/tools.js';
import { parseListEnv } from '../../mcp/workspaces.js';
import { logger } from '../../util/logger.js';

interface McpFlags {
  transport: string;
  host: string;
  port: string;
  path: string;
  token?: string;
  allowUnauthenticated?: boolean;
  allowedHost: string[];
  workspace: string[];
  stateless?: boolean;
}

function collect(value: string, prev: string[]): string[] {
  return [...prev, value];
}

function mergeUnique(...lists: readonly string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
}

export function registerMcp(program: Command, createDeps: () => VorToolDeps): void {
  program
    .command('mcp')
    .description('Run VOR as an MCP server over stdio or Streamable HTTP (local or Tailscale)')
    .option(
      '--transport <mode>',
      'Transport mode: stdio | http (env: VOR_MCP_TRANSPORT)',
      process.env.VOR_MCP_TRANSPORT?.trim() || 'stdio',
    )
    .option(
      '--host <host>',
      'HTTP bind host (default: 127.0.0.1 for local or tailscale serve; env: VOR_MCP_HOST)',
      process.env.VOR_MCP_HOST?.trim() || '127.0.0.1',
    )
    .option(
      '--port <n>',
      'HTTP port to listen on (env: VOR_MCP_PORT)',
      process.env.VOR_MCP_PORT?.trim() || '4311',
    )
    .option(
      '--path <path>',
      'HTTP MCP endpoint path (env: VOR_MCP_PATH)',
      process.env.VOR_MCP_PATH?.trim() || '/mcp',
    )
    .option(
      '--token <secret>',
      'Bearer token for HTTP auth (prefer VOR_MCP_TOKEN env var to avoid shell history)',
    )
    .option(
      '--allow-unauthenticated',
      'Allow binding HTTP to a non-loopback host without a Bearer token (use only with strict Tailscale ACLs)',
      false,
    )
    .option(
      '--allowed-host <host>',
      'Allow extra Host/Origin hostnames (repeatable; merged with VOR_MCP_ALLOWED_HOSTS)',
      collect,
      [],
    )
    .option(
      '--workspace <dir>',
      'Allowlist workspace directory for MCP tools (repeatable; merged with VOR_MCP_WORKSPACES)',
      collect,
      [],
    )
    .option('--stateless', 'Run HTTP MCP server in stateless JSON-response mode', false)
    .action(async (flags: McpFlags) => {
      const transport = flags.transport.trim().toLowerCase();
      if (transport !== 'stdio' && transport !== 'http') {
        throw new Error(`Invalid --transport "${flags.transport}". Expected "stdio" or "http".`);
      }

      const allowedWorkspaces = mergeUnique(
        parseListEnv(process.env.VOR_MCP_WORKSPACES),
        flags.workspace,
      );
      const deps = {
        ...createDeps(),
        ...(allowedWorkspaces.length > 0 ? { allowedWorkspaces } : {}),
      };

      if (transport === 'stdio') {
        await startMcpServer(deps);
        return;
      }

      const port = parsePort(flags.port);
      const token = flags.token?.trim() || process.env.VOR_MCP_TOKEN?.trim() || undefined;
      const allowedHosts = mergeUnique(
        parseListEnv(process.env.VOR_MCP_ALLOWED_HOSTS),
        flags.allowedHost,
      );

      const handle = await startHttpMcpServer({
        host: flags.host,
        port,
        path: flags.path,
        ...(token !== undefined ? { token } : {}),
        allowUnauthenticated: Boolean(flags.allowUnauthenticated),
        allowedHosts,
        stateless: Boolean(flags.stateless),
        deps,
      });

      if (isLoopbackHost(handle.host)) {
        await logger.info(
          `Tailscale Serve: tailscale serve --bg --https=443 http://127.0.0.1:${handle.port}`,
        );
      }
      await logger.info(`Health check: ${handle.healthUrl}`);

      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
}
