/**
 * Plant a deterministic development debris artifact matching `src/scanners/debris.ts`.
 */
import type { Category, Severity } from '../../src/types.js';
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export type DebrisArtifactKind = 'merge-conflict' | 'focused-test' | 'debugger' | 'python-debugger';

const DEBRIS_DEFAULTS: Record<
  DebrisArtifactKind,
  { code: string; severity: Severity; category: readonly Category[] }
> = {
  'merge-conflict': {
    code: '<<<<<<< HEAD',
    severity: 'critical',
    category: ['bug'],
  },
  'focused-test': {
    code: "it.only('focused check', () => { expect(1).toBe(1); });",
    severity: 'important',
    category: ['test-gap'],
  },
  debugger: {
    code: 'debugger;',
    severity: 'minor',
    category: ['bug'],
  },
  'python-debugger': {
    code: 'breakpoint()',
    severity: 'minor',
    category: ['bug'],
  },
};

export const debrisArtifactTemplate: PlantTemplate = {
  type: 'debris-artifact',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'debris-artifact');
    const anchor = requireNonEmptyString(config, 'anchor', 'debris-artifact');
    const kindRaw = requireNonEmptyString(config, 'kind', 'debris-artifact');
    if (!(kindRaw in DEBRIS_DEFAULTS)) {
      throw new Error(
        `debris-artifact: unsupported kind "${kindRaw}" (expected ${Object.keys(DEBRIS_DEFAULTS).join('|')})`,
      );
    }
    const kind = kindRaw as DebrisArtifactKind;
    const spec = DEBRIS_DEFAULTS[kind];
    const code =
      typeof config.code === 'string' && config.code.trim().length > 0 ? config.code : spec.code;
    const { mutated, lineRange } = applySnippetAtAnchor(source, anchor, code, 'debris-artifact');

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: `debris:${kind}`,
        severity: spec.severity,
        category: spec.category,
        expected_source: 'scanner',
      },
    };
  },
};
