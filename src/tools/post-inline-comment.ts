/**
 * THE main output tool — the only way for the agent to surface a finding.
 *
 * Every call runs through the validator (the choke point). On rejection,
 * returns a structured hint so the agent can self-correct.
 */
import { tool } from './tool-helper.js';
import { z } from 'zod';
import { validateInlineComment } from '../agent/validate-comment.js';
import { CATEGORIES, type Category, type Confidence, type Severity, type Side } from '../types.js';
import { jsonResult, type ToolDeps } from './types.js';

const severitySchema = z.enum(['critical', 'important', 'minor', 'nit']);
const categorySchema = z.enum(CATEGORIES);

const inlineCommentInputShape = {
  severity: severitySchema,
  file_path: z.string().describe('Path of the file in the PR.'),
  line: z.number().int().positive().describe('Line number in the HEAD file.'),
  start_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('For multi-line comments, the first line. Must be < line.'),
  side: z
    .enum(['RIGHT', 'LEFT'])
    .default('RIGHT')
    .describe('RIGHT = new file (default; almost always what you want).'),
  category: categorySchema,
  title: z.string().min(8).max(120).describe('One-line headline of the issue.'),
  why_it_matters: z
    .string()
    .min(20)
    .max(500)
    .describe('1-3 sentences on why this matters: user impact, maintainability cost.'),
  suggestion: z
    .string()
    .optional()
    .describe(
      'Replacement code rendered as a ```suggestion block (one-click apply). ' +
        'REQUIRED for severity critical or important unless using `remediation` for multi-file `architecture` refactors.',
    ),
  remediation: z
    .string()
    .min(20)
    .max(300)
    .optional()
    .describe(
      'Concrete multi-file refactor steps accepted in place of `suggestion` ONLY when ' +
        '`category` is "architecture" and the fix spans multiple files.',
    ),
  confidence: z
    .enum(['high', 'medium', 'low'])
    .default('high')
    .describe('Your confidence in the finding. Mark medium/low if you are unsure.'),
};

const inlineCommentSchema = z.object(inlineCommentInputShape);
type InlineCommentArgs = z.infer<typeof inlineCommentSchema>;

type SubmitInlineOutcome =
  | { accepted: true; comment_id: string; comments_so_far: number }
  | { accepted: false; reason: string; hint: string };

function submitInlineComment(args: InlineCommentArgs, deps: ToolDeps): SubmitInlineOutcome {
  const normalizedSuggestion =
    typeof args.suggestion === 'string' ? normalizeSuggestion(args.suggestion) : undefined;
  const normalizedRemediation =
    typeof args.remediation === 'string' ? args.remediation.trim() : undefined;
  if (normalizedRemediation !== undefined && args.category !== 'architecture') {
    return {
      accepted: false,
      reason: "remediation is only supported when category is 'architecture'",
      hint: 'Use `suggestion` with single-file replacement code for non-architecture findings.',
    };
  }
  if (normalizedRemediation !== undefined && normalizedRemediation.length < 20) {
    return {
      accepted: false,
      reason: 'remediation must be at least 20 non-whitespace characters',
      hint: 'Describe the concrete multi-file refactor steps (20-300 chars).',
    };
  }
  const hasHighSeverityFix =
    Boolean(normalizedSuggestion) ||
    (args.category === 'architecture' && Boolean(normalizedRemediation));
  // Schema-level invariant: actionable fix required for high severity
  if ((args.severity === 'critical' || args.severity === 'important') && !hasHighSeverityFix) {
    return {
      accepted: false,
      reason:
        args.category === 'architecture'
          ? `severity '${args.severity}' requires a suggestion or multi-file remediation`
          : `severity '${args.severity}' requires a suggestion`,
      hint:
        args.category === 'architecture'
          ? 'Include replacement code in `suggestion`, multi-file refactor steps in `remediation`, or lower the severity.'
          : 'Either include `suggestion` with replacement code, or lower the severity.',
    };
  }
  if (args.start_line !== undefined && args.start_line >= args.line) {
    return {
      accepted: false,
      reason: `start_line (${args.start_line}) must be less than line (${args.line})`,
      hint: 'Swap them or omit start_line.',
    };
  }

  // `side` and `confidence` already carry their schema defaults ('RIGHT' /
  // 'high') because the `tool()` helper parses raw tool input through the
  // Zod schema before this handler runs (src/tools/tool-helper.ts). An
  // out-of-enum value (e.g. lowercase 'left') is rejected at that boundary
  // and surfaced to the agent as a tool error, so by here both are valid
  // enum members. The `side` default is load-bearing: the post-filter
  // scanner-vs-AI dedup (src/scanners/dedup.ts) requires `ai.side ===
  // c.side`, and the scanner adapter hard-codes `side: 'RIGHT'`; a
  // `side: undefined` here would ship the AI comment as a duplicate
  // alongside the co-located scanner finding (PR #12 / PR #16 smoke tests).
  const side: Side = args.side;
  const confidence: Confidence = args.confidence;

  // Map raw schema input → validator input + PostedComment shape
  const changedFiles = new Map(deps.prContext.files.map((f) => [f.path, f]));
  const validation = validateInlineComment(
    {
      severity: args.severity as Severity,
      file_path: args.file_path,
      line: args.line,
      ...(args.start_line !== undefined ? { start_line: args.start_line } : {}),
      side,
      category: args.category as Category,
      title: args.title,
      why_it_matters: args.why_it_matters,
      ...(normalizedSuggestion !== undefined ? { suggestion: normalizedSuggestion } : {}),
      confidence,
    },
    {
      changedFiles,
      postedComments: deps.aggregator.acceptedComments,
      severityFloor: deps.config.severity.floor,
      maxBodyChars: 600,
      // Read-before-post enforcement is opt-in: repos that enable worker
      // delegation also accept the verification discipline (Sonnet must
      // have read the target lines before posting critical/important).
      // Repos without workers keep the v0.2.x validator semantics, so
      // shipping v0.3.0 with the flag off is zero behavior change.
      ...(deps.config.experimental.worker_delegation.enabled
        ? { runContext: deps.runContext }
        : {}),
    },
  );

  if (!validation.ok) {
    return {
      accepted: false,
      reason: validation.reason,
      hint: validation.hint,
    };
  }

  const id = `c_${deps.aggregator.acceptedComments.length + 1}`;
  deps.aggregator.addComment({
    severity: args.severity as Severity,
    file_path: args.file_path,
    line: args.line,
    ...(args.start_line !== undefined ? { start_line: args.start_line } : {}),
    side,
    category: args.category as Category,
    title: args.title,
    why_it_matters: args.why_it_matters,
    ...(normalizedSuggestion !== undefined ? { suggestion: normalizedSuggestion } : {}),
    ...(normalizedRemediation !== undefined ? { remediation: normalizedRemediation } : {}),
    confidence,
  });
  return {
    accepted: true,
    comment_id: id,
    comments_so_far: deps.aggregator.acceptedComments.length,
  };
}

export function makePostInlineCommentTool(deps: ToolDeps) {
  return tool(
    'post_inline_comment',
    'Posts an inline review comment on a specific line. THE ONLY way to surface ' +
      'a finding to the PR author. Prose written to stdout is ignored.\n\n' +
      'REQUIREMENTS:\n' +
      '- line MUST be in reviewable_lines for the file (see list_changed_files)\n' +
      '- For severity "critical" or "important", you MUST include a `suggestion` ' +
      'with single-file replacement code (or `remediation` with multi-file refactor steps ' +
      'when category is "architecture")\n' +
      '- Body length cap: title + why_it_matters <= 600 chars\n' +
      '- One finding per call. Do not list multiple issues in why_it_matters.\n' +
      '- Returns { accepted: true, comment_id } on success, or ' +
      '{ accepted: false, reason, hint } so you can correct and retry.',
    inlineCommentInputShape,
    async (args) => jsonResult(submitInlineComment(args, deps)),
  );
}

/**
 * Batch variant of `post_inline_comment`: validates and posts 1-10 distinct findings
 * in a single tool turn through the exact same choke point, preserving intra-batch
 * duplicate rejection and partial-success hints.
 */
export function makePostInlineCommentsTool(deps: ToolDeps) {
  return tool(
    'post_inline_comments',
    'Batch-post 1 to 10 inline review comments in a single call to save turns on ' +
      'multi-finding PRs. Each entry uses the exact same validation rules as ' +
      '`post_inline_comment` and is checked sequentially (preserving partial success).',
    {
      comments: z
        .array(inlineCommentSchema)
        .min(1)
        .max(10)
        .describe('Ordered list of verified inline findings to post (1-10 per batch).'),
    },
    async (args) => {
      let accepted_count = 0;
      let rejected_count = 0;
      const results = args.comments.map((entry, index) => {
        const outcome = submitInlineComment(entry, deps);
        if (outcome.accepted) {
          accepted_count += 1;
          return {
            index,
            accepted: true as const,
            comment_id: outcome.comment_id,
          };
        }
        rejected_count += 1;
        return {
          index,
          accepted: false as const,
          reason: outcome.reason,
          hint: outcome.hint,
        };
      });

      return jsonResult({
        results,
        accepted_count,
        rejected_count,
        comments_so_far: deps.aggregator.acceptedComments.length,
      });
    },
  );
}

/**
 * Models sometimes include a full Markdown fence in the `suggestion` field even
 * though the review renderer wraps that field in its own ```suggestion block.
 * Strip one outer fence so GitHub receives a valid one-click suggestion rather
 * than nested fences rendered as literal text.
 */
export function normalizeSuggestion(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:suggestion|[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```$/);
  return (fenced?.[1] ?? raw).replace(/\s+$/g, '');
}
