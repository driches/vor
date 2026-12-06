import { describe, expect, it } from 'vitest';
import { compliantChangeTemplate } from './compliant-change.js';

describe('compliant-change plant template', () => {
  it('mutates source at anchor without emitting a truth entry', () => {
    const src = ['export function ok() {', '  // PLANT_ANCHOR: clean', '}'].join('\n');
    const res = compliantChangeTemplate.apply(src, {
      type: 'compliant-change',
      file: 'src/domain/order.ts',
      anchor: '// PLANT_ANCHOR: clean',
      snippet: 'return { status: "ok" };',
    });
    expect(res.mutated).toContain('return { status: "ok" };');
    expect(res.truth).toBeNull();
  });

  it('throws when anchor marker is missing', () => {
    expect(() =>
      compliantChangeTemplate.apply('export const x = 1;', {
        type: 'compliant-change',
        file: 'src/domain/order.ts',
        anchor: '// PLANT_ANCHOR: missing',
        snippet: 'return 1;',
      }),
    ).toThrow(/marker/);
  });
});
