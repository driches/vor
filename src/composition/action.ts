/**
 * GitHub Action composition root.
 *
 * Wires concrete outbound adapters (`src/github/`, `src/llm/`, `src/ocr/`,
 * `src/references/loader.ts`, `src/architecture/workspace-resolve.ts`,
 * `src/scanners/registry.ts`, `src/util/git-grep.ts`, `node:fs`) into
 * `OrchestratorPorts`.
 *
 * IMPORTANT: must NEVER import `src/local/`, `src/cli/`, `src/mcp/`,
 * `src/dashboard/`, `src/composition/local.ts`, or `src/eval/` so `dist/index.js`
 * stays lean (enforced by `scripts/verify-dist.ts`).
 */

import { readFile } from 'node:fs/promises';
import type { Octokit } from '@octokit/rest';
import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import { createOctokit } from '../github/client.js';
import {
  createOctokitRemoteRepoContent,
  createOctokitSourceControl,
} from '../github/source-control-adapter.js';
import { createAnthropicSupportFactories } from '../llm/anthropic-worker.js';
import { createProvider } from '../llm/index.js';
import { recognizeOnce } from '../ocr/recognize.js';
import type { OrchestratorInput, OrchestratorPorts } from '../ports/use-cases.js';
import { createReferenceLoader } from '../references/loader.js';
import { buildEnabledScanners } from '../scanners/registry.js';
import { gitGrepRepoSearch } from '../util/git-grep.js';

export function createActionOrchestratorPorts(input: OrchestratorInput): OrchestratorPorts {
  const overrides = input.ports ?? {};

  const octokitFactory =
    (input.octokitFactory as ((opts: { auth: string }) => Octokit) | undefined) ?? createOctokit;
  const sourceControl =
    overrides.sourceControl ??
    createOctokitSourceControl(octokitFactory({ auth: input.github_token }));

  let referenceRemoteRepo = overrides.referenceRemoteRepo;
  if (referenceRemoteRepo === undefined && input.referenceOctokitFactory) {
    const rawRefClient = input.referenceOctokitFactory({
      auth: input.github_token,
    }) as Octokit | null;
    referenceRemoteRepo = rawRefClient ? createOctokitRemoteRepoContent(rawRefClient) : null;
  }

  const supportFactories = createAnthropicSupportFactories();

  return {
    sourceControl,
    ...(referenceRemoteRepo !== undefined ? { referenceRemoteRepo } : {}),
    loadReferences: overrides.loadReferences ?? createReferenceLoader(),
    providerFactory: overrides.providerFactory ?? input.providerFactory ?? createProvider,
    workerFactory: overrides.workerFactory ?? supportFactories.workerFactory,
    visionFactory: overrides.visionFactory ?? supportFactories.visionFactory,
    ocrRecognizeOnce: overrides.ocrRecognizeOnce ?? recognizeOnce,
    repoSearch: overrides.repoSearch ?? gitGrepRepoSearch,
    workspaceResolveLoader: overrides.workspaceResolveLoader ?? loadWorkspaceResolveContext,
    buildScanners: overrides.buildScanners ?? ((cfg) => buildEnabledScanners(cfg)),
    workspaceFiles: overrides.workspaceFiles ?? {
      async readText(absPath: string): Promise<string | null> {
        try {
          return await readFile(absPath, 'utf-8');
        } catch (err) {
          // Optional workspace config files are legitimately absent in CI; return
          // null for ENOENT and propagate permission or I/O errors to the caller.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return null;
          }
          throw err;
        }
      },
    },
  };
}
