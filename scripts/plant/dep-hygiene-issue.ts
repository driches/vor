/**
 * Plant an npm manifest dependency-hygiene issue matching `src/scanners/dependency-hygiene.ts`.
 */
import type { Category, Severity } from '../../src/types.js';
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export type DepHygieneKind = 'lockfile-drift' | 'non-registry-source' | 'unpinned-range';

const HYGIENE_SPEC: Record<DepHygieneKind, { severity: Severity; category: readonly Category[] }> =
  {
    'lockfile-drift': { severity: 'minor', category: ['bug'] },
    'non-registry-source': { severity: 'important', category: ['security', 'vulnerability'] },
    'unpinned-range': { severity: 'minor', category: ['architecture'] },
  };

export const depHygieneIssueTemplate: PlantTemplate = {
  type: 'dep-hygiene-issue',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'dep-hygiene-issue');
    const anchor = requireNonEmptyString(config, 'anchor', 'dep-hygiene-issue');
    const kindRaw = requireNonEmptyString(config, 'kind', 'dep-hygiene-issue');
    if (!(kindRaw in HYGIENE_SPEC)) {
      throw new Error(
        `dep-hygiene-issue: unsupported kind "${kindRaw}" (expected ${Object.keys(HYGIENE_SPEC).join('|')})`,
      );
    }
    const pkg = requireNonEmptyString(config, 'pkg', 'dep-hygiene-issue');
    const specVal = requireNonEmptyString(config, 'spec', 'dep-hygiene-issue');
    const trailingComma = config.trailing_comma === true ? ',' : '';
    const snippet = `"${pkg}": "${specVal}"${trailingComma}`;
    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      snippet,
      'dep-hygiene-issue',
    );
    const kind = kindRaw as DepHygieneKind;
    const rule = HYGIENE_SPEC[kind];

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: `dependency-hygiene:${kind}`,
        severity: rule.severity,
        category: rule.category,
        expected_source: 'scanner',
      },
    };
  },
};
