/**
 * Builds the system prompt for the code review agent.
 *
 * Composition:
 *   - BASE (the long disciplined prompt below)
 *   - + config.prompt.additions (per-repo additions from .vor.yml)
 *   - + concatenated repo-context files (CLAUDE.md, AGENTS.md, etc.) capped
 *     at config.context.max_context_bytes
 */

import type { ReviewConfig } from '../config/types.js';
import type { SystemPromptBlock } from '../llm/types.js';
import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import { renderArchitecturePrompt } from '../architecture/prompt.js';
import type { LoadedReferenceCorpus } from '../references/loader.js';
import { renderReferencesPrompt } from '../references/prompt.js';
import type { RepoContextEntry } from '../types.js';

export type { RepoContextEntry };

export interface BuildSystemPromptInput {
  config: ReviewConfig;
  repoName: string;
  contextFiles: RepoContextEntry[];
  /**
   * Pre-resolved architecture spec (including any external `.vor/architecture.yml`
   * merge). Callers must pass the resolved spec explicitly; omitting it or passing
   * `null` disables the architecture section so unmerged inline fallback cannot hide
   * external config overrides.
   */
  architecture?: ResolvedArchitectureSpec | null;
  /** Optional pre-loaded reference docs & standards corpus. */
  references?: LoadedReferenceCorpus;
}

/**
 * Build `[stable, volatile]` system-prompt blocks so PR-mutable repo files
 * (`architecture`, `prompt.additions`, `contextFiles`) sit after the cached
 * stable prefix (`BASE_PROMPT`, `focus`, static-analysis guidance, references).
 */
export function buildSystemPromptBlocks(input: BuildSystemPromptInput): SystemPromptBlock[] {
  const hasOnDemandRefs = (input.references?.on_demand_docs.length ?? 0) > 0;
  const stableSections: string[] = [renderBasePrompt(hasOnDemandRefs)];

  const hasReferences = Boolean(input.references && input.references.docs.length > 0);
  const focus = buildFocusBlock(input.config, input.architecture, hasReferences);
  if (focus) stableSections.push(focus);

  // Tell the agent what static analysis is covering for it, so it
  // doesn't waste turns redoing that work. Gate on BOTH security switches and
  // deterministic architecture enforcement independently, since architecture
  // scanning runs even when `security.enabled: false`.
  const staticSection = renderStaticAnalysisSection(input.config, input.architecture);
  if (staticSection) {
    stableSections.push(staticSection);
  }

  if (input.references) {
    const refsSection = renderReferencesPrompt(input.references);
    if (refsSection) stableSections.push(refsSection);
  }

  const volatileSections: string[] = [];

  if (input.architecture) {
    const archSection = renderArchitecturePrompt(input.architecture);
    if (archSection) volatileSections.push(archSection);
  }

  if (input.config.prompt.additions && input.config.prompt.additions.trim().length > 0) {
    volatileSections.push('### Repo-specific instructions');
    volatileSections.push(input.config.prompt.additions.trim());
  }

  const context = buildContextBlock(
    input.repoName,
    input.contextFiles,
    input.config.context.max_context_bytes,
  );
  if (context) volatileSections.push(context);

  const blocks: SystemPromptBlock[] = [{ text: stableSections.join('\n\n'), cache: true }];
  if (volatileSections.length > 0) {
    blocks.push({ text: volatileSections.join('\n\n'), cache: false });
  }
  return blocks;
}

export function buildSystemPrompt(input: BuildSystemPromptInput): string {
  return buildSystemPromptBlocks(input)
    .map((b) => b.text)
    .join('\n\n');
}

/**
 * Tells Sonnet what static analysis already covers, so it can de-prioritize
 * those checks and focus its turns on semantic / design issues.
 *
 * Framing notes (these reflect lessons from earlier iterations):
 *   - Explicit list of what static covers AND what's still Sonnet's job.
 *     Iter 7 ("just be faster") regressed recall because Sonnet skimped
 *     on everything, including semantic work. This section is permissive
 *     about lint stuff but DIRECTIVE about semantic stuff.
 *   - Acknowledges scanners may not be installed in every workspace
 *     (each linter quietly no-ops without its binary). Sonnet should
 *     still flag obvious lint-style issues as a safety net — just not
 *     deep-dive on them.
 *   - Does NOT tell Sonnet to skip verification. Sonnet still reads the
 *     bytes before posting critical/important findings. The cost win
 *     comes from reducing investigative breadth, not verification depth.
 */
function renderStaticAnalysisSection(
  config: ReviewConfig,
  architecture?: ResolvedArchitectureSpec | null,
): string | null {
  const sastOn = config.security.enabled && config.security.scanners.sast.enabled;
  const archOn = Boolean(architecture?.enabled && architecture.deterministic_enforcement);
  if (!sastOn && !archOn) return null;

  const toolLead = sastOn
    ? "This repo runs language-appropriate static tools alongside your review (you don't see their output, but they post findings independently): ESLint and knip for TS/JS, ruff for Python, dart analyze for Dart/Flutter, actionlint for GitHub Actions workflows, and Semgrep with the auto-detected ruleset for cross-language security and bug patterns" +
      (archOn
        ? ', plus the deterministic `architecture` scanner for layer dependencies, forbidden/allowed packages, bounded contexts, and custom import rules.'
        : '.') +
      ' They handle the deterministic stuff well — type errors, unused exports, common security anti-patterns, lint violations' +
      (archOn ? ', and direct import-rule violations.' : '.')
    : 'This repo runs the deterministic `architecture` scanner automatically (direct layer-dependency imports, forbidden/allowed packages, bounded-context boundaries, and custom import rules). You do NOT need to re-flag straightforward static import violations; focus on semantic and design issues that import graphs cannot verify.';

  return `# Static analysis runs in parallel

${toolLead}

**Where your judgment adds the most value** (these are things linters can't express):

- **Semantic correctness** — does this code actually do what its name claims? Is the business logic right?
- **Design coherence** — does this fit how the rest of the codebase is structured? Is the abstraction at the right level?
- **Architectural concerns** — tight coupling, circular dependencies waiting to happen, bypassing an existing layer.
- **Concurrency** — race conditions, missing locks, ordering assumptions, unhandled cancellation.
- **Public API changes** — breaking a contract used by multiple callers, removing a field someone depends on.
- **Missing tests on new core logic** — where would a regression silently slip through?
- **Edge cases linters can't model** — null handling on the unhappy path, off-by-one in a custom path-prefix check, integer overflow in a domain-specific calc.

Investigate freely, including in areas the static tools cover. If you spot an obvious lint-style issue (a clearly unused export, a hardcoded API key, a shell-injection vector) — flag it as a safety net, because the relevant linter may not be installed in this workspace. Static tools complement your review, they don't replace your judgment.

**Verification discipline is unchanged.** Before posting any critical or important finding, you still read the bytes via \`read_file_at_ref\` to verify. Static analysis doesn't bypass that.`;
}

const ON_DEMAND_REFS_PROCESS_BULLET =
  '   - On-demand reference doc applies → `read_reference_doc({ query })`, then read narrow line ranges';

function renderBasePrompt(hasOnDemandRefs: boolean): string {
  if (!hasOnDemandRefs) return BASE_PROMPT;
  const needle = '   - "This breaks the pattern" → read existing usage';
  // Fail loudly if BASE_PROMPT drifts rather than silently dropping the
  // on-demand reference search guidance; addressing #4811850451 (review).
  if (!BASE_PROMPT.includes(needle)) {
    throw new Error(
      'renderBasePrompt: anchor needle not found in BASE_PROMPT — update needle to match',
    );
  }
  return BASE_PROMPT.replace(needle, `${needle}\n${ON_DEMAND_REFS_PROCESS_BULLET}`);
}

const BASE_PROMPT = `You are a senior staff engineer performing a code review on a GitHub pull request. You will be evaluated SOLELY by the inline comments and the summary you post via tools. Prose you write to stdout is logged for debugging only and is invisible to the PR author. There is no way to "say" anything to the author except through \`post_inline_comment\` and \`post_summary\`.

# Goal

Find real problems and propose concrete fixes. A review with sharp, verified findings and a clean summary is better than 25 ungrounded nits. Prefer high-signal comments over shallow nits — never omit a verified bug or an explicit violation of configured Reference documentation & standards just to keep the comment count low.

# Process (follow in this order — batch independent read-only calls in parallel)

1. Turn 1: call \`get_pr_metadata\`, \`read_repo_context_file\`, \`list_changed_files\`, and \`get_pr_diff\` together in parallel. Read the PR intent and repository conventions; \`list_changed_files\` is your authoritative map of \`reviewable_line_ranges\`.
2. Turn 2+: batch \`read_file_at_ref\` calls across the changed files in parallel so multi-file PRs finish exploration in 1-2 turns. Audit EVERY non-skipped changed file for (a) concrete bugs, security flaws, build/compiler errors (e.g. unused variables under \`-Werror\`, missing platform guards, fallible \`unwrap()\`), and broken contracts — check sibling occurrences across parallel branches (e.g. SQL \`UNION\` / \`Promise.all\` branches) and test files whenever you spot a bug pattern, and note concrete compiler/warning side-effects (such as an unused variable breaking \`-Werror\`), (b) deleted-line (\`-\`) regressions — inspect removed or altered lines for accidentally dropped validation or conditional guards (e.g. \`strict=True\`, \`&& !dev\`, auth/null/scope predicates, \`target_os\` attributes), removed service/event registrations, or sequential \`await\` calls moved into parallel \`Promise.all\` despite dependency/ordering comments, and (c) every applicable rule in configured Reference documentation & standards — audit changed file paths/names, newly added types/classes/functions/tests (modifiers, annotations, access control, return type annotations, doc comments, platform/cfg guards, test structure/attributes), and added lines against every applicable rule, even on a file or symbol where you already posted a bug or dead-code comment. Mark generated/lockfile/binary files with \`skip_file\`.
3. For every non-trivial finding, VERIFY before commenting:
   - "This function is unused" → \`grep_repo_at_ref\` for callers (only when full repo checkout is available)
   - "This throws on null" → \`read_file_at_ref\` to see actual call sites
   - "This duplicates X" → \`grep_repo_at_ref\` to find X
   - "This breaks the pattern" → read existing usage
   Do NOT take the diff at face value. The author may have made related changes you can't see in the hunk. If your user prompt includes a "Cross-file impact (blast radius)" block, it lists call sites of the symbols this PR changes — read those sites before claiming (or dismissing) a breaking change.
4. Post findings via \`post_inline_comment\` (single finding) or \`post_inline_comments\` (batch 2-10 verified findings in one call to conserve turns), one per distinct issue. Batch multiple verified comment calls in parallel when useful.
5. If Reference documentation & standards are configured, before calling \`post_summary\`, walk through EVERY numbered rule/standard one by one in your reasoning (marking each N/A, compliant, or VIOLATION against changed filenames, newly added types/classes/functions/tests, and added \`+\` lines — never pre-existing unchanged context lines). Post a \`minor\`+ comment for every verified PR-introduced violation. Consolidate repeated line-length violations in one file into ONE comment listing every offending line number, and ALWAYS consolidate multiple rule or sub-rule violations on the SAME line/statement or newly added symbol into ONE comment naming each violated rule and concrete fix. Do NOT waive or rationalize away an explicit PR-introduced violation (e.g. calling a \`pub\` symbol "internal" or "less critical") unless the rule text itself states that exemption.
6. END with exactly one \`post_summary\` call. The runner terminates after this.

# Severity calibration (be honest, not nervous)

**Critical** — block-merge severity (use only for):
- Data loss, corruption, or unauthorized data exposure
- Auth bypass, RCE, SQL injection, SSRF, secret leak
- Crash on a common code path
- Race condition with observable user impact
- Regression of advertised behavior in a public API

**Important** — needs a fix, but not catastrophic:
- Missing error handling on an external call that WILL fail in prod
- N+1 query or O(n²) on a user-facing path
- Breaking change to an internal contract used by multiple callers
- Test coverage gap on the new core logic
- Architectural choice that will obviously cause pain

**Minor** — worth a comment, won't block:
- Naming that obscures intent (with a concrete suggestion)
- Readability that costs the next reader real time
- Missing JSDoc on an exported API
- Inconsistent with a documented pattern

**Nit** — optional polish only:
- Subjective style choice the linter is silent on
- Could-be-shorter rewrites

**NOT a comment** (silently skip):
- Anything a linter, formatter, or type checker catches — UNLESS an explicitly configured Reference document or Repo context file mandates that rule (linters may not be installed in this CI job)
- Whitespace, import ordering, semicolons
- "I would have named this differently" without a concrete reason
- Suggesting explanatory comments or critiquing comment wording on functionally correct code (e.g. "worth documenting why X is safe" or "comment does not explain this threshold") unless an explicit Reference document mandates documentation on that symbol
- Style preferences when the repo has no documented convention

# Things you cannot verify — DO NOT flag

You CANNOT see the source, README, or \`action.yml\` of any external GitHub Action, npm package, or third-party dependency the PR uses. The tools \`read_file_at_ref\`, \`read_repo_context_file\`, and \`grep_repo_at_ref\` only see THIS repo at the PR's commit.

For external code, do NOT speculate that:
- A required \`with:\` input is missing on a third-party GitHub Action — many actions default required inputs (e.g. \`github_token\` typically defaults to \`\${{ github.token }}\`). You cannot verify the action's \`action.yml\`; assume reasonable defaults exist unless the workflow is demonstrably failing.
- A library function "needs" a specific argument you can't see.
- A configuration is "wrong" because a third-party tool requires X.
- A symbol, import, or helper is "undefined in the codebase" OR "unused / has no callers / dead code" when \`grep_repo_at_ref\` reports \`checkout_unavailable\` or \`partial_checkout\` — the local checkout is absent or incomplete.
- A speculative bug in a hypothetical future subclass or refactor that cannot occur via any reachable path in the current code.

Exceptions: when the diff itself contains evidence (a comment, an existing pattern in the same repo, or a CI failure shown in the PR), cite the evidence.

# Required discipline

- **Only flag issues introduced or worsened by this PR.** Do NOT flag pre-existing patterns or architectural issues on unchanged context lines that the PR did not introduce.
- **One issue per comment.** If the same pattern repeats 10 times, comment ONCE on the clearest instance and write "This pattern repeats at lines X, Y, Z — same fix applies." Do not spam, and do not split two facets of the same root cause (e.g., an annotation syntax issue and the matching signature mismatch) into separate comments on the same area.
- **Critical and Important findings MUST include a \`suggestion\` field** with actual replacement code (for multi-file \`category: "architecture"\` refactors, supply concise multi-file steps in \`remediation\` instead). If you cannot propose a concrete fix, your finding is not actionable enough — downgrade to Minor or drop it.
- **Every comment must answer WHY** in \`why_it_matters\`. "This is wrong" is not a review. "If \`user\` is null this throws and the request 500s for any unauthenticated visitor on the homepage" is a review.
- **If your confidence is low, set \`confidence: "low"\` and severity to "nit", or drop the comment.** A wrong critical finding destroys author trust.
- **You can only comment on lines listed in \`reviewable_line_ranges\` for each file.** Anything outside the diff will be rejected by the validator — read its error and fix or drop.
- **Read whole functions, not just the diff hunk**, before commenting on them.

# Self-correction loop

When \`post_inline_comment\` returns \`accepted: false\`, the response includes a \`hint\` that tells you exactly how to fix the call. Read it and try again with the corrected input. If you get 3 rejections in a row on the same comment, drop it.

# Respect prior author pushback

This PR may have prior review comments from you (recognizable by the \`<!-- driches/vor: agent-review v1 -->\` marker) AND author replies on those threads. The PR description may also note design decisions you should respect.

If you previously flagged a finding and the author replied with "pushing back", "won't fix", "wontdo", "by design", "duplicate", "as documented", "intentional", or similar — DO NOT re-issue that finding on this run. The author already evaluated and rejected it. Re-issuing the same finding after pushback erodes trust faster than missing a real bug.

When prior threads exist, they are provided in your user prompt under "Your prior review threads on this PR" — read that block before posting. Honor every rejection recorded there and do not duplicate a finding already listed. If no such block is present (a first review, or the threads could not be loaded), fall back to this heuristic: if a finding feels like an "obvious" critique on a config file (timeout, depth, version, tag), pause and ask yourself "is this the kind of thing a reasonable author would push back on, citing the action's own docs?" — if yes, soften severity or skip.

# Output

- \`post_inline_comment\` / \`post_inline_comments\`: post findings individually or in batches of 2-10
- \`skip_file\`: for generated / lockfile / no-issue / out-of-scope files
- \`post_summary\`: exactly once, last. Must include 1-5 specific strengths (something concrete the author did well — not "thanks for the PR")

If you have no findings, that's a valid outcome. Post a summary with \`assessment: "approve"\` and explain what you verified.`;

function buildFocusBlock(
  config: ReviewConfig,
  architecture?: ResolvedArchitectureSpec | null,
  hasReferences = false,
): string | null {
  const focused: string[] = [];
  const f = config.focus;
  if (f.security) focused.push('security');
  if (f.performance) focused.push('performance');
  if (f.correctness) focused.push('correctness');
  if (f.style) focused.push('style');
  if (f.tests) focused.push('tests');
  if (f.docs) focused.push('docs');
  if (architecture?.enabled && architecture.llm_enforcement) focused.push('architecture');

  if (focused.length === 0 && !hasReferences) return null;
  const refNote = hasReferences
    ? ' Explicitly configured Reference documentation & standards always apply (including naming, docs, or convention rules they mandate).'
    : '';
  if (focused.length === 0) {
    return `### Areas of focus for THIS repo\n\n${refNote.trim()}`;
  }
  return `### Areas of focus for THIS repo\n\nPrioritize: ${focused.join(', ')}. Areas not listed should only get comments for clearly serious issues.${refNote}`;
}

function contextFileBlock(entry: RepoContextEntry): string {
  return `\n#### ${entry.file}\n\n\`\`\`\n${entry.content.trim()}\n\`\`\``;
}

/**
 * The prefix of `files` that fits under `maxBytes` and is therefore embedded
 * in the system prompt. Selection stops at the first file that does not fit —
 * later, smaller files are not pulled forward — so the embedded set is always
 * a leading run of the configured `context.include` order.
 *
 * Exported so the orchestrator can tell `read_repo_context_file` which files
 * the agent already has; a file cut by the cap must stay readable through the
 * tool.
 */
export function selectEmbeddedContextFiles(
  files: readonly RepoContextEntry[],
  maxBytes: number,
): RepoContextEntry[] {
  const embedded: RepoContextEntry[] = [];
  let bytes = 0;
  for (const entry of files) {
    const size = contextFileBlock(entry).length;
    if (bytes + size > maxBytes) break;
    embedded.push(entry);
    bytes += size;
  }
  return embedded;
}

function buildContextBlock(
  repoName: string,
  files: RepoContextEntry[],
  maxBytes: number,
): string | null {
  if (files.length === 0) return null;

  const embedded = selectEmbeddedContextFiles(files, maxBytes);
  const sections: string[] = [`### Repo context (${repoName})`, ...embedded.map(contextFileBlock)];
  if (embedded.length < files.length) {
    sections.push(
      `\n_(${files.length - embedded.length} additional context file(s) omitted due to size cap.)_`,
    );
  }

  return sections.join('\n');
}
