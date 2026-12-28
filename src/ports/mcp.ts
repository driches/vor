/**
 * Core-owned MCP inbound adapter port contracts.
 *
 * Keeps `src/mcp/**` and `src/cli/commands/mcp.ts` decoupled from outbound
 * adapters (`@octokit/rest`, `node:fs` temp workspaces, `src/local/*`,
 * `src/github/*`, `src/references/loader.ts`), matching the hexagonal pattern
 * established in PR #188.
 */

import type { ChangedFile } from '../types.js';
import type { ReferenceLoaderPort } from './references.js';
import type { LocalWorkspacePort, RunStorePort, WorkspaceResolveLoader } from './runtime.js';
import type { RemoteRepoContentPort, SourceControlPort } from './source-control.js';
import type { RunLocalReviewPort, RunOrchestratorPort } from './use-cases.js';

export interface DiffSourceControlOptions {
  owner?: string;
  repo?: string;
  baseSha: string;
  headSha: string;
  files: Array<{
    path: string;
    status: ChangedFile['status'];
    additions: number;
    deletions: number;
    previous_path?: string;
  }>;
  diff: string;
  prMeta: {
    title: string;
    body: string;
    author: string;
    additions: number;
    deletions: number;
  };
  resolveBytes: (path: string, ref: string) => Buffer | null;
}

export type CreateDiffSourceControlPort = (opts: DiffSourceControlOptions) => SourceControlPort;

export type ParseUnifiedDiffPort = (diff: string) => ChangedFile[];

export type CreateRemoteRepoPort = (token: string) => RemoteRepoContentPort;

export interface TempWorkspace {
  readonly dir: string;
  writeFiles(files: ReadonlyMap<string, string>): void;
  cleanup(): void;
}

export interface TempWorkspacePort {
  create(prefix: string): TempWorkspace;
}

export interface McpToolDeps {
  runLocalReview: RunLocalReviewPort;
  saveRun: RunStorePort['saveRun'];
  listRuns: RunStorePort['listRuns'];
  getRun: RunStorePort['getRun'];
  repoRoot?: LocalWorkspacePort['repoRoot'];
  workspaceResolveLoader?: WorkspaceResolveLoader;
  loadReferences?: ReferenceLoaderPort;
  createOptionalRemoteRepo?: () => RemoteRepoContentPort | null;
  createRemoteRepo?: CreateRemoteRepoPort;
  remoteRepo?: RemoteRepoContentPort;
  runOrchestrator?: RunOrchestratorPort;
  parseUnifiedDiff?: ParseUnifiedDiffPort;
  createDiffSourceControl?: CreateDiffSourceControlPort;
  tempWorkspace?: TempWorkspacePort;
  /** Default working directory the tools operate on. Defaults to process.cwd(). */
  workspace?: string;
  /** Additional allowlisted workspace roots for multi-repo MCP hosting. */
  allowedWorkspaces?: string[];
  /** Credential overrides (defaulting to process.env). */
  githubToken?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  ollamaApiKey?: string;
  ollamaHost?: string;
}
