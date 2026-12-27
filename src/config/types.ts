import type { ProviderId } from '../ports/llm.js';
import type { Category, Severity, ReviewEvent } from '../types.js';

export interface ReviewConfig {
  model: string;
  /**
   * Explicit LLM provider override. When omitted, the provider is inferred
   * from `model` (`claude-*` → anthropic, `gpt-*` / `o<digit>*` / `chatgpt-*`
   * → openai). Set this when using a model id that doesn't match a known
   * prefix.
   */
  provider?: ProviderId;
  max_turns: number;

  exclude: {
    paths: string[];
    max_diff_lines_per_file: number;
  };

  focus: {
    security: boolean;
    performance: boolean;
    correctness: boolean;
    style: boolean;
    tests: boolean;
    docs: boolean;
  };

  severity: {
    floor: Severity;
    max_comments_per_file: number;
    max_comments_total: number;
  };

  context: {
    include: string[];
    max_context_bytes: number;
    blast_radius: BlastRadiusConfig;
  };

  prompt: {
    additions: string;
  };

  review: {
    event: ReviewEvent;
    sticky: boolean;
    post_summary: boolean;
  };

  budget: {
    max_input_tokens: number;
    max_output_tokens: number;
  };

  security: SecurityConfig;

  /** Provider-specific request controls. Defaults are conservative. */
  providers: ProviderConfig;

  /** Cost-effective vision model for image visual-understanding. Off by default. */
  image_understanding: ImageUnderstandingConfig;

  /** Software architecture standards enforcement (hexagonal, DDD, clean, layered, modular-monolith, custom). */
  architecture: ArchitectureConfig;

  /** Reference documentation and engineering standards reading + caching. */
  references: ReferencesConfig;

  /**
   * Opt-in feature flags. Default-disabled features land here so they ship
   * without changing behavior for anyone who hasn't opted in.
   */
  experimental: ExperimentalConfig;
}

export type ReferenceMode = 'auto' | 'inline' | 'on_demand';

export interface ReferenceSourceObject {
  id?: string;
  title?: string;
  /** Single repo-relative file path. */
  path?: string;
  /** Repo-relative glob pattern (e.g. `docs/adr/**`). */
  glob?: string;
  /** Remote HTTP/HTTPS URL. */
  url?: string;
  /** Cross-repo GitHub reference (`owner/repo/path[@ref]` or `github:owner/repo/path[@ref]`). */
  github?: string;
  mode?: ReferenceMode;
  ttl_seconds?: number;
  /** Optional path glob(s) scoping when this reference is promoted inline on PRs. */
  applies_to?: string | string[];
}

export type ReferenceSourceInput = string | ReferenceSourceObject;

export interface ReferencesCacheConfig {
  enabled: boolean;
  /** Optional cache directory override (relative to workspace, or absolute e.g. `$RUNNER_TEMP`). */
  dir?: string;
  ttl_seconds: number;
  stale_on_error: boolean;
  /** Maximum total disk footprint in bytes before oldest entries are LRU-evicted. */
  max_bytes: number;
}

export interface ReferencesPromptCacheConfig {
  enabled: boolean;
  anthropic_ttl: '5m' | '1h';
  auto_openai_cache_key: boolean;
  /** OpenAI cache retention tier when inline references are present (and model supports 24h). */
  openai_retention: 'in_memory' | '24h';
}

export interface ReferencesConfig {
  enabled: boolean;
  sources: ReferenceSourceInput[];
  max_inline_bytes: number;
  max_doc_bytes: number;
  max_docs: number;
  cache: ReferencesCacheConfig;
  prompt_cache: ReferencesPromptCacheConfig;
}

export type ArchitecturePresetId =
  | 'hexagonal'
  | 'ddd'
  | 'clean'
  | 'layered'
  | 'modular-monolith'
  | 'custom';

export interface ArchitectureLayerDef {
  paths: string[];
  description?: string;
  can_import?: string[];
  cannot_import?: string[];
  forbid_packages?: string[];
  allow_packages?: string[];
  allow_type_imports?: boolean;
  max_fan_out?: number;
  max_fan_in?: number;
  severity?: Severity;
}

export type ArchitectureLayerOverride = Partial<ArchitectureLayerDef>;

export interface ArchitectureCyclesConfig {
  contexts?: boolean;
  layers?: boolean;
  files?: boolean;
  ignore_type_imports?: boolean;
  severity?: Severity;
}

export type ArchitectureUnmappedPolicy = 'ignore' | 'warn' | 'forbid';

export interface ArchitectureContextsConfig {
  /** Glob with a single `*` segment capturing context/module name (e.g. `src/contexts/*`). */
  pattern: string;
  /** Paths relative to each context root that external contexts may import. */
  public_api?: string[];
  /** Repo-relative globs that any context is allowed to import (shared kernel). */
  shared?: string[];
  /** When true (default), cross-context imports to `public_api` paths are allowed unless disallowed by `allow_dependencies`. */
  allow_public_api_imports?: boolean;
  /**
   * Optional explicit context-to-context dependency whitelist (`{ checkout: ['billing'] }`).
   * Listed dependencies are still subject to the target context's `public_api` policy.
   */
  allow_dependencies?: Record<string, string[]>;
  allow_type_imports?: boolean;
  max_fan_out?: number;
  max_fan_in?: number;
  severity?: Severity;
}

export interface ArchitectureCustomRule {
  id: string;
  from: string | string[];
  /** Glob/layer patterns checked against resolved internal repository paths (`resolvedPath` only). */
  forbid_imports?: string[];
  /** Package name patterns checked when an import resolves to an external/unresolved package. */
  forbid_packages?: string[];
  allow_type_imports?: boolean;
  severity?: Severity;
  reason: string;
}

export interface ArchitectureConfig {
  enabled: boolean;
  /** Optional external YAML file path (e.g. `.vor/architecture.yml`). */
  file?: string;
  preset?: ArchitecturePresetId;
  /** Optional root directory scoping preset default globs (e.g. `src`, `app`, `lib`). */
  root?: string;
  severity: Severity;
  layers?: Record<string, ArchitectureLayerOverride>;
  contexts?: ArchitectureContextsConfig;
  cycles?: ArchitectureCyclesConfig;
  barrel_depth?: number;
  strict_layers?: boolean;
  unmapped_policy?: ArchitectureUnmappedPolicy;
  rules?: ArchitectureCustomRule[];
  principles?: string[];
  include_preset_principles?: boolean;
  llm_enforcement: boolean;
  deterministic_enforcement: boolean;
  exclude?: string[];
  ignore_tests: boolean;
  baseline_file?: string;
}

/**
 * Deterministic cross-file impact ("blast radius") pre-pass. For each public
 * symbol the PR changes, finds references elsewhere in the checkout (via
 * `git grep`) and injects a compact map into the agent prompt so it reviews
 * call-site compatibility proactively. Zero LLM cost, so on by default; only
 * adds (byte-capped) prompt text.
 */
export interface BlastRadiusConfig {
  enabled: boolean;
  /** Max distinct changed symbols to look up per run. */
  max_symbols: number;
  /** Max distinct referencing files reported per symbol. */
  max_refs_per_symbol: number;
}

export interface OllamaProviderConfig {
  /** Override base URL (e.g. `http://localhost:11434/v1`, `https://ollama.com/v1`, or a self-hosted host). */
  base_url?: string;
  /** Route to Ollama Cloud (`https://ollama.com/v1`) and require `OLLAMA_API_KEY`. */
  cloud?: boolean;
  /** Request timeout in milliseconds for slow local models. */
  timeout_ms?: number;
}

export interface ProviderConfig {
  openai: OpenAIProviderConfig;
  ollama?: OllamaProviderConfig;
}

/**
 * Visual understanding of images committed to a PR, via an isolated one-shot
 * call to a cheap vision model (default `claude-haiku-4-5` for Anthropic).
 * Powers the `describe_image_at_ref` agent tool. Off by default — each call
 * spends image-input tokens against the run budget.
 */
export interface ImageUnderstandingConfig {
  enabled: boolean;
  /** Override the vision model. Defaults per provider when omitted. */
  model?: string;
  /** Cap on vision calls per run (defends the budget). */
  max_images?: number;
}

interface OpenAIProviderConfigBase {
  /** Responses API service tier. `flex` can reduce cost with slower/less available processing. */
  service_tier?: 'auto' | 'default' | 'flex';
  /** Stable cache-routing key for prompt caching. Keep low-cardinality. */
  prompt_cache_key?: string;
  /** Prompt cache retention policy when supported by the selected model. */
  prompt_cache_retention?: 'in_memory' | '24h';
  /** GPT-5 text verbosity knob when supported. */
  text_verbosity?: 'low' | 'medium' | 'high';
}

type SupportedOpenAIReasoningConfig = {
  /** Reasoning effort from Vor's supported OpenAI catalog. */
  reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  unsafe_reasoning_effort_override?: never;
};

type UnsafeOpenAIReasoningConfig = {
  reasoning_effort?: never;
  /**
   * Explicit escape hatch for a provider-documented future effort absent
   * from Vor's catalog. The schema rejects use alongside reasoning_effort.
   */
  unsafe_reasoning_effort_override: string;
};

export type OpenAIProviderConfig = OpenAIProviderConfigBase &
  (SupportedOpenAIReasoningConfig | UnsafeOpenAIReasoningConfig);

export interface ExperimentalConfig {
  /**
   * Lets the main agent delegate verification work (is `foo` unused? does
   * `bar` have one caller?) to a cheap Haiku worker via the
   * `worker_check_usage_claim` tool. Sonnet still verifies the bytes itself
   * before posting critical/important findings (validator-enforced). Default
   * off — opt in per repo via `.vor.yml`.
   */
  worker_delegation: WorkerDelegationConfig;
  /**
   * Inject deterministic scanner findings into the agent's user prompt
   * BEFORE its loop starts. Pre-scanner findings appear as a structured
   * list in the prompt with explicit instruction not to re-investigate or
   * re-flag them. Goal: cut agent turns + cost (less duplicate work) AND
   * raise accuracy (agent focuses on what scanners can't catch).
   *
   * Trade-off: orchestration becomes sequential (scanners-then-agent)
   * instead of parallel, adding ~scanner-duration wall-clock latency to
   * the agent's start. The cost win has to dominate that for the flag to
   * be worth flipping on.
   *
   * Default `false`. Opt in via .vor.yml. A/B comparison via
   * `npm run local-review` is the recommended way to validate.
   */
  scanner_findings_in_user_prompt: boolean;
}

export interface WorkerDelegationConfig {
  enabled: boolean;
  /** Model id used for worker calls. Defaults to claude-haiku-4-5. */
  worker_model: string;
}

export interface ScannerConfig {
  enabled: boolean;
  min_severity?: Severity;
}

export interface SecurityConfig {
  enabled: boolean;
  ignore_file: string;
  scanners: {
    dependency_cve: ScannerConfig & { osv_endpoint?: string };
    secrets: ScannerConfig & { include_generic_entropy: boolean };
    sast: SastConfig;
    container_cve: ScannerConfig;
    /**
     * Opt-in coverage-delta scanner. Runs the repo's existing test coverage
     * tool (vitest / jest / pytest-cov) and emits a finding on every PR-added
     * line that isn't exercised by the test suite. Opt-in (not default) because
     * coverage runs can be slow and require the project's test deps to be
     * installed in the workspace.
     */
    coverage_delta: ScannerConfig;
    /**
     * Custom, zero-dependency scanner that flags left-behind development
     * artifacts on PR-added lines: merge-conflict markers, `debugger`/
     * `breakpoint()` statements, focused tests (`.only`), and stray
     * console/debug logging. Pure line analysis — no network, no external
     * binary — so it's on by default.
     */
    debris: ScannerConfig;
    /**
     * Custom scanner that flags risky DDL in database migration files
     * (DROP TABLE/COLUMN, TRUNCATE, DROP DATABASE, and adding a NOT NULL
     * column without a DEFAULT). Heuristic line analysis over migration
     * paths (`**​/migrations/**`, `*.sql`, framework dirs). On by default.
     */
    migration_safety: ScannerConfig;
    /**
     * Custom supply-chain hygiene scanner. Flags lockfile drift (a manifest
     * dependency change with no corresponding lockfile update), newly
     * introduced unpinned/loose version ranges, and dependencies sourced
     * from non-registry locations (git/url/file). No network. On by default.
     */
    dependency_hygiene: ScannerConfig;
    /**
     * Custom, zero-dependency conventions scanner. Enforces deterministic
     * max line lengths, file-naming regexes on added/renamed paths, and
     * regex rules on PR-added lines without spending LLM turns. Off by default.
     */
    conventions: ConventionsScannerConfig;
    /**
     * Deterministic OCR scanner. Reads image files added by the PR, OCRs them
     * with bundled tesseract.js, and runs the same secret patterns the text
     * `secrets` scanner uses over the extracted text — catching credentials
     * leaked inside committed screenshots. Off by default: it needs the
     * vendored OCR assets and OCR adds wall-clock latency.
     */
    image_ocr: ImageOcrConfig;
  };
  cache: { enabled: boolean };
  persistence: { enabled: boolean };
}

export interface ConventionMaxLineLengthConfig {
  limit: number;
  paths?: string[];
  exclude?: string[];
  ignore_urls?: boolean;
  severity?: Severity;
}

export interface ConventionRuleConfig {
  id: string;
  paths?: string[];
  exclude?: string[];
  /** Regex that forbidden file paths match (evaluated on added/renamed files). */
  forbid_path_regex?: string;
  /** Regex that matching file paths MUST satisfy (evaluated on added/renamed files). */
  require_path_regex?: string;
  /** Regex checked against each PR-added line in matching files. */
  added_line_regex?: string;
  /** Optional exemption regex: if matched on the same added line, skip the finding. */
  unless_regex?: string;
  severity?: Severity;
  category?: Category;
  title?: string;
  message: string;
}

export interface ConventionsScannerConfig extends ScannerConfig {
  max_line_length?: ConventionMaxLineLengthConfig;
  rules?: ConventionRuleConfig[];
}

export interface ImageOcrConfig extends ScannerConfig {
  /** Skip images larger than this many bytes. */
  max_image_bytes?: number;
  /** OCR language packs to load. Defaults to `['eng']`. */
  languages?: string[];
}

export interface SastConfig extends ScannerConfig {
  semgrep?: SemgrepConfig;
  /**
   * Per-linter opt-out for the TypeScript compiler scanner. When the `tsc`
   * block is omitted entirely, the linter is ON by default (matching the
   * "scanners are enabled unless turned off" stance of the top-level
   * `sast.enabled` flag). Set `{ enabled: false }` to disable tsc without
   * disabling the rest of the sast fan-out (e.g. a repo that prefers to
   * run tsc as its own CI step and doesn't want duplicate findings).
   */
  tsc?: { enabled?: boolean };
}

export interface SemgrepConfig {
  /**
   * Path (relative to the workspace root, or absolute) to a directory of
   * custom Semgrep rule YAMLs that should be loaded *in addition to* the
   * built-in `--config=auto` ruleset (or standalone when `auto_config: false`).
   * When set and present on disk, the orchestrator appends `--config <abs_path>`
   * to the semgrep invocation; Semgrep merges multiple `--config` flags into
   * a single rule set.
   *
   * Resolves silently when the path is unset OR is configured but missing
   * on disk — repos that don't ship rules just get the default ruleset.
   * Defaults to `'.vor/semgrep-rules'`, which is the conventional
   * location the action's bundled rule pack ships at.
   */
  custom_rules_path?: string;
  /**
   * When `true` (default when omitted), includes `--config=auto` (registry
   * rule fetch + metrics). When `false`, runs strictly offline using only
   * `custom_rules_path` with `--metrics=off` (`networkCalls: 0`), quietly
   * skipping if no custom rules path exists on disk.
   */
  auto_config?: boolean;
}
