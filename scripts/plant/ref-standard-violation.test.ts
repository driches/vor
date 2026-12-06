import { describe, expect, it } from 'vitest';
import { refStandardViolationTemplate } from './ref-standard-violation.js';

describe('ref-standard-violation plant template', () => {
  it('records required_citation and expected_doc_reads on emitted truth', () => {
    const src = ['export async function get() {', '  // PLANT_ANCHOR: envelope', '}'].join('\n');
    const res = refStandardViolationTemplate.apply(src, {
      type: 'ref-standard-violation',
      file: 'src/api/orders.ts',
      anchor: '// PLANT_ANCHOR: envelope',
      bug_type: 'ref:error-envelope',
      snippet: "return res.status(500).json({ message: 'fail' });",
      required_citation: 'ADR-001',
      expected_doc_reads: ['adr-001-error-envelope'],
    });
    expect(res.truth).toEqual({
      file: 'src/api/orders.ts',
      line_range: [2, 2],
      bug_type: 'ref:error-envelope',
      severity: 'important',
      category: ['bug', 'architecture', 'api-design'],
      expected_source: 'agent',
      required_citation: 'ADR-001',
      expected_doc_reads: ['adr-001-error-envelope'],
    });
  });

  it('throws if required_citation is missing', () => {
    expect(() =>
      refStandardViolationTemplate.apply('// PLANT_ANCHOR: x', {
        type: 'ref-standard-violation',
        file: 'a.ts',
        anchor: '// PLANT_ANCHOR: x',
        bug_type: 'ref:foo',
        snippet: 'return null;',
      }),
    ).toThrow(/required_citation/);
  });
});
