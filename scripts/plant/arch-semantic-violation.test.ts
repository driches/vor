import { describe, expect, it } from 'vitest';
import { archSemanticViolationTemplate } from './arch-semantic-violation.js';

describe('arch-semantic-violation plant template', () => {
  it('replaces anchor with multi-line snippet and computes spanned line range', () => {
    const src = ['export function handle() {', '  // PLANT_ANCHOR: ctrl-logic', '}'].join('\n');
    const res = archSemanticViolationTemplate.apply(src, {
      type: 'arch-semantic-violation',
      file: 'src/adapters/in/ctrl.ts',
      anchor: '// PLANT_ANCHOR: ctrl-logic',
      bug_type: 'arch:business-logic-in-controller',
      snippet: 'if (total > 100) {\n    discount = 0.2;\n  }',
    });
    expect(res.truth).toEqual({
      file: 'src/adapters/in/ctrl.ts',
      line_range: [2, 4],
      bug_type: 'arch:business-logic-in-controller',
      severity: 'important',
      category: ['architecture'],
      expected_source: 'agent',
    });
  });

  it('throws when bug_type or snippet is missing', () => {
    expect(() =>
      archSemanticViolationTemplate.apply('// PLANT_ANCHOR: x', {
        type: 'arch-semantic-violation',
        file: 'a.ts',
        anchor: '// PLANT_ANCHOR: x',
        snippet: 'const a = 1;',
      }),
    ).toThrow(/bug_type/);
  });
});
