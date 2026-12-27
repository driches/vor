import type { Command } from 'commander';
import type { ProviderId } from '../../ports/llm.js';
import type { LocalWorkspacePort, RunStorePort } from '../../ports/runtime.js';
import type { RunLocalReviewPort } from '../../ports/use-cases.js';
import type { ReviewTarget } from '../../local/types.js';
import { NothingToReviewError, ReviewSkippedError } from '../../util/errors.js';
import { out, status } from '../output.js';
import { renderRunRecord } from '../render.js';
import { requireApiKey } from './shared.js';

interface ReviewFlags {
  base?: string;
  head?: string;
  workingTree?: boolean;
  range?: boolean;
  model?: string;
  provider?: ProviderId;
  ollamaHost?: string;
  config?: string;
  json?: boolean;
  save: boolean;
}

export interface ReviewCommandDeps {
  workspace: LocalWorkspacePort;
  runLocalReview: RunLocalReviewPort;
  runStore: Pick<RunStorePort, 'saveRun'>;
}

export function registerReview(program: Command, deps: ReviewCommandDeps): void {
  program
    .command('review')
    .description('Review local changes (auto-detects working tree vs branch range)')
    .option('--working-tree', 'Review uncommitted changes against HEAD')
    .option('--range', 'Review a committed branch range (use with --base/--head)')
    .option('--base <ref>', 'Base ref for range mode (default: origin/main)')
    .option('--head <ref>', 'Head ref for range mode (default: HEAD)')
    .option('--model <id>', 'Override the review model')
    .option('--provider <id>', 'Override the LLM provider (anthropic | openai | ollama)')
    .option('--ollama-host <url>', 'Override the Ollama base URL (local or Ollama Cloud)')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)')
    .option('--json', 'Emit the full run record as JSON on stdout')
    .option('--no-save', 'Do not persist this run to ~/.vor/runs')
    .action(async (flags: ReviewFlags) => {
      const ws = deps.workspace.repoRoot(process.cwd());
      requireApiKey({
        ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags.ollamaHost !== undefined ? { ollamaHost: flags.ollamaHost } : {}),
        ...(flags.config !== undefined ? { configPath: flags.config } : {}),
        workspaceDir: ws,
      });

      const target: ReviewTarget = flags.workingTree
        ? 'working-tree'
        : flags.range
          ? 'range'
          : 'auto';

      try {
        status('Reviewing… (running scanners + agent locally)');
        const record = await deps.runLocalReview({
          workspace: ws,
          target,
          ...(flags.base !== undefined ? { base: flags.base } : {}),
          ...(flags.head !== undefined ? { head: flags.head } : {}),
          ...(flags.model !== undefined ? { model: flags.model } : {}),
          ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
          ...(flags.ollamaHost !== undefined ? { ollamaHost: flags.ollamaHost } : {}),
          ...(flags.config !== undefined ? { configPath: flags.config } : {}),
        });

        if (flags.save) {
          const path = deps.runStore.saveRun(record);
          status(`Saved run ${record.id} → ${path}`);
        }

        if (flags.json) {
          out(JSON.stringify(record, null, 2));
        } else {
          out(renderRunRecord(record));
        }
      } catch (err) {
        if (err instanceof NothingToReviewError) {
          status(err.message);
          return;
        }
        if (err instanceof ReviewSkippedError) {
          status(err.message);
          process.exit(2);
        }
        throw err;
      }
    });
}
