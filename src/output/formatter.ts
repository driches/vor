/**
 * Renders a ReviewDraft into the Markdown body for the summary review.
 * Inline comment bodies are rendered separately in github/review-poster.ts.
 */

import type {
  PostedComment,
  ReviewDraft,
  ReviewEvent,
  RunAgentResult,
  ScannerId,
  Severity,
} from '../types.js';
import { SEVERITY_RANK } from '../types.js';
import type { ScanFinding, ScanSkip } from '../scanners/types.js';
import { redact } from '../util/secrets.js';

export interface SummaryRenderInput {
  draft: ReviewDraft;
  keptComments: readonly PostedComment[];
  truncatedCount: number;
  /** Optional severity breakdown of cap/floor-dropped comments for surfacing high-severity drops. */
  truncatedBySeverity?: Partial<Record<Severity, number>>;
  configEvent: ReviewEvent;
  modelName: string;
  /** Paths removed from the LLM's review scope by deterministic budget gates. */
  unreviewedPaths?: readonly string[];
  /**
   * How the agent run terminated. When the run ended in anything other than
   * `summary_posted`, we surface that in the body so PR readers don't mistake
   * a truncated run for a clean review. Optional for backwards compatibility
   * with tests; orchestrator always supplies it.
   */
  agentEnded?: RunAgentResult['ended'];
  /**
   * Scanner findings on binary files. GitHub can't anchor inline review
   * comments on a binary blob, so these never make it into `keptComments` —
   * they're reported in a dedicated summary section instead of being dropped.
   * The canonical case is the `image-ocr` scanner surfacing a secret it read
   * out of a committed screenshot.
   */
  binaryFindings?: readonly ScanFinding[];
  /**
   * Non-binary scanner findings that cannot be anchored on diff-reviewable
   * lines (for example pure file renames across architecture boundaries with
   * zero added lines). Surfaced in the summary so the signal is never lost.
   */
  unanchoredFindings?: readonly ScanFinding[];
  /**
   * Scanners that did not complete and tools that were not run. A scanner
   * that fails or is skipped returns zero findings, which is indistinguishable
   * from a clean scan unless the summary says so.
   */
  scannerStatus?: ScannerStatus;
  /**
   * Non-fatal warnings from loading/truncating reference documentation sources
   * (failed URLs, absent PR refs, truncated docs). Surfaced in summary so
   * silently degraded standards remain visible without opening CI logs.
   */
  referenceStatus?: ReferenceStatus;
}

export interface ReferenceStatus {
  warnings: readonly string[];
}

export interface ScannerStatus {
  /** One entry per non-fatal scanner error (timeout, crash, upstream outage). */
  failures: ReadonlyArray<{ scanner: ScannerId; message: string }>;
  /** Tools a scanner would have run but could not, e.g. a linter not installed. */
  skipped: readonly ScanSkip[];
}

export interface RenderedSummary {
  body: string;
  event: ReviewEvent;
}

/**
 * Builds the markdown body that becomes the review-level summary, and decides
 * the final ReviewEvent (APPROVE/REQUEST_CHANGES/COMMENT).
 *
 * The body header is the highest severity of the inline comments posted —
 * NOT the agent's assessment. Using "Approve" in a body posted as a COMMENT
 * event is misleading (the review isn't actually approving anything). The
 * severity label tells the reader at a glance what was found.
 *
 * The agent's `assessment` still drives the GitHub event when the repo opts
 * into APPROVE / REQUEST_CHANGES via `.vor.yml`; the configured event
 * is the ceiling and the agent cannot escalate above it.
 */
export function renderSummary(input: SummaryRenderInput): RenderedSummary {
  const summary = input.draft.summary;
  const unreviewedPaths = mergeUniquePaths(
    summary?.unreviewed_paths ?? [],
    input.unreviewedPaths ?? [],
  );
  const sections: string[] = [];

  // Headline: severity of the highest-severity finding (or "No findings").
  // Always rendered, even without an agent-supplied summary, so the body has a
  // real lede instead of an apologetic placeholder. Binary-file findings count
  // toward the headline too — a secret OCR'd from a screenshot is a finding
  // even though it can't be posted inline.
  const headlineSeverities: Severity[] = [
    ...input.keptComments.map((c) => c.severity),
    ...(input.binaryFindings ?? []).map((f) => f.severity),
    ...(input.unanchoredFindings ?? []).map((f) => f.severity),
  ];
  sections.push(`### ${severityHeader(headlineSeverities)}`);

  // When the agent didn't post a summary, surface that prominently — otherwise
  // a truncated run with zero findings looks indistinguishable from a clean
  // "No findings" review. The blockquote sits between the lede and any
  // findings/strengths so a PR reader can't miss it.
  if (!summary) {
    sections.push(missingSummaryWarning(input.agentEnded));
  }

  if (summary) {
    sections.push(summary.assessment_reasoning);
  }

  // Strengths (only available from the agent's summary)
  if (summary && summary.strengths.length > 0) {
    sections.push('### Strengths');
    sections.push(summary.strengths.map((s) => `- ${s}`).join('\n'));
  }

  // Findings summary by severity (detail under the header)
  if (input.keptComments.length > 0) {
    const counts = countBySeverity(input.keptComments);
    sections.push('### Findings');
    sections.push(formatCountsLine(counts));
    const scannerLine = formatScannerCountsLine(input.keptComments);
    if (scannerLine) sections.push(scannerLine);
    const archLine = formatArchitectureCountsLine(input.keptComments);
    if (archLine) sections.push(archLine);
  } else if (summary && summary.assessment !== 'approve') {
    // When summary is missing we already emit the prominent missing-summary
    // warning above; don't pile on with a redundant "no inline comments" note.
    sections.push('_No inline comments were posted._');
  }

  // Binary-file findings: a non-inline channel for scanner findings GitHub
  // can't anchor (secrets read out of committed images, etc.). Rendered as its
  // own section so the security signal survives even though it never becomes a
  // kept inline comment.
  if (input.binaryFindings && input.binaryFindings.length > 0) {
    sections.push('### Security findings in binary files');
    sections.push(
      "_GitHub can't anchor inline comments on binary files, so these are reported here._",
    );
    sections.push(formatBinaryFindings(input.binaryFindings));
  }

  // Non-inline findings on pure renames: GitHub cannot anchor inline comments on
  // untouched lines of renamed files whose `reviewable_lines` are empty.
  if (input.unanchoredFindings && input.unanchoredFindings.length > 0) {
    sections.push('### Architecture findings on renamed files');
    sections.push(
      "_GitHub can't anchor inline comments on untouched lines of pure file renames, so these are reported here._",
    );
    sections.push(formatUnanchoredFindings(input.unanchoredFindings));
  }

  const scannerFailures = formatScannerFailures(input.scannerStatus?.failures ?? []);
  if (scannerFailures) {
    sections.push('### Scanner coverage');
    sections.push(
      '_These scanners did not complete, so findings they would have raised may be missing:_',
    );
    sections.push(scannerFailures);
  }
  const notInstalled = uniqueSkippedTools(input.scannerStatus?.skipped ?? []);
  if (notInstalled.length > 0) {
    sections.push(
      `_Static tools not run (not installed in this workspace):_ ${notInstalled.join(', ')}`,
    );
  }

  const refWarnings = formatReferenceWarnings(input.referenceStatus?.warnings ?? []);
  if (refWarnings) {
    sections.push('### Reference coverage');
    sections.push(
      '_Some configured reference documents could not be loaded cleanly or were truncated:_',
    );
    sections.push(refWarnings);
  }

  // Coverage notes (only available from the agent's summary)
  if (summary?.coverage_note) {
    sections.push('### Coverage');
    sections.push(summary.coverage_note);
  }
  if (unreviewedPaths.length > 0) {
    sections.push(
      `_Skipped (out of budget):_ ${unreviewedPaths.slice(0, 20).join(', ')}` +
        (unreviewedPaths.length > 20 ? ` _+${unreviewedPaths.length - 20} more_` : ''),
    );
  }
  if (input.truncatedCount > 0) {
    const highParts: string[] = [];
    const criticalDrops = input.truncatedBySeverity?.critical ?? 0;
    const importantDrops = input.truncatedBySeverity?.important ?? 0;
    if (criticalDrops > 0) highParts.push(`${criticalDrops} critical`);
    if (importantDrops > 0) highParts.push(`${importantDrops} important`);
    const highAdvisory =
      highParts.length > 0
        ? ` (including ${highParts.join(', ')} — consider raising severity.max_comments_per_file or severity.max_comments_total)`
        : '';
    sections.push(
      `_${input.truncatedCount} additional comment(s) were dropped due to per-file or global caps${highAdvisory}._`,
    );
  }

  sections.push('---');
  sections.push(
    `_Reviewed by [driches/vor](https://github.com/driches/vor) using \`${input.modelName}\`._`,
  );

  // Choose the final event: take the min of (agent assessment, configured ceiling).
  // No summary → no assessment → default to COMMENT.
  const agentEvent: ReviewEvent = !summary
    ? 'COMMENT'
    : summary.assessment === 'approve'
      ? 'APPROVE'
      : summary.assessment === 'request_changes'
        ? 'REQUEST_CHANGES'
        : 'COMMENT';
  const event = chooseEvent(input.configEvent, agentEvent);

  return { body: sections.join('\n\n'), event };
}

function mergeUniquePaths(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** Take the less-aggressive of the two events. */
function chooseEvent(configCeiling: ReviewEvent, agentChoice: ReviewEvent): ReviewEvent {
  const rank: Record<ReviewEvent, number> = { COMMENT: 0, APPROVE: 1, REQUEST_CHANGES: 2 };
  return rank[agentChoice] <= rank[configCeiling] ? agentChoice : configCeiling;
}

function countBySeverity(comments: readonly PostedComment[]): Record<Severity, number> {
  const out: Record<Severity, number> = { critical: 0, important: 0, minor: 0, nit: 0 };
  for (const c of comments) out[c.severity] += 1;
  return out;
}

function formatCountsLine(counts: Record<Severity, number>): string {
  const parts: string[] = [];
  if (counts.critical) parts.push(`${counts.critical} critical`);
  if (counts.important) parts.push(`${counts.important} important`);
  if (counts.minor) parts.push(`${counts.minor} minor`);
  if (counts.nit) parts.push(`${counts.nit} nit`);
  return parts.length ? parts.join(', ') : 'No findings.';
}

/**
 * Warning emitted when the agent finished without calling `post_summary`.
 * Names the `ended` reason when known so a reader can tell a model that
 * stopped early from a budget blowup from an error abort.
 *
 * Wording note: the `ended` values in `RunAgentResult` are slightly misleading
 * by name — the runner sets `max_turns` when the model returns `end_turn`
 * (or stops emitting tool_use blocks) without posting a summary, NOT when the
 * configured turn cap is hit. Real turn-cap exhaustion is thrown as a
 * `BudgetError` from `Budget.startTurn` and surfaces as `budget_exceeded`
 * (alongside actual token-cap exhaustion). The phrasing here reflects what
 * actually happened, not what the enum name suggests. See runner.ts:151-153
 * and budget.ts:30-52 — renaming the enum is a follow-up.
 */
function missingSummaryWarning(ended: RunAgentResult['ended'] | undefined): string {
  const reasons: Record<RunAgentResult['ended'], string> = {
    summary_posted: '', // Unreachable: we only call this when summary is missing.
    max_turns: 'the model stopped replying before calling `post_summary`',
    output_truncated:
      'the response hit the per-request output token cap mid-stream (consider raising `budget.max_output_tokens`)',
    budget_exceeded: 'the run exceeded a configured budget (turns or tokens)',
    aborted: 'the agent run was aborted',
    error: 'the agent run errored out',
  };
  const tail =
    ended && ended !== 'summary_posted' ? ` — ${reasons[ended]} (\`ended: ${ended}\`).` : '.';
  return (
    `> ⚠️ The agent did not call \`post_summary\`${tail} ` +
    `The body was synthesized from inline findings and may be incomplete.`
  );
}

/**
 * Body header label, derived from the highest-severity inline comment posted.
 *
 * Rationale: the review event is almost always COMMENT (we don't gate merges
 * by default), so saying "Approve" in the body is misleading. The severity
 * label gives the reader a quick at-a-glance signal of what was found.
 */
function severityHeader(severities: readonly Severity[]): string {
  if (severities.length === 0) return 'No findings';
  if (severities.includes('critical')) return 'Critical findings';
  if (severities.includes('important')) return 'Important findings';
  if (severities.includes('minor')) return 'Minor findings';
  return 'Notes only';
}

/**
 * Renders the bullet list for the binary-file findings section. Sorted
 * highest-severity-first and capped so a pathological image (many detected
 * secrets) can't flood the summary body. OCR findings get scanner-specific
 * detail — masked match, pattern id, and the OCR confidence that produced it —
 * so a reader can triage without opening the image.
 */
function formatBinaryFindings(findings: readonly ScanFinding[]): string {
  const MAX = 20;
  const sorted = [...findings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  );
  const lines = sorted.slice(0, MAX).map((f) => `- ${formatBinaryFindingLine(f)}`);
  if (sorted.length > MAX) {
    lines.push(`- _+${sorted.length - MAX} more_`);
  }
  return lines.join('\n');
}

function formatBinaryFindingLine(f: ScanFinding): string {
  const loc = `\`${f.file_path}\``;
  const sev = `**${capitalizeSeverity(f.severity)}**`;
  if (f.evidence.kind === 'ocr') {
    return (
      `${sev} ${loc} — ${f.title} ` +
      `(pattern \`${f.evidence.pattern_id}\`, OCR confidence ${Math.round(f.evidence.ocr_confidence)}%) ` +
      `— masked match \`${f.evidence.masked_match}\``
    );
  }
  return `${sev} ${loc} — ${f.title}`;
}

function formatUnanchoredFindings(findings: readonly ScanFinding[]): string {
  const MAX = 20;
  const sorted = [...findings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  );
  const lines = sorted.slice(0, MAX).map((f) => `- ${formatUnanchoredFindingLine(f)}`);
  if (sorted.length > MAX) {
    lines.push(`- _+${sorted.length - MAX} more_`);
  }
  return lines.join('\n');
}

function formatUnanchoredFindingLine(f: ScanFinding): string {
  const loc = `\`${f.file_path}:${f.line}\``;
  const sev = `**${capitalizeSeverity(f.severity)}**`;
  if (f.evidence.kind === 'architecture') {
    return `${sev} ${loc} — ${f.title} (\`${f.rule_id}\`, import \`${f.evidence.specifier}\`)`;
  }
  return `${sev} ${loc} — ${f.title} (\`${f.rule_id}\`)`;
}

function capitalizeSeverity(s: Severity): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Returns a "Security:" sub-line summarizing how many of the kept comments
 * came from scanners, broken down by scanner id. Returns `null` when no
 * scanner-sourced comments are present so the line is suppressed.
 */
function formatScannerCountsLine(comments: readonly PostedComment[]): string | null {
  const byScanner = new Map<ScannerId, number>();
  for (const c of comments) {
    if (c.source?.kind !== 'scanner' || c.source.scanner === 'architecture') continue;
    byScanner.set(c.source.scanner, (byScanner.get(c.source.scanner) ?? 0) + 1);
  }
  const total = Array.from(byScanner.values()).reduce((a, b) => a + b, 0);
  if (total === 0) return null;

  const labels: Array<[ScannerId, string, string]> = [
    ['dependency-cve', 'dependency CVE', 'dependency CVEs'],
    ['secrets', 'secret', 'secrets'],
    ['sast', 'SAST', 'SAST'],
    ['container-cve', 'container CVE', 'container CVEs'],
    ['coverage-delta', 'coverage gap', 'coverage gaps'],
    ['debris', 'debris finding', 'debris findings'],
    ['migration-safety', 'migration risk', 'migration risks'],
    ['dependency-hygiene', 'dependency issue', 'dependency issues'],
    ['conventions', 'convention issue', 'convention issues'],
    ['image-ocr', 'image OCR finding', 'image OCR findings'],
  ];
  const breakdown = labels
    .map(([id, singular, plural]) => {
      const n = byScanner.get(id) ?? 0;
      if (n === 0) return null;
      return `${n} ${n === 1 ? singular : plural}`;
    })
    .filter((s): s is string => s !== null)
    .join(', ');

  const noun = total === 1 ? 'finding' : 'findings';
  return `**Security:** ${total} ${noun} from scanners (${breakdown})`;
}

/** Errors shown per scanner before collapsing the rest into a count. */
const MAX_ERRORS_PER_SCANNER = 3;
const MAX_REFERENCE_WARNINGS = 5;
const MAX_ERROR_CHARS = 200;

/**
 * Error/warning text can originate from linter stderr or remote HTTP URLs:
 * multi-line, arbitrarily long, and possibly quoting file/secret content.
 * Before it goes into a PR comment it is masked with the same secret list the
 * logger uses, flattened to one line, stripped of backticks (so it cannot
 * open a code span), and truncated.
 */
function sanitizeSummaryMessage(message: string): string {
  const flat = redact(message).replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return flat.length > MAX_ERROR_CHARS ? `${flat.slice(0, MAX_ERROR_CHARS - 1)}…` : flat;
}

function formatReferenceWarnings(warnings: readonly string[]): string | null {
  if (warnings.length === 0) return null;
  const shown = warnings
    .slice(0, MAX_REFERENCE_WARNINGS)
    .map((w) => `- ${sanitizeSummaryMessage(w)}`);
  const extra = warnings.length - MAX_REFERENCE_WARNINGS;
  if (extra > 0) {
    shown.push(`- _+${extra} more_`);
  }
  return shown.join('\n');
}

function formatScannerFailures(failures: ScannerStatus['failures']): string | null {
  if (failures.length === 0) return null;
  const byScanner = new Map<ScannerId, string[]>();
  for (const f of failures) {
    const messages = byScanner.get(f.scanner) ?? [];
    messages.push(sanitizeSummaryMessage(f.message));
    byScanner.set(f.scanner, messages);
  }
  const lines: string[] = [];
  for (const [scanner, messages] of byScanner) {
    const shown = messages.slice(0, MAX_ERRORS_PER_SCANNER).join('; ');
    const extra = messages.length - MAX_ERRORS_PER_SCANNER;
    lines.push(`- \`${scanner}\`: ${shown}${extra > 0 ? ` (+${extra} more)` : ''}`);
  }
  return lines.join('\n');
}

function uniqueSkippedTools(skipped: readonly ScanSkip[]): string[] {
  return [...new Set(skipped.map((s) => s.name))];
}

/**
 * Returns an "Architecture:" sub-line summarizing deterministic architecture
 * scanner violations, or `null` when none are present.
 */
function formatArchitectureCountsLine(comments: readonly PostedComment[]): string | null {
  let staticCount = 0;
  let semanticCount = 0;
  for (const c of comments) {
    if (c.source?.kind === 'scanner' && c.source.scanner === 'architecture') {
      staticCount += 1;
    } else if (c.category === 'architecture' && c.source?.kind !== 'scanner') {
      // Other scanners (such as `dependency-hygiene`) can carry category: 'architecture'
      // and already appear in the Security/Hygiene summary; never miscount them as semantic AI.
      semanticCount += 1;
    }
  }
  const total = staticCount + semanticCount;
  if (total === 0) return null;
  const noun = total === 1 ? 'finding' : 'findings';
  return `**Architecture:** ${total} ${noun} (${staticCount} static, ${semanticCount} semantic)`;
}
