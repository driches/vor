/**
 * Parameterized replace-anchored template for semantic LLM bug classes
 * (IDOR / auth bypass, race conditions, swallowed errors, breaking API contracts).
 */
import { CATEGORIES, type Category } from '../../src/types.js';
import type { PlantTemplate } from './types.js';
import {
  applySnippetAtAnchor,
  optionalCategories,
  optionalExpectedSource,
  optionalSeverity,
  optionalTruthExtras,
  requireNonEmptyString,
} from './arch-ref-helpers.js';

const VALID_CATEGORIES = new Set<Category>(CATEGORIES);

export const semanticBugTemplate: PlantTemplate = {
  type: 'semantic-bug',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'semantic-bug');
    const anchor = requireNonEmptyString(config, 'anchor', 'semantic-bug');
    const code = requireNonEmptyString(config, 'code', 'semantic-bug');
    const bugType = requireNonEmptyString(config, 'bug_type', 'semantic-bug');
    const categories = optionalCategories(config, ['bug'], 'semantic-bug');
    for (const c of categories) {
      if (!VALID_CATEGORIES.has(c)) {
        throw new Error(
          `semantic-bug: invalid category "${c}" (expected one of ${CATEGORIES.join(', ')})`,
        );
      }
    }
    const { mutated, lineRange } = applySnippetAtAnchor(source, anchor, code, 'semantic-bug');

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: bugType,
        severity: optionalSeverity(config, 'important', 'semantic-bug'),
        category: categories,
        expected_source: optionalExpectedSource(config, 'agent', 'semantic-bug'),
        ...optionalTruthExtras(config, 'semantic-bug'),
      },
    };
  },
};
