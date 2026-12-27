import { status } from '../output.js';

/**
 * Exit early with a clear message when no model API key is configured.
 */
export function requireApiKey(): void {
  const hasKey =
    (process.env.ANTHROPIC_API_KEY?.trim().length ?? 0) > 0 ||
    (process.env.OPENAI_API_KEY?.trim().length ?? 0) > 0;
  if (!hasKey) {
    status('No model API key found. Set ANTHROPIC_API_KEY or OPENAI_API_KEY and retry.');
    process.exit(2);
  }
}
