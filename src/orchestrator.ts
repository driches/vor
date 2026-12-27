/**
 * Top-level flow: fetch PR → load config + context → run agent → post review.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runAgent } from './agent/runner.js';
import { buildAgentScopeNotice, scopePrContextForAgent } from './agent/pr-scope.js';
import { computeBlastRadius, type BlastRadiusMap } from './context/blast-radius.js';
import { createRunContext } from './agent/run-context.js';
import {
  buildSystemPromptBlocks,
  selectEmbeddedContextFiles,
  type RepoContextEntry,
} from './agent/system-prompt.js';
import { buildUserPrompt } from './agent/user-prompt.js';
import { loadConfigWithRawFromString, type LoadedConfigWithRaw } from './config/loader.js';
import { DEFAULT_CONFIG, OLLAMA_DEFAULT_BUDGET } from './config/defaults.js';
import type { ReviewConfig } from './config/types.js';
import type { Octokit } from '@octokit/rest';
import { createOctokit } from './github/client.js';
import { FileReader } from './github/file-reader.js';
import { fetchPRContext } from './github/pr-context.js';
import { dismissPriorAgentReviews } from './github/prior-reviews.js';
import { fetchPriorReviewThreads, type PriorReviewThread } from './github/prior-review-threads.js';
import { postReview } from './github/review-poster.js';
import {
  inferProviderFromModel,
  type LLMProvider,
  type OllamaCompleteOptions,
  type ProviderId,
} from './llm/index.js';
import {
  isOllamaCloudUrl,
  normalizeOllamaBaseUrl,
  resolveOllamaBaseUrl,
} from './llm/ollama-provider.js';
import { ReviewAggregator } from './output/aggregator.js';
import { logDryRunReview } from './output/dry-run-logger.js';
import { filterComments } from './output/filter.js';
import { renderSummary } from './output/formatter.js';
import { scanFindingToPostedComment } from './scanners/adapter.js';
import { InMemoryScanCache, NoopScanCache } from './scanners/cache.js';
import { dedupKeptScannerComments, dedupKeptScannerCommentsDetailed } from './scanners/dedup.js';
import { IgnoreList } from './scanners/ignore-list.js';
import { buildEnabledScanners } from './scanners/registry.js';
import { createArchitectureScanner } from './scanners/architecture.js';
import {
  resolveEffectiveArchitectureConfig,
  type RawInlineArchitectureHints,
} from './architecture/loader.js';
import { resolveArchitectureSpec } from './architecture/presets.js';
import { loadReferences, type LoadedReferenceCorpus } from './references/loader.js';
import { sha256Hex } from './references/cache.js';
import { runScanners } from './scanners/runner.js';
import type { ScanFinding, ScannerDeps } from './scanners/types.js';
import { validateScanFinding } from './scanners/validate.js';
import { SEVERITY_RANK } from './types.js';
import type {
  ChangedFile,
  OrchestratorTelemetry,
  PostedComment,
  RunAgentResult,
  ScannerId,
  Severity,
  SummaryOnlyFinding,
} from './types.js';
import { registerSecret } from './util/secrets.js';
import { logger } from './util/logger.js';

/**
 * Map each ScannerId to the snake_case key the config schema uses for its
 * sub-config (so per-scanner `min_severity` can be read without ad-hoc string
 * replacement at call sites).
 */
const SCANNER_CONFIG_KEY = {
  'dependency-cve': 'dependency_cve',
  secrets: 'secrets',
  sast: 'sast',
  'container-cve': 'container_cve',
  'coverage-delta': 'coverage_delta',
  debris: 'debris',
  'migration-safety': 'migration_safety',
  'dependency-hygiene': 'dependency_hygiene',
  conventions: 'conventions',
  'image-ocr': 'image_ocr',
} as const satisfies Record<Exclude<ScannerId, 'architecture'>, string>;

/**
 * Resolve the configured per-scanner `min_severity`, if any. Returns
 * `undefined` when the operator hasn't set it (the global `severity.floor`
 * is the only gate in that case). Architecture findings are governed by their
 * own layer/rule severities plus the global floor.
 */
function scannerMinSeverity(id: ScannerId, cfg: ReviewConfig): Severity | undefined {
  if (id === 'architecture') return undefined;
  const key = SCANNER_CONFIG_KEY[id];
  return cfg.security.scanners[key].min_severity;
}

function isUnanchoredRenameArchitectureFinding(
  finding: ScanFinding,
  file: ChangedFile | undefined,
): boolean {
  return (
    finding.scanner === 'architecture' &&
    file !== undefined &&
    !file.is_binary &&
    file.status === 'renamed'
  );
}

function filterScannerFindingsForPrompt(
  findings: readonly ScanFinding[],
  config: ReviewConfig,
  changedFiles: readonly ChangedFile[],
): ScanFinding[] {
  const changedFilesMap = new Map(changedFiles.map((f) => [f.path, f]));
  return findings.filter((finding) => {
    if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[config.severity.floor]) {
      return false;
    }
    const scannerFloor = scannerMinSeverity(finding.scanner, config);
    if (
      scannerFloor !== undefined &&
      SEVERITY_RANK[finding.severity] < SEVERITY_RANK[scannerFloor]
    ) {
      return false;
    }
    const file = changedFilesMap.get(finding.file_path);
    if (validateScanFinding(finding, { changedFiles: changedFilesMap }).ok) {
      return true;
    }
    // Pure cross-boundary PR renames have empty `reviewable_lines`; still pass them
    // into the agent prompt and summary reporting instead of silently dropping them;
    // addressing #4819240461 (review).
    return isUnanchoredRenameArchitectureFinding(finding, file);
  });
}

export interface OrchestratorInput {
  owner: string;
  repo: string;
  pull_number: number;
  anthropic_api_key: string;
  /** OpenAI API key. Empty string when not configured (fork-PR / Claude-only setups). */
  openai_api_key: string;
  /** Ollama Cloud API key. Empty string for local Ollama daemons or unconfigured setups. */
  ollama_api_key?: string;
  /** Optional Ollama host / base URL override (local or cloud). */
  ollama_host?: string;
  github_token: string;
  model_override?: string;
  /**
   * Explicit provider routing override sourced from action.yml's `provider`
   * input (env var `INPUT_PROVIDER`). Flat to match `model_override` — each
   * has independent provenance from the action inputs.
   */
  provider_override?: ProviderId;
  max_turns_override?: number;
  config_path: string;
  /**
   * Optional directory used for the local filesystem config fallback when
   * `config_path` is not present on the PR HEAD. Interactive PR reviews run
   * scanners in an isolated temp dir (`workspace_dir`), so this preserves
   * explicit local `--config` files without trusting PR code.
   * addressing #5063177107 (Codex review).
   */
  config_fallback_dir?: string;
  dry_run: boolean;
  workspace_dir: string;
  /**
   * Optional cancellation signal forwarded from interactive callers (such as
   * `vor tui` shutdown) so in-flight agent turns and scanners abort cleanly.
   * addressing #5063266788 (Codex review).
   */
  signal?: AbortSignal;
  /**
   * Whether scanners that execute binaries or load contributor-controlled
   * configs from `workspace_dir` (`sast`, `coverage-delta`) may run. Defaults
   * to `true` for trusted environments (GitHub Actions, local working-tree
   * reviews); interactive PR review sets this to `false` unless explicitly opted
   * into via `--trust-pr-code`. addressing #5062882280 (Codex review).
   */
  allow_workspace_execution?: boolean;
  /**
   * When `false`, force-disable code-executing scanners (`sast`,
   * `coverage_delta`) regardless of `.vor.yml` / `config_yaml`. Used for
   * untrusted client-supplied diffs over MCP (addressing #5066704996).
   */
  allow_exec_scanners?: boolean;
  /**
   * Optional override forwarded to `runAgent`. Production omits this and the
   * runner uses the real `createProvider`. The eval harness
   * (`scripts/eval/orchestrator-adapter.ts`) passes a stub here so it can
   * script per-turn provider responses without mocking `@anthropic-ai/sdk`
   * or `openai` at module scope. See `RunAgentInput.providerFactory`.
   */
  providerFactory?: (input: {
    modelId: string;
    apiKey: string;
    providerHint?: ProviderId;
    ollama?: OllamaCompleteOptions;
  }) => LLMProvider;
  /**
   * Optional override for Octokit instantiation. Production omits this and
   * `createOctokit` is used against the real GitHub API. The local-review
   * CLI (`scripts/local-review.ts`) injects a git-backed FakeOctokit here
   * so the same `runOrchestrator` path runs against the user's working
   * copy with no GitHub round-trip. Same shape as `providerFactory`.
   */
  octokitFactory?: (opts: { auth: string }) => Octokit;
  /**
   * Optional override for the GitHub client used to fetch cross-repository
   * `github:` reference sources. When omitted, `runOrchestrator` reuses the
   * primary `octokit` client (the default for GitHub Actions). Local reviews
   * inject a real `createOctokit` when `GITHUB_TOKEN` is set, or return `null`
   * when unauthenticated so cross-repo sources never hit the local FakeOctokit.
   */
  referenceOctokitFactory?: (opts: { auth: string }) => Octokit | null;
}

export interface OrchestratorOutput {
  review_id?: number;
  comment_count: number;
  ended: string;
  turns: number;
  cost_usd: number;
  dry_run: boolean;
  /**
   * The kept inline comments after filtering / aggregation / dedup. Populated
   * on every code-path that actually produced a review (live post + dry run).
   * Empty on early-exit paths (draft PR, missing API key, etc.).
   *
   * Exposed so eval harnesses can score the post-filter findings against a
   * ground-truth set without needing a side channel into the aggregator.
   */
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
  /**
   * Additive token, prompt-cache, cost, and tool-call telemetry populated on
   * completed review runs (both live post and dry run).
   */
  telemetry?: OrchestratorTelemetry;
}

/** Runtime-validate a `provider_override` string from an untrusted source
 *  (env var, action input, programmatic caller). The `ProviderId` TS type
 *  doesn't survive across the `as ProviderId | undefined` cast in `index.ts`,
 *  so a typo like `open-ai` or `claude` would otherwise reach the
 *  key-selection short-circuit and produce a misleading
 *  `skipped_no_key_<typo>` outcome instead of failing fast.
 *  (Codex P2 #3300632002.)
 */
function assertValidProviderOverride(
  value: string | undefined,
): asserts value is ProviderId | undefined {
  if (value === undefined || value === 'anthropic' || value === 'openai' || value === 'ollama') {
    return;
  }
  throw new Error(
    `Invalid provider_override "${value}". Must be "anthropic", "openai", or "ollama" (or omit to infer from model id).`,
  );
}

export async function runOrchestrator(input: OrchestratorInput): Promise<OrchestratorOutput> {
  // Validate provider_override BEFORE anything else so a typo fails fast
  // with a clear annotation instead of silently skipping the review with a
  // synthetic ended_reason. Catches both env-var typos (INPUT_PROVIDER set
  // to 'open-ai') and programmatic test mistakes that bypass the TS type.
  assertValidProviderOverride(input.provider_override);

  // Skip empty keys to avoid emitting empty `::add-mask::` lines in CI.
  // `registerSecret` self-guards (length >= 8) but `logger.setSecret` does not
  // — passing an empty string produces a visible `::add-mask::` workflow
  // command in the GitHub Actions log. The OpenAI key is empty in
  // Anthropic-only setups (and vice versa), so we gate both calls per key.
  registerSecret(input.github_token);
  await logger.setSecret(input.github_token);
  if (input.anthropic_api_key) {
    registerSecret(input.anthropic_api_key);
    await logger.setSecret(input.anthropic_api_key);
  }
  if (input.openai_api_key) {
    registerSecret(input.openai_api_key);
    await logger.setSecret(input.openai_api_key);
  }
  if (input.ollama_api_key) {
    registerSecret(input.ollama_api_key);
    await logger.setSecret(input.ollama_api_key);
  }

  await logger.info(
    `Starting code review for ${input.owner}/${input.repo}#${input.pull_number}` +
      (input.dry_run ? ' (DRY RUN)' : ''),
  );

  const octokit = (input.octokitFactory ?? createOctokit)({
    auth: input.github_token,
  });

  // Fetch PR metadata + files + diff
  const prContext = await fetchPRContext(octokit, {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.pull_number,
  });
  await logger.info(
    `Loaded PR: "${prContext.metadata.title}" by @${prContext.metadata.author} ` +
      `(${prContext.files.length} files, +${prContext.metadata.additions}/-${prContext.metadata.deletions})`,
  );

  if (prContext.metadata.draft) {
    await logger.notice('PR is in draft state. Skipping review (set ready-for-review to trigger).');
    return {
      comment_count: 0,
      ended: 'skipped_draft',
      turns: 0,
      cost_usd: 0,
      dry_run: input.dry_run,
      kept_comments: [],
    };
  }

  // Load .vor.yml from the PR HEAD
  const fileReader = new FileReader(octokit);
  const { config, raw: rawConfig } = await loadConfig(
    input,
    fileReader,
    prContext.metadata.head_sha,
  );
  if (input.model_override) config.model = input.model_override;
  if (input.max_turns_override) config.max_turns = input.max_turns_override;
  // Note: we deliberately do NOT mutate `config.provider = input.provider_override`
  // here. The precedence chain below handles override-wins-over-config; mutating
  // would also make any post-resolution reader of `config.provider` see the
  // override value rather than what the operator's `.vor.yml` actually
  // contained, which would be a silent source of confusion. PR #20 self-review
  // minor #3300684743.

  // Resolve the provider AFTER config is finalized so we know which API key
  // matters. Precedence: input.provider_override > config.provider > inferred
  // from model id. inferProviderFromModel throws on an unknown model prefix —
  // that surfaces as an orchestrator failure, which is the right loud signal.
  const resolvedProvider: ProviderId =
    input.provider_override ?? config.provider ?? inferProviderFromModel(config.model);
  const rawOllamaApiKey = input.ollama_api_key?.trim() ?? '';
  const trustedOllamaHost =
    input.ollama_host?.trim() || process.env.OLLAMA_HOST?.trim() || undefined;
  const ollamaBaseUrl =
    resolvedProvider === 'ollama'
      ? resolveOllamaBaseUrl({
          baseUrl: input.ollama_host ?? config.providers.ollama?.base_url,
          cloud: config.providers.ollama?.cloud,
          envHost: process.env.OLLAMA_HOST?.trim() || undefined,
          apiKey: rawOllamaApiKey,
        })
      : undefined;
  // Never forward the operator's OLLAMA_API_KEY to an untrusted URL supplied
  // via PR `.vor.yml` or MCP `config_yaml`. Only Ollama Cloud or an operator-
  // supplied host (`input.ollama_host` / `OLLAMA_HOST`) may receive the key.
  let trustedOllamaDestination = false;
  if (ollamaBaseUrl !== undefined) {
    if (isOllamaCloudUrl(ollamaBaseUrl)) {
      trustedOllamaDestination = true;
    } else if (trustedOllamaHost !== undefined) {
      try {
        trustedOllamaDestination = normalizeOllamaBaseUrl(trustedOllamaHost) === ollamaBaseUrl;
      } catch {
        trustedOllamaDestination = false;
      }
    }
  }
  let ollamaApiKey = rawOllamaApiKey;
  if (resolvedProvider === 'ollama' && rawOllamaApiKey && !trustedOllamaDestination) {
    await logger.warn(
      `Withholding OLLAMA_API_KEY for untrusted Ollama base URL "${ollamaBaseUrl}". ` +
        `Use ollama_host / OLLAMA_HOST to trust a custom credential-bearing endpoint.`,
    );
    ollamaApiKey = '';
  }
  const ollamaRequiresKey =
    resolvedProvider === 'ollama' &&
    (config.providers.ollama?.cloud === true ||
      (ollamaBaseUrl !== undefined && isOllamaCloudUrl(ollamaBaseUrl)));
  const apiKey =
    resolvedProvider === 'anthropic'
      ? input.anthropic_api_key
      : resolvedProvider === 'openai'
        ? input.openai_api_key
        : ollamaApiKey;

  // Fork-PR safety: a PR opened from a fork doesn't see the upstream secrets,
  // so the resolved-provider's API key is empty. Local Ollama requires no key;
  // Ollama Cloud (`cloud: true` or `https://ollama.com`) requires `OLLAMA_API_KEY`.
  if (!apiKey && (resolvedProvider !== 'ollama' || ollamaRequiresKey)) {
    await logger.notice(
      `No API key set for provider ${resolvedProvider} (model ${config.model}). ` +
        `Skipping review (this is expected on PRs from forks unless you have ` +
        `configured pull_request_target with explicit security review).`,
    );
    return {
      comment_count: 0,
      ended: `skipped_no_key_${resolvedProvider}`,
      turns: 0,
      cost_usd: 0,
      dry_run: input.dry_run,
      kept_comments: [],
    };
  }

  await logger.info(
    `Config: model=${config.model}, provider=${resolvedProvider}, max_turns=${config.max_turns}, ` +
      `severity_floor=${config.severity.floor}, sticky=${config.review.sticky}, ` +
      `event=${config.review.event}` +
      (ollamaBaseUrl !== undefined ? `, ollama_url=${ollamaBaseUrl}` : ''),
  );

  // Resolve optional external architecture config (.vor/architecture.yml) when enabled.
  const effectiveArchConfig = await resolveEffectiveArchitectureConfig(config.architecture, {
    fileReader,
    owner: input.owner,
    repo: input.repo,
    ref: prContext.metadata.head_sha,
    workspaceDir: input.workspace_dir,
    ...(rawConfig.architecture
      ? {
          rawInline: {
            severity: rawConfig.architecture.severity,
            llm_enforcement: rawConfig.architecture.llm_enforcement,
            deterministic_enforcement: rawConfig.architecture.deterministic_enforcement,
            ignore_tests: rawConfig.architecture.ignore_tests,
          } satisfies RawInlineArchitectureHints,
        }
      : {}),
  });
  const archSpec = effectiveArchConfig.enabled
    ? resolveArchitectureSpec(effectiveArchConfig)
    : undefined;

  // Load and cache configured reference documentation & engineering standards.
  let referenceCorpus: LoadedReferenceCorpus | undefined;
  const referenceWarnings: string[] = [];
  if (config.references.enabled && config.references.sources.length > 0) {
    try {
      // Explicit `Octokit | null` preserves the contract that `null` from an
      // unauthenticated local review disables cross-repo `github:` fetches
      // rather than falling back to the local FakeOctokit.
      const referenceOctokit: Octokit | null = input.referenceOctokitFactory
        ? input.referenceOctokitFactory({ auth: input.github_token })
        : octokit;
      referenceCorpus = await loadReferences({
        config: config.references,
        owner: input.owner,
        repo: input.repo,
        ref: prContext.metadata.head_sha,
        workspaceDir: input.workspace_dir,
        fileReader,
        octokit,
        githubOctokit: referenceOctokit,
        changedFiles: prContext.files.map((f) => f.path),
      });
      referenceWarnings.push(...referenceCorpus.warnings);
      for (const w of referenceCorpus.warnings) {
        await logger.warn(`References: ${w}`);
      }
      await logger.info(
        `Loaded ${referenceCorpus.docs.length} reference doc(s) ` +
          `(${referenceCorpus.inline_docs.length} inline / ${referenceCorpus.total_inline_bytes} bytes, ` +
          `${referenceCorpus.on_demand_docs.length} on-demand, ` +
          `cache hit=${referenceCorpus.cache_stats.hits} revalidated=${referenceCorpus.cache_stats.revalidated} ` +
          `miss=${referenceCorpus.cache_stats.misses} stale=${referenceCorpus.cache_stats.stale_fallbacks}, ` +
          `digest=${referenceCorpus.corpus_digest.slice(0, 12)}, prompt_digest=${(referenceCorpus.prompt_digest ?? referenceCorpus.corpus_digest).slice(0, 12)})`,
      );
    } catch (err) {
      referenceCorpus = undefined;
      const errMsg = `Failed to load reference documentation: ${(err as Error).message}.`;
      referenceWarnings.push(errMsg);
      await logger.warn(`${errMsg} Continuing without references.`);
    }
  }

  // Load repo context files
  const contextFiles = await loadRepoContextFiles(
    fileReader,
    input.owner,
    input.repo,
    prContext.metadata.head_sha,
    config.context.include,
  );

  const systemPrompt = buildSystemPromptBlocks({
    config,
    repoName: `${input.owner}/${input.repo}`,
    contextFiles,
    architecture: archSpec ?? null,
    ...(referenceCorpus ? { references: referenceCorpus } : {}),
  });
  // Same selection buildSystemPrompt just made. The agent's context tool uses
  // it to avoid returning a second copy of a file the system prompt carries.
  const embeddedContextFiles = new Set(
    selectEmbeddedContextFiles(contextFiles, config.context.max_context_bytes).map((e) => e.file),
  );
  const agentScope = scopePrContextForAgent(prContext, config.exclude);
  if (agentScope.unreviewedPaths.length > 0) {
    await logger.info(
      `Agent scope: ${agentScope.prContext.files.length}/${prContext.files.length} file(s) visible to LLM; ` +
        `${agentScope.unreviewedPaths.length} path(s) skipped by deterministic scope gates.`,
    );
  }

  const scopeNotice = buildAgentScopeNotice(agentScope.unreviewedPaths);

  // Fold the agent's own prior review threads (findings it posted on earlier
  // commits + author replies) into the user prompt so it dedups against itself
  // and honors pushback deterministically, instead of guessing via the
  // system-prompt heuristic. Best-effort: a fetch failure degrades to no
  // threads rather than failing the review. Skipped when there are no
  // LLM-scoped files (the agent won't run) to avoid the extra API calls.
  let priorThreads: PriorReviewThread[] = [];
  if (agentScope.prContext.files.length > 0) {
    try {
      priorThreads = await fetchPriorReviewThreads(octokit, {
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pull_number,
      });
      if (priorThreads.length > 0) {
        await logger.info(
          `Loaded ${priorThreads.length} prior agent review thread(s) to fold into the agent prompt.`,
        );
      }
    } catch (err) {
      await logger.warn(
        `Failed to load prior review threads: ${(err as Error).message}. Proceeding without them.`,
      );
    }
  }

  // Filter the prior-thread dedup block to findings that will still be backed
  // by an active review after this run. A finding loses its active (blocking)
  // backing when:
  //   - its review is ALREADY dismissed (a prior sticky run superseded it), or
  //   - the sticky step will dismiss it this run (sticky on + the review is
  //     CHANGES_REQUESTED/APPROVED).
  // For those, blanket-suppression ("don't re-post") would silently drop a
  // still-valid finding. We keep such a thread ONLY when the author actually
  // REJECTED it (has_pushback) — honoring pushback. A thread with no reply, or
  // only an acknowledgement like "good catch" / "fixed in next push", is
  // dropped so the agent re-evaluates and re-raises if the issue persists;
  // otherwise an unresolved blocking finding could vanish when its review is
  // dismissed. Threads still backed by an active review (e.g. the default
  // COMMENT event, never dismissed) are kept in full. addressing #58 (Codex
  // P1 reviews).
  const promptThreads = priorThreads.filter((t) => {
    const losesBacking = t.already_dismissed || (config.review.sticky && t.from_dismissable_review);
    return !losesBacking || t.has_pushback;
  });

  // Deterministic cross-file impact pre-pass: for each public symbol the PR
  // changes, find references elsewhere in the checkout so the agent reviews
  // call-site compatibility proactively (breaking-change / missed-call-site
  // detection) instead of only when it thinks to grep. Best-effort: a failure
  // (e.g. no git in the workspace) degrades to no map rather than failing the
  // review, mirroring the prior-threads fetch above. Skipped when there are no
  // LLM-scoped files (the agent won't run) or when disabled in config.
  let blastRadius: BlastRadiusMap | undefined;
  if (config.context.blast_radius.enabled && agentScope.prContext.files.length > 0) {
    try {
      blastRadius = await computeBlastRadius({
        changedFiles: agentScope.prContext.files,
        workspaceDir: input.workspace_dir,
        maxSymbols: config.context.blast_radius.max_symbols,
        maxRefsPerSymbol: config.context.blast_radius.max_refs_per_symbol,
      });
      if (blastRadius.entries.length > 0) {
        await logger.info(
          `Blast radius: ${blastRadius.entries.length} changed symbol(s) referenced elsewhere in the repo.`,
        );
      }
    } catch (err) {
      await logger.warn(
        `Failed to compute blast radius: ${(err as Error).message}. Proceeding without it.`,
      );
    }
  }

  // The user prompt is FINALIZED below, after deciding whether to inject
  // scanner findings. If the experimental flag is OFF we use the empty-
  // findings form immediately (current behavior). If ON we wait for the
  // scanners to settle and rebuild with their output. Prior threads are
  // injected on every path (independent of the scanner-findings flag).
  const buildPrompt = (findings: ReadonlyArray<ScanFinding> = []): string => {
    const base = buildUserPrompt({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.pull_number,
      // No max_prior_threads override: prior threads are agent CONTEXT, not
      // posted output, so they shouldn't borrow severity.max_comments_total
      // (a user lowering that cap to reduce posted noise must not also lose
      // pushback context). Falls through to the renderer's own default cap.
      ...(promptThreads.length > 0 ? { prior_threads: promptThreads } : {}),
      ...(blastRadius && blastRadius.entries.length > 0 ? { blast_radius: blastRadius } : {}),
      ...((referenceCorpus?.on_demand_docs.length ?? 0) > 0
        ? { has_on_demand_references: true }
        : {}),
      ...((referenceCorpus?.docs.length ?? 0) > 0 ? { has_references: true } : {}),
      ...(findings.length > 0
        ? {
            scanner_findings: findings,
            // Share the post-filter cap with the prompt so we don't render
            // a 1000-entry coverage-delta list the orchestrator would
            // truncate anyway. Codex P2 #3311267539.
            max_scanner_findings: config.severity.max_comments_total,
          }
        : {}),
    });
    return scopeNotice ? `${scopeNotice}\n\n${base}` : base;
  };
  let userPrompt = buildPrompt();

  // Load the security ignore list at HEAD. Always returns a usable instance —
  // malformed YAML / missing file degrades to an empty list inside .load().
  const ignoreList = await IgnoreList.load(fileReader, {
    owner: input.owner,
    repo: input.repo,
    ref: prContext.metadata.head_sha,
    path: config.security.ignore_file,
  });

  // Build aggregator + scanner pipeline. The agent and scanners share the
  // same aggregator so the filter pipeline applies uniformly to both.
  const aggregator = new ReviewAggregator();
  const disableExecScanners =
    input.allow_workspace_execution === false || input.allow_exec_scanners === false;
  const untrustedSkippedScanners: Array<{ name: string; reason: string }> = [];
  // Copy rather than mutate `config.security` because `loadConfig` can return
  // `DEFAULT_CONFIG` by reference when no `.vor.yml` is found.
  let effectiveSecurityConfig = config.security;
  if (disableExecScanners) {
    // `sast` spawns workspace-local binaries and loads contributor JS/TS/Python
    // configs; `coverage-delta` executes test runners in `workspace_dir`.
    // Disable both when PR checkout trust is not granted or MCP disallows exec.
    // addressing #5062882280, #5066704996 (Codex review).
    const disableSast = config.security.enabled && config.security.scanners.sast.enabled;
    const disableCoverage =
      config.security.enabled && config.security.scanners.coverage_delta.enabled;
    if (disableSast || disableCoverage) {
      effectiveSecurityConfig = {
        ...config.security,
        scanners: {
          ...config.security.scanners,
          sast: { ...config.security.scanners.sast, enabled: false },
          coverage_delta: { ...config.security.scanners.coverage_delta, enabled: false },
        },
      };
      const reason =
        input.allow_workspace_execution === false
          ? 'disabled in untrusted PR mode (pass --trust-pr-code to enable)'
          : 'disabled because allow_exec_scanners is false';
      if (disableSast) untrustedSkippedScanners.push({ name: 'sast', reason });
      if (disableCoverage) untrustedSkippedScanners.push({ name: 'coverage-delta', reason });
      await logger.notice(
        `Skipping checkout-executing scanner(s) (${untrustedSkippedScanners.map((s) => s.name).join(', ')}): ${reason}.`,
      );
    }
  }
  const scanners = buildEnabledScanners(effectiveSecurityConfig);
  const archScanner =
    archSpec && archSpec.deterministic_enforcement ? createArchitectureScanner(archSpec) : null;
  // Top-level scanner-side abort controller. Held outside ScannerDeps so we
  // can fire it from the agent-failure branch below: when the agent rejects,
  // we re-throw its error and would otherwise leak in-flight scanner network
  // calls (OSV requests, GitHub Contents reads) as detached tasks until
  // their per-request timeouts elapse. This signal is OR-ed with the
  // per-scanner timeout inside the runner so either side can fire cancellation.
  // Operators wanting a hard top-level deadline can wire one in by `abort()`-ing
  // this controller from a custom timer (v2 work).
  const orchestratorAbort = new AbortController();
  const onExternalAbort = () => {
    orchestratorAbort.abort();
  };
  if (input.signal?.aborted) {
    orchestratorAbort.abort();
  } else {
    input.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const scannerDeps: ScannerDeps = {
    octokit,
    owner: input.owner,
    repo: input.repo,
    pull_number: input.pull_number,
    head_sha: prContext.metadata.head_sha,
    changedFiles: prContext.files,
    contextFiles,
    diff: prContext.diff,
    workspaceDir: input.workspace_dir,
    // Honor `security.cache.enabled`: when false, hand out a no-op cache so
    // OSV/lockfile lookups are NOT deduped within a single run. Default is
    // true (caching on); operators who explicitly opt out for debugging or
    // forced refresh get the behavior they configured.
    cache: effectiveSecurityConfig.cache.enabled ? new InMemoryScanCache() : new NoopScanCache(),
    ignoreList,
    fileReader,
    config: effectiveSecurityConfig,
    signal: orchestratorAbort.signal,
  };

  // Derive low-cardinality OpenAI prompt cache key + optional extended retention
  // and gate Anthropic 1h TTL strictly on having inline reference docs so
  // on-demand-only runs do not pay the 2x 1h cache-write premium.
  const hasReferences = Boolean(referenceCorpus && referenceCorpus.docs.length > 0);
  const hasInlineReferences = Boolean(referenceCorpus && referenceCorpus.inline_docs.length > 0);
  const effectiveOpenAIKey =
    hasReferences &&
    config.references.prompt_cache.enabled &&
    config.references.prompt_cache.auto_openai_cache_key &&
    !config.providers.openai.prompt_cache_key
      ? deriveOpenAIAutoPromptCacheKey(input.owner, input.repo)
      : config.providers.openai.prompt_cache_key;
  const effectiveOpenAIRetention =
    hasInlineReferences &&
    config.references.prompt_cache.enabled &&
    config.references.prompt_cache.openai_retention === '24h' &&
    !config.providers.openai.prompt_cache_retention
      ? ('24h' as const)
      : config.providers.openai.prompt_cache_retention;
  const effectiveOpenAI = {
    ...config.providers.openai,
    ...(effectiveOpenAIKey !== undefined ? { prompt_cache_key: effectiveOpenAIKey } : {}),
    ...(effectiveOpenAIRetention !== undefined
      ? { prompt_cache_retention: effectiveOpenAIRetention }
      : {}),
  };

  const effectiveAnthropic =
    hasInlineReferences &&
    config.references.prompt_cache.enabled &&
    config.references.prompt_cache.anthropic_ttl === '1h'
      ? { prompt_cache_ttl: '1h' as const }
      : undefined;

  // Build the agent invocation as a thunk so we can call it AFTER scanners
  // settle (when the experimental flag is on) and re-use the same wiring
  // in the parallel path.
  const makeAgentPromise = (
    finalUserPrompt: string,
  ): Promise<{
    ended:
      | 'summary_posted'
      | 'max_turns'
      | 'output_truncated'
      | 'budget_exceeded'
      | 'aborted'
      | 'error';
    turns: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    perModelCost: Array<{
      model: string;
      costUsd: number;
      inputTokens: number;
      outputTokens: number;
      cacheCreationTokens: number;
      cacheCreation1hTokens: number;
      cacheReadTokens: number;
    }>;
    error?: string;
  }> =>
    agentScope.prContext.files.length === 0
      ? Promise.resolve({
          ended: 'summary_posted' as const,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          perModelCost: [],
        })
      : runAgent({
          deps: {
            octokit,
            owner: input.owner,
            repo: input.repo,
            pull_number: input.pull_number,
            prContext: agentScope.prContext,
            fileReader,
            aggregator,
            config,
            workspaceDir: input.workspace_dir,
            runContext: createRunContext(),
            embeddedContextFiles,
            ...(referenceCorpus ? { references: referenceCorpus } : {}),
            ...(archSpec ? { architecture: archSpec } : {}),
          },
          systemPrompt,
          userPrompt: finalUserPrompt,
          model: config.model,
          maxTurns: config.max_turns,
          // Reasoning/thinking Ollama models emit substantially more output tokens
          // per turn than paid-API defaults, so raise the cumulative cap unless
          // the operator explicitly configured a budget override in `.vor.yml`.
          maxInputTokens:
            resolvedProvider === 'ollama' &&
            config.budget.max_input_tokens === DEFAULT_CONFIG.budget.max_input_tokens
              ? OLLAMA_DEFAULT_BUDGET.max_input_tokens
              : config.budget.max_input_tokens,
          maxOutputTokens:
            resolvedProvider === 'ollama' &&
            config.budget.max_output_tokens === DEFAULT_CONFIG.budget.max_output_tokens
              ? OLLAMA_DEFAULT_BUDGET.max_output_tokens
              : config.budget.max_output_tokens,
          apiKey,
          openai: effectiveOpenAI,
          ...(effectiveAnthropic ? { anthropic: effectiveAnthropic } : {}),
          ...(resolvedProvider === 'ollama' && ollamaBaseUrl !== undefined
            ? {
                ollama: {
                  ...config.providers.ollama,
                  base_url: ollamaBaseUrl,
                },
              }
            : {}),
          // Always pass the resolved provider — same string we already computed
          // above. Skips one redundant inferProviderFromModel() call inside the
          // runner and pins routing even for model ids that match no known prefix
          // (where the runner's inference would throw).
          providerHint: resolvedProvider,
          // Forward an optional providerFactory override. Production callers omit
          // this; the eval harness injects a scripted FakeProvider here.
          ...(input.providerFactory !== undefined
            ? { providerFactory: input.providerFactory }
            : {}),
          abortController: orchestratorAbort,
        });

  const injectFindings = config.experimental.scanner_findings_in_user_prompt;
  let archPrepassResult: Awaited<ReturnType<typeof runScanners>> | null = null;
  if (archScanner) {
    // Runs in milliseconds with no external binary, so finish before starting
    // the agent loop even in default parallel mode to seed deterministic import
    // violations upfront without slowing down SAST/OSV scans.
    try {
      archPrepassResult = await runScanners([archScanner], scannerDeps);
    } catch (err) {
      await logger.warn(
        `Architecture pre-pass failed: ${(err as Error).message}. Continuing without pre-pass findings.`,
      );
    }
  }

  let agentOutcome: PromiseSettledResult<Awaited<ReturnType<typeof makeAgentPromise>>>;
  let scanOutcome: PromiseSettledResult<Awaited<ReturnType<typeof runScanners>>>;

  try {
    if (injectFindings) {
      // Sequential mode: scanners first, inject findings into user prompt,
      // then run agent. Adds wall-clock latency (~scanner duration) but the
      // agent sees what's already covered so it should skip redundant work
      // and focus on what scanners can't catch. Opt-in via
      // `experimental.scanner_findings_in_user_prompt: true`.
      await logger.info(
        'Mode: sequential (scanner_findings_in_user_prompt=true). Awaiting scanners before launching agent.',
      );
      scanOutcome = await Promise.allSettled([runScanners(scanners, scannerDeps)]).then(
        (r) => r[0]!,
      );
      const rawFindings = [
        ...(archPrepassResult?.findings ?? []),
        ...(scanOutcome.status === 'fulfilled' ? scanOutcome.value.findings : []),
      ];
      const findings = filterScannerFindingsForPrompt(rawFindings, config, prContext.files);
      await logger.info(
        `Scanners settled: ${findings.length}/${rawFindings.length} eligible finding(s) will be injected into the agent's user prompt.`,
      );
      userPrompt = buildPrompt(findings);
      agentOutcome = await Promise.allSettled([makeAgentPromise(userPrompt)]).then((r) => r[0]!);
    } else {
      if (archPrepassResult && archPrepassResult.findings.length > 0) {
        const archFindings = filterScannerFindingsForPrompt(
          archPrepassResult.findings,
          config,
          prContext.files,
        );
        if (archFindings.length > 0) {
          userPrompt = buildPrompt(archFindings);
        }
      }
      // Parallel mode (default): fire agent + scanners concurrently and let
      // them settle independently. Lower wall-clock latency; agent never sees
      // remaining scanner output. See above comments for the abort / Promise.allSettled
      // pairing.
      const agentPromise = makeAgentPromise(userPrompt);
      const scannerPromise = runScanners(scanners, scannerDeps);

      // Fire the abort the moment the agent rejects — synchronously, before we
      // even reach `await Promise.allSettled(...)` below. Without this, the abort
      // can ONLY fire after the await tuple resolves, which means the scanner
      // branch has already settled (or hit its own per-scanner timeout) and the
      // signal can no longer cancel anything in flight. Attaching the .catch
      // here doesn't change rejection semantics — allSettled never propagates
      // rejection — but it gives us the synchronous side-effect we need.
      agentPromise.catch(() => {
        orchestratorAbort.abort();
      });

      [agentOutcome, scanOutcome] = await Promise.allSettled([agentPromise, scannerPromise]);
    }
  } finally {
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
  if (agentOutcome.status === 'rejected') {
    if (scanOutcome.status === 'fulfilled') {
      await logger.info(
        `Agent threw; scanner track completed with ${scanOutcome.value.findings.length} finding(s). ` +
          `Re-throwing agent error.`,
      );
    }
    // Belt-and-suspenders: the .catch above already fired abort at agent
    // rejection time, but call again here so a future refactor that drops
    // the early hook still leaves a cancellation signal on the way out.
    // `.abort()` is idempotent.
    orchestratorAbort.abort();
    throw agentOutcome.reason;
  }
  const result = agentOutcome.value;
  if (agentScope.prContext.files.length === 0 && !aggregator.hasSummary()) {
    aggregator.setSummary({
      strengths: ['Deterministic scanners still ran on the skipped paths'],
      assessment: 'comment',
      assessment_reasoning:
        'No LLM review was run because every changed path was outside the configured LLM review scope. Deterministic scanners still inspected applicable files and any scanner findings are included below.',
      unreviewed_paths: agentScope.unreviewedPaths,
    });
  }
  const parallelScanResult =
    scanOutcome.status === 'fulfilled' ? scanOutcome.value : { findings: [], perScanner: [] };
  const scanRunResult = archPrepassResult
    ? {
        findings: [...archPrepassResult.findings, ...parallelScanResult.findings],
        perScanner: [...archPrepassResult.perScanner, ...parallelScanResult.perScanner],
      }
    : parallelScanResult;
  if (scanOutcome.status === 'rejected') {
    // runScanners is supposed to be error-isolated, but harden against a
    // hypothetical regression there so the agent's review still posts.
    await logger.warn(
      `runScanners rejected unexpectedly: ${(scanOutcome.reason as Error).message}. Continuing with no scanner findings.`,
    );
  }

  await logger.info(
    `Agent finished: ${result.ended}, ${result.turns} turns, ` +
      `${aggregator.acceptedComments.length} comments collected, $${result.costUsd.toFixed(4)}`,
  );

  if (!aggregator.hasSummary()) {
    await logger.warn(
      'Agent did not call post_summary. Synthesizing a summary body from inline findings.',
    );
  }

  // Validate + adapt ALL scanner findings, then push into the same aggregator
  // so the filter pipeline (severity floor + caps) applies uniformly to both
  // AI and scanner comments. Dedup between scanner and AI runs AFTER the
  // filter — see Codex P1 on PR #8.
  //
  // Why no early dedup here: an earlier predict-then-dedup approach ran the
  // filter over AI-only comments to compute "predicted survivors" and deduped
  // scanner findings against them. That was still wrong: a scanner finding
  // could be deduped against an AI comment that ended up dropped by the
  // combined cap (e.g. when other scanner findings outranked it), silently
  // losing the security signal in the line area. The simpler correct flow is
  // to add everything to the aggregator and let post-filter dedup decide
  // based on what ACTUALLY survives.
  const changedFilesMap = new Map(prContext.files.map((f) => [f.path, f]));
  let addedScannerComments = 0;
  // Findings on binary files (e.g. secrets the image-ocr scanner read out of a
  // committed screenshot) can never be posted as inline comments — GitHub
  // can't anchor a review comment on a binary blob. Collect them here and
  // surface them in a dedicated summary section instead of dropping the
  // security signal at the validator.
  const binaryFindings: ScanFinding[] = [];
  const unanchoredFindings: ScanFinding[] = [];
  for (const finding of scanRunResult.findings) {
    // Per-scanner min_severity (separate from the global severity.floor that
    // filterComments applies later). Lets operators tighten a noisy scanner
    // without raising the global floor for the AI agent.
    const scannerFloor = scannerMinSeverity(finding.scanner, config);
    if (
      scannerFloor !== undefined &&
      SEVERITY_RANK[finding.severity] < SEVERITY_RANK[scannerFloor]
    ) {
      await logger.debug(
        `Skipping ${finding.scanner} finding (severity=${finding.severity} below scanner min_severity=${scannerFloor})`,
      );
      continue;
    }
    const file = changedFilesMap.get(finding.file_path);
    if (file?.is_binary) {
      // The inline path's per-file/global caps don't apply to this channel, but
      // the global severity floor still should — an operator who raised the
      // floor doesn't want low-severity noise in the summary either.
      if (SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[config.severity.floor]) {
        binaryFindings.push(finding);
      } else {
        await logger.debug(
          `Skipping binary-file finding from ${finding.scanner} (severity=${finding.severity} below severity.floor=${config.severity.floor})`,
        );
      }
      continue;
    }
    const valid = validateScanFinding(finding, { changedFiles: changedFilesMap });
    if (!valid.ok) {
      if (isUnanchoredRenameArchitectureFinding(finding, file)) {
        if (SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[config.severity.floor]) {
          unanchoredFindings.push(finding);
        } else {
          await logger.debug(
            `Skipping unanchored rename finding from ${finding.scanner} (severity=${finding.severity} below severity.floor=${config.severity.floor})`,
          );
        }
        continue;
      }
      await logger.debug(`Skipping scanner finding from ${finding.scanner}: ${valid.reason}`);
      continue;
    }
    aggregator.addComment(scanFindingToPostedComment(finding));
    addedScannerComments += 1;
  }

  const totalScannersRun = scanners.length + (archPrepassResult?.perScanner.length ?? 0);
  if (totalScannersRun > 0) {
    const scannerErrors = scanRunResult.perScanner.flatMap((r) => r.errors);
    await logger.info(
      `Scanners finished: ${totalScannersRun} run, ${scanRunResult.findings.length} unique finding(s), ` +
        `${addedScannerComments} added to review` +
        (binaryFindings.length > 0
          ? `, ${binaryFindings.length} binary-file finding(s) in summary`
          : '') +
        (unanchoredFindings.length > 0
          ? `, ${unanchoredFindings.length} unanchored rename finding(s) in summary`
          : '') +
        (scannerErrors.length > 0 ? `, ${scannerErrors.length} non-fatal error(s)` : ''),
    );
  }

  // Apply final filters (severity floor, per-file cap, global cap) over the
  // combined AI + scanner list, then run the post-filter scanner-vs-AI dedup
  // so scanner findings only lose to AI comments that actually survive caps.
  //
  // If dedup removes any kept comments, rerun filterComments over the
  // combined list minus the dedup-suppressed comments. This refills freed
  // cap slots so we don't silently under-report when overlap + cap pressure
  // collide. See Codex P2 on PR #8.
  const caps = {
    severityFloor: config.severity.floor,
    maxCommentsPerFile: config.severity.max_comments_per_file,
    maxCommentsTotal: config.severity.max_comments_total,
  };
  let filtered = filterComments(aggregator.acceptedComments, caps);
  const dedupResult = dedupKeptScannerCommentsDetailed(filtered.kept);

  if (dedupResult.dropped.size > 0) {
    // Track explicit dropped references + provenance-enriched replacements by
    // identity rather than set-diffing `filtered.kept`, so an enriched copy isn't
    // misclassified as suppressed on refill (addressing Codex P1 on PR #155).
    const eligible = aggregator.acceptedComments
      .filter((c) => !dedupResult.dropped.has(c))
      .map((c) => dedupResult.replacements.get(c) ?? c);
    filtered = filterComments(eligible, caps);
    // One more dedup pass: the refill may have admitted AI comments that
    // overlap a kept scanner finding. Single iteration is enough in
    // practice — worst case we ship below cap but lose no security signal.
    filtered.kept = dedupKeptScannerComments(filtered.kept);
  } else {
    filtered.kept = dedupResult.kept;
  }
  // `dropped` is reported relative to the full pre-filter list so the summary
  // line ("N additional comment(s) were dropped due to per-file/global caps")
  // counts dedup-suppressed comments too.
  filtered.dropped = aggregator.acceptedComments.length - filtered.kept.length;

  // A scanner that errors, times out, or lacks its tool returns zero findings.
  // Carry that into the summary so the PR reader can tell "nothing found"
  // from "not checked" without opening the Actions log.
  const scannerStatus = {
    failures:
      scanOutcome.status === 'rejected'
        ? // parallelScanResult is always empty on rejected scanOutcome; report scanner
          // pipeline failure + any archPrepass errors only. addressing #4818938249 (review).
          [
            ...scanners.map((s) => ({
              scanner: s.id,
              message: `scanner pipeline failed: ${(scanOutcome.reason as Error).message}`,
            })),
            ...(archPrepassResult?.perScanner.flatMap((r) =>
              r.errors.map((e) => ({ scanner: r.scanner, message: e.message })),
            ) ?? []),
          ]
        : scanRunResult.perScanner.flatMap((r) =>
            r.errors.map((e) => ({ scanner: r.scanner, message: e.message })),
          ),
    skipped: [
      ...untrustedSkippedScanners,
      ...scanRunResult.perScanner.flatMap((r) => r.skipped ?? []),
    ],
  };

  const summaryFindings: SummaryOnlyFinding[] = [
    ...binaryFindings.map(
      (f): SummaryOnlyFinding => ({
        kind: 'binary',
        scanner: f.scanner,
        rule_id: f.rule_id,
        file_path: f.file_path,
        ...(f.line !== undefined ? { line: f.line } : {}),
        severity: f.severity,
        category: f.category,
        title: f.title,
        description: f.description,
        confidence: f.confidence,
      }),
    ),
    ...unanchoredFindings.map(
      (f): SummaryOnlyFinding => ({
        kind: 'unanchored_rename',
        scanner: f.scanner,
        rule_id: f.rule_id,
        file_path: f.file_path,
        ...(f.line !== undefined ? { line: f.line } : {}),
        severity: f.severity,
        category: f.category,
        title: f.title,
        description: f.description,
        confidence: f.confidence,
      }),
    ),
  ];

  const rendered = renderSummary({
    draft: aggregator.snapshot(),
    keptComments: filtered.kept,
    truncatedCount: filtered.dropped,
    truncatedBySeverity: filtered.droppedBySeverity,
    configEvent: config.review.event,
    modelName: config.model,
    agentEnded: result.ended,
    unreviewedPaths: agentScope.unreviewedPaths,
    binaryFindings,
    unanchoredFindings,
    scannerStatus,
    ...(referenceWarnings.length > 0 ? { referenceStatus: { warnings: referenceWarnings } } : {}),
  });

  // `review.post_summary: false` suppresses the human-facing summary body,
  // NOT the review itself — inline comments still post, and the review body
  // keeps the AGENT_REVIEW_MARKER (prepended in postReview) so sticky
  // dismissal and prior-thread awareness keep recognizing our reviews.
  // renderSummary still runs because it also decides the review event.
  // Trade-off the operator opts into: binary-file findings (e.g. image-OCR
  // secrets) only surface in the summary body, so they are dropped too.
  const summaryBody = config.review.post_summary ? rendered.body : '';
  if (!config.review.post_summary && scannerStatus.failures.length > 0) {
    await logger.warn(
      `review.post_summary is false — ${scannerStatus.failures.length} scanner failure(s) will not ` +
        `be shown on the PR. See the warnings above.`,
    );
  }
  if (!config.review.post_summary && binaryFindings.length > 0) {
    await logger.warn(
      `review.post_summary is false — ${binaryFindings.length} binary-file finding(s) have no ` +
        `inline anchor and will not be reported.`,
    );
  }
  if (!config.review.post_summary && unanchoredFindings.length > 0) {
    await logger.warn(
      `review.post_summary is false — ${unanchoredFindings.length} unanchored rename finding(s) have no ` +
        `inline anchor and will not be reported.`,
    );
  }

  const telemetry = buildOrchestratorTelemetry(result);

  // Dry run: log instead of posting
  if (input.dry_run) {
    await logDryRunReview({
      event: rendered.event,
      body: summaryBody,
      comments: filtered.kept,
      draft: aggregator.snapshot(),
    });
    return {
      comment_count: filtered.kept.length,
      ended: result.ended,
      turns: result.turns,
      cost_usd: result.costUsd,
      dry_run: true,
      kept_comments: filtered.kept,
      summary_findings: summaryFindings,
      summary_body: summaryBody,
      head_sha: prContext.metadata.head_sha,
      telemetry,
    };
  }

  // Sticky: dismiss prior agent reviews before posting the new one
  if (config.review.sticky) {
    try {
      const dismissed = await dismissPriorAgentReviews(
        octokit,
        { owner: input.owner, repo: input.repo, pull_number: input.pull_number },
        prContext.metadata.head_sha,
      );
      if (dismissed > 0) {
        await logger.info(`Dismissed ${dismissed} prior agent review(s).`);
      }
    } catch (err) {
      await logger.warn(`Failed to dismiss prior reviews: ${(err as Error).message}`);
    }
  }

  // Post the review
  const posted = await postReview(octokit, {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.pull_number,
    commit_id: prContext.metadata.head_sha,
    event: rendered.event,
    body: summaryBody,
    comments: filtered.kept,
  });

  await logger.info(
    `Posted review ${posted.review_id} with ${posted.comment_count} inline comment(s).`,
  );

  return {
    review_id: posted.review_id,
    comment_count: posted.comment_count,
    ended: result.ended,
    turns: result.turns,
    cost_usd: result.costUsd,
    dry_run: false,
    kept_comments: filtered.kept,
    summary_findings: summaryFindings,
    summary_body: summaryBody,
    head_sha: prContext.metadata.head_sha,
    telemetry,
  };
}

function buildOrchestratorTelemetry(result: RunAgentResult): OrchestratorTelemetry {
  const hasBreakdown = result.perModelCost.length > 0;
  const input_tokens = hasBreakdown
    ? result.perModelCost.reduce((sum, m) => sum + m.inputTokens, 0)
    : result.inputTokens;
  const output_tokens = hasBreakdown
    ? result.perModelCost.reduce((sum, m) => sum + m.outputTokens, 0)
    : result.outputTokens;
  const cache_creation_tokens = result.perModelCost.reduce(
    (sum, m) => sum + m.cacheCreationTokens,
    0,
  );
  const cache_creation_1h_tokens = result.perModelCost.reduce(
    (sum, m) => sum + m.cacheCreation1hTokens,
    0,
  );
  const cache_read_tokens = result.perModelCost.reduce((sum, m) => sum + m.cacheReadTokens, 0);
  const toolCalls = result.toolCalls ?? { total: 0, by_tool: {}, reference_doc_reads: [] };
  return {
    usage: {
      input_tokens,
      output_tokens,
      cache_creation_tokens,
      cache_creation_1h_tokens,
      cache_read_tokens,
      cost_usd: result.costUsd,
    },
    tool_calls: {
      total: toolCalls.total,
      by_tool: { ...toolCalls.by_tool },
      reference_doc_reads: [...toolCalls.reference_doc_reads],
    },
  };
}

async function loadConfig(
  input: OrchestratorInput,
  fileReader: FileReader,
  headSha: string,
): Promise<LoadedConfigWithRaw> {
  // First try fetching from the PR head via GitHub Contents API (CI mode)
  try {
    const content = await fileReader.read({
      owner: input.owner,
      repo: input.repo,
      path: input.config_path,
      ref: headSha,
    });
    if (content != null) {
      return loadConfigWithRawFromString(content);
    }
  } catch (err) {
    await logger.debug(
      `Could not read ${input.config_path} from GitHub: ${(err as Error).message}`,
    );
  }

  // Fallback: local file in config_fallback_dir (or workspace_dir)
  try {
    const localPath = resolve(input.config_fallback_dir ?? input.workspace_dir, input.config_path);
    const content = await readFile(localPath, 'utf-8');
    return loadConfigWithRawFromString(content);
  } catch {
    return { config: DEFAULT_CONFIG, raw: {} };
  }
}

async function loadRepoContextFiles(
  fileReader: FileReader,
  owner: string,
  repo: string,
  ref: string,
  files: string[],
): Promise<RepoContextEntry[]> {
  const entries: RepoContextEntry[] = [];
  for (const file of files) {
    const content = await fileReader.read({ owner, repo, path: file, ref });
    if (content != null) {
      entries.push({ file, content });
    }
  }
  return entries;
}

const MAX_OPENAI_PROMPT_CACHE_KEY_LEN = 64;

function deriveOpenAIAutoPromptCacheKey(owner: string, repo: string): string {
  const direct = `vor:${owner}/${repo}`;
  if (direct.length <= MAX_OPENAI_PROMPT_CACHE_KEY_LEN) {
    return direct;
  }
  return `vor:${sha256Hex(direct).slice(0, 32)}`;
}
