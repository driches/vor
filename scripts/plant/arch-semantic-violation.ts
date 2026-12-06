/**
 * Plant a semantic architecture violation (e.g. business logic in an inbound
 * adapter, ORM types leaked through a port interface, or direct aggregate mutation).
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

export const archSemanticViolationTemplate: PlantTemplate = {
  type: 'arch-semantic-violation',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'arch-semantic-violation');
    const anchor = requireNonEmptyString(config, 'anchor', 'arch-semantic-violation');
    const snippet = requireNonEmptyString(config, 'snippet', 'arch-semantic-violation');
    const bugType = requireNonEmptyString(config, 'bug_type', 'arch-semantic-violation');

    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      snippet,
      'arch-semantic-violation',
    );

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: bugType,
        severity: optionalSeverity(config, 'important', 'arch-semantic-violation'),
        category: optionalCategories(config, ['architecture'], 'arch-semantic-violation'),
        expected_source: optionalExpectedSource(config, 'agent', 'arch-semantic-violation'),
        ...optionalTruthExtras(config, 'arch-semantic-violation'),
      },
    };
  },
};
