/**
 * Local CLI, MCP, and Dashboard composition root.
 *
 * Wires concrete local outbound adapters (`src/local/git.ts`,
 * `src/local/git-source-control.ts`, `src/local/store.ts`, `src/local/review.ts`,
 * `src/github/`, `src/references/cache.ts`, `src/references/loader.ts`,
 * `src/architecture/workspace-resolve.ts`, and `node:fs` temp workspaces)
 * into `adapters_in`.
 *
 * NEVER imported by `src/index.ts`, `src/orchestrator.ts`, or
 * `src/composition/action.ts` (enforced by `scripts/verify-dist.ts`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import type { RefsCommandDeps } from '../cli/commands/refs.js';
import type { DashboardDeps } from '../dashboard/api.js';
import { createOctokit } from '../github/client.js';
import { parseUnifiedDiff } from '../github/diff-parser.js';
import { createOctokitRemoteRepoContent } from '../github/source-control-adapter.js';
import { createLocalSourceControl } from '../local/git-source-control.js';
import { repoRoot } from '../local/git.js';
import { runLocalReview } from '../local/review.js';
import { getRun, listRuns, saveRun } from '../local/store.js';
import { runOrchestrator } from '../orchestrator.js';
import type { McpToolDeps, TempWorkspace, TempWorkspacePort } from '../ports/mcp.js';
import type { ReferenceLoaderPort } from '../ports/references.js';
import type { LocalWorkspacePort, RunStorePort, WorkspaceResolveLoader } from '../ports/runtime.js';
import type { RemoteRepoContentPort } from '../ports/source-control.js';
import type { RunLocalReviewPort } from '../ports/use-cases.js';
import { DiskReferenceCache, resolveReferenceCacheDir } from '../references/cache.js';
import {
  canonicalWorkspaceId,
  createReferenceLoader,
  normalizeSourceInput,
} from '../references/loader.js';
import { isSafeRelativePath } from '../util/path-safety.js';

export interface CliDeps {
  workspace: LocalWorkspacePort;
  runLocalReview: RunLocalReviewPort;
  runStore: RunStorePort;
  workspaceResolveLoader: WorkspaceResolveLoader;
  loadReferences: ReferenceLoaderPort;
  createReferenceCache: RefsCommandDeps['createReferenceCache'];
  resolveReferenceCacheDir: typeof resolveReferenceCacheDir;
  canonicalWorkspaceId: typeof canonicalWorkspaceId;
  normalizeSourceInput: typeof normalizeSourceInput;
  createOptionalRemoteRepo: () => RemoteRepoContentPort | null;
  createDashboardDeps: (workspace?: string) => DashboardDeps;
  createMcpDeps: () => McpToolDeps;
}

export function createFsTempWorkspacePort(): TempWorkspacePort {
  return {
    create(prefix: string): TempWorkspace {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      return {
        dir,
        writeFiles(files: ReadonlyMap<string, string>): void {
          for (const [relPath, content] of files) {
            if (!isSafeRelativePath(dir, relPath)) {
              throw new Error(`Invalid file path "${relPath}". Path escapes temporary workspace.`);
            }
            const dest = resolve(dir, relPath);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, content, 'utf-8');
          }
        },
        cleanup(): void {
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  };
}

function createOptionalRemoteRepo(): RemoteRepoContentPort | null {
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) return null;
  return createOctokitRemoteRepoContent(createOctokit({ auth: token }));
}

function createLocalDashboardDeps(workspace?: string): DashboardDeps {
  return {
    runLocalReview,
    saveRun,
    listRuns,
    getRun,
    workspace: workspace ?? repoRoot(process.cwd()),
    workspaceResolveLoader: loadWorkspaceResolveContext,
  };
}

function createLocalMcpDeps(workspace?: string): McpToolDeps {
  return {
    runLocalReview,
    saveRun,
    listRuns,
    getRun,
    repoRoot,
    workspaceResolveLoader: loadWorkspaceResolveContext,
    loadReferences: createReferenceLoader(),
    createOptionalRemoteRepo,
    createRemoteRepo: (token: string) =>
      createOctokitRemoteRepoContent(createOctokit({ auth: token })),
    runOrchestrator,
    parseUnifiedDiff,
    createDiffSourceControl: createLocalSourceControl,
    tempWorkspace: createFsTempWorkspacePort(),
    ...(workspace !== undefined ? { workspace } : {}),
  };
}

export function createCliDeps(): CliDeps {
  return {
    workspace: { repoRoot },
    runLocalReview,
    runStore: { saveRun, listRuns, getRun },
    workspaceResolveLoader: loadWorkspaceResolveContext,
    loadReferences: createReferenceLoader(),
    createReferenceCache: (cacheDir, maxBytes) => new DiskReferenceCache(cacheDir, maxBytes),
    resolveReferenceCacheDir,
    canonicalWorkspaceId,
    normalizeSourceInput,
    createOptionalRemoteRepo,
    createDashboardDeps: createLocalDashboardDeps,
    createMcpDeps: createLocalMcpDeps,
  };
}
