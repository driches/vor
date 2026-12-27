/**
 * Shared domain types used across the agent, github, output, and tools layers.
 */

export type Severity = 'critical' | 'important' | 'minor' | 'nit';

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  important: 3,
  minor: 2,
  nit: 1,
};

/**
 * Single source of truth for finding categories. The runtime array is consumed
 * by Zod enums (`z.enum(CATEGORIES)`); the TypeScript `Category` union is derived
 * from it. Add new categories here only.
 *
 * Note on 'security' vs 'vulnerability':
 *   'security'      = agent-flagged design concern (e.g. missing auth check)
 *   'vulnerability' = scanner-confirmed CVE / secret / SAST finding
 */
export const CATEGORIES = [
  'bug',
  'security',
  'vulnerability',
  'data-loss',
  'race-condition',
  'error-handling',
  'performance',
  'architecture',
  'api-design',
  'test-gap',
  'readability',
  'naming',
  'docs',
  'yagni',
  'duplication',
] as const;

export type Category = (typeof CATEGORIES)[number];

/**
 * Identifier for a security scanner plugin. Used by `FindingSource` to attribute
 * scanner-originated findings.
 */
export type ScannerId =
  | 'dependency-cve'
  | 'secrets'
  | 'sast'
  | 'container-cve'
  | 'coverage-delta'
  | 'debris'
  | 'migration-safety'
  | 'dependency-hygiene'
  | 'conventions'
  | 'image-ocr'
  | 'architecture';

/**
 * Provenance of a finding. AI-originated comments use `{ kind: 'agent', model }`;
 * scanner-originated comments use `{ kind: 'scanner', scanner, ... }`.
 */
export type FindingSource =
  | { kind: 'agent'; model: string }
  | {
      kind: 'scanner';
      scanner: ScannerId;
      rule_id?: string;
      cve_id?: string;
      ghsa_id?: string;
    };

export type Side = 'RIGHT' | 'LEFT';

export type Confidence = 'high' | 'medium' | 'low';

export type Assessment = 'approve' | 'request_changes' | 'comment';

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * A range of reviewable lines [startInclusive, endInclusive].
 */
export type LineRange = readonly [number, number];

/**
 * One file in the PR — what the agent sees through `list_changed_files`.
 * `reviewable_lines` is the SINGLE SOURCE OF TRUTH for where comments may be posted.
 */
export interface ChangedFile {
  path: string;
  previous_path?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  /** Inclusive ranges of lines on HEAD that the agent may comment on
   *  (includes both '+' added lines AND ' ' context lines around hunks). */
  reviewable_lines: LineRange[];
  /** Lines on HEAD that were ADDED by this PR (the '+' lines only). Strict
   *  subset of `reviewable_lines`. Scanners that only care about new content
   *  (secrets, etc.) iterate this set to avoid surfacing pre-existing issues
   *  on context lines the PR didn't actually introduce. */
  added_lines: ReadonlySet<number>;
  language: string;
  is_generated: boolean;
  is_binary: boolean;
  size_bytes: number;
  /** Map of line_number → exact text on HEAD, used to verify suggestion ≠ existing line. */
  head_line_text: Map<number, string>;
}

/**
 * One inline comment accepted by the validator and queued for posting.
 * `source` is optional; absence is treated as AI-originated for backward compatibility.
 */
export interface PostedComment {
  severity: Severity;
  file_path: string;
  line: number;
  start_line?: number;
  side: Side;
  category: Category;
  title: string;
  why_it_matters: string;
  suggestion?: string;
  /** Multi-file refactoring steps accepted in place of `suggestion` for `category: 'architecture'`. */
  remediation?: string;
  confidence: Confidence;
  source?: FindingSource;
}

export interface SummaryInput {
  strengths: string[];
  assessment: Assessment;
  assessment_reasoning: string;
  coverage_note?: string;
  unreviewed_paths?: string[];
}

export interface SkippedFile {
  file_path: string;
  reason: 'generated' | 'lockfile' | 'trivial-rename' | 'no-issues' | 'out-of-scope';
}

/**
 * The in-memory draft built up as the agent calls tools. Posted in a single
 * `octokit.pulls.createReview` call at the end.
 */
export interface ReviewDraft {
  comments: PostedComment[];
  summary?: SummaryInput;
  skipped: SkippedFile[];
}

export interface RepoContextEntry {
  file: string;
  content: string;
}

export interface AgentToolCallTelemetry {
  total: number;
  by_tool: Record<string, number>;
  reference_doc_reads: string[];
}

export interface OrchestratorTelemetry {
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_tokens: number;
    cache_creation_1h_tokens: number;
    cache_read_tokens: number;
    cost_usd: number;
  };
  tool_calls: AgentToolCallTelemetry;
}

/**
 * Output contract of the review orchestrator. Kept at top-level `src/types.ts`
 * so both `ports` and `domain` types (like `LocalRunRecord`) can reference it
 * without introducing a `domain <-> ports` cycle.
 */
export interface OrchestratorOutput {
  review_id?: number;
  comment_count: number;
  ended: string;
  turns: number;
  cost_usd: number;
  dry_run: boolean;
  kept_comments: ReadonlyArray<PostedComment>;
  /**
   * Non-inline scanner findings (binary OCR secrets, pure-rename architecture
   * violations) that cannot be anchored on a diff line and are therefore
   * omitted from `kept_comments`. Exposed so interactive PR workbenches can
   * display and include them on submission. addressing #5062882287 (Codex review).
   */
  summary_findings?: ReadonlyArray<SummaryOnlyFinding>;
  /**
   * Rendered markdown summary body produced by `renderSummary` (empty when
   * `review.post_summary` is false).
   */
  summary_body?: string;
  /**
   * The exact PR head SHA fetched and reviewed by the orchestrator. Exposed so
   * interactive callers anchor submitted comments to the reviewed revision
   * even if a push landed between pre-flight metadata lookup and review start.
   * addressing #5063349427 (Codex review).
   */
  head_sha?: string;
  telemetry?: OrchestratorTelemetry;
}

export interface RunAgentResult {
  ended:
    | 'summary_posted'
    | 'max_turns'
    /**
     * Provider hit the per-request output cap (canonical `stop_reason ===
     * 'max_tokens'`) before the agent finished. Operationally distinct from
     * `'max_turns'`: the fix is to bump `budget.max_output_tokens` (and, for
     * Anthropic, switch the adapter to streaming — see
     * `SAFE_NON_STREAMING_MAX_TOKENS`), not to bump `max_turns`. PR #20
     * self-review IMPORTANT #3300818622.
     */
    | 'output_truncated'
    | 'budget_exceeded'
    | 'aborted'
    | 'error';
  error?: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /**
   * Cost breakdown per model used during this run. With worker delegation
   * enabled, the parent Sonnet driver and any Haiku worker calls accumulate
   * separately so downstream reporting can show the Sonnet/Haiku split. Sum
   * equals `costUsd` (modulo float).
   */
  perModelCost: Array<{
    model: string;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheCreation1hTokens: number;
    cacheReadTokens: number;
  }>;
  toolCalls?: AgentToolCallTelemetry;
}

/**
 * Scanner findings that cannot be anchored inline on a PR diff line (e.g.
 * secrets found in binary images via OCR or architecture findings on pure
 * file renames with empty `reviewable_lines`). Returned separately so
 * interactive workbenches can display and submit them instead of dropping them.
 * addressing #5062882287 (Codex review).
 */
export interface SummaryOnlyFinding {
  kind: 'binary' | 'unanchored_rename';
  scanner: ScannerId;
  rule_id: string;
  file_path: string;
  line?: number;
  severity: Severity;
  category: Category;
  title: string;
  description: string;
  confidence: Confidence;
}
