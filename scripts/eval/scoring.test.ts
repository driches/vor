import { describe, expect, it } from 'vitest';
import { aggregateDomainMetrics, buildSuiteAccuracyReport, scoreRun } from './scoring.js';
import type { EvalDomain, RunRecord, TruthEntry } from './types.js';
import type { PostedComment } from '../../src/types.js';

function finding(over: Partial<PostedComment> = {}): PostedComment {
  return {
    severity: 'critical',
    file_path: 'src/auth.ts',
    line: 1,
    side: 'RIGHT',
    category: 'vulnerability',
    title: 'AWS key',
    why_it_matters: '',
    confidence: 'high',
    ...over,
  };
}

function truth(over: Partial<TruthEntry> = {}): TruthEntry {
  return {
    file: 'src/auth.ts',
    line_range: [1, 1],
    bug_type: 'secret:aws-access-key',
    severity: 'critical',
    plant_id: 0,
    category: ['vulnerability', 'security'],
    ...over,
  };
}

const cost: RunRecord['cost'] = {
  provider: 'anthropic',
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  cost_usd: 0.5,
  turns: 1,
  wall_ms: 100,
  ended_reason: 'summary_posted',
};

describe('scoreRun', () => {
  it('matches exact (file, line, compatible category) → TP', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [finding()],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fn).toBe(0);
    expect(result.fp).toBe(0);
    expect(result.recall).toBe(1);
    expect(result.precision).toBe(1);
    expect(result.f1).toBe(1);
    expect(result.unaligned).toEqual([]);
    expect(result.cost_per_tp_usd).toBeCloseTo(0.5);
  });

  it('matches within 3-line slack on the same file + compatible category', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 10] })],
      findings: [finding({ line: 13 })],
      cost,
    });
    expect(result.tp).toBe(1);
  });

  it('misses outside the 3-line slack → FN', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 10] })],
      findings: [finding({ line: 14 })],
      cost,
    });
    expect(result.tp).toBe(0);
    expect(result.fn).toBe(1);
    expect(result.fp).toBe(1);
    expect(result.unaligned).toHaveLength(1);
  });

  it('mismatched category → FN + FP', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ category: ['vulnerability'] })],
      findings: [finding({ category: 'readability' })],
      cost,
    });
    expect(result.tp).toBe(0);
    expect(result.fn).toBe(1);
    expect(result.fp).toBe(1);
  });

  it('treats race-condition as compatible with sync-in-async-loop truth', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [
        truth({
          bug_type: 'sync-in-async-loop',
          category: ['performance', 'bug', 'error-handling'],
        }),
      ],
      findings: [finding({ category: 'race-condition' })],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fn).toBe(0);
    expect(result.fp).toBe(0);
  });

  it('different file → FN', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ file: 'src/a.ts' })],
      findings: [finding({ file_path: 'src/b.ts' })],
      cost,
    });
    expect(result.tp).toBe(0);
    expect(result.fn).toBe(1);
    expect(result.fp).toBe(1);
  });

  it('cost_per_tp_usd uses max(TP, 1) so zero-TP runs report finite cost', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [],
      cost: { ...cost, cost_usd: 1.0 },
    });
    expect(result.tp).toBe(0);
    expect(result.cost_per_tp_usd).toBe(1.0);
  });

  it('preserves all outcomes for the report renderer', () => {
    const t1 = truth({ plant_id: 0 });
    const t2 = truth({ plant_id: 1, file: 'src/other.ts', line_range: [5, 5] });
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [t1, t2],
      findings: [finding()],
      cost,
    });
    expect(result.outcomes).toHaveLength(2);
    expect(result.outcomes[0]!.status).toBe('matched');
    expect(result.outcomes[1]!.status).toBe('missed');
  });

  it('matches a finding inside a multi-line truth range (regression: range-end-anchor)', () => {
    // Truth spans lines 10..20; a finding at line 15 must match. The previous
    // code anchored only to range[0] and failed |15 - 10| <= 3.
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 20] })],
      findings: [finding({ line: 15 })],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fn).toBe(0);
    expect(result.fp).toBe(0);
  });

  it('applies the line slack at both ends of a multi-line range', () => {
    // At rangeEnd + LINE_SLACK (20 + 3 = 23) → still TP.
    const tpResult = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 20] })],
      findings: [finding({ line: 23 })],
      cost,
    });
    expect(tpResult.tp).toBe(1);
    expect(tpResult.fn).toBe(0);
    expect(tpResult.fp).toBe(0);

    // At rangeEnd + LINE_SLACK + 1 (20 + 4 = 24) → FN + FP.
    const fnResult = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 20] })],
      findings: [finding({ line: 24 })],
      cost,
    });
    expect(fnResult.tp).toBe(0);
    expect(fnResult.fn).toBe(1);
    expect(fnResult.fp).toBe(1);
  });

  it('does not match a LEFT-side finding against an after/-anchored truth (regression: side ignored)', () => {
    // Regression for PR #10 Codex P2 3295113234. Truths are anchored to the
    // after/ snapshot (RIGHT side). A LEFT-side comment targets base/deleted
    // lines and can't legitimately satisfy that truth, even if the line
    // numbers coincidentally overlap. Pre-fix, scoreRun ignored finding.side
    // and would count this as a TP, inflating recall for models that emit
    // LEFT comments.
    const leftResult = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [finding({ side: 'LEFT' })], // line + file + category all match, but LEFT
      cost,
    });
    expect(leftResult.tp).toBe(0);
    expect(leftResult.fn).toBe(1);
    expect(leftResult.fp).toBe(1);

    // Sanity: same finding on RIGHT side IS a TP — the side gate is the only
    // discriminating factor.
    const rightResult = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [finding({ side: 'RIGHT' })],
      cost,
    });
    expect(rightResult.tp).toBe(1);
  });

  it('matches a multi-line finding when its range covers the truth line (regression: end-line-only bias)', () => {
    // Regression for PR #10 Codex P2 3295074806. PostedComment carries
    // `start_line` for multi-line comments. The previous scorer only
    // checked `finding.line` (= end line) against the truth slack window,
    // so a multi-line finding [10, 25] against a truth at line 12 would
    // fail |25 - 12| <= 3 and score as FN + FP — even though the finding
    // explicitly covered the planted line.
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [12, 12] })],
      findings: [finding({ start_line: 10, line: 25, category: 'vulnerability' })],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fn).toBe(0);
    expect(result.fp).toBe(0);
  });

  it('matches a single-line finding (no start_line) by the existing point-vs-range logic', () => {
    // Sanity check that the range-overlap change didn't regress
    // single-line findings (start_line absent → range collapses to just
    // `line`). Truth at [10, 20], single-line finding at 15 → still TP.
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ line_range: [10, 20] })],
      findings: [finding({ line: 15, category: 'vulnerability' })],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fn).toBe(0);
  });

  it('finds optimal matching when truth compat sets overlap (regression: greedy bias)', () => {
    // Truth A is permissive: matches both 'performance' and 'bug'.
    // Truth B is restrictive: matches only 'performance'.
    // Finding F1 is 'performance'; F2 is 'bug'.
    // Greedy in input order (A, B) would pair A→F1, leaving B with no
    // compatible finding (F2 is 'bug', not in B's category list).
    // Optimal pairs A→F2, B→F1, achieving 2 TPs.
    // (Categories deliberately avoid the security family, which scoring now
    // treats as interchangeable — security/vulnerability would make B match
    // both findings and erase the asymmetry this test guards.)
    const truthA = truth({
      plant_id: 0,
      line_range: [10, 10],
      category: ['performance', 'bug'],
    });
    const truthB = truth({
      plant_id: 1,
      line_range: [10, 10],
      category: ['performance'],
    });
    const f1 = finding({ line: 10, category: 'performance' });
    const f2 = finding({ line: 10, category: 'bug' });
    const result = scoreRun({
      case_id: 'opt',
      config_name: 'cfg',
      truths: [truthA, truthB],
      findings: [f1, f2],
      cost,
    });
    expect(result.tp).toBe(2);
    expect(result.fn).toBe(0);
    expect(result.fp).toBe(0);
  });

  it('treats `vulnerability` and `security` as interchangeable categories', () => {
    // The LLM labels the same finding `security` or `vulnerability` run-to-run
    // (an RCE is equally both). A truth whose allow-list names one must accept
    // the other, or recall on security cases becomes a coin-flip on wording.
    const found = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ bug_type: 'sql-injection', category: ['security', 'bug'] })],
      findings: [finding({ category: 'vulnerability' })],
      cost,
    });
    expect(found.tp).toBe(1);
    expect(found.fn).toBe(0);
    expect(found.fp).toBe(0);

    // Reverse direction: truth allows `vulnerability`, finding says `security`.
    const reverse = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth({ category: ['vulnerability'] })],
      findings: [finding({ category: 'security' })],
      cost,
    });
    expect(reverse.tp).toBe(1);
    expect(reverse.fp).toBe(0);
  });

  it('absorbs scanner fan-out (same scanner, same location) as duplicates, not FPs', () => {
    // One planted vulnerable dependency, but the dependency-cve scanner emits
    // several CVE rows at the same lockfile line. One matches the truth; the
    // rest are fan-out of an already-credited finding and must not depress
    // precision.
    const depTruth = truth({
      file: 'package-lock.json',
      line_range: [11, 11],
      bug_type: 'vuln-dep:npm',
      category: ['vulnerability', 'security'],
    });
    const cve = (ghsa: string): PostedComment =>
      finding({
        file_path: 'package-lock.json',
        line: 11,
        category: 'vulnerability',
        source: { kind: 'scanner', scanner: 'dependency-cve', rule_id: `osv:${ghsa}` },
      });
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [depTruth],
      findings: [cve('a'), cve('b'), cve('c'), cve('d'), cve('e')],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fp).toBe(0);
    expect(result.precision).toBe(1);
    expect(result.duplicates).toHaveLength(4);
  });

  it('counts a co-located AGENT finding as a FP, not a duplicate (Codex P2 3370136471)', () => {
    // A noisy agent posts a SECOND, distinct comment on the same file/line/
    // category as a real finding. It is NOT scanner fan-out (no scanner source),
    // so it must count against precision — this is exactly the noise the eval
    // exists to measure, and the coarse "compatible with any truth" rule hid it.
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [finding(), finding({ category: 'security' })],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fp).toBe(1);
    expect(result.duplicates).toHaveLength(0);
    expect(result.unaligned).toHaveLength(1);
  });

  it('counts an extra finding from a DIFFERENT scanner at the same line as a FP', () => {
    // Fan-out absorption is per-scanner: a different scanner flagging the same
    // line is a distinct signal, not a redundant row, so it stays a FP.
    const t = truth({
      file: 'package-lock.json',
      line_range: [11, 11],
      category: ['vulnerability'],
    });
    const credited = finding({
      file_path: 'package-lock.json',
      line: 11,
      category: 'vulnerability',
      source: { kind: 'scanner', scanner: 'dependency-cve', rule_id: 'osv:a' },
    });
    const otherScanner = finding({
      file_path: 'package-lock.json',
      line: 11,
      category: 'vulnerability',
      source: { kind: 'scanner', scanner: 'secrets', rule_id: 'secret:x' },
    });
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [t],
      findings: [credited, otherScanner],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fp).toBe(1);
    expect(result.duplicates).toHaveLength(0);
  });

  it('still counts a finding compatible with no truth as a FP (duplicate logic does not swallow noise)', () => {
    const result = scoreRun({
      case_id: 'c',
      config_name: 'cfg',
      truths: [truth()],
      findings: [
        finding(),
        finding({ file_path: 'src/unrelated.ts', line: 99, category: 'performance' }),
      ],
      cost,
    });
    expect(result.tp).toBe(1);
    expect(result.fp).toBe(1);
    expect(result.duplicates).toHaveLength(0);
    expect(result.unaligned).toHaveLength(1);
    expect(result.unaligned[0]!.file_path).toBe('src/unrelated.ts');
  });
});

describe('architecture and reference breakdown metrics', () => {
  it('enforces expected_source constraints and breaks out deterministic vs semantic recall', () => {
    const detTruth = truth({
      file: 'src/domain/order.ts',
      line_range: [1, 1],
      bug_type: 'arch:layer:domain-to-adapters_out',
      category: ['architecture'],
      expected_source: 'scanner',
    });
    const semTruth = truth({
      file: 'src/adapters/in/controller.ts',
      line_range: [10, 14],
      bug_type: 'arch:business-logic-in-controller',
      category: ['architecture'],
      expected_source: 'agent',
      plant_id: 1,
    });

    // Agent finding on line 1 cannot satisfy detTruth (expected_source: 'scanner'),
    // and scanner finding on line 10 cannot satisfy semTruth (expected_source: 'agent').
    const wrongProvenance = scoreRun({
      case_id: 'arch-provenance',
      config_name: 'cfg',
      truths: [detTruth, semTruth],
      findings: [
        finding({
          file_path: 'src/domain/order.ts',
          line: 1,
          category: 'architecture',
          source: { kind: 'agent', model: 'claude-sonnet-4-6' },
        }),
        finding({
          file_path: 'src/adapters/in/controller.ts',
          line: 10,
          category: 'architecture',
          source: { kind: 'scanner', scanner: 'architecture', rule_id: 'custom' },
        }),
      ],
      cost,
    });
    expect(wrongProvenance.tp).toBe(0);
    expect(wrongProvenance.fn).toBe(2);
    expect(wrongProvenance.metrics?.deterministic_arch_recall).toBe(0);
    expect(wrongProvenance.metrics?.semantic_arch_recall).toBe(0);

    // Matching provenance + co-located agent duplicate on the scanner truth:
    // overlapping agent comment remains a FP and increments scanner_ai_duplicates.
    const matched = scoreRun({
      case_id: 'arch-provenance',
      config_name: 'cfg',
      truths: [detTruth, semTruth],
      findings: [
        finding({
          file_path: 'src/domain/order.ts',
          line: 1,
          category: 'architecture',
          source: {
            kind: 'scanner',
            scanner: 'architecture',
            rule_id: 'arch:layer:domain-to-adapters_out',
          },
        }),
        finding({
          file_path: 'src/domain/order.ts',
          line: 1,
          category: 'architecture',
          source: { kind: 'agent', model: 'claude-sonnet-4-6' },
        }),
        finding({
          file_path: 'src/adapters/in/controller.ts',
          line: 11,
          category: 'architecture',
          source: { kind: 'agent', model: 'claude-sonnet-4-6' },
        }),
      ],
      cost,
    });
    expect(matched.tp).toBe(2);
    expect(matched.fp).toBe(1);
    expect(matched.metrics?.deterministic_arch_recall).toBe(1);
    expect(matched.metrics?.semantic_arch_recall).toBe(1);
    expect(matched.metrics?.scanner_ai_duplicates).toBe(1);
  });

  it('computes citation_accuracy and reference_read_precision / reference_read_recall', () => {
    const citedTruth = truth({
      file: 'src/api/payments.ts',
      line_range: [12, 12],
      bug_type: 'ref:adr-001',
      category: ['api-design'],
      expected_source: 'agent',
      required_citation: 'ADR-001',
      expected_doc_reads: ['auth-standard'],
    });
    const uncitedTruth = truth({
      file: 'src/db/invoices.ts',
      line_range: [20, 20],
      bug_type: 'ref:sql-standard',
      category: ['api-design'],
      expected_source: 'agent',
      required_citation: 'sql-standard',
      expected_doc_reads: ['sql-standard'],
      plant_id: 1,
    });

    const result = scoreRun({
      case_id: 'refs',
      config_name: 'cfg',
      truths: [citedTruth, uncitedTruth],
      findings: [
        finding({
          file_path: 'src/api/payments.ts',
          line: 12,
          category: 'api-design',
          title: 'Non-compliant error envelope (ADR-001)',
          why_it_matters: 'Violates ADR-001 canonical shape.',
        }),
        finding({
          file_path: 'src/db/invoices.ts',
          line: 20,
          category: 'api-design',
          title: 'Unbounded SELECT * query',
          why_it_matters: 'Missing column projection and LIMIT.',
        }),
      ],
      cost,
      reference_doc_reads: ['auth-standard', 'k8s-deploy'],
    });

    expect(result.tp).toBe(2);
    expect(result.metrics?.citation_accuracy).toBe(0.5);
    expect(result.metrics?.reference_read_recall).toBe(0.5);
    expect(result.metrics?.reference_read_precision).toBe(0.5);

    const missedCitation = scoreRun({
      case_id: 'refs-missed',
      config_name: 'cfg',
      truths: [citedTruth, uncitedTruth],
      findings: [
        finding({
          file_path: 'src/api/payments.ts',
          line: 12,
          category: 'api-design',
          title: 'Non-compliant error envelope (ADR-001)',
          why_it_matters: 'Violates ADR-001 canonical shape.',
        }),
      ],
      cost,
    });
    expect(missedCitation.tp).toBe(1);
    expect(missedCitation.fn).toBe(1);
    expect(missedCitation.metrics?.citation_accuracy).toBe(0.5);
  });
});

describe('aggregateDomainMetrics & buildSuiteAccuracyReport', () => {
  it('groups scores by domain and flags negative-control false positives', () => {
    const s1 = scoreRun({
      case_id: 'single-aws-key',
      config_name: 'det',
      truths: [truth()],
      findings: [finding()],
      cost: { ...cost, cost_usd: 0, cache_read_input_tokens: 100 },
    });
    const negClean = scoreRun({
      case_id: 'secrets-negative-control',
      config_name: 'det',
      truths: [],
      findings: [],
      cost: { ...cost, cost_usd: 0, cache_read_input_tokens: 0 },
    });
    const negNoisy = scoreRun({
      case_id: 'clean-pr-negative-control',
      config_name: 'det',
      truths: [],
      findings: [finding({ file_path: 'src/clean.ts' })],
      cost: { ...cost, cost_usd: 0 },
    });

    const domainOf = (id: string): EvalDomain =>
      id.includes('negative-control') ? 'negative-control' : 'secrets';

    const domains = aggregateDomainMetrics([s1, negClean, negNoisy], domainOf);
    expect(domains).toHaveLength(2);
    expect(domains[0]!.domain).toBe('secrets');
    expect(domains[0]!.recall).toBe(1);
    expect(domains[0]!.precision).toBe(1);
    expect(domains[1]!.domain).toBe('negative-control');
    expect(domains[1]!.recall).toBe(1);
    expect(domains[1]!.precision).toBe(0);
    expect(domains[1]!.fp).toBe(1);
    expect(domains[1]!.fp_per_case).toBe(0.5);

    const report = buildSuiteAccuracyReport({
      timestamp: '2026-12-08T00:00:00Z',
      suite: 'test',
      model: 'deterministic',
      scores: [s1, negClean, negNoisy],
      domainOf,
    });
    expect(report.totals.cases).toBe(3);
    expect(report.totals.tp).toBe(1);
    expect(report.totals.fp).toBe(1);
    expect(report.totals.negative_control_fp).toBe(1);
    expect(report.totals.precision).toBe(0.5);
  });
});

describe('bug subcategory compatibility', () => {
  it('matches data-loss and error-handling findings against bug truths', () => {
    const bugTruth = truth({ category: ['bug', 'api-design'] });
    expect(
      scoreRun({
        case_id: 'c-data-loss',
        config_name: 'cfg',
        truths: [bugTruth],
        findings: [finding({ category: 'data-loss' })],
        cost,
      }).tp,
    ).toBe(1);
    expect(
      scoreRun({
        case_id: 'c-error-handling',
        config_name: 'cfg',
        truths: [bugTruth],
        findings: [finding({ category: 'error-handling' })],
        cost,
      }).tp,
    ).toBe(1);
  });

  it('does not match data-loss or error-handling against architecture-only truths', () => {
    const archTruth = truth({ category: ['architecture'] });
    expect(
      scoreRun({
        case_id: 'c-arch-only',
        config_name: 'cfg',
        truths: [archTruth],
        findings: [finding({ category: 'data-loss' })],
        cost,
      }).tp,
    ).toBe(0);
    expect(
      scoreRun({
        case_id: 'c-arch-only-2',
        config_name: 'cfg',
        truths: [archTruth],
        findings: [finding({ category: 'error-handling' })],
        cost,
      }).tp,
    ).toBe(0);
  });
});
