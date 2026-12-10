/**
 * Offline deterministic E2E evaluation scenarios exercising scanners that
 * require compiled workspaces, binary image payloads, or JSON coverage reports:
 *   - `sast`: real `tsc` and `eslint` subprocess runs against temp projects
 *   - `image-ocr`: Unicode-confusable PEM + AWS key extraction with redaction
 *   - `coverage-delta`: real on-disk Istanbul `coverage-final.json` parsing
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { DEFAULT_CONFIG } from '../../src/config/defaults.js';
import type { FileReader } from '../../src/github/file-reader.js';
import type { OcrEngine } from '../../src/ocr/recognize.js';
import { scanFindingToPostedComment } from '../../src/scanners/adapter.js';
import { InMemoryScanCache } from '../../src/scanners/cache.js';
import { createCoverageDeltaScanner } from '../../src/scanners/coverage-delta.js';
import { createImageOcrScanner } from '../../src/scanners/image-ocr.js';
import { eslintLinter } from '../../src/scanners/sast/eslint.js';
import { tscLinter } from '../../src/scanners/sast/tsc.js';
import type { IgnoreList, ScannerDeps } from '../../src/scanners/types.js';
import type { ChangedFile, PostedComment } from '../../src/types.js';
import { _clearRegisteredSecrets, redact } from '../../src/util/secrets.js';
import { scoreRun } from './scoring.js';
import { getDomainForCase } from './suite-manifest.js';
import type { EvalDomain, RunRecord, ScoreResult, TruthEntry } from './types.js';

const ZERO_COST: RunRecord['cost'] = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  cost_usd: 0,
  turns: 0,
  wall_ms: 1,
  ended_reason: 'deterministic_scanner_e2e',
};

const EMPTY_IGNORE_LIST: IgnoreList = {
  matches: () => ({ ignored: false }),
};

function makeChangedFile(overrides: Partial<ChangedFile> & Pick<ChangedFile, 'path'>): ChangedFile {
  return {
    status: 'added',
    additions: 0,
    deletions: 0,
    reviewable_lines: [],
    added_lines: new Set<number>(),
    language: 'typescript',
    is_generated: false,
    is_binary: false,
    size_bytes: 256,
    head_line_text: new Map<number, string>(),
    ...overrides,
  };
}

function makeScannerDeps(
  workspaceDir: string,
  changedFiles: readonly ChangedFile[],
  fileReader?: FileReader,
): ScannerDeps {
  return {
    octokit: {} as Octokit,
    owner: 'eval',
    repo: 'scanner-e2e',
    pull_number: 1,
    head_sha: 'evalhead',
    changedFiles,
    contextFiles: [],
    diff: '',
    workspaceDir,
    cache: new InMemoryScanCache(),
    ignoreList: EMPTY_IGNORE_LIST,
    fileReader: fileReader ?? ({} as FileReader),
    config: DEFAULT_CONFIG.security,
    signal: new AbortController().signal,
  };
}

async function runSastScenario(): Promise<ScoreResult> {
  const caseId = 'scanner-e2e:sast-tsc-and-eslint';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-sast-eval-')));

  try {
    const srcContent = [
      'export function add(a: number, b: number): number {',
      '  const deadTemp = 42;',
      '  return a + b;',
      '}',
      '',
      "export const total: number = 'oops';",
      '',
    ].join('\n');

    writeFileSync(
      join(wsDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'utf-8',
    );

    writeFileSync(
      join(wsDir, 'eslint.config.mjs'),
      [
        "import tsparser from '@typescript-eslint/parser';",
        'export default [',
        "  { ignores: ['eslint.config.mjs'] },",
        '  {',
        "    files: ['**/*.ts'],",
        '    languageOptions: {',
        '      parser: tsparser,',
        "      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },",
        '    },',
        "    rules: { 'no-unused-vars': 'error' },",
        '  },',
        '];',
        '',
      ].join('\n'),
      'utf-8',
    );

    const calcAbs = join(wsDir, 'src', 'calc.ts');
    mkdirSync(dirname(calcAbs), { recursive: true });
    writeFileSync(calcAbs, srcContent, 'utf-8');
    symlinkSync(join(process.cwd(), 'node_modules'), join(wsDir, 'node_modules'), 'dir');

    const addedLines = new Set<number>([1, 2, 3, 4, 5, 6]);
    const changedFile = makeChangedFile({
      path: 'src/calc.ts',
      additions: 6,
      reviewable_lines: [[1, 6]],
      added_lines: addedLines,
    });
    const deps = makeScannerDeps(wsDir, [changedFile]);

    const [tscRun, eslintRun] = await Promise.all([
      tscLinter.run(deps, [changedFile]),
      eslintLinter.run(deps, [changedFile]),
    ]);
    const allErrors = [...tscRun.errors, ...eslintRun.errors];
    if (allErrors.length > 0) {
      throw new Error(
        `Unexpected SAST runner error(s): ${allErrors.map((e) => e.message).join('; ')}`,
      );
    }

    const findings: PostedComment[] = [...tscRun.findings, ...eslintRun.findings].map(
      scanFindingToPostedComment,
    );
    const truths: TruthEntry[] = [
      {
        file: 'src/calc.ts',
        line_range: [2, 2],
        bug_type: 'sast/no-unused-vars',
        severity: 'important',
        plant_id: 0,
        category: ['readability'],
        expected_source: 'scanner',
      },
      {
        file: 'src/calc.ts',
        line_range: [6, 6],
        bug_type: 'tsc/TS2322',
        severity: 'important',
        plant_id: 1,
        category: ['bug'],
        expected_source: 'scanner',
      },
    ];

    return scoreRun({
      case_id: caseId,
      config_name: 'deterministic',
      truths,
      findings,
      cost: { ...ZERO_COST, wall_ms: Math.max(1, Date.now() - started) },
    });
  } finally {
    try {
      rmSync(wsDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp workspace cleanup; OS tmpdir reclaims orphans.
    }
  }
}

async function runImageOcrScenario(): Promise<ScoreResult> {
  const caseId = 'scanner-e2e:image-ocr-secrets';
  const started = Date.now();
  const wsDir = mkdtempSync(join(tmpdir(), 'vor-ocr-eval-'));

  const awsKey = 'AKIAIOSFODNN7EXAMPLE';
  const ocrByPath = new Map<string, string>([
    ['docs/terminal-leak.png', `export AWS_ACCESS_KEY_ID=${awsKey}\n`],
    ['docs/ssh-key-leak.png', '—----BEGIN RSA PRIVATE KEY—----\nMIIEowIBAAKCAQEA\n'],
    ['docs/clean-diagram.png', 'System Architecture: API Gateway -> Service -> Database'],
  ]);

  const engine: OcrEngine = {
    recognize: async (image: Buffer) => {
      const targetPath = image.toString('utf-8');
      return { text: ocrByPath.get(targetPath) ?? '', confidence: 92 };
    },
    terminate: async () => undefined,
  };

  const fileReader = {
    readBinary: async ({ path: filePath }: { path: string }) => Buffer.from(filePath, 'utf-8'),
  } as unknown as FileReader;

  try {
    const changedFiles = [
      makeChangedFile({
        path: 'docs/terminal-leak.png',
        language: 'binary',
        is_binary: true,
        size_bytes: 1024,
      }),
      makeChangedFile({
        path: 'docs/ssh-key-leak.png',
        language: 'binary',
        is_binary: true,
        size_bytes: 1024,
      }),
      makeChangedFile({
        path: 'docs/clean-diagram.png',
        language: 'binary',
        is_binary: true,
        size_bytes: 1024,
      }),
    ];
    const scanner = createImageOcrScanner({ engine });
    const res = await scanner.scan(makeScannerDeps(wsDir, changedFiles, fileReader));
    if (res.errors.length > 0) {
      throw new Error(`image-ocr scanner failed: ${res.errors.map((e) => e.message).join('; ')}`);
    }

    for (const f of res.findings) {
      if (f.title.includes(awsKey) || f.description.includes(awsKey)) {
        throw new Error('image-ocr leaked raw secret material into title/description');
      }
    }
    if (redact(`token=${awsKey}`) === `token=${awsKey}`) {
      throw new Error('image-ocr failed to register extracted secret for log redaction');
    }

    const findings = res.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'docs/terminal-leak.png',
        line_range: [1, 1],
        bug_type: 'secret:aws-access-key',
        severity: 'critical',
        plant_id: 0,
        category: ['vulnerability', 'security'],
        expected_source: 'scanner',
      },
      {
        file: 'docs/ssh-key-leak.png',
        line_range: [1, 1],
        bug_type: 'secret:pem-private-key',
        severity: 'critical',
        plant_id: 1,
        category: ['vulnerability', 'security'],
        expected_source: 'scanner',
      },
    ];

    return scoreRun({
      case_id: caseId,
      config_name: 'deterministic',
      truths,
      findings,
      cost: { ...ZERO_COST, wall_ms: Math.max(1, Date.now() - started) },
    });
  } finally {
    _clearRegisteredSecrets();
    try {
      rmSync(wsDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp workspace cleanup; OS tmpdir reclaims orphans.
    }
  }
}

async function runCoverageDeltaScenario(): Promise<ScoreResult> {
  const caseId = 'scanner-e2e:coverage-delta';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-cov-eval-')));

  try {
    const pricingAbs = join(wsDir, 'src', 'pricing.ts');
    mkdirSync(dirname(pricingAbs), { recursive: true });
    writeFileSync(
      pricingAbs,
      [
        'export function computeTotal(subtotal: number, discountPct: number): number {',
        '  if (discountPct < 0 || discountPct > 100) {',
        "    throw new Error('Invalid discount percentage');",
        '  }',
        '  return subtotal * (1 - discountPct / 100);',
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );

    const artifact = join(wsDir, 'coverage', 'coverage-final.json');
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(
      artifact,
      JSON.stringify({
        [pricingAbs]: {
          path: pricingAbs,
          statementMap: {
            '0': { start: { line: 2, column: 2 }, end: { line: 2, column: 41 } },
            '1': { start: { line: 3, column: 4 }, end: { line: 3, column: 50 } },
            '2': { start: { line: 5, column: 2 }, end: { line: 5, column: 46 } },
          },
          s: { '0': 3, '1': 0, '2': 3 },
        },
      }),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: 'src/pricing.ts',
      additions: 6,
      reviewable_lines: [[1, 6]],
      added_lines: new Set<number>([1, 2, 3, 4, 5, 6]),
    });

    const scanner = createCoverageDeltaScanner({
      detectTool: () => ({ id: 'vitest', artifact }),
      runCli: async () => ({ ok: true }),
    });
    const res = await scanner.scan(makeScannerDeps(wsDir, [changedFile]));
    if (res.errors.length > 0) {
      throw new Error(`coverage-delta failed: ${res.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = res.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'src/pricing.ts',
        line_range: [3, 3],
        bug_type: 'coverage-delta/uncovered-added-line',
        severity: 'minor',
        plant_id: 0,
        category: ['test-gap'],
        expected_source: 'scanner',
      },
    ];

    return scoreRun({
      case_id: caseId,
      config_name: 'deterministic',
      truths,
      findings,
      cost: { ...ZERO_COST, wall_ms: Math.max(1, Date.now() - started) },
    });
  } finally {
    try {
      rmSync(wsDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp workspace cleanup; OS tmpdir reclaims orphans.
    }
  }
}

const SCENARIO_RUNNERS: ReadonlyArray<{ id: string; run: () => Promise<ScoreResult> }> = [
  { id: 'scanner-e2e:sast-tsc-and-eslint', run: runSastScenario },
  { id: 'scanner-e2e:image-ocr-secrets', run: runImageOcrScenario },
  { id: 'scanner-e2e:coverage-delta', run: runCoverageDeltaScenario },
];

/**
 * Execute offline E2E eval scenarios for SAST (`tsc` + `eslint`), `image-ocr`,
 * and `coverage-delta`.
 */
export async function runScannerE2eEvalSuite(
  opts: { domains?: readonly EvalDomain[]; cases?: readonly string[] } = {},
): Promise<ScoreResult[]> {
  const domainFilter = opts.domains && opts.domains.length > 0 ? new Set(opts.domains) : undefined;
  const caseFilter = opts.cases && opts.cases.length > 0 ? new Set(opts.cases) : undefined;

  const scores: ScoreResult[] = [];
  for (const scenario of SCENARIO_RUNNERS) {
    if (domainFilter && !domainFilter.has(getDomainForCase(scenario.id))) continue;
    if (caseFilter && !caseFilter.has(scenario.id)) continue;
    scores.push(await scenario.run());
  }
  return scores;
}
