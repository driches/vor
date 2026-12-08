#!/usr/bin/env node
/**
 * CLI runner for offline deterministic capability accuracy benchmarking (`npm run eval:deterministic`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runDeterministicEvalSuite } from './deterministic-runner.js';
import type { EvalDomain } from './types.js';

interface CliArgs {
  domains?: EvalDomain[];
  cases?: string[];
  outputDir: string;
  write: boolean;
  minRecall: number;
  maxFp: number;
}

function parseCsvArg(argv: readonly string[], flag: string): string[] | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0 || !argv[idx + 1]) return undefined;
  return argv[idx + 1]!.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseNumArg(argv: readonly string[], flag: string, def: number): number {
  const idx = argv.indexOf(flag);
  if (idx < 0 || !argv[idx + 1]) return def;
  const val = Number(argv[idx + 1]);
  if (!Number.isFinite(val)) {
    throw new Error(`Invalid numeric value for ${flag}: ${argv[idx + 1]}`);
  }
  return val;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const outIdx = argv.indexOf('--output-dir');
  const outputDir =
    outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1]! : resolve(process.cwd(), 'eval-reports');
  const domains = parseCsvArg(argv, '--domain') as EvalDomain[] | undefined;
  const cases = parseCsvArg(argv, '--case');
  return {
    ...(domains ? { domains } : {}),
    ...(cases ? { cases } : {}),
    outputDir: resolve(outputDir),
    write: !argv.includes('--no-write'),
    minRecall: parseNumArg(argv, '--min-recall', 1),
    maxFp: parseNumArg(argv, '--max-fp', 0),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { report, markdown } = await runDeterministicEvalSuite({
    ...(args.domains ? { domains: args.domains } : {}),
    ...(args.cases ? { cases: args.cases } : {}),
  });

  process.stdout.write(`${markdown}\n`);

  if (args.write) {
    mkdirSync(args.outputDir, { recursive: true });
    const ts = report.timestamp.replace(/[:.]/g, '-');
    const jsonPath = join(args.outputDir, `deterministic-${ts}.json`);
    const mdPath = join(args.outputDir, `deterministic-${ts}.md`);
    writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
    writeFileSync(mdPath, `${markdown}\n`, 'utf-8');
    process.stderr.write(`Reports written to:\n  ${jsonPath}\n  ${mdPath}\n`);
  }

  if (report.totals.recall < args.minRecall) {
    process.stderr.write(
      `FAIL: recall ${report.totals.recall.toFixed(4)} < threshold ${args.minRecall}\n`,
    );
    process.exit(1);
  }
  if (report.totals.fp > args.maxFp) {
    process.stderr.write(`FAIL: fp ${report.totals.fp} > threshold ${args.maxFp}\n`);
    process.exit(1);
  }
}

main().catch((err: Error) => {
  process.stderr.write(`${err.stack ?? err.message}\n`);
  process.exit(1);
});
