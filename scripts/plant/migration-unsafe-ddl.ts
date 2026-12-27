/**
 * Plant a risky DDL statement matching `src/scanners/migration-safety.ts`.
 */
import type { Severity } from '../../src/types.js';
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export type MigrationDdlKind =
  | 'drop-table'
  | 'drop-column'
  | 'truncate'
  | 'add-not-null-without-default';

const MIGRATION_DEFAULTS: Record<MigrationDdlKind, { sql: string; severity: Severity }> = {
  'drop-table': {
    sql: 'DROP TABLE legacy_sessions;',
    severity: 'critical',
  },
  'drop-column': {
    sql: 'ALTER TABLE users DROP COLUMN phone_backup;',
    severity: 'critical',
  },
  truncate: {
    sql: 'TRUNCATE TABLE audit_events;',
    severity: 'important',
  },
  'add-not-null-without-default': {
    sql: 'ALTER TABLE orders ADD COLUMN tenant_id TEXT NOT NULL;',
    severity: 'important',
  },
};

export const migrationUnsafeDdlTemplate: PlantTemplate = {
  type: 'migration-unsafe-ddl',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'migration-unsafe-ddl');
    const anchor = requireNonEmptyString(config, 'anchor', 'migration-unsafe-ddl');
    const kindRaw = requireNonEmptyString(config, 'kind', 'migration-unsafe-ddl');
    if (!(kindRaw in MIGRATION_DEFAULTS)) {
      throw new Error(
        `migration-unsafe-ddl: unsupported kind "${kindRaw}" (expected ${Object.keys(MIGRATION_DEFAULTS).join('|')})`,
      );
    }
    const kind = kindRaw as MigrationDdlKind;
    const spec = MIGRATION_DEFAULTS[kind];
    const sql =
      typeof config.sql === 'string' && config.sql.trim().length > 0 ? config.sql : spec.sql;
    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      sql,
      'migration-unsafe-ddl',
    );

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: `migration-safety:${kind}`,
        severity: spec.severity,
        category: ['data-loss'],
        expected_source: 'scanner',
      },
    };
  },
};
