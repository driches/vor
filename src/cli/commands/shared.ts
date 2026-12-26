import { inferProviderFromModel } from '../../llm/index.js';
import { repoRoot } from '../../local/git.js';
import { status } from '../output.js';

/**
 * Resolve the workspace a CLI command operates on — the repository root, not the
 * raw cwd. `runLocalReview` saves run records under the repo-root project slug,
 * so the history commands (`runs list/show`) must read from the same root or a
 * review started in a subdirectory would be invisible to them.
 */
export function workspace(): string {
  return repoRoot(process.cwd());
}

/**
 * Exit early with a clear message when no model API key (or Ollama local/host
 * configuration) is configured. The orchestrator would otherwise skip the
 * review with a `skipped_no_key_*` outcome, which is confusing on the CLI.
 */
export function requireApiKey(opts?: {
  provider?: string;
  model?: string;
  ollamaHost?: string;
}): void {
  const hasAnthropic = (process.env.ANTHROPIC_API_KEY?.trim().length ?? 0) > 0;
  const hasOpenai = (process.env.OPENAI_API_KEY?.trim().length ?? 0) > 0;
  const hasOllamaKey = (process.env.OLLAMA_API_KEY?.trim().length ?? 0) > 0;
  const hasOllamaHost =
    (opts?.ollamaHost?.trim().length ?? 0) > 0 ||
    (process.env.OLLAMA_HOST?.trim().length ?? 0) > 0 ||
    (process.env.INPUT_OLLAMA_HOST?.trim().length ?? 0) > 0;
  let inferredOllama = false;
  if (opts?.model) {
    try {
      inferredOllama = inferProviderFromModel(opts.model) === 'ollama';
    } catch {
      inferredOllama = false;
    }
  }
  const usesOllama = opts?.provider === 'ollama' || inferredOllama || hasOllamaKey || hasOllamaHost;
  if (hasAnthropic || hasOpenai || usesOllama) return;
  status(
    'No model API key found. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, OLLAMA_API_KEY, or pass --provider ollama.',
  );
  process.exit(2);
}
