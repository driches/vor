/**
 * Posts the final review to GitHub in a single `pulls.createReview` call,
 * with all inline comments attached. Used by the orchestrator after the
 * agent has assembled a `ReviewDraft` and the output filter has trimmed it.
 */

import type { Octokit } from '@octokit/rest';
import type { PostedComment, ReviewEvent, Side } from '../types.js';
import { GitHubApiError } from '../util/errors.js';
import { AGENT_REVIEW_MARKER } from './prior-reviews.js';

export interface PostReviewInput {
  owner: string;
  repo: string;
  pull_number: number;
  commit_id: string;
  event: ReviewEvent;
  body: string;
  comments: PostedComment[];
}

export interface PostReviewResult {
  review_id: number;
  comment_count: number;
}

interface OctokitInlineComment {
  path: string;
  line: number;
  side: Side;
  body: string;
  start_line?: number;
  start_side?: Side;
}

export async function postReview(
  octokit: Octokit,
  input: PostReviewInput,
): Promise<PostReviewResult> {
  const bodyWithMarker = `${AGENT_REVIEW_MARKER}\n\n${input.body}`;
  const inlineComments: OctokitInlineComment[] = input.comments.map((c) => ({
    path: c.file_path,
    line: c.line,
    side: c.side,
    body: renderCommentBody(c),
    ...(c.start_line !== undefined ? { start_line: c.start_line, start_side: c.side } : {}),
  }));

  try {
    const r = await octokit.rest.pulls.createReview({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.pull_number,
      commit_id: input.commit_id,
      event: input.event,
      body: bodyWithMarker,
      comments: inlineComments,
    });
    return { review_id: r.data.id, comment_count: inlineComments.length };
  } catch (err) {
    const status = (err as { status?: number }).status;
    throw new GitHubApiError(
      `Failed to create review on ${input.owner}/${input.repo}#${input.pull_number}`,
      status,
      { cause: err },
    );
  }
}

export function renderCommentBody(c: PostedComment): string {
  const severityTag = c.severity.toUpperCase();
  // Tag both `low` and `medium`; `high` stays silent (it's the agent default
  // and would clutter every finding). Tagging medium makes the heading
  // self-describing for human reviewers (so they know not to assume hard
  // evidence) and lets the eval-harness adapter round-trip the original
  // confidence without silently rounding medium up to high.
  // See PR #10 comment 3295156534.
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
      // Prefer the explicit CVE/GHSA alias when OSV provided one. Fall back
      // to the rule_id with the `osv:` prefix stripped (RUSTSEC, PYSEC,
      // etc. don't have CVE/GHSA aliases but we don't want to render
      // `_via OSV · osv:PYSEC-…_` with the redundant prefix).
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
      // Exhaustiveness check: if a new ScannerId is added to the union
      // without updating this switch, TypeScript will error here at
      // compile time. At runtime we still return '' rather than
      // concatenating `undefined` into the rendered comment body.
      const _exhaustive: never = c.source.scanner;
      void _exhaustive;
      return '';
    }
  }
}
