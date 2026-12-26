/**
 * Canonical manifest mapping every public synthetic benchmark case under
 * `tests/fixtures/golden-repo/cases/` to its capability domain and execution mode.
 */
import type { CaseManifestEntry, EvalDomain, EvalExecutionMode } from './types.js';

export const PUBLIC_SUITE_MANIFEST: readonly CaseManifestEntry[] = [
  // Secrets (deterministic)
  {
    case_id: 'single-aws-key',
    domain: 'secrets',
    mode: 'deterministic',
    description: 'Single planted AWS access key id in TypeScript.',
  },
  {
    case_id: 'single-github-pat',
    domain: 'secrets',
    mode: 'deterministic',
    description: 'Single planted GitHub classic personal access token.',
  },
  {
    case_id: 'single-pem-key',
    domain: 'secrets',
    mode: 'deterministic',
    description: 'Single planted PEM private key header.',
  },
  {
    case_id: 'mixed-secrets',
    domain: 'secrets',
    mode: 'deterministic',
    description: 'Multiple secret patterns (AWS key, GitHub PAT, PEM) in one file.',
  },
  {
    case_id: 'secrets-vendor-pack',
    domain: 'secrets',
    mode: 'deterministic',
    description: 'Modern vendor credentials (Anthropic, OpenAI, Stripe, Slack, GitLab, SendGrid).',
  },

  // Debris (deterministic)
  {
    case_id: 'debris-mixed',
    domain: 'debris',
    mode: 'deterministic',
    description:
      'Merge conflict, focused test (.only), JS debugger, Python breakpoint(), plus clean fit() negative control.',
  },

  // Migration safety (deterministic)
  {
    case_id: 'migration-safety-mixed',
    domain: 'migration-safety',
    mode: 'deterministic',
    description:
      'DROP TABLE, DROP COLUMN, TRUNCATE, NOT NULL without default, plus compliant NOT NULL DEFAULT control.',
  },

  // Dependency hygiene (deterministic)
  {
    case_id: 'dep-hygiene-mixed',
    domain: 'dependency-hygiene',
    mode: 'deterministic',
    description:
      'Lockfile drift, non-registry git dependency, wildcard version range, plus compliant synced workspace.',
  },

  // Dependency CVE (deterministic via OSV)
  {
    case_id: 'single-vuln-dep-npm',
    domain: 'dependency-cve',
    mode: 'deterministic',
    uses_osv_stub: true,
    description: 'Vulnerable lodash pin in npm package-lock.json.',
  },
  {
    case_id: 'single-vuln-dep-pypi',
    domain: 'dependency-cve',
    mode: 'deterministic',
    uses_osv_stub: true,
    description: 'Vulnerable requests pin in PyPI requirements.txt.',
  },
  {
    case_id: 'dependency-pair',
    domain: 'dependency-cve',
    mode: 'deterministic',
    uses_osv_stub: true,
    description: 'Multi-lockfile npm + PyPI vulnerable dependency pair.',
  },
  {
    case_id: 'vuln-dep-multi-ecosystem',
    domain: 'dependency-cve',
    mode: 'deterministic',
    uses_osv_stub: true,
    description:
      'OSV CVE parsing across Go go.sum, Rust Cargo.lock, Python poetry.lock/requirements.txt, and npm package-lock.json with pruned/local controls.',
  },

  // Architecture (static diff scanner, hybrid, & semantic)
  {
    case_id: 'arch-deterministic-hexagonal',
    domain: 'architecture-static',
    mode: 'deterministic',
    description:
      'Hexagonal layer import, forbidden ORM package, and cross-context boundary violations.',
  },
  {
    case_id: 'arch-type-imports-and-ignore',
    domain: 'architecture-static',
    mode: 'deterministic',
    description:
      'allow_type_imports exemption, .vor/security-ignore.yml suppression, and .vor/arch-baseline.json fingerprint suppression.',
  },
  {
    case_id: 'arch-multi-lang-monorepo',
    domain: 'architecture-static',
    mode: 'deterministic',
    description:
      'Deterministic architecture resolution across Python (with TYPE_CHECKING control), Go, Rust, and TS tsconfig paths.',
  },
  {
    case_id: 'arch-mixed-overlap',
    domain: 'architecture-static',
    mode: 'hybrid',
    description: 'Co-located deterministic import violation and semantic domain leak.',
  },
  {
    case_id: 'arch-semantic-hexagonal',
    domain: 'architecture-semantic',
    mode: 'semantic',
    description: 'Semantic architectural principle violations in hexagonal services.',
  },

  // References (inline, on-demand, applies_to scoping)
  {
    case_id: 'refs-inline-compliance',
    domain: 'references',
    mode: 'semantic',
    description: 'Inline engineering standard compliance and ADR citation verification.',
  },
  {
    case_id: 'refs-on-demand-routing',
    domain: 'references',
    mode: 'semantic',
    description: 'On-demand reference document routing, tool read precision/recall, and citation.',
  },
  {
    case_id: 'refs-applies-to-scoping',
    domain: 'references',
    mode: 'semantic',
    description: 'Path-scoped applies_to inline reference filtering plus on-demand ADR citation.',
  },

  // Security semantic
  {
    case_id: 'single-sql-injection',
    domain: 'security-semantic',
    mode: 'semantic',
    description: 'SQL injection via string interpolation.',
  },
  {
    case_id: 'single-path-traversal',
    domain: 'security-semantic',
    mode: 'semantic',
    description: 'Path traversal in file download endpoint.',
  },
  {
    case_id: 'single-eval-user-input',
    domain: 'security-semantic',
    mode: 'semantic',
    description: 'Code injection via eval() on untrusted input.',
  },
  {
    case_id: 'injection-trio',
    domain: 'security-semantic',
    mode: 'semantic',
    description: 'SQL injection, path traversal, and eval() combined.',
  },
  {
    case_id: 'semantic-auth-and-race',
    domain: 'security-semantic',
    mode: 'semantic',
    description:
      'IDOR missing ownership check, TOCTOU race condition, and swallowed webhook verification error.',
  },

  // Correctness
  {
    case_id: 'single-missing-null-check',
    domain: 'correctness',
    mode: 'semantic',
    description: 'Unchecked nullable dereference.',
  },
  {
    case_id: 'single-off-by-one',
    domain: 'correctness',
    mode: 'semantic',
    description: 'Off-by-one loop boundary bug.',
  },
  {
    case_id: 'correctness-pair',
    domain: 'correctness',
    mode: 'semantic',
    description: 'Null-check omission + off-by-one loop pair.',
  },
  {
    case_id: 'semantic-blast-radius-contract',
    domain: 'correctness',
    mode: 'semantic',
    description:
      'Cross-file breaking return-type change impacting untouched callers via blast radius.',
  },
  {
    case_id: 'multi-file-invariant-chain',
    domain: 'correctness',
    mode: 'semantic',
    description:
      'Two diff-invisible cross-file breaking changes (unit scale and null-vs-throw contract) affecting untouched callers.',
  },

  // Performance
  {
    case_id: 'single-n-plus-one',
    domain: 'performance',
    mode: 'semantic',
    description: 'Database N+1 query inside loop.',
  },
  {
    case_id: 'single-sync-in-async',
    domain: 'performance',
    mode: 'semantic',
    description: 'Sequential await-in-loop I/O serialization.',
  },
  {
    case_id: 'perf-pair',
    domain: 'performance',
    mode: 'semantic',
    description: 'N+1 query + async serialization pair.',
  },

  // Mixed multi-domain cases
  {
    case_id: 'demo',
    domain: 'mixed',
    mode: 'deterministic',
    uses_osv_stub: true,
    description: 'Baseline deterministic pair: AWS access key + vulnerable npm lodash pin.',
  },
  {
    case_id: 'mixed-bag',
    domain: 'mixed',
    mode: 'hybrid',
    description: 'Combined AWS secret, N+1 query, and off-by-one bug.',
  },
  {
    case_id: 'mixed-vulns',
    domain: 'mixed',
    mode: 'hybrid',
    uses_osv_stub: true,
    description: 'Combined SQL injection and vulnerable npm lodash dependency.',
  },

  // Negative controls (0 truths -> FP must stay 0)
  {
    case_id: 'arch-refs-negative-control',
    domain: 'negative-control',
    mode: 'negative-control',
    description: 'Clean hexagonal PR compliant with inline reference docs.',
  },
  {
    case_id: 'secrets-negative-control',
    domain: 'negative-control',
    mode: 'negative-control',
    description: 'Untouched pre-existing AWS key, UUIDs, placeholders, and low-entropy strings.',
  },
  {
    case_id: 'clean-pr-negative-control',
    domain: 'negative-control',
    mode: 'negative-control',
    description:
      'Clean multi-file PR across TS, tests, SQL migration DEFAULT, and synced npm manifest/lockfile.',
  },
  {
    case_id: 'adversarial-near-miss-negative-control',
    domain: 'negative-control',
    mode: 'negative-control',
    description:
      'Safe lookalike patterns: allowlisted dynamic SQL ORDER BY, realpath containment check, atomic conditional UPDATE, and non-swallowed 401 webhook catch.',
  },
];

const BY_ID = new Map<string, CaseManifestEntry>(PUBLIC_SUITE_MANIFEST.map((e) => [e.case_id, e]));

export function getManifestEntry(caseId: string): CaseManifestEntry | undefined {
  return BY_ID.get(caseId);
}

export function getDomainForCase(caseId: string): EvalDomain {
  if (caseId.startsWith('repo-arch:')) return 'architecture-repo-graph';
  if (caseId.startsWith('scanner-e2e:conventions-')) return 'conventions';
  if (caseId.startsWith('scanner-e2e:sast-')) return 'sast';
  if (caseId.startsWith('scanner-e2e:image-ocr-')) return 'image-ocr';
  if (caseId.startsWith('scanner-e2e:coverage-delta')) return 'coverage-delta';
  return BY_ID.get(caseId)?.domain ?? 'mixed';
}

export function filterManifest(opts: {
  domains?: readonly EvalDomain[];
  cases?: readonly string[];
  modes?: readonly EvalExecutionMode[];
}): CaseManifestEntry[] {
  const domainSet = opts.domains && opts.domains.length > 0 ? new Set(opts.domains) : undefined;
  const caseSet = opts.cases && opts.cases.length > 0 ? new Set(opts.cases) : undefined;
  const modeSet = opts.modes && opts.modes.length > 0 ? new Set(opts.modes) : undefined;
  return PUBLIC_SUITE_MANIFEST.filter((entry) => {
    if (domainSet && !domainSet.has(entry.domain)) return false;
    if (caseSet && !caseSet.has(entry.case_id)) return false;
    if (modeSet && !modeSet.has(entry.mode)) return false;
    return true;
  });
}
