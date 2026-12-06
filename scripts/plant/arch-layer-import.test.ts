import { describe, expect, it } from 'vitest';
import { archLayerImportTemplate } from './arch-layer-import.js';

describe('arch-layer-import plant template', () => {
  it('replaces anchor with import statement and anchors truth to the import line', () => {
    const src = ['// header', '// PLANT_ANCHOR: bad-import', 'export const x = 1;'].join('\n');
    const res = archLayerImportTemplate.apply(src, {
      type: 'arch-layer-import',
      file: 'src/domain/order.ts',
      anchor: '// PLANT_ANCHOR: bad-import',
      import_stmt: "import { SqlRepo } from '../adapters/out/sql-repo.js';",
      bug_type: 'arch:layer:domain-to-adapters_out',
    });
    expect(res.mutated).toContain("import { SqlRepo } from '../adapters/out/sql-repo.js';");
    expect(res.truth).toEqual({
      file: 'src/domain/order.ts',
      line_range: [2, 2],
      bug_type: 'arch:layer:domain-to-adapters_out',
      severity: 'important',
      category: ['architecture'],
      expected_source: 'scanner',
    });
  });

  it('throws on missing file or import_stmt', () => {
    expect(() =>
      archLayerImportTemplate.apply('// PLANT_ANCHOR: x', {
        type: 'arch-layer-import',
        file: '',
        anchor: '// PLANT_ANCHOR: x',
        import_stmt: "import 'foo';",
      }),
    ).toThrow(/file/);

    expect(() =>
      archLayerImportTemplate.apply('// PLANT_ANCHOR: x', {
        type: 'arch-layer-import',
        file: 'a.ts',
        anchor: '// PLANT_ANCHOR: x',
      }),
    ).toThrow(/import_stmt/);
  });
});
