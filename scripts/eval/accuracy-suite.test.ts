import { describe, expect, it } from 'vitest';
import { runDeterministicEvalSuite } from './deterministic-runner.js';

describe('deterministic capability accuracy suite', () => {
  it('achieves 100% recall and 0 false positives across every deterministic capability domain and negative control', async () => {
    const { report } = await runDeterministicEvalSuite();

    expect(report.totals.cases).toBeGreaterThanOrEqual(27);
    expect(report.totals.tp).toBeGreaterThanOrEqual(55);
    expect(report.totals.fn).toBe(0);
    expect(report.totals.fp).toBe(0);
    expect(report.totals.negative_control_fp).toBe(0);
    expect(report.totals.recall).toBe(1);
    expect(report.totals.precision).toBe(1);

    const expectedDomains = [
      'secrets',
      'debris',
      'migration-safety',
      'dependency-hygiene',
      'conventions',
      'dependency-cve',
      'sast',
      'image-ocr',
      'coverage-delta',
      'architecture-static',
      'architecture-repo-graph',
      'mixed',
      'negative-control',
    ] as const;

    const byDomain = new Map(report.domains.map((d) => [d.domain, d]));
    for (const domain of expectedDomains) {
      const summary = byDomain.get(domain);
      expect(summary, `missing deterministic domain "${domain}"`).toBeDefined();
      expect(summary!.fn, `${domain} missed expected truths`).toBe(0);
      expect(summary!.fp, `${domain} emitted false positives`).toBe(0);
      expect(summary!.recall, `${domain} recall`).toBe(1);
      expect(summary!.precision, `${domain} precision`).toBe(1);
    }
  }, 60_000);
});
