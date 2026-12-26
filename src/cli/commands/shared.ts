import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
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

function configUsesOllama(workspaceDir: string, configPath: string): boolean {
  const fullPath = resolve(workspaceDir, configPath);
  if (!existsSync(fullPath)) return false;
  try {
    const parsed = parseYaml(readFileSync(fullPath, 'utf-8')) as {
      provider?: unknown;
      model?: unknown;
      providers?: { ollama?: { base_url?: unknown } };
    } | null;
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.provider === 'ollama') return true;
    const baseUrl = parsed.providers?.ollama?.base_url;
    if (typeof baseUrl === 'string' && baseUrl.trim().length > 0) return true;
    if (typeof parsed.model === 'string' && parsed.model.trim().length > 0) {
      try {
        return inferProviderFromModel(parsed.model.trim()) === 'ollama';
      } catch {
        return false;
      }
    }
    return false;
  } catch {
    // Let the orchestrator surface malformed YAML with its full error context.
    return false;
  }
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
  configPath?: string;
  workspaceDir?: string;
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
  const configOllama =
    !hasAnthropic &&
    !hasOpenai &&
    !hasOllamaKey &&
    !hasOllamaHost &&
    opts?.provider === undefined &&
    !inferredOllama
      ? configUsesOllama(opts?.workspaceDir ?? workspace(), opts?.configPath ?? '.vor.yml')
      : false;
  const usesOllama =
    opts?.provider === 'ollama' || inferredOllama || hasOllamaKey || hasOllamaHost || configOllama;
  if (hasAnthropic || hasOpenai || usesOllama) return;
  status(
    'No model API key found. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, OLLAMA_API_KEY, or pass --provider ollama.',
  );
  process.exit(2);
}
