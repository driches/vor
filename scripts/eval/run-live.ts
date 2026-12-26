#!/usr/bin/env node
/**
 * Live LLM capability-matrix evaluation runner (`npm run eval:live`).
 *
 * Defaults to planting and scoring the public synthetic suite under
 * `tests/fixtures/golden-repo/cases/` inside a temporary directory and writing
 * JSON + Markdown scorecards to gitignored `eval-reports/`.
 *
 * When `--golden-repo <path>` is specified for a private captured-PR/golden
 * dataset, enforces `assertOutsidePublicRepo` on both `--golden-repo` and
 * `--output-dir` so private code snippets can never be written inside this
 * public checkout.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ProviderId } from '../../src/llm/types.js';
import { inferProviderFromModel } from '../../src/llm/index.js';
import { runOrchestrator } from '../../src/orchestrator.js';
import { runPlants } from '../plant/plant-runner.js';
import { loadCase } from './case-loader.js';
import { buildCaseOctokit, PUBLIC_CASES_DIR } from './deterministic-runner.js';
import { synthesizeDiff } from './diff-synthesis.js';
import { injectScannerFindingsFlag } from './flag-injection.js';
import { assertOutsidePublicRepo } from './golden-path-guard.js';
import { withStubbedOsvFetch } from './osv-stub.js';
import { renderCapabilityScorecard } from './report.js';
import { runRepoArchEvalSuite } from './repo-arch-suite.js';
import { buildSuiteAccuracyReport, scoreRun } from './scoring.js';
import { filterManifest, getDomainForCase, getManifestEntry } from './suite-manifest.js';
import type { EvalDomain, EvalExecutionMode, ScoreResult } from './types.js';

interface LiveCliArgs {
  goldenRepo?: string;
  domains?: EvalDomain[];
  cases?: string[];
  modes?: EvalExecutionMode[];
  model?: string;
  provider?: ProviderId;
  ollamaHost?: string;
  maxTurns?: number;
  outputDir: string;
  scannerFindingsInUserPrompt: boolean;
}

function parseCsvArg(argv: readonly string[], flag: string): string[] | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0 || !argv[idx + 1]) return undefined;
  return argv[idx + 1]!.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgs(argv: readonly string[]): LiveCliArgs {
  const a = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const goldenRepoRaw = a('--golden-repo');
  const domains = parseCsvArg(argv, '--domain') as EvalDomain[] | undefined;
  const cases = parseCsvArg(argv, '--case');
  const modesRaw = parseCsvArg(argv, '--mode');
  const modes =
    modesRaw && !modesRaw.includes('all') ? (modesRaw as EvalExecutionMode[]) : undefined;
  const maxTurnsRaw = a('--max-turns');
  const providerRaw = a('--provider');
  if (
    providerRaw !== undefined &&
    providerRaw !== 'anthropic' &&
    providerRaw !== 'openai' &&
    providerRaw !== 'ollama'
  ) {
    throw new Error(`Invalid --provider "${providerRaw}" (expected anthropic|openai|ollama)`);
  }
  const outputDir = resolve(a('--output-dir') ?? join(process.cwd(), 'eval-reports'));

  return {
    ...(goldenRepoRaw !== undefined ? { goldenRepo: resolve(goldenRepoRaw) } : {}),
    ...(domains ? { domains } : {}),
    ...(cases ? { cases } : {}),
    ...(modes ? { modes } : {}),
    ...(a('--model') !== undefined ? { model: a('--model') } : {}),
    ...(providerRaw !== undefined ? { provider: providerRaw } : {}),
    ...(a('--ollama-host') !== undefined ? { ollamaHost: a('--ollama-host') } : {}),
    ...(maxTurnsRaw !== undefined ? { maxTurns: Number.parseInt(maxTurnsRaw, 10) } : {}),
    outputDir,
    scannerFindingsInUserPrompt: argv.includes('--scanner-findings-in-user-prompt'),
  };
}

function materializeGitWorkspace(files: ReadonlyArray<{ path: string; content: string }>): {
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'vor-live-eval-ws-'));
  for (const f of files) {
    const dest = join(dir, f.path);
    const parent = join(dest, '..');
    mkdirSync(parent, { recursive: true });
    writeFileSync(dest, f.content, 'utf-8');
  }
  const gitOpts = { cwd: dir, stdio: 'ignore' } as const;
  execFileSync('git', ['init', '-q', '-b', 'synthetic'], gitOpts);
  execFileSync('git', ['add', '-A', '-f'], gitOpts);
  execFileSync(
    'git',
    [
      '-c',
      'user.email=eval@local',
      '-c',
      'user.name=vor-eval',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'eval',
    ],
    gitOpts,
  );
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; OS tmpdir reclaims orphans.
      }
    },
  };
}

async function runLiveCase(opts: {
  caseRoot: string;
  caseId: string;
  needsPlanting: boolean;
  usesOsvStub: boolean;
  args: LiveCliArgs;
}): Promise<ScoreResult> {
  let activeRoot = opts.caseRoot;
  let plantTmp: string | undefined;
  if (opts.needsPlanting) {
    plantTmp = mkdtempSync(join(tmpdir(), `vor-live-plant-${opts.caseId}-`));
    const destCase = join(plantTmp, 'cases', opts.caseId);
    cpSync(join(opts.caseRoot, 'cases', opts.caseId), destCase, { recursive: true });
    await runPlants(destCase);
    activeRoot = plantTmp;
  }

  try {
    const loaded = loadCase(activeRoot, opts.caseId);
    const { diff, filesApi } = synthesizeDiff(loaded);
    const afterBytes = new Map(loaded.files.map((f) => [f.path, f.content]));
    const beforeBytes = new Map(loaded.beforeFiles.map((f) => [f.path, f.content]));

    let configOverride: string | undefined;
    if (opts.args.scannerFindingsInUserPrompt) {
      const inj = injectScannerFindingsFlag(afterBytes.get('.vor.yml') ?? null);
      configOverride = inj.mergedYaml;
    }

    const fakeOctokit = buildCaseOctokit({
      caseId: opts.caseId,
      diff,
      filesApi,
      afterBytes,
      beforeBytes,
      ...(configOverride !== undefined ? { configOverride } : {}),
    });

    const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim() ?? '';
    const openaiKey = process.env.OPENAI_API_KEY?.trim() ?? '';
    const ollamaKey = process.env.OLLAMA_API_KEY?.trim() ?? '';
    let usesOllama = opts.args.provider === 'ollama';
    if (!usesOllama && opts.args.model) {
      try {
        usesOllama = inferProviderFromModel(opts.args.model) === 'ollama';
      } catch {
        usesOllama = false;
      }
    }
    if (!anthropicKey && !openaiKey && !usesOllama) {
      throw new Error(
        'ANTHROPIC_API_KEY or OPENAI_API_KEY must be set for eval:live (or use --provider ollama)',
      );
    }

    process.stderr.write(
      `Running live case ${opts.caseId} (${loaded.truths.length} truth(s))...\n`,
    );
    const ws = materializeGitWorkspace(loaded.files);
    try {
      const wallStart = Date.now();
      const exec = () =>
        runOrchestrator({
          owner: 'eval',
          repo: opts.caseId,
          pull_number: 1,
          anthropic_api_key: anthropicKey,
          openai_api_key: openaiKey,
          ...(ollamaKey ? { ollama_api_key: ollamaKey } : {}),
          ...(opts.args.ollamaHost !== undefined ? { ollama_host: opts.args.ollamaHost } : {}),
          github_token: 'vor-live-eval-placeholder',
          ...(opts.args.model !== undefined ? { model_override: opts.args.model } : {}),
          ...(opts.args.provider !== undefined ? { provider_override: opts.args.provider } : {}),
          ...(opts.args.maxTurns !== undefined ? { max_turns_override: opts.args.maxTurns } : {}),
          config_path: '.vor.yml',
          dry_run: true,
          workspace_dir: ws.dir,
          octokitFactory: () => fakeOctokit,
        });
      const result = opts.usesOsvStub ? await withStubbedOsvFetch(exec) : await exec();
      const wall_ms = Math.max(1, Date.now() - wallStart);

      if (result.ended.startsWith('skipped_')) {
        throw new Error(
          `orchestrator returned ${result.ended} — verify API key matches model=${opts.args.model ?? 'default'}`,
        );
      }

      const usage = result.telemetry?.usage;
      return scoreRun({
        case_id: opts.caseId,
        config_name: opts.args.model ?? 'default',
        truths: loaded.truths,
        findings: result.kept_comments,
        cost: {
          input_tokens: usage?.input_tokens ?? 0,
          output_tokens: usage?.output_tokens ?? 0,
          cache_creation_input_tokens: usage?.cache_creation_tokens ?? 0,
          ...(usage && usage.cache_creation_1h_tokens > 0
            ? { cache_creation_1h_input_tokens: usage.cache_creation_1h_tokens }
            : {}),
          cache_read_input_tokens: usage?.cache_read_tokens ?? 0,
          turns: result.turns,
          cost_usd: usage?.cost_usd ?? result.cost_usd,
          wall_ms,
          ended_reason: result.ended,
        },
        ...(result.telemetry?.tool_calls !== undefined
          ? { reference_doc_reads: result.telemetry.tool_calls.reference_doc_reads }
          : {}),
      });
    } finally {
      ws.cleanup();
    }
  } finally {
    if (plantTmp) {
      try {
        rmSync(plantTmp, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; OS tmpdir reclaims orphans.
      }
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const isPrivateGolden = args.goldenRepo !== undefined;
  if (isPrivateGolden) {
    assertOutsidePublicRepo(args.goldenRepo!, '--golden-repo');
    assertOutsidePublicRepo(args.outputDir, '--output-dir');
  }

  let caseIds: string[];
  let caseRoot: string;
  if (isPrivateGolden) {
    caseRoot = args.goldenRepo!;
    const casesDir = join(caseRoot, 'cases');
    caseIds = readdirSync(casesDir)
      .filter((name) => {
        const d = join(casesDir, name);
        return (
          statSync(d).isDirectory() &&
          existsSync(join(d, 'truth.yml')) &&
          existsSync(join(d, 'before')) &&
          existsSync(join(d, 'after'))
        );
      })
      .sort();
    if (args.cases && args.cases.length > 0) {
      const wanted = new Set(args.cases);
      caseIds = caseIds.filter((id) => wanted.has(id));
    }
  } else {
    caseRoot = resolve(PUBLIC_CASES_DIR, '..');
    caseIds = filterManifest({
      ...(args.domains ? { domains: args.domains } : {}),
      ...(args.cases ? { cases: args.cases } : {}),
      ...(args.modes ? { modes: args.modes } : {}),
    }).map((e) => e.case_id);
  }

  const scores: ScoreResult[] = [];
  const failures: Array<{ case_id: string; error: string }> = [];
  for (const caseId of caseIds) {
    const entry = getManifestEntry(caseId);
    try {
      scores.push(
        await runLiveCase({
          caseRoot,
          caseId,
          needsPlanting: !isPrivateGolden,
          usesOsvStub: entry?.uses_osv_stub === true,
          args,
        }),
      );
    } catch (err) {
      failures.push({ case_id: caseId, error: (err as Error).message });
    }
  }

  const wantsRepoArch =
    !isPrivateGolden &&
    (!args.domains || args.domains.includes('architecture-repo-graph')) &&
    (!args.modes || args.modes.includes('deterministic'));
  if (wantsRepoArch) {
    scores.push(...(await runRepoArchEvalSuite({ cases: args.cases })));
  }

  const report = buildSuiteAccuracyReport({
    timestamp: new Date().toISOString(),
    suite: isPrivateGolden ? 'golden-private' : 'public-synthetic',
    model: args.model ?? 'default',
    scores,
    domainOf: getDomainForCase,
  });
  const markdown = renderCapabilityScorecard(report, getDomainForCase);
  process.stdout.write(`${markdown}\n`);

  mkdirSync(args.outputDir, { recursive: true });
  const ts = report.timestamp.replace(/[:.]/g, '-');
  const jsonPath = join(args.outputDir, `live-${ts}.json`);
  const mdPath = join(args.outputDir, `live-${ts}.md`);
  writeFileSync(jsonPath, JSON.stringify({ ...report, failures }, null, 2), 'utf-8');
  writeFileSync(mdPath, `${markdown}\n`, 'utf-8');
  process.stderr.write(`Reports written to:\n  ${jsonPath}\n  ${mdPath}\n`);

  if (failures.length > 0) {
    process.stderr.write(`FAILED ${failures.length} case(s):\n`);
    for (const f of failures) {
      process.stderr.write(`  - ${f.case_id}: ${f.error}\n`);
    }
    process.exit(1);
  }
}

main().catch((err: Error) => {
  process.stderr.write(`${err.stack ?? err.message}\n`);
  process.exit(1);
});
