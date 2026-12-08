import { describe, expect, it } from 'vitest';
import { getTemplate, listTemplateTypes } from './registry.js';

describe('plant template registry', () => {
  it('returns the aws-access-key template by type', () => {
    const t = getTemplate('secret:aws-access-key');
    expect(t.type).toBe('secret:aws-access-key');
  });

  it('returns the sql-injection template by type', () => {
    expect(getTemplate('sql-injection').type).toBe('sql-injection');
  });

  it('returns the vuln-dep:npm template by type', () => {
    expect(getTemplate('vuln-dep:npm').type).toBe('vuln-dep:npm');
  });

  it('returns each new (v1.1) template by type', () => {
    expect(getTemplate('secret:github-pat').type).toBe('secret:github-pat');
    expect(getTemplate('secret:pem-private-key').type).toBe('secret:pem-private-key');
    expect(getTemplate('path-traversal').type).toBe('path-traversal');
    expect(getTemplate('eval-user-input').type).toBe('eval-user-input');
    expect(getTemplate('vuln-dep:pypi').type).toBe('vuln-dep:pypi');
    expect(getTemplate('n-plus-one-query').type).toBe('n-plus-one-query');
    expect(getTemplate('off-by-one-loop').type).toBe('off-by-one-loop');
    expect(getTemplate('missing-null-check').type).toBe('missing-null-check');
    expect(getTemplate('sync-in-async-loop').type).toBe('sync-in-async-loop');
    expect(getTemplate('arch-layer-import').type).toBe('arch-layer-import');
    expect(getTemplate('arch-semantic-violation').type).toBe('arch-semantic-violation');
    expect(getTemplate('ref-standard-violation').type).toBe('ref-standard-violation');
    expect(getTemplate('compliant-change').type).toBe('compliant-change');
    expect(getTemplate('secret:vendor-token').type).toBe('secret:vendor-token');
    expect(getTemplate('debris-artifact').type).toBe('debris-artifact');
    expect(getTemplate('migration-unsafe-ddl').type).toBe('migration-unsafe-ddl');
    expect(getTemplate('dep-hygiene-issue').type).toBe('dep-hygiene-issue');
    expect(getTemplate('vuln-dep:ecosystem').type).toBe('vuln-dep:ecosystem');
    expect(getTemplate('semantic-bug').type).toBe('semantic-bug');
  });

  it('throws when given an unknown type, listing available ones', () => {
    expect(() => getTemplate('not-a-real-plant-type')).toThrow(/secret:aws-access-key/);
    expect(() => getTemplate('not-a-real-plant-type')).toThrow(/not-a-real-plant-type/);
  });

  it('lists all registered template types', () => {
    expect(listTemplateTypes().sort()).toEqual([
      'arch-layer-import',
      'arch-semantic-violation',
      'compliant-change',
      'debris-artifact',
      'dep-hygiene-issue',
      'eval-user-input',
      'migration-unsafe-ddl',
      'missing-null-check',
      'n-plus-one-query',
      'off-by-one-loop',
      'path-traversal',
      'ref-standard-violation',
      'secret:aws-access-key',
      'secret:github-pat',
      'secret:pem-private-key',
      'secret:vendor-token',
      'semantic-bug',
      'sql-injection',
      'sync-in-async-loop',
      'vuln-dep:ecosystem',
      'vuln-dep:npm',
      'vuln-dep:pypi',
    ]);
  });
});
