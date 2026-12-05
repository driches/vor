import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { mergeArchitectureConfig, parseExternalArchitectureYamlStrict } from './loader.js';
import { generateStarterYaml, listPresets, resolveArchitectureSpec } from './presets.js';

describe('resolveArchitectureSpec', () => {
  it('defaults to hexagonal when enabled without explicit preset or custom structure', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
    });
    expect(spec.preset).toBe('hexagonal');
    expect(spec.layers.domain?.cannot_import).toContain('adapters_out');
    expect(spec.layers.domain?.forbid_packages).toContain('express');
    expect(spec.layers.adapters_in?.cannot_import).toContain('adapters_out');
    expect(spec.principles.length).toBeGreaterThan(0);
  });

  it('merges partial layer overrides onto preset without dropping dependency rules', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'hexagonal',
      layers: {
        domain: { paths: ['core/domain/**'] },
        reporting: { paths: ['core/reporting/**'], can_import: ['reporting', 'domain'] },
      },
    });
    expect(spec.layers.domain?.paths).toEqual(['core/domain/**']);
    expect(spec.layers.domain?.cannot_import).toContain('adapters_out');
    expect(spec.layers.domain?.forbid_packages).toContain('prisma');
    expect(spec.layers.reporting?.paths).toEqual(['core/reporting/**']);
  });

  it('scopes default preset globs and context patterns to root when specified', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'services/orders/src/',
    });
    expect(spec.root).toBe('services/orders/src');
    expect(spec.layers.domain?.paths).toContain('services/orders/src/domain/**');
    expect(spec.layers.domain?.paths).toContain('services/orders/src/**/domain/**');
    expect(spec.contexts?.pattern).toBe('services/orders/src/contexts/*');
  });

  it('respects include_preset_principles: false', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'clean',
      include_preset_principles: false,
      principles: ['Only one custom principle.'],
    });
    expect(spec.principles).toEqual(['Only one custom principle.']);
  });

  it('uses custom preset when user defines layers without specifying preset', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      layers: {
        core: { paths: ['src/core/**'], can_import: ['core'] },
      },
    });
    expect(spec.preset).toBe('custom');
    expect(Object.keys(spec.layers)).toEqual(['core']);
  });

  it('defines modules and shared isolation for modular-monolith and syncs modules paths with custom contexts.pattern', () => {
    const defaultMm = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'modular-monolith',
      root: 'src',
    });
    expect(defaultMm.layers.modules?.paths).toEqual(['src/modules/**', 'src/**/modules/**']);
    expect(defaultMm.layers.shared?.can_import).toEqual(['shared']);
    expect(defaultMm.layers.shared?.cannot_import).toContain('modules');

    const customCtxMm = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'modular-monolith',
      contexts: { pattern: 'src/features/*' },
    });
    expect(customCtxMm.layers.modules?.paths).toEqual(['src/features/**']);
    expect(customCtxMm.layers.shared?.cannot_import).toContain('modules');
  });
});

describe('listPresets & generateStarterYaml', () => {
  it('exposes all 6 presets and generates parseable starter YAML', () => {
    const presets = listPresets();
    expect(presets.map((p) => p.id)).toEqual([
      'hexagonal',
      'ddd',
      'clean',
      'layered',
      'modular-monolith',
      'custom',
    ]);
    for (const p of presets) {
      const yaml = generateStarterYaml(p.id, { root: 'src' });
      expect(yaml).toContain(`preset: ${p.id}`);
    }
  });

  it('preserves complete preset layer paths in generated starter YAML', () => {
    const direct = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'hexagonal',
      root: 'src',
    });
    const parsed = parseExternalArchitectureYamlStrict(
      generateStarterYaml('hexagonal', { root: 'src' }),
    );
    const loaded = resolveArchitectureSpec(
      mergeArchitectureConfig({ ...DEFAULT_CONFIG.architecture, enabled: true }, parsed),
    );

    expect(loaded.layers.application?.paths).toEqual(direct.layers.application?.paths);
    expect(loaded.layers.adapters_out?.paths).toEqual(direct.layers.adapters_out?.paths);
    expect(loaded.layers.application?.paths).toContain('src/use_cases/**');
    expect(loaded.layers.adapters_out?.paths).toContain('src/infrastructure/**');
  });

  it('includes expanded forbidden packages, non-JS public_api defaults, and clean/layered refinements', () => {
    const ddd = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
    });
    expect(ddd.contexts?.public_api).toEqual(
      expect.arrayContaining(['index.*', '__init__.py', 'mod.rs', 'lib.rs']),
    );
    expect(ddd.layers.domain?.forbid_packages).toEqual(
      expect.arrayContaining([
        'node:fs',
        'kysely',
        '@mikro-orm/*',
        'undici',
        'psycopg',
        'asyncpg',
        'sqlite3',
        'tokio',
        'hyper',
        'tonic',
        'github.com/go-chi/chi*',
        'google.golang.org/grpc*',
        'Microsoft.Data.SqlClient*',
        'Npgsql*',
      ]),
    );

    const clean = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'clean',
    });
    expect(clean.layers.interface_adapters?.paths).toContain('**/interface_adapters/**');
    expect(clean.layers.use_cases?.forbid_packages).toEqual(
      expect.arrayContaining(['prisma', 'node:fs', 'fastapi']),
    );

    const layered = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'layered',
    });
    expect(layered.layers.presentation?.forbid_packages).toEqual(
      expect.arrayContaining(['prisma', 'sqlalchemy']),
    );
    expect(layered.layers.presentation?.forbid_packages).not.toContain('express');
    expect(layered.layers.shared?.can_import).toEqual(['shared', 'model']);
  });
});
