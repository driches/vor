import { describe, expect, it } from 'vitest';
import { debrisArtifactTemplate } from './debris-artifact.js';
import { migrationUnsafeDdlTemplate } from './migration-unsafe-ddl.js';
import { depHygieneIssueTemplate } from './dep-hygiene-issue.js';
import { vulnDepEcosystemTemplate } from './vuln-dep-ecosystem.js';
import { semanticBugTemplate } from './semantic-bug.js';

describe('deterministic & semantic eval plant templates', () => {
  it('debrisArtifactTemplate plants debris with expected category and line range', () => {
    const res = debrisArtifactTemplate.apply('line1\n  // PLANT_ANCHOR: dbg\nline3', {
      type: 'debris-artifact',
      file: 'src/a.ts',
      anchor: '// PLANT_ANCHOR: dbg',
      kind: 'debugger',
    });
    expect(res.mutated).toContain('  debugger;');
    expect(res.truth).toMatchObject({
      file: 'src/a.ts',
      line_range: [2, 2],
      bug_type: 'debris:debugger',
      category: ['bug'],
      expected_source: 'scanner',
    });
  });

  it('migrationUnsafeDdlTemplate plants unsafe DDL with data-loss category', () => {
    const res = migrationUnsafeDdlTemplate.apply('-- PLANT_ANCHOR: drop', {
      type: 'migration-unsafe-ddl',
      file: 'migrations/001.sql',
      anchor: '-- PLANT_ANCHOR: drop',
      kind: 'drop-table',
    });
    expect(res.mutated).toContain('DROP TABLE');
    expect(res.truth).toMatchObject({
      bug_type: 'migration-safety:drop-table',
      severity: 'critical',
      category: ['data-loss'],
    });
  });

  it('depHygieneIssueTemplate formats valid JSON entry and preserves trailing comma', () => {
    const res = depHygieneIssueTemplate.apply(
      '{\n  "dependencies": {\n    // PLANT_ANCHOR: pkg\n    "a": "1.0.0"\n  }\n}',
      {
        type: 'dep-hygiene-issue',
        file: 'package.json',
        anchor: '// PLANT_ANCHOR: pkg',
        kind: 'unpinned-range',
        pkg: 'chalk',
        spec: '*',
        trailing_comma: true,
      },
    );
    expect(res.mutated).toContain('    "chalk": "*",');
    expect(() => JSON.parse(res.mutated)).not.toThrow();
    expect(res.truth).toMatchObject({
      bug_type: 'dependency-hygiene:unpinned-range',
      line_range: [3, 3],
      category: ['architecture'],
    });
  });

  it('vulnDepEcosystemTemplate aligns truth line_range with version line for Cargo.lock & poetry.lock', () => {
    const cargo = vulnDepEcosystemTemplate.apply('header\n# PLANT_ANCHOR: cargo', {
      type: 'vuln-dep:ecosystem',
      file: 'Cargo.lock',
      anchor: '# PLANT_ANCHOR: cargo',
      ecosystem: 'crates.io',
      pkg: 'regex',
      version: '1.5.4',
    });
    expect(cargo.mutated.split('\n')[cargo.truth!.line_range[0] - 1]).toBe('version = "1.5.4"');

    const poetry = vulnDepEcosystemTemplate.apply('header\n# PLANT_ANCHOR: poetry', {
      type: 'vuln-dep:ecosystem',
      file: 'poetry.lock',
      anchor: '# PLANT_ANCHOR: poetry',
      ecosystem: 'PyPI-poetry',
      pkg: 'requests',
      version: '2.28.0',
    });
    expect(poetry.mutated.split('\n')[poetry.truth!.line_range[0] - 1]).toBe('version = "2.28.0"');
  });

  it('semanticBugTemplate validates categories and defaults expected_source to agent', () => {
    const ok = semanticBugTemplate.apply('fn()\n// PLANT_ANCHOR: idor', {
      type: 'semantic-bug',
      file: 'src/routes/invoices.ts',
      anchor: '// PLANT_ANCHOR: idor',
      code: 'return invoice;',
      bug_type: 'auth-idor',
      severity: 'critical',
      category: ['security', 'vulnerability'],
    });
    expect(ok.truth).toMatchObject({
      bug_type: 'auth-idor',
      severity: 'critical',
      expected_source: 'agent',
      line_range: [2, 2],
    });

    expect(() =>
      semanticBugTemplate.apply('// PLANT_ANCHOR: bad', {
        type: 'semantic-bug',
        file: 'src/a.ts',
        anchor: '// PLANT_ANCHOR: bad',
        code: 'x()',
        bug_type: 'bad',
        category: ['not-a-category'],
      }),
    ).toThrow(/invalid category/);
  });
});
