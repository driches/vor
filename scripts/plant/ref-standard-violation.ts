/**
 * Plant a violation of a documented engineering standard or ADR with optional
 * required citation and expected on-demand document read tracking.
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

export const refStandardViolationTemplate: PlantTemplate = {
  type: 'ref-standard-violation',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'ref-standard-violation');
    const anchor = requireNonEmptyString(config, 'anchor', 'ref-standard-violation');
    const snippet = requireNonEmptyString(config, 'snippet', 'ref-standard-violation');
    const bugType = requireNonEmptyString(config, 'bug_type', 'ref-standard-violation');
    const requiredCitation = requireNonEmptyString(
      config,
      'required_citation',
      'ref-standard-violation',
    );

    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      snippet,
      'ref-standard-violation',
    );
    const extras = optionalTruthExtras(config, 'ref-standard-violation');

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: bugType,
        severity: optionalSeverity(config, 'important', 'ref-standard-violation'),
        category: optionalCategories(
          config,
          ['bug', 'architecture', 'api-design'],
          'ref-standard-violation',
        ),
        expected_source: optionalExpectedSource(config, 'agent', 'ref-standard-violation'),
        ...extras,
        required_citation: requiredCitation,
      },
    };
  },
};
