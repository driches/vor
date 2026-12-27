#!/usr/bin/env node
/**
 * CLI runner for Hugging Face real-world code-review & CVE patch evaluation (`npm run eval:hf`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inferProviderFromModel } from '../../src/llm/index.js';
import type { ProviderId } from '../../src/llm/types.js';
import { runHfEvalSuite } from './hf-runner.js';

function resolveGitHubToken(): string {
  const fromEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return ''; // unauthenticated requests can still hit lower rate limits for public repos
  }
}

function getArg(argv: readonly string[], flag: string, def?: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : def;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const datasetRaw = getArg(argv, '--dataset', 'all')!;
  if (datasetRaw !== 'qodo' && datasetRaw !== 'circl' && datasetRaw !== 'all') {
    throw new Error(`Invalid --dataset "${datasetRaw}" (expected qodo|circl|all)`);
  }
  const limit = Number.parseInt(getArg(argv, '--limit', '8')!, 10);
  const circlNegatives = Number.parseInt(getArg(argv, '--circl-negatives', '4')!, 10);
  const model = getArg(argv, '--model', 'claude-sonnet-4-6')!;
  const providerRaw = getArg(argv, '--provider');
  if (
    providerRaw !== undefined &&
    providerRaw !== 'anthropic' &&
    providerRaw !== 'openai' &&
    providerRaw !== 'ollama'
  ) {
    throw new Error(`Invalid --provider "${providerRaw}" (expected anthropic|openai|ollama)`);
  }
  const provider = providerRaw as ProviderId | undefined;
  const ollamaHost = getArg(argv, '--ollama-host');
  const maxTurns = Number.parseInt(getArg(argv, '--max-turns', '18')!, 10);
  const outputDir = resolve(getArg(argv, '--output-dir', join(process.cwd(), 'eval-reports'))!);
  const useJudge = !argv.includes('--no-judge');
  const refreshCache = argv.includes('--refresh');
  const qodoCheckout = argv.includes('--qodo-checkout');
  const workerDelegation = argv.includes('--worker-delegation');

  const anthropicApiKey = process.env.ANTHROPIC_API_KEY?.trim() ?? '';
  const openaiApiKey = process.env.OPENAI_API_KEY?.trim() ?? '';
  const ollamaApiKey = process.env.OLLAMA_API_KEY?.trim() ?? '';
  let usesOllama = provider === 'ollama';
  if (!usesOllama) {
    try {
      usesOllama = inferProviderFromModel(model) === 'ollama';
    } catch {
      usesOllama = false;
    }
  }
  if (!anthropicApiKey && !openaiApiKey && !usesOllama) {
    throw new Error('ANTHROPIC_API_KEY or OPENAI_API_KEY must be set (or use --provider ollama)');
  }
  if (useJudge && !anthropicApiKey) {
    throw new Error(
      'ANTHROPIC_API_KEY is required when semantic judge is enabled (or pass --no-judge)',
    );
  }
  const githubToken = resolveGitHubToken();

  const { report, markdown } = await runHfEvalSuite({
    dataset: datasetRaw,
    limit,
    circlNegatives,
    model,
    ...(provider !== undefined ? { provider } : {}),
    maxTurns,
    useJudge,
    anthropicApiKey,
    openaiApiKey,
    ...(ollamaApiKey ? { ollamaApiKey } : {}),
    ...(ollamaHost !== undefined ? { ollamaHost } : {}),
    githubToken,
    refreshCache,
    qodoCheckout,
    workerDelegation,
  });

  process.stdout.write(`${markdown}\n`);
  mkdirSync(outputDir, { recursive: true });
  const ts = report.timestamp.replace(/[:.]/g, '-');
  const jsonPath = join(outputDir, `hf-${ts}.json`);
  const mdPath = join(outputDir, `hf-${ts}.md`);
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(mdPath, `${markdown}\n`, 'utf-8');
  process.stderr.write(`Reports written to:\n  ${jsonPath}\n  ${mdPath}\n`);

  if (report.failures.length > 0) {
    process.stderr.write(`FAILED ${report.failures.length} case(s):\n`);
    for (const f of report.failures) {
      process.stderr.write(`  - ${f.case_id}: ${f.error}\n`);
    }
    process.exit(1);
  }
}

main().catch((err: Error) => {
  process.stderr.write(`${err.stack ?? err.message}\n`);
  process.exit(1);
});
