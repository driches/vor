/**
 * Local workbench composition root for `vor tui` and `vor dashboard`.
 *
 * Wires concrete outbound adapters (`src/local/git.ts`, `src/local/store.ts`,
 * `src/local/review.ts`, `src/local/pr-service.ts`, `src/local/open-url.ts`,
 * `src/github/client.ts`, `src/references/loader.ts`) into inbound adapters.
 *
 * NEVER imported by `src/index.ts` or `src/orchestrator.ts` (enforced by
 * `.vor/architecture.yml` and `scripts/verify-dist.ts`).
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import type { DashboardDeps, ReviewJob } from '../dashboard/api.js';
import { createOctokit } from '../github/client.js';
import { repoRoot } from '../local/git.js';
import { openExternalUrl } from '../local/open-url.js';
import { createPrService } from '../local/pr-service.js';
import { runLocalReview } from '../local/review.js';
import { getRun, listRuns, saveRun } from '../local/store.js';
import type {
  DashboardReferencesPayload,
  LaunchTuiOptions,
  LaunchTuiPort,
  LoadDashboardReferencesPort,
  OpenExternalUrlPort,
} from '../ports/pr-workbench.js';
import { loadReferences } from '../references/loader.js';
import { listReferenceCatalog } from '../references/search.js';

export interface WorkbenchCliDeps {
  workspace: () => string;
  launchTui: LaunchTuiPort;
  createDashboardDeps: (opts?: { repo?: string; trustPrCode?: boolean }) => DashboardDeps;
  openUrl: OpenExternalUrlPort;
}

async function loadLaunchTui(): Promise<LaunchTuiPort> {
  // In the shipped CJS bundle (dist/cli.js), load the sibling ESM bundle
  // `dist/tui.mjs` dynamically so Ink and React never enter dist/cli.js.
  if (typeof require !== 'undefined') {
    const tuiUrl = pathToFileURL(join(__dirname, 'tui.mjs')).href;
    const mod = (await import(tuiUrl)) as { launchTui: (opts: LaunchTuiOptions) => Promise<void> };
    return mod.launchTui;
  }
  const mod = (await import('../tui/launch.js')) as {
    launchTui: (opts: LaunchTuiOptions) => Promise<void>;
  };
  return mod.launchTui;
}

const loadDashboardReferences: LoadDashboardReferencesPort = async ({
  workspaceDir,
  config,
}): Promise<DashboardReferencesPayload> => {
  const token = process.env.GITHUB_TOKEN?.trim();
  const octokit = token ? createOctokit({ auth: token }) : undefined;
  const corpus = await loadReferences({
    config,
    workspaceDir,
    ...(octokit ? { octokit } : {}),
    forceRefresh: false,
  });
  return {
    enabled: true,
    corpus_digest: corpus.corpus_digest,
    total_inline_bytes: corpus.total_inline_bytes,
    total_bytes: corpus.total_bytes,
    cache_dir: corpus.cache_dir,
    cache_stats: corpus.cache_stats,
    warnings: corpus.warnings,
    docs: listReferenceCatalog(corpus),
  };
};

export function createLocalDashboardDeps(
  workspace?: string,
  opts?: { repo?: string; trustPrCode?: boolean },
): DashboardDeps {
  const resolvedWorkspace = workspace ?? repoRoot(process.cwd());
  const jobs = new Map<string, ReviewJob>();
  return {
    runLocalReview,
    saveRun,
    listRuns,
    getRun,
    workspace: resolvedWorkspace,
    workspaceResolveLoader: loadWorkspaceResolveContext,
    ...(opts?.trustPrCode === true ? { trustPrCode: true } : {}),
    prService: createPrService({
      workspace: resolvedWorkspace,
      ...(opts?.repo !== undefined ? { repoOverride: opts.repo } : {}),
      ...(opts?.trustPrCode === true ? { trustPrCode: true } : {}),
    }),
    loadReferences: loadDashboardReferences,
    jobs,
  };
}

export function createWorkbenchCliDeps(): WorkbenchCliDeps {
  return {
    workspace: () => repoRoot(process.cwd()),
    launchTui: async (opts) => {
      const launch = await loadLaunchTui();
      await launch(opts);
    },
    createDashboardDeps: (opts) => createLocalDashboardDeps(undefined, opts),
    openUrl: openExternalUrl,
  };
}
