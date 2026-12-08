import { describe, expect, it } from 'vitest';
import { DEFAULT_SECRET_PATTERNS } from '../../src/scanners/secrets-patterns.js';
import { secretVendorTokenTemplate, type VendorSecretKind } from './secret-vendor-token.js';

describe('secretVendorTokenTemplate', () => {
  const vendors: VendorSecretKind[] = [
    'anthropic',
    'openai',
    'stripe',
    'slack',
    'gitlab',
    'sendgrid',
  ];

  it.each(vendors)('plants valid %s credential matching DEFAULT_SECRET_PATTERNS', (vendor) => {
    const src = ['const x = 1;', '// PLANT_ANCHOR: tok', 'export { x };'].join('\n');
    const res = secretVendorTokenTemplate.apply(src, {
      type: 'secret:vendor-token',
      file: 'src/keys.ts',
      anchor: '// PLANT_ANCHOR: tok',
      vendor,
    });
    expect(res.truth).not.toBeNull();
    expect(res.truth!.line_range).toEqual([2, 2]);
    expect(res.truth!.bug_type).toBe(`secret:${vendor}`);
    expect(res.truth!.expected_source).toBe('scanner');

    const plantedLine = res.mutated.split('\n')[1]!;
    const matched = DEFAULT_SECRET_PATTERNS.some((p) => {
      p.pattern.lastIndex = 0;
      return p.pattern.test(plantedLine);
    });
    expect(matched).toBe(true);
  });

  it('rejects unsupported vendor kinds', () => {
    expect(() =>
      secretVendorTokenTemplate.apply('// PLANT_ANCHOR: tok', {
        type: 'secret:vendor-token',
        file: 'src/keys.ts',
        anchor: '// PLANT_ANCHOR: tok',
        vendor: 'unknown',
      }),
    ).toThrow(/unsupported vendor/);
  });
});
