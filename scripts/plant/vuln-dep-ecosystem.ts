/**
 * Plant a vulnerable dependency entry into Go (`go.sum`), Rust (`Cargo.lock`),
 * or Python Poetry (`poetry.lock`) lockfiles with line numbers aligned to the
 * exact line each parser anchors on (`go-sum.ts`, `cargo-lock.ts`, `poetry-lock.ts`).
 */
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export type LockfileEcosystemKind = 'Go' | 'crates.io' | 'PyPI-poetry';

function buildLockfileSnippet(
  ecosystem: LockfileEcosystemKind,
  pkg: string,
  version: string,
): { snippet: string; anchorOffset: number } {
  switch (ecosystem) {
    case 'Go':
      return {
        snippet: `${pkg} v${version} h1:evalStubHash0000000000000000000000000000000=`,
        anchorOffset: 0,
      };
    case 'crates.io':
      return {
        // cargo-lock.ts anchors on the `version = "..."` line (index 2).
        snippet: [
          '[[package]]',
          `name = "${pkg}"`,
          `version = "${version}"`,
          'source = "registry+https://github.com/rust-lang/crates.io-index"',
          'checksum = "0000000000000000000000000000000000000000000000000000000000000000"',
        ].join('\n'),
        anchorOffset: 2,
      };
    case 'PyPI-poetry':
      return {
        // poetry-lock.ts anchors on the `version = "..."` line (index 2).
        snippet: [
          '[[package]]',
          `name = "${pkg}"`,
          `version = "${version}"`,
          'description = "Eval fixture"',
          'optional = false',
          'python-versions = ">=3.8"',
        ].join('\n'),
        anchorOffset: 2,
      };
  }
}

export const vulnDepEcosystemTemplate: PlantTemplate = {
  type: 'vuln-dep:ecosystem',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'vuln-dep:ecosystem');
    const anchor = requireNonEmptyString(config, 'anchor', 'vuln-dep:ecosystem');
    const ecoRaw = requireNonEmptyString(config, 'ecosystem', 'vuln-dep:ecosystem');
    if (ecoRaw !== 'Go' && ecoRaw !== 'crates.io' && ecoRaw !== 'PyPI-poetry') {
      throw new Error(
        `vuln-dep:ecosystem: unsupported ecosystem "${ecoRaw}" (expected Go|crates.io|PyPI-poetry)`,
      );
    }
    const pkg = requireNonEmptyString(config, 'pkg', 'vuln-dep:ecosystem');
    const version = requireNonEmptyString(config, 'version', 'vuln-dep:ecosystem');
    const { snippet, anchorOffset } = buildLockfileSnippet(ecoRaw, pkg, version);
    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      snippet,
      'vuln-dep:ecosystem',
    );
    const targetLine = lineRange[0] + anchorOffset;

    return {
      mutated,
      truth: {
        file,
        line_range: [targetLine, targetLine] as const,
        bug_type: `vuln-dep:${ecoRaw}:${pkg}@${version}`,
        severity: 'critical',
        category: ['vulnerability', 'security'],
        expected_source: 'scanner',
      },
    };
  },
};
