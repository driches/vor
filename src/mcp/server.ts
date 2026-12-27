/**
 * VOR MCP server factory and stdio entry point.
 *
 *   claude mcp add vor -- npx -y @driches/vor mcp
 *
 * For remote/Tailscale hosting, see `startHttpMcpServer` in `./http-server.js`:
 *
 *   vor mcp --transport http --port 4311
 *
 * In stdio mode, stdout is owned by the JSON-RPC transport, so the very first
 * thing we do is route all logging to stderr (`useStderr`) — otherwise the
 * orchestrator's progress lines and secret-mask commands would corrupt the
 * protocol stream.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { useStderr } from '../util/logger.js';
import { packageVersion } from '../util/package-version.js';
import {
  checkArchitectureInput,
  createHandlers,
  defaultDeps,
  explainArchitectureInput,
  getConfigInput,
  getRunInput,
  listReferencesInput,
  listRunsInput,
  listWorkspacesInput,
  readReferenceInput,
  reviewDiffInput,
  reviewInput,
  reviewPrInput,
  type VorToolDeps,
} from './tools.js';

export {
  startHttpMcpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from './http-server.js';

export function buildMcpServer(deps: VorToolDeps = defaultDeps()): McpServer {
  const server = new McpServer({ name: 'vor', version: packageVersion() });
  const handlers = createHandlers(deps);

  server.registerTool(
    'list_workspaces',
    {
      description:
        'List the default workspace and all allowlisted workspace roots configured on this VOR MCP server.',
      inputSchema: listWorkspacesInput,
    },
    handlers.list_workspaces,
  );

  server.registerTool(
    'review_local_changes',
    {
      description:
        'Run a full VOR code review (scanners + AI agent) on local changes and return findings. ' +
        'Auto-detects uncommitted working-tree changes vs a committed branch range.',
      inputSchema: reviewInput,
    },
    handlers.review_local_changes,
  );

  server.registerTool(
    'review_pr',
    {
      description:
        'Run a full VOR code review on a GitHub pull request by owner, repo, and pull_number ' +
        'without requiring a local checkout. Defaults to dry_run: true.',
      inputSchema: reviewPrInput,
    },
    handlers.review_pr,
  );

  server.registerTool(
    'review_diff',
    {
      description:
        'Run a VOR code review on a supplied unified diff (with optional file contents and ' +
        '.vor.yml config) in an isolated temporary workspace. Always dry-run.',
      inputSchema: reviewDiffInput,
    },
    handlers.review_diff,
  );

  server.registerTool(
    'list_runs',
    {
      description: 'List recent local VOR review runs for this project, newest first.',
      inputSchema: listRunsInput,
    },
    handlers.list_runs,
  );

  server.registerTool(
    'get_run',
    {
      description: 'Fetch a single past VOR review run by id, including all findings.',
      inputSchema: getRunInput,
    },
    handlers.get_run,
  );

  server.registerTool(
    'get_config',
    {
      description:
        'Return the resolved .vor.yml configuration (defaults merged with the repo config).',
      inputSchema: getConfigInput,
    },
    handlers.get_config,
  );

  server.registerTool(
    'check_architecture',
    {
      description:
        'Run a deterministic, zero-LLM-cost architecture standards check across the entire repository (hexagonal, DDD, clean, layered, modular-monolith, or custom).',
      inputSchema: checkArchitectureInput,
    },
    handlers.check_architecture,
  );

  server.registerTool(
    'explain_architecture',
    {
      description:
        'Explain which architecture layer and bounded context a file belongs to, and check each of its imports against configured architecture rules.',
      inputSchema: explainArchitectureInput,
    },
    handlers.explain_architecture,
  );

  server.registerTool(
    'list_references',
    {
      description:
        'Load and cache configured reference documentation and engineering standards, returning the document catalog and cache statistics.',
      inputSchema: listReferencesInput,
    },
    handlers.list_references,
  );

  server.registerTool(
    'read_reference',
    {
      description:
        'Read a cached reference documentation or standards file by ID (with optional section or line range), search within a document with `{ id, query }`, or search across all configured reference docs by keyword.',
      inputSchema: readReferenceInput,
    },
    handlers.read_reference,
  );

  return server;
}

export async function startMcpServer(deps: VorToolDeps = defaultDeps()): Promise<void> {
  useStderr(); // stdout belongs to JSON-RPC from here on.
  const server = buildMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
