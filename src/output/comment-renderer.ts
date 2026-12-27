/**
 * Pure Markdown renderer for inline review comments. Shared by dry-run output
 * formatting and the GitHub review-poster adapter without pulling `@octokit/rest`
 * into the domain layer.
 */

import type { PostedComment } from '../types.js';

export function renderCommentBody(c: PostedComment): string {
  const severityTag = c.severity.toUpperCase();
  const confTag =
    c.confidence === 'low'
      ? ' · low confidence'
      : c.confidence === 'medium'
        ? ' · medium confidence'
        : '';
  const heading = `**[${severityTag} · ${c.category}${confTag}]** ${c.title}`;
  const why = c.why_it_matters;
  const remediation = c.remediation ? `\n\n**Suggested refactor:** ${c.remediation}` : '';
  const suggestion = c.suggestion
    ? `\n\n\`\`\`suggestion\n${c.suggestion.replace(/\n$/, '')}\n\`\`\``
    : '';
  const provenance = renderProvenanceTag(c);
  return `${heading}\n\n${why}${remediation}${suggestion}${provenance}`;
}

/**
 * Renders a small inline tag identifying the scanner that produced a finding.
 * AI-originated comments (no `source` field, or `source.kind === 'agent'`)
 * produce no tag so their rendered body is unchanged.
 */
function renderProvenanceTag(c: PostedComment): string {
  if (!c.source || c.source.kind !== 'scanner') return '';
  switch (c.source.scanner) {
    case 'dependency-cve': {
      const id =
        c.source.cve_id ?? c.source.ghsa_id ?? c.source.rule_id?.replace(/^osv:/, '') ?? '';
      return `\n\n_via OSV · ${id}_`;
    }
    case 'secrets':
      return '\n\n_via secrets scan_';
    case 'sast':
      return '\n\n_via SAST_';
    case 'container-cve':
      return '\n\n_via container scan_';
    case 'coverage-delta':
      return '\n\n_via coverage scan_';
    case 'debris':
      return '\n\n_via debris scan_';
    case 'migration-safety':
      return '\n\n_via migration safety scan_';
    case 'dependency-hygiene':
      return '\n\n_via dependency hygiene scan_';
    case 'conventions':
      return '\n\n_via conventions scan_';
    case 'image-ocr':
      return '\n\n_via image OCR scan_';
    case 'architecture':
      return c.source.rule_id
        ? `\n\n_via architecture scan · ${c.source.rule_id}_`
        : '\n\n_via architecture scan_';
    default: {
      const _exhaustive: never = c.source.scanner;
      void _exhaustive;
      return '';
    }
  }
}
