import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireApiKey } from './shared.js';

describe('requireApiKey', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    for (const key of [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'OLLAMA_API_KEY',
      'OLLAMA_HOST',
      'INPUT_OLLAMA_HOST',
    ]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    vi.restoreAllMocks();
  });

  it('allows keyless local Ollama configured solely in .vor.yml', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OLLAMA_API_KEY;
    delete process.env.OLLAMA_HOST;
    delete process.env.INPUT_OLLAMA_HOST;

    const dir = mkdtempSync(join(tmpdir(), 'vor-shared-ollama-'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);
    try {
      writeFileSync(
        join(dir, '.vor.yml'),
        ['provider: ollama', 'model: qwen3.8:27b-mlx'].join('\n'),
      );
      expect(() => requireApiKey({ workspaceDir: dir })).not.toThrow();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
