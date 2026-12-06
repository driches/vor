/**
 * Plant a deterministic layer, forbidden-package, or cross-context import violation.
 */
import type { PlantTemplate } from './types.js';
import {
  applySnippetAtAnchor,
  optionalCategories,
  optionalExpectedSource,
  optionalSeverity,
  optionalTruthExtras,
  requireNonEmptyString,
} from './arch-ref-helpers.js';

export const archLayerImportTemplate: PlantTemplate = {
  type: 'arch-layer-import',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'arch-layer-import');
    const anchor = requireNonEmptyString(config, 'anchor', 'arch-layer-import');
    const importStmt = requireNonEmptyString(config, 'import_stmt', 'arch-layer-import');
    const usageLine =
      typeof config.usage_line === 'string' && config.usage_line.trim().length > 0
        ? config.usage_line
        : undefined;
    const bugType =
      typeof config.bug_type === 'string' && config.bug_type.trim().length > 0
        ? config.bug_type
        : 'arch:layer-import';

    const replacement = usageLine ? `${importStmt}\n${usageLine}` : importStmt;
    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      replacement,
      'arch-layer-import',
    );

    return {
      mutated,
      truth: {
        file,
        line_range: [lineRange[0], lineRange[0]] as const,
        bug_type: bugType,
        severity: optionalSeverity(config, 'important', 'arch-layer-import'),
        category: optionalCategories(config, ['architecture'], 'arch-layer-import'),
        expected_source: optionalExpectedSource(config, 'scanner', 'arch-layer-import'),
        ...optionalTruthExtras(config, 'arch-layer-import'),
      },
    };
  },
};
