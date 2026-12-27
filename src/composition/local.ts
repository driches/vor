/**
 * Local CLI, MCP, and Dashboard composition root.
 *
 * Wires concrete local outbound adapters (`src/local/git.ts`,
 * `src/local/store.ts`, `src/local/review.ts`, `src/github/`,
 * `src/references/cache.ts`, `src/references/loader.ts`,
 * `src/architecture/workspace-resolve.ts`) into `adapters_in`.
 *
 * NEVER imported by `src/index.ts`, `src/orchestrator.ts`, or
 * `src/composition/action.ts` (enforced by `scripts/verify-dist.ts`).
 */

import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import type { DashboardDeps } from '../dashboard/api.js';
import { createOctokit } from '../github/client.js';
import { parseUnifiedDiff } from '../github/diff-parser.js';
import { createOctokitRemoteRepoContent } from '../github/source-control-adapter.js';
import { buildLocalOctokit } from '../local/git-octokit.js';
import { repoRoot } from '../local/git.js';
import { runLocalReview } from '../local/review.js';
import { getRun, listRuns, saveRun } from '../local/store.js';
import type { VorToolDeps } from '../mcp/tools.js';
import { runOrchestrator } from '../orchestrator.js';
import type { LocalWorkspacePort, RunStorePort, WorkspaceResolveLoader } from '../ports/runtime.js';
import type { RemoteRepoContentPort } from '../ports/source-control.js';
import type { RunLocalReviewPort } from '../ports/use-cases.js';
import { DiskReferenceCache, resolveReferenceCacheDir } from '../references/cache.js';
import {
  canonicalWorkspaceId,
  createReferenceLoader,
  normalizeSourceInput,
} from '../references/loader.js';
import type { RefsCommandDeps } from '../cli/commands/refs.js';
import type { ReferenceLoaderPort } from '../ports/references.js';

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
  createMcpDeps: () => VorToolDeps;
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

function createLocalMcpDeps(workspace?: string): VorToolDeps {
  return {
    runLocalReview,
    saveRun,
    listRuns,
    getRun,
    repoRoot,
    workspaceResolveLoader: loadWorkspaceResolveContext,
    loadReferences: createReferenceLoader(),
    createOptionalRemoteRepo,
    runOrchestrator,
    parseUnifiedDiff,
    createDiffOctokit: buildLocalOctokit,
    createReferenceOctokit: createOctokit,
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
