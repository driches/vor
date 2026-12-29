/**
 * Live runner for Hugging Face real-world code-review and CVE patch datasets
 * (`Qodo/PR-Review-Bench` and `CIRCL/vulnerability-cwe-patch`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { stringify as stringifyYaml } from 'yaml';
import { createOctokit } from '../../src/github/client.js';
import type { ProviderId } from '../../src/llm/types.js';
import { runOrchestrator } from '../../src/orchestrator.js';
import type { PostedComment } from '../../src/types.js';
import { buildCaseOctokit } from './deterministic-runner.js';
import {
  loadCirclCweCases,
  loadQodoPrReviewBench,
  type CirclBenchCase,
  type QodoBenchCase,
} from './hf-datasets.js';
import { scoreHfCase, type HfCaseScore, type HfTruthTarget } from './hf-judge.js';

export interface HfEvalOptions {
  dataset: 'qodo' | 'circl' | 'all';
  limit: number;
  circlNegatives: number;
  model: string;
  provider?: ProviderId;
  maxTurns: number;
  useJudge: boolean;
  anthropicApiKey: string;
  openaiApiKey: string;
  ollamaApiKey?: string;
  ollamaHost?: string;
  githubToken: string;
  refreshCache?: boolean;
  qodoCheckout?: boolean;
  workerDelegation?: boolean;
}

export interface HfCaseRunRecord {
  case_id: string;
  dataset: 'qodo' | 'circl' | 'circl-negative-control';
  subgroup: string;
  pr_or_advisory: string;
  score: HfCaseScore;
  findings: PostedComment[];
  cost_usd: number;
  turns: number;
  wall_ms: number;
  ended_reason: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export interface HfDatasetSummary {
  dataset: 'qodo' | 'circl' | 'circl-negative-control';
  cases: number;
  truths: number;
  loc_tp: number;
  loc_fn: number;
  loc_fp: number;
  judge_tp: number;
  judge_fn: number;
  judge_fp: number;
  real_unlisted_issues: number;
  recall: number;
  precision: number;
  adjusted_precision: number;
  cost_usd: number;
  cache_hit_rate?: number;
}

export interface HfEvalReport {
  timestamp: string;
  model: string;
  use_judge: boolean;
  summaries: HfDatasetSummary[];
  cases: HfCaseRunRecord[];
  failures: Array<{ case_id: string; error: string }>;
}

function createEmptyGitWorkspace(
  prefix: string,
  files: Record<string, string> = {},
): {
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf-8');
  }
  const gitOpts = { cwd: dir, stdio: 'ignore' } as const;
  execFileSync('git', ['init', '-q', '-b', 'hf-eval'], gitOpts);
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
      'init',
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

function buildQodoVirtualVorConfig(workerDelegation = false): string {
  return stringifyYaml({
    security: {
      enabled: true,
      scanners: {
        sast: { enabled: false },
      },
    },
    ...(workerDelegation
      ? {
          experimental: {
            worker_delegation: {
              enabled: true,
              worker_model: 'claude-haiku-4-5',
            },
          },
        }
      : {}),
    references: {
      enabled: true,
      sources: [
        {
          id: 'repo-rules',
          title: 'Repository Engineering Rules',
          path: '.vor/repo-rules.md',
          mode: 'inline',
        },
      ],
    },
  });
}

function wrapOctokitWithVirtualFiles(
  baseOctokit: Octokit,
  virtualFiles: Map<string, string>,
): Octokit {
  const realRepos = baseOctokit.rest.repos;
  const realGit = baseOctokit.rest.git;

  return {
    ...baseOctokit,
    rest: {
      ...baseOctokit.rest,
      repos: {
        ...realRepos,
        getContent: async (args: { owner: string; repo: string; path: string; ref?: string }) => {
          const virtual = virtualFiles.get(args.path);
          if (virtual !== undefined) {
            return {
              data: {
                type: 'file',
                content: Buffer.from(virtual, 'utf-8').toString('base64'),
                encoding: 'base64',
              },
            };
          }
          return realRepos.getContent(args);
        },
      },
      git: {
        ...realGit,
        getTree: async (args: Parameters<typeof realGit.getTree>[0]) => {
          const res = await realGit.getTree(args);
          const tree = Array.isArray(res.data?.tree) ? [...res.data.tree] : [];
          for (const path of virtualFiles.keys()) {
            if (!tree.some((item) => item.path === path)) {
              tree.push({ path, type: 'blob', mode: '100644', sha: 'virtual' });
            }
          }
          return { ...res, data: { ...res.data, tree } };
        },
      },
    },
  } as unknown as Octokit;
}

function checkoutQodoPrWorktree(item: QodoBenchCase): {
  dir: string;
  cleanup: () => void;
} {
  const bareDir = resolve(
    process.cwd(),
    'eval-datasets',
    'qodo-clones',
    `${item.owner}__${item.repo_name}.git`,
  );
  const remoteUrl = `https://github.com/${item.owner}/${item.repo_name}.git`;
  if (!existsSync(bareDir)) {
    mkdirSync(bareDir, { recursive: true });
    execFileSync('git', ['init', '--bare', '--quiet', bareDir], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], {
      cwd: bareDir,
      stdio: 'ignore',
    });
  }
  const refName = `refs/eval/pr-${item.pull_number}`;
  execFileSync(
    'git',
    ['fetch', '--depth', '1', '--quiet', 'origin', `+pull/${item.pull_number}/head:${refName}`],
    { cwd: bareDir, stdio: 'ignore' },
  );
  execFileSync('git', ['worktree', 'prune'], { cwd: bareDir, stdio: 'ignore' });
  const wtDir = mkdtempSync(join(tmpdir(), `vor-hf-qodo-wt-${item.repo}-`));
  execFileSync('git', ['worktree', 'add', '--detach', '--quiet', wtDir, refName], {
    cwd: bareDir,
    stdio: 'ignore',
  });
  return {
    dir: wtDir,
    cleanup: () => {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
          cwd: bareDir,
          stdio: 'ignore',
        });
      } catch {
        // Fallback directory removal below handles orphaned worktree paths.
      }
      try {
        rmSync(wtDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; OS tmpdir reclaims orphans.
      }
    },
  };
}

async function runOneQodoCase(item: QodoBenchCase, opts: HfEvalOptions): Promise<HfCaseRunRecord> {
  const virtualFiles = new Map<string, string>([
    ['.vor.yml', buildQodoVirtualVorConfig(opts.workerDelegation === true)],
    ['.vor/repo-rules.md', item.rules_markdown],
  ]);
  const realOctokit = createOctokit({ auth: opts.githubToken });
  const octokit = wrapOctokitWithVirtualFiles(realOctokit, virtualFiles);
  const ws = opts.qodoCheckout
    ? checkoutQodoPrWorktree(item)
    : createEmptyGitWorkspace(`vor-hf-qodo-${item.repo}-`, {
        '.vor.yml': virtualFiles.get('.vor.yml')!,
        '.vor/repo-rules.md': item.rules_markdown,
      });

  try {
    const started = Date.now();
    const out = await runOrchestrator({
      owner: item.owner,
      repo: item.repo_name,
      pull_number: item.pull_number,
      anthropic_api_key: opts.anthropicApiKey,
      openai_api_key: opts.openaiApiKey,
      ...(opts.ollamaApiKey ? { ollama_api_key: opts.ollamaApiKey } : {}),
      ...(opts.ollamaHost !== undefined ? { ollama_host: opts.ollamaHost } : {}),
      github_token: opts.githubToken,
      model_override: opts.model,
      ...(opts.provider !== undefined ? { provider_override: opts.provider } : {}),
      max_turns_override: opts.maxTurns,
      config_path: '.vor.yml',
      dry_run: true,
      workspace_dir: ws.dir,
      octokitFactory: () => octokit,
    });
    const wall_ms = Math.max(1, Date.now() - started);
    if (out.ended.startsWith('skipped_')) {
      throw new Error(`orchestrator skipped (${out.ended}) on ${item.case_id}`);
    }

    const truths: HfTruthTarget[] = item.issues.map((iss, idx) => ({
      id: `qodo-${idx}`,
      file_path: iss.file_path,
      line_range: [iss.start_line, iss.end_line] as const,
      title: iss.title,
      description: iss.description,
    }));

    const score = await scoreHfCase({
      case_id: item.case_id,
      dataset: 'qodo',
      subgroup: item.repo,
      truths,
      findings: out.kept_comments,
      allowLeftSide: true,
      lineSlack: 15,
      anthropicApiKey: opts.anthropicApiKey,
      useJudge: opts.useJudge,
    });

    const usage = out.telemetry?.usage;
    return {
      case_id: item.case_id,
      dataset: 'qodo',
      subgroup: item.repo,
      pr_or_advisory: item.pr_url,
      score,
      findings: [...out.kept_comments],
      cost_usd: usage?.cost_usd ?? out.cost_usd,
      turns: out.turns,
      wall_ms,
      ended_reason: out.ended,
      input_tokens: usage?.input_tokens ?? 0,
      output_tokens: usage?.output_tokens ?? 0,
      cache_read_tokens: usage?.cache_read_tokens ?? 0,
      cache_creation_tokens: usage?.cache_creation_tokens ?? 0,
    };
  } finally {
    ws.cleanup();
  }
}

async function runOneCirclCase(
  item: CirclBenchCase,
  opts: HfEvalOptions,
): Promise<HfCaseRunRecord> {
  const vorYaml = stringifyYaml({
    security: {
      enabled: true,
      scanners: { sast: { enabled: false }, secrets: { enabled: true }, debris: { enabled: true } },
    },
  });
  const afterBytes = new Map(item.afterFiles);
  afterBytes.set('.vor.yml', vorYaml);
  const beforeBytes = new Map(item.beforeFiles);

  const octokit = buildCaseOctokit({
    caseId: item.case_id,
    diff: item.diff,
    filesApi: item.filesApi,
    afterBytes,
    beforeBytes,
  });

  const wsFiles: Record<string, string> = {};
  for (const [k, v] of afterBytes) wsFiles[k] = v;
  const ws = createEmptyGitWorkspace(`vor-hf-circl-`, wsFiles);

  try {
    const started = Date.now();
    const out = await runOrchestrator({
      owner: 'hf-circl',
      repo: item.advisory_id.toLowerCase(),
      pull_number: 1,
      anthropic_api_key: opts.anthropicApiKey,
      openai_api_key: opts.openaiApiKey,
      ...(opts.ollamaApiKey ? { ollama_api_key: opts.ollamaApiKey } : {}),
      ...(opts.ollamaHost !== undefined ? { ollama_host: opts.ollamaHost } : {}),
      github_token: opts.githubToken || 'vor-hf-circl-placeholder',
      model_override: opts.model,
      ...(opts.provider !== undefined ? { provider_override: opts.provider } : {}),
      max_turns_override: opts.maxTurns,
      config_path: '.vor.yml',
      dry_run: true,
      workspace_dir: ws.dir,
      octokitFactory: () => octokit,
    });
    const wall_ms = Math.max(1, Date.now() - started);
    if (out.ended.startsWith('skipped_')) {
      throw new Error(`orchestrator skipped (${out.ended}) on ${item.case_id}`);
    }

    const dataset = item.is_negative_control ? 'circl-negative-control' : 'circl';
    const truths: HfTruthTarget[] = item.truths.map((t, idx) => ({
      id: `circl-${idx}`,
      file_path: t.file_path,
      line_range: t.line_range,
      title: t.title,
      description: `CWE: ${t.cwe.join(', ')}`,
    }));

    const score = await scoreHfCase({
      case_id: item.case_id,
      dataset,
      subgroup: item.cwe.join(','),
      truths,
      findings: out.kept_comments,
      allowLeftSide: false,
      lineSlack: 15,
      anthropicApiKey: opts.anthropicApiKey,
      useJudge: opts.useJudge,
    });

    const usage = out.telemetry?.usage;
    return {
      case_id: item.case_id,
      dataset,
      subgroup: item.cwe.join(','),
      pr_or_advisory: item.advisory_id,
      score,
      findings: [...out.kept_comments],
      cost_usd: usage?.cost_usd ?? out.cost_usd,
      turns: out.turns,
      wall_ms,
      ended_reason: out.ended,
      input_tokens: usage?.input_tokens ?? 0,
      output_tokens: usage?.output_tokens ?? 0,
      cache_read_tokens: usage?.cache_read_tokens ?? 0,
      cache_creation_tokens: usage?.cache_creation_tokens ?? 0,
    };
  } finally {
    ws.cleanup();
  }
}

export function summarizeDataset(
  dataset: HfDatasetSummary['dataset'],
  records: readonly HfCaseRunRecord[],
): HfDatasetSummary {
  const truths = records.reduce((s, r) => s + r.score.truth_count, 0);
  const loc_tp = records.reduce((s, r) => s + r.score.loc_tp, 0);
  const loc_fn = records.reduce((s, r) => s + r.score.loc_fn, 0);
  const loc_fp = records.reduce((s, r) => s + r.score.loc_fp, 0);
  const judge_tp = records.reduce((s, r) => s + r.score.judge_tp, 0);
  const judge_fn = records.reduce((s, r) => s + r.score.judge_fn, 0);
  const judge_fp = records.reduce((s, r) => s + r.score.judge_fp, 0);
  const real_unlisted_issues = records.reduce((s, r) => s + r.score.real_unlisted_issues, 0);
  const cost_usd = records.reduce((s, r) => s + r.cost_usd, 0);

  const inTok = records.reduce((s, r) => s + r.input_tokens, 0);
  const readTok = records.reduce((s, r) => s + r.cache_read_tokens, 0);
  const createTok = records.reduce((s, r) => s + r.cache_creation_tokens, 0);
  const totalIn = inTok + readTok + createTok;

  // Aggregate unique matched findings (not truth-match count `judge_tp`) for
  // precision so 1-to-many / many-to-1 judge matches stay consistent with
  // per-case `aggregateJudgeOutput` (addressing #5066638897).
  const matchedFindings = records.reduce(
    (s, r) =>
      s + Math.max(0, r.score.finding_count - r.score.real_unlisted_issues - r.score.judge_fp),
    0,
  );
  const totalFindings = records.reduce((s, r) => s + r.score.finding_count, 0);
  const recall = truths === 0 ? 1 : judge_tp / truths;
  const precision =
    truths === 0
      ? totalFindings === 0
        ? 1
        : 0
      : totalFindings === 0
        ? 0
        : matchedFindings / totalFindings;
  const adjusted_precision =
    truths === 0
      ? judge_fp === 0
        ? 1
        : 0
      : matchedFindings + judge_fp === 0
        ? 1
        : matchedFindings / (matchedFindings + judge_fp);

  return {
    dataset,
    cases: records.length,
    truths,
    loc_tp,
    loc_fn,
    loc_fp,
    judge_tp,
    judge_fn,
    judge_fp,
    real_unlisted_issues,
    recall,
    precision,
    adjusted_precision,
    cost_usd,
    ...(totalIn > 0 ? { cache_hit_rate: readTok / totalIn } : {}),
  };
}

export function renderHfMarkdownReport(report: HfEvalReport): string {
  const pct = (v: number): string => `${Math.round(v * 100)}%`;
  const lines: string[] = [];
  lines.push(`# Vor Hugging Face Benchmark Report`);
  lines.push('');
  lines.push(
    `- Timestamp: \`${report.timestamp}\` | Model: \`${report.model}\` | Semantic Judge: \`${report.use_judge ? 'claude-haiku-4-5' : 'off (location-only)'}\` | Failures: \`${report.failures.length}\``,
  );
  lines.push('');
  lines.push('## Dataset Summary');
  lines.push('');
  lines.push(
    '| Dataset | Cases | Truths | Judge TP | Judge FN | Real Unlisted | Judge FP | Recall | Strict P | Adj P | Cost | Cache Hit |',
  );
  lines.push(
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const s of report.summaries) {
    lines.push(
      `| ${s.dataset} | ${s.cases} | ${s.truths} | ${s.judge_tp} | ${s.judge_fn} | ${s.real_unlisted_issues} | ${s.judge_fp} | ${pct(s.recall)} | ${pct(s.precision)} | ${pct(s.adjusted_precision)} | $${s.cost_usd.toFixed(4)} | ${s.cache_hit_rate !== undefined ? pct(s.cache_hit_rate) : '—'} |`,
    );
  }
  lines.push('');
  lines.push('## Case Details');
  lines.push('');
  lines.push(
    '| Dataset | Case | Subgroup | Truths | Findings | TP | FN | Unlisted | FP | Recall | Adj P | Turns | Cost |',
  );
  lines.push(
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const c of report.cases) {
    lines.push(
      `| ${c.dataset} | ${c.case_id} | ${c.subgroup} | ${c.score.truth_count} | ${c.score.finding_count} | ${c.score.judge_tp} | ${c.score.judge_fn} | ${c.score.real_unlisted_issues} | ${c.score.judge_fp} | ${pct(c.score.recall)} | ${pct(c.score.adjusted_precision)} | ${c.turns} | $${c.cost_usd.toFixed(4)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export async function runHfEvalSuite(
  opts: HfEvalOptions,
): Promise<{ report: HfEvalReport; markdown: string }> {
  const cases: HfCaseRunRecord[] = [];
  const failures: Array<{ case_id: string; error: string }> = [];

  if (opts.dataset === 'qodo' || opts.dataset === 'all') {
    const qodoCases = await loadQodoPrReviewBench({
      limit: opts.limit,
      refresh: opts.refreshCache,
    });
    for (const item of qodoCases) {
      process.stderr.write(
        `Running HF Qodo case ${item.case_id} (${item.issues.length} issue(s))...\n`,
      );
      try {
        cases.push(await runOneQodoCase(item, opts));
      } catch (err) {
        failures.push({ case_id: item.case_id, error: (err as Error).message });
      }
    }
  }

  if (opts.dataset === 'circl' || opts.dataset === 'all') {
    const circlCases = await loadCirclCweCases({
      limit: opts.limit,
      includeNegativeControls: opts.circlNegatives,
      refresh: opts.refreshCache,
    });
    for (const item of circlCases) {
      process.stderr.write(
        `Running HF CIRCL case ${item.case_id} (${item.cwe.join(',')}, ${item.truths.length} truth(s))...\n`,
      );
      try {
        cases.push(await runOneCirclCase(item, opts));
      } catch (err) {
        failures.push({ case_id: item.case_id, error: (err as Error).message });
      }
    }
  }

  const order: Array<HfDatasetSummary['dataset']> = ['qodo', 'circl', 'circl-negative-control'];
  const summaries: HfDatasetSummary[] = [];
  for (const ds of order) {
    const group = cases.filter((c) => c.dataset === ds);
    if (group.length > 0) summaries.push(summarizeDataset(ds, group));
  }

  const report: HfEvalReport = {
    timestamp: new Date().toISOString(),
    model: opts.model,
    use_judge: opts.useJudge,
    summaries,
    cases,
    failures,
  };
  return { report, markdown: renderHfMarkdownReport(report) };
}
