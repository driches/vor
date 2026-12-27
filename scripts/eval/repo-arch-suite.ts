/**
 * Deterministic whole-repository architecture evaluation scenarios covering graph
 * analysis rules (`cycles`, `barrel_depth`, `max_fan_out`, `strict_layers`, and
 * ignore/baseline suppressions) via `runRepoArchitectureCheck`.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ArchitectureConfig } from '../../src/config/types.js';
import { resolveArchitectureSpec } from '../../src/architecture/presets.js';
import { runRepoArchitectureCheck } from '../../src/architecture/repo-scan.js';
import type { PostedComment } from '../../src/types.js';
import { scoreRun } from './scoring.js';
import type { RunRecord, ScoreResult, TruthEntry } from './types.js';

interface RepoArchScenario {
  case_id: string;
  archConfig: ArchitectureConfig;
  files: Record<string, string>;
  truths: TruthEntry[];
  assertExtra?: (res: Awaited<ReturnType<typeof runRepoArchitectureCheck>>) => void;
}

const ZERO_COST: RunRecord['cost'] = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  cost_usd: 0,
  turns: 0,
  wall_ms: 1,
  ended_reason: 'deterministic_repo_arch',
};

function fp(ruleId: string, filePath: string, specifier: string, occ = 0): string {
  return createHash('sha256')
    .update(`${ruleId}:${filePath}:${specifier}:${occ}`)
    .digest('hex')
    .slice(0, 12);
}

function buildScenarios(): RepoArchScenario[] {
  const baselinedFp = fp(
    'arch:layer:domain-to-adapters_out',
    'src/domain/baselined.ts',
    '../adapters/out/repo.js',
  );

  return [
    {
      case_id: 'repo-arch:context-and-layer-cycles',
      archConfig: {
        enabled: true,
        preset: 'custom',
        severity: 'important',
        llm_enforcement: false,
        deterministic_enforcement: true,
        ignore_tests: true,
        contexts: {
          pattern: 'src/contexts/*',
          public_api: ['index.ts'],
        },
        cycles: {
          contexts: true,
          layers: true,
        },
        layers: {
          alpha: { paths: ['src/alpha/**', 'src/contexts/**'], can_import: ['alpha', 'beta'] },
          beta: { paths: ['src/beta/**'], can_import: ['beta', 'alpha'] },
        },
      },
      files: {
        // Bidirectional context cycle via permitted public_api (`index.ts`)
        'src/contexts/orders/index.ts':
          "import { bill } from '../billing/index.js';\nexport const order = () => bill();\n",
        'src/contexts/billing/index.ts':
          "import { order } from '../orders/index.js';\nexport const bill = () => order();\n",
        // Bidirectional layer cycle permitted by `can_import` so only cycle rule fires
        'src/alpha/a.ts': "import { b } from '../beta/b.js';\nexport const a = () => b();\n",
        'src/beta/b.ts': "import { a } from '../alpha/a.js';\nexport const b = () => a();\n",
      },
      truths: [
        {
          file: 'src/contexts/billing/index.ts',
          line_range: [1, 1],
          bug_type: 'arch:cycle:context',
          severity: 'important',
          plant_id: 0,
          category: ['architecture'],
          expected_source: 'scanner',
        },
        {
          file: 'src/alpha/a.ts',
          line_range: [1, 1],
          bug_type: 'arch:cycle:layer',
          severity: 'important',
          plant_id: 1,
          category: ['architecture'],
          expected_source: 'scanner',
        },
      ],
    },
    {
      case_id: 'repo-arch:barrel-laundering-and-facade',
      archConfig: {
        enabled: true,
        preset: 'custom',
        severity: 'important',
        llm_enforcement: false,
        deterministic_enforcement: true,
        ignore_tests: true,
        barrel_depth: 1,
        layers: {
          domain: { paths: ['src/domain/**'], can_import: ['domain', 'application'] },
          application: {
            paths: ['src/application/**'],
            can_import: ['application', 'infra'],
          },
          infra: { paths: ['src/infra/**'], can_import: ['infra'] },
        },
        contexts: {
          pattern: 'src/contexts/*',
          public_api: ['index.ts'],
        },
      },
      files: {
        'src/infra/sql-repo.ts': 'export const sqlRepo = 1;\n',
        'src/application/barrel.ts': "export { sqlRepo } from '../infra/sql-repo.js';\n",
        // Domain launders infra import through application barrel -> must trigger
        'src/domain/order.ts':
          "import { sqlRepo } from '../application/barrel.js';\nexport const x = sqlRepo;\n",
        // Bounded context imports another context via its public_api facade index.ts -> must NOT trigger
        'src/contexts/billing/internal/ledger.ts': 'export const ledger = 1;\n',
        'src/contexts/billing/index.ts': "export { ledger } from './internal/ledger.js';\n",
        'src/contexts/orders/service.ts':
          "import { ledger } from '../billing/index.js';\nexport const y = ledger;\n",
      },
      truths: [
        {
          file: 'src/domain/order.ts',
          line_range: [1, 1],
          bug_type: 'arch:barrel-laundering',
          severity: 'important',
          plant_id: 0,
          category: ['architecture'],
          expected_source: 'scanner',
        },
      ],
    },
    {
      case_id: 'repo-arch:coupling-budget',
      archConfig: {
        enabled: true,
        preset: 'custom',
        severity: 'important',
        llm_enforcement: false,
        deterministic_enforcement: true,
        ignore_tests: true,
        layers: {
          app: {
            paths: ['src/app/**'],
            can_import: ['app', 'lib'],
            max_fan_out: 2,
          },
          lib: {
            paths: ['src/lib/**'],
            can_import: ['lib'],
          },
        },
      },
      files: {
        'src/lib/one.ts': 'export const one = 1;\n',
        'src/lib/two.ts': 'export const two = 2;\n',
        'src/lib/three.ts': 'export const three = 3;\n',
        'src/app/over-coupled.ts': [
          "import { one } from '../lib/one.js';",
          "import { two } from '../lib/two.js';",
          "import { three } from '../lib/three.js';",
          'export const total = one + two + three;',
        ].join('\n'),
        'src/app/clean.ts': "import { one } from '../lib/one.js';\nexport const ok = one;\n",
      },
      truths: [
        {
          file: 'src/app/over-coupled.ts',
          line_range: [1, 3],
          bug_type: 'arch:coupling:fan-out',
          severity: 'important',
          plant_id: 0,
          category: ['architecture'],
          expected_source: 'scanner',
        },
      ],
    },
    {
      case_id: 'repo-arch:strict-layers-and-suppressions',
      archConfig: {
        enabled: true,
        preset: 'hexagonal',
        severity: 'important',
        llm_enforcement: false,
        deterministic_enforcement: true,
        ignore_tests: true,
        strict_layers: true,
        baseline_file: '.vor/arch-baseline.json',
      },
      files: {
        '.vor/security-ignore.yml': [
          'entries:',
          '  - file: src/domain/ignored.ts',
          '    rule: arch:layer:domain-to-adapters_out',
          '    reason: Evaluated ignore suppression fixture.',
        ].join('\n'),
        '.vor/arch-baseline.json': JSON.stringify(
          { version: 1, fingerprints: [baselinedFp] },
          null,
          2,
        ),
        'src/adapters/out/repo.ts': 'export const repo = 1;\n',
        'src/domain/ignored.ts':
          "import { repo } from '../adapters/out/repo.js';\nexport const a = repo;\n",
        'src/domain/baselined.ts':
          "import { repo } from '../adapters/out/repo.js';\nexport const b = repo;\n",
        // Unclassified top-level file -> triggers arch:unmapped-layer under strict_layers
        'src/misc/orphan.ts': 'export const orphan = true;\n',
      },
      truths: [
        {
          file: 'src/misc/orphan.ts',
          line_range: [1, 1],
          bug_type: 'arch:unmapped-layer',
          severity: 'important',
          plant_id: 0,
          category: ['architecture'],
          expected_source: 'scanner',
        },
      ],
      assertExtra: (res) => {
        if (res.suppressed_by_ignore !== 1) {
          throw new Error(`Expected suppressed_by_ignore=1, got ${res.suppressed_by_ignore}`);
        }
        if (res.suppressed_by_baseline !== 1) {
          throw new Error(`Expected suppressed_by_baseline=1, got ${res.suppressed_by_baseline}`);
        }
      },
    },
  ];
}

export function listRepoArchScenarioIds(): string[] {
  return buildScenarios().map((s) => s.case_id);
}

/**
 * Run all whole-repo architecture graph eval scenarios inside temporary workspaces.
 */
export async function runRepoArchEvalSuite(
  opts: { cases?: readonly string[] } = {},
): Promise<ScoreResult[]> {
  const filter = opts.cases && opts.cases.length > 0 ? new Set(opts.cases) : undefined;
  const scenarios = buildScenarios().filter((s) => !filter || filter.has(s.case_id));
  const scores: ScoreResult[] = [];

  for (const s of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), 'vor-repo-arch-eval-'));
    try {
      for (const [relPath, content] of Object.entries(s.files)) {
        const dest = join(dir, relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content, 'utf-8');
      }
      const started = Date.now();
      const spec = resolveArchitectureSpec(s.archConfig);
      const result = await runRepoArchitectureCheck({
        workspaceDir: dir,
        spec,
        useBaseline: true,
      });
      s.assertExtra?.(result);

      const findings: PostedComment[] = result.violations.map((v) => ({
        severity: v.severity,
        file_path: v.file_path,
        line: v.line,
        side: 'RIGHT',
        category: 'architecture',
        title: v.title,
        why_it_matters: v.description,
        confidence: 'high',
        source: { kind: 'scanner', scanner: 'architecture', rule_id: v.rule_id },
      }));

      scores.push(
        scoreRun({
          case_id: s.case_id,
          config_name: 'repo-arch',
          truths: s.truths,
          findings,
          cost: {
            ...ZERO_COST,
            wall_ms: Math.max(1, Date.now() - started),
          },
        }),
      );
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp workspace cleanup; OS tmpdir reclaims orphans.
      }
    }
  }

  return scores;
}
