/**
 * Offline deterministic E2E evaluation scenarios exercising scanners that
 * require compiled workspaces, binary image payloads, JSON coverage reports,
 * or configured convention rules:
 *   - `conventions`: max line length, forbidden path suffixes, and added-line regexes
 *   - `sast`: real `tsc`, `eslint`, `ruff`, and `actionlint` subprocess runs
 *   - `image-ocr`: Unicode-confusable PEM + AWS key extraction with redaction
 *   - `coverage-delta`: real on-disk Istanbul `coverage-final.json` parsing
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { DEFAULT_CONFIG } from '../../src/config/defaults.js';
import type { FileReader } from '../../src/github/file-reader.js';
import type { OcrEngine } from '../../src/ocr/recognize.js';
import { scanFindingToPostedComment } from '../../src/scanners/adapter.js';
import { InMemoryScanCache } from '../../src/scanners/cache.js';
import { createConventionsScanner } from '../../src/scanners/conventions.js';
import { createCoverageDeltaScanner } from '../../src/scanners/coverage-delta.js';
import { createImageOcrScanner } from '../../src/scanners/image-ocr.js';
import { actionlintLinter } from '../../src/scanners/sast/actionlint.js';
import { dartLinter } from '../../src/scanners/sast/dart.js';
import { eslintLinter } from '../../src/scanners/sast/eslint.js';
import { golangLinter } from '../../src/scanners/sast/golang.js';
import { ruffLinter } from '../../src/scanners/sast/ruff.js';
import { semgrepLinter } from '../../src/scanners/sast/semgrep.js';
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

async function runConventionsScenario(): Promise<ScoreResult> {
  const caseId = 'scanner-e2e:conventions-rules';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-conv-eval-')));

  try {
    const longLine = `const overloadedConfigExpression = '${'x'.repeat(100)}';`;
    const longUrlLine = `const specLink = 'https://example.com/specs/${'a'.repeat(110)}';`;
    const files: ChangedFile[] = [
      makeChangedFile({
        path: 'src/services/billing.service.ts',
        status: 'added',
        reviewable_lines: [[1, 4]],
        added_lines: new Set([1, 2, 3, 4]),
        head_line_text: new Map([
          [1, 'export function bill(): void {}'],
          [2, longLine],
          [3, longUrlLine],
          [4, 'export const ok = true;'],
        ]),
      }),
      makeChangedFile({
        path: 'src/services/billing.ts',
        status: 'added',
        reviewable_lines: [[1, 1]],
        added_lines: new Set([1]),
        head_line_text: new Map([[1, 'export function charge(): number { return 1; }']]),
      }),
      makeChangedFile({
        path: 'tests/RedirectionTest.cs',
        status: 'modified',
        reviewable_lines: [[1, 2]],
        added_lines: new Set([1, 2]),
        head_line_text: new Map([
          [1, 'using Microsoft.VisualStudio.TestTools.UnitTesting;'],
          [2, 'using Xunit;'],
        ]),
      }),
    ];

    const deps: ScannerDeps = {
      ...makeScannerDeps(wsDir, files),
      config: {
        ...DEFAULT_CONFIG.security,
        scanners: {
          ...DEFAULT_CONFIG.security.scanners,
          conventions: {
            enabled: true,
            max_line_length: {
              limit: 110,
              paths: ['src/**'],
              ignore_urls: true,
              severity: 'minor',
            },
            rules: [
              {
                id: 'no-service-suffix',
                paths: ['src/services/**'],
                forbid_path_regex: '\\.service\\.ts$',
                severity: 'minor',
                category: 'naming',
                message: 'Avoid `.service.ts` filename suffixes.',
              },
              {
                id: 'xunit-only',
                paths: ['tests/**/*.cs'],
                added_line_regex: 'Microsoft\\.VisualStudio\\.TestTools\\.UnitTesting',
                unless_regex: 'using Xunit',
                severity: 'important',
                category: 'bug',
                message: 'Use xUnit rather than MSTest in this repository.',
              },
            ],
          },
        },
      },
    };

    const res = await createConventionsScanner().scan(deps);
    if (res.errors.length > 0) {
      throw new Error(`conventions failed: ${res.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = res.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'src/services/billing.service.ts',
        line_range: [2, 2],
        bug_type: 'conventions:max-line-length',
        severity: 'minor',
        plant_id: 0,
        category: ['readability'],
        expected_source: 'scanner',
      },
      {
        file: 'src/services/billing.service.ts',
        line_range: [1, 1],
        bug_type: 'conventions:no-service-suffix',
        severity: 'minor',
        plant_id: 1,
        category: ['naming'],
        expected_source: 'scanner',
      },
      {
        file: 'tests/RedirectionTest.cs',
        line_range: [1, 1],
        bug_type: 'conventions:xunit-only',
        severity: 'important',
        plant_id: 2,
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

async function runRuffScenario(): Promise<ScoreResult | null> {
  const caseId = 'scanner-e2e:sast-ruff';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-ruff-eval-')));

  try {
    const pyAbs = join(wsDir, 'src', 'util.py');
    mkdirSync(dirname(pyAbs), { recursive: true });
    writeFileSync(
      pyAbs,
      [
        'import json',
        '',
        'def add(a: int, b: int) -> int:',
        '    unused_val = 42',
        '    return a + b',
        '',
      ].join('\n'),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: 'src/util.py',
      language: 'python',
      additions: 5,
      reviewable_lines: [[1, 5]],
      added_lines: new Set<number>([1, 2, 3, 4, 5]),
    });
    const run = await ruffLinter.run(makeScannerDeps(wsDir, [changedFile]), [changedFile]);
    if (run.skipped === 'not installed') return null;
    if (run.errors.length > 0) {
      throw new Error(`ruff failed: ${run.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = run.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'src/util.py',
        line_range: [1, 1],
        bug_type: 'ruff/F401',
        severity: 'important',
        plant_id: 0,
        category: ['bug'],
        expected_source: 'scanner',
      },
      {
        file: 'src/util.py',
        line_range: [4, 4],
        bug_type: 'ruff/F841',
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

async function runActionlintScenario(): Promise<ScoreResult | null> {
  const caseId = 'scanner-e2e:sast-actionlint';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-actionlint-eval-')));

  try {
    const wfAbs = join(wsDir, '.github', 'workflows', 'ci.yml');
    mkdirSync(dirname(wfAbs), { recursive: true });
    writeFileSync(
      wfAbs,
      [
        'name: CI',
        'on: [push]',
        'jobs:',
        '  test:',
        '    runs-on: nonexistent-runner-xyz',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '',
      ].join('\n'),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: '.github/workflows/ci.yml',
      language: 'yaml',
      additions: 7,
      reviewable_lines: [[1, 7]],
      added_lines: new Set<number>([1, 2, 3, 4, 5, 6, 7]),
    });
    const run = await actionlintLinter.run(makeScannerDeps(wsDir, [changedFile]), [changedFile]);
    if (run.skipped === 'not installed') return null;
    if (run.errors.length > 0) {
      throw new Error(`actionlint failed: ${run.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = run.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: '.github/workflows/ci.yml',
        line_range: [5, 5],
        bug_type: 'actionlint/runner-label',
        severity: 'minor',
        plant_id: 0,
        category: ['readability'],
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

async function runSemgrepScenario(): Promise<ScoreResult | null> {
  const caseId = 'scanner-e2e:sast-semgrep';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-semgrep-eval-')));

  try {
    const queryAbs = join(wsDir, 'src', 'query.ts');
    mkdirSync(dirname(queryAbs), { recursive: true });
    writeFileSync(
      queryAbs,
      [
        "import { readFileSync } from 'node:fs';",
        'export async function loadUser(id: string): Promise<string> {',
        "  const sql = 'SELECT ' + id;",
        "  return readFileSync(sql, 'utf-8');",
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: 'src/query.ts',
      language: 'typescript',
      additions: 5,
      reviewable_lines: [[1, 5]],
      added_lines: new Set<number>([1, 2, 3, 4, 5]),
    });

    const baseDeps = makeScannerDeps(wsDir, [changedFile]);
    const deps: ScannerDeps = {
      ...baseDeps,
      config: {
        ...baseDeps.config,
        scanners: {
          ...baseDeps.config.scanners,
          sast: {
            ...baseDeps.config.scanners.sast,
            semgrep: {
              auto_config: false,
              custom_rules_path: resolve(process.cwd(), '.vor/semgrep-rules'),
            },
          },
        },
      },
    };

    const run = await semgrepLinter.run(deps, [changedFile]);
    if (run.skipped !== undefined) return null;
    if (run.errors.length > 0) {
      throw new Error(`semgrep failed: ${run.errors.map((e) => e.message).join('; ')}`);
    }
    if (run.networkCalls !== 0) {
      throw new Error(`Expected offline semgrep networkCalls === 0, got ${run.networkCalls}`);
    }

    const findings = run.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'src/query.ts',
        line_range: [3, 3],
        bug_type: 'semgrep/vor.raw-sql-concat.string-plus',
        severity: 'important',
        plant_id: 0,
        category: ['vulnerability', 'security'],
        expected_source: 'scanner',
      },
      {
        file: 'src/query.ts',
        line_range: [4, 4],
        bug_type: 'semgrep/vor.sync-in-async.readFileSync',
        severity: 'important',
        plant_id: 1,
        category: ['performance'],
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

async function runDartScenario(): Promise<ScoreResult | null> {
  const caseId = 'scanner-e2e:sast-dart';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-dart-eval-')));

  try {
    writeFileSync(
      join(wsDir, 'pubspec.yaml'),
      ['name: sample', 'environment:', "  sdk: '>=3.0.0 <4.0.0'", ''].join('\n'),
      'utf-8',
    );
    const dartAbs = join(wsDir, 'lib', 'calc.dart');
    mkdirSync(dirname(dartAbs), { recursive: true });
    writeFileSync(
      dartAbs,
      [
        'int broken(int a) {',
        '  int unused = 1;',
        '  String bad = a;',
        '  return bad.length;',
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: 'lib/calc.dart',
      language: 'dart',
      additions: 5,
      reviewable_lines: [[1, 5]],
      added_lines: new Set<number>([1, 2, 3, 4, 5]),
    });

    const run = await dartLinter.run(makeScannerDeps(wsDir, [changedFile]), [changedFile]);
    if (run.skipped !== undefined) return null;
    if (run.errors.length > 0) {
      throw new Error(`dart analyze failed: ${run.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = run.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'lib/calc.dart',
        line_range: [2, 2],
        bug_type: 'dart/UNUSED_LOCAL_VARIABLE',
        severity: 'minor',
        plant_id: 0,
        category: ['readability'],
        expected_source: 'scanner',
      },
      {
        file: 'lib/calc.dart',
        line_range: [3, 3],
        bug_type: 'dart/INVALID_ASSIGNMENT',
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

async function runGolangciScenario(): Promise<ScoreResult | null> {
  const caseId = 'scanner-e2e:sast-golangci';
  const started = Date.now();
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'vor-go-eval-')));

  try {
    writeFileSync(join(wsDir, 'go.mod'), 'module sample\n\ngo 1.21\n', 'utf-8');
    const goAbs = join(wsDir, 'calc.go');
    writeFileSync(
      goAbs,
      ['package sample', '', 'func dead(x int) int {', '\tx = 42', '\treturn 7', '}', ''].join(
        '\n',
      ),
      'utf-8',
    );

    const changedFile = makeChangedFile({
      path: 'calc.go',
      language: 'go',
      additions: 6,
      reviewable_lines: [[1, 6]],
      added_lines: new Set<number>([1, 2, 3, 4, 5, 6]),
    });

    const run = await golangLinter.run(makeScannerDeps(wsDir, [changedFile]), [changedFile]);
    if (run.skipped !== undefined) return null;
    if (run.errors.length > 0) {
      throw new Error(`golangci-lint failed: ${run.errors.map((e) => e.message).join('; ')}`);
    }

    const findings = run.findings.map(scanFindingToPostedComment);
    const truths: TruthEntry[] = [
      {
        file: 'calc.go',
        line_range: [4, 4],
        bug_type: 'golangci-lint/ineffassign',
        severity: 'important',
        plant_id: 0,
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

const SCENARIO_RUNNERS: ReadonlyArray<{ id: string; run: () => Promise<ScoreResult | null> }> = [
  { id: 'scanner-e2e:conventions-rules', run: runConventionsScenario },
  { id: 'scanner-e2e:sast-tsc-and-eslint', run: runSastScenario },
  { id: 'scanner-e2e:sast-ruff', run: runRuffScenario },
  { id: 'scanner-e2e:sast-actionlint', run: runActionlintScenario },
  { id: 'scanner-e2e:sast-semgrep', run: runSemgrepScenario },
  { id: 'scanner-e2e:sast-dart', run: runDartScenario },
  { id: 'scanner-e2e:sast-golangci', run: runGolangciScenario },
  { id: 'scanner-e2e:image-ocr-secrets', run: runImageOcrScenario },
  { id: 'scanner-e2e:coverage-delta', run: runCoverageDeltaScenario },
];

/**
 * Execute offline E2E eval scenarios for `conventions`, SAST (`tsc`, `eslint`,
 * `semgrep`, `dart`, and `ruff`/`actionlint`/`golangci-lint` when installed),
 * `image-ocr`, and `coverage-delta`.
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
    const res = await scenario.run();
    if (res !== null) scores.push(res);
  }
  return scores;
}
