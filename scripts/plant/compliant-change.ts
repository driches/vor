/**
 * Apply a compliant code change without emitting any truth entry. Used for
 * compliant siblings and negative-control cases where target false positives = 0.
 */
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export const compliantChangeTemplate: PlantTemplate = {
  type: 'compliant-change',
  apply(source, config) {
    requireNonEmptyString(config, 'file', 'compliant-change');
    const anchor = requireNonEmptyString(config, 'anchor', 'compliant-change');
    const snippet = requireNonEmptyString(config, 'snippet', 'compliant-change');
    const { mutated } = applySnippetAtAnchor(source, anchor, snippet, 'compliant-change');
    return { mutated, truth: null };
  },
};
