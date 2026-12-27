/**
 * Vitest-free offline evaluation runner covering all deterministic scanners
 * (secrets, debris, migration-safety, dependency-hygiene, dependency-cve with
 * stubbed OSV, architecture diff enforcement) plus negative controls and
 * whole-repo architecture graph scenarios.
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { runOrchestrator } from '../../src/orchestrator.js';
import {
  inputTokensFullRateFor,
  type CanonicalMessage,
  type CanonicalTool,
  type CompleteOptions,
  type CompleteResponse,
  type LLMProvider,
  type ProviderId,
} from '../../src/llm/index.js';
import { runPlants } from '../plant/plant-runner.js';
import { loadCase, type LoadedCase } from './case-loader.js';
import { synthesizeDiff } from './diff-synthesis.js';
import { withStubbedOsvFetch } from './osv-stub.js';
import { renderCapabilityScorecard } from './report.js';
import { runRepoArchEvalSuite } from './repo-arch-suite.js';
import { runScannerE2eEvalSuite } from './scanner-e2e-suite.js';
import { buildSuiteAccuracyReport, scoreRun } from './scoring.js';
import { filterManifest, getDomainForCase } from './suite-manifest.js';
import type { EvalDomain, ScoreResult, SuiteAccuracyReport } from './types.js';

export const PUBLIC_CASES_DIR = resolve(process.cwd(), 'tests/fixtures/golden-repo/cases');

class SilentEvalProvider implements LLMProvider {
  readonly id: ProviderId = 'anthropic';
  private turn = 0;

  async complete(
    _messages: CanonicalMessage[],
    _tools: CanonicalTool[],
    _opts: CompleteOptions,
  ): Promise<CompleteResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        text: '',
        tool_calls: [
          {
            id: 'silent-summary',
            name: 'post_summary',
            arguments: {
              strengths: ['Deterministic scanners exercised correctly.'],
              assessment: 'comment',
              assessment_reasoning: 'Offline deterministic eval run with silent scripted agent.',
            },
          },
        ],
        stop_reason: 'tool_calls',
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    }
    return {
      text: 'done',
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  }

  inputTokensFullRate(usage: CompleteResponse['usage']): number {
    return inputTokensFullRateFor(this.id, usage);
  }
}

export function buildCaseOctokit(opts: {
  caseId: string;
  diff: string;
  filesApi: Array<{ filename: string; changes: number; patch: string | null | undefined }>;
  afterBytes: Map<string, string>;
  beforeBytes: Map<string, string>;
  configOverride?: string;
}): Octokit {
  return {
    rest: {
      pulls: {
        get: async (args: { mediaType?: { format?: string } }) => {
          if (args.mediaType?.format === 'diff') {
            return { data: opts.diff as unknown };
          }
          return {
            data: {
              number: 1,
              title: `Eval case: ${opts.caseId}`,
              body: '',
              user: { login: 'vor-eval' },
              draft: false,
              additions: opts.filesApi.reduce((s, f) => s + f.changes, 0),
              deletions: 0,
              changed_files: opts.filesApi.length,
              labels: [],
              head: { sha: 'evalhead', ref: 'after' },
              base: { sha: 'evalbase', ref: 'before' },
            },
          };
        },
        listFiles: async (args: { page?: number; per_page?: number } = {}) => {
          const perPage = args.per_page ?? 30;
          const page = args.page ?? 1;
          const start = (page - 1) * perPage;
          const slice = opts.filesApi.slice(start, start + perPage);
          return {
            data: slice.map((f) => ({
              filename: f.filename,
              status: 'modified',
              additions: f.changes,
              deletions: 0,
              changes: f.changes,
              sha: 'evalhead',
              patch: f.patch,
            })),
          };
        },
        listReviews: async () => ({ data: [] }),
        listReviewComments: async () => ({ data: [] }),
        createReview: async () => ({ data: { id: 0 } }),
        dismissReview: async () => ({ data: {} }),
      },
      git: {
        getTree: async (args: { tree_sha?: string } = {}) => {
          const isBase = args.tree_sha === 'evalbase';
          const source = isBase ? opts.beforeBytes : opts.afterBytes;
          const entries = new Map(source);
          if (!isBase && opts.configOverride !== undefined) {
            entries.set('.vor.yml', opts.configOverride);
          }
          return {
            data: {
              truncated: false,
              tree: Array.from(entries.entries()).map(([path, content]) => ({
                path,
                type: 'blob',
                sha: createHash('sha256').update(content).digest('hex'),
              })),
            },
          };
        },
      },
      repos: {
        getContent: async (args: { path: string; ref?: string }) => {
          if (args.path === '.vor.yml' && opts.configOverride !== undefined) {
            return {
              data: {
                type: 'file',
                content: Buffer.from(opts.configOverride, 'utf-8').toString('base64'),
                encoding: 'base64',
              },
            };
          }
          const source = args.ref === 'evalbase' ? opts.beforeBytes : opts.afterBytes;
          const content = source.get(args.path);
          if (content === undefined) {
            throw Object.assign(new Error('Not Found'), { status: 404 });
          }
          return {
            data: {
              type: 'file',
              content: Buffer.from(content, 'utf-8').toString('base64'),
              encoding: 'base64',
            },
          };
        },
      },
    },
  } as unknown as Octokit;
}

function disableSastInConfigYaml(existingYaml: string | undefined): string {
  const parsed = existingYaml ? (parseYaml(existingYaml) as Record<string, unknown> | null) : null;
  const root: Record<string, unknown> =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
  const security =
    root.security && typeof root.security === 'object' && !Array.isArray(root.security)
      ? { ...(root.security as Record<string, unknown>) }
      : {};
  const scanners =
    security.scanners && typeof security.scanners === 'object' && !Array.isArray(security.scanners)
      ? { ...(security.scanners as Record<string, unknown>) }
      : {};
  const sast =
    scanners.sast && typeof scanners.sast === 'object' && !Array.isArray(scanners.sast)
      ? { ...(scanners.sast as Record<string, unknown>) }
      : {};
  sast.enabled = false;
  scanners.sast = sast;
  security.scanners = scanners;
  root.security = security;
  return stringifyYaml(root);
}

async function runDeterministicCase(
  loaded: LoadedCase,
  workspaceDir: string,
): Promise<ScoreResult> {
  const { diff, filesApi } = synthesizeDiff(loaded);
  const afterBytes = new Map(loaded.files.map((f) => [f.path, f.content]));
  const beforeBytes = new Map(loaded.beforeFiles.map((f) => [f.path, f.content]));

  // Disable external SAST subprocesses unless a future case specifically tests SAST,
  // so host-installed ruff/eslint/semgrep versions never introduce cross-machine noise.
  const deterministicVorYaml = disableSastInConfigYaml(afterBytes.get('.vor.yml'));
  afterBytes.set('.vor.yml', deterministicVorYaml);
  writeFileSync(join(workspaceDir, '.vor.yml'), deterministicVorYaml, 'utf-8');

  const fakeOctokit = buildCaseOctokit({
    caseId: loaded.case_id,
    diff,
    filesApi,
    afterBytes,
    beforeBytes,
  });

  const started = Date.now();
  const out = await withStubbedOsvFetch(() =>
    runOrchestrator({
      owner: 'eval',
      repo: loaded.case_id,
      pull_number: 1,
      anthropic_api_key: 'sk-ant-eval-offline',
      openai_api_key: '',
      github_token: 'gh-eval-offline',
      config_path: '.vor.yml',
      dry_run: true,
      workspace_dir: workspaceDir,
      octokitFactory: () => fakeOctokit,
      providerFactory: () => new SilentEvalProvider(),
    }),
  );
  const wall_ms = Math.max(1, Date.now() - started);

  return scoreRun({
    case_id: loaded.case_id,
    config_name: 'deterministic',
    truths: loaded.truths,
    findings: out.kept_comments,
    cost: {
      provider: 'anthropic',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost_usd: 0,
      turns: out.turns,
      wall_ms,
      ended_reason: out.ended,
    },
  });
}

export interface DeterministicSuiteOptions {
  domains?: readonly EvalDomain[];
  cases?: readonly string[];
  includeRepoArch?: boolean;
}

/**
 * Plant & execute all offline deterministic PR cases and whole-repo architecture
 * graph scenarios, returning scored per-domain and per-case results.
 */
export async function runDeterministicEvalSuite(
  opts: DeterministicSuiteOptions = {},
): Promise<{ report: SuiteAccuracyReport; markdown: string }> {
  const entries = filterManifest({
    domains: opts.domains,
    cases: opts.cases,
    modes: ['deterministic', 'negative-control'],
  });

  const scores: ScoreResult[] = [];
  if (entries.length > 0) {
    const tempGoldenRoot = mkdtempSync(join(tmpdir(), 'vor-det-eval-'));
    try {
      for (const entry of entries) {
        const srcCaseDir = join(PUBLIC_CASES_DIR, entry.case_id);
        const destCaseDir = join(tempGoldenRoot, 'cases', entry.case_id);
        cpSync(srcCaseDir, destCaseDir, { recursive: true });
        await runPlants(destCaseDir);
        const loaded = loadCase(tempGoldenRoot, entry.case_id);

        const wsDir = mkdtempSync(join(tmpdir(), `vor-det-ws-${entry.case_id}-`));
        try {
          for (const f of loaded.files) {
            const abs = join(wsDir, f.path);
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, f.content, 'utf-8');
          }
          scores.push(await runDeterministicCase(loaded, wsDir));
        } finally {
          try {
            rmSync(wsDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup; OS tmpdir reclaims orphans.
          }
        }
      }
    } finally {
      try {
        rmSync(tempGoldenRoot, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; OS tmpdir reclaims orphans.
      }
    }
  }

  const wantsRepoArch =
    opts.includeRepoArch !== false &&
    (!opts.domains ||
      opts.domains.length === 0 ||
      opts.domains.includes('architecture-repo-graph'));
  if (wantsRepoArch) {
    const repoScores = await runRepoArchEvalSuite({ cases: opts.cases });
    scores.push(...repoScores);
  }

  const scannerE2eScores = await runScannerE2eEvalSuite({
    domains: opts.domains,
    cases: opts.cases,
  });
  scores.push(...scannerE2eScores);

  const report = buildSuiteAccuracyReport({
    timestamp: new Date().toISOString(),
    suite: 'deterministic',
    model: 'deterministic-scanners',
    scores,
    domainOf: getDomainForCase,
  });
  const markdown = renderCapabilityScorecard(report, getDomainForCase);
  return { report, markdown };
}
