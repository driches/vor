import type { ReviewConfig } from './types.js';

/**
 * Defaults applied when no .vor.yml is present.
 * Sonnet 4.6 is the recall-default; consumers wanting cheaper review (with
 * lower recall, validated via `npm run golden:eval`) opt into Haiku 4.5 via
 * `model:` in their `.vor.yml`. COMMENT-only (no auto-block), sticky reviews.
 */
export const DEFAULT_CONFIG: ReviewConfig = {
  model: 'claude-sonnet-4-6',
  max_turns: 40,

  exclude: {
    paths: [
      '**/*.lock',
      '**/package-lock.json',
      '**/yarn.lock',
      '**/pnpm-lock.yaml',
      '**/go.sum',
      '**/poetry.lock',
      '**/Cargo.lock',
      '**/Gemfile.lock',
      '**/composer.lock',
      'dist/**',
      'build/**',
      'vendor/**',
      'node_modules/**',
      '**/__generated__/**',
      '**/*.min.js',
      '**/*.min.css',
      '**/*.map',
    ],
    max_diff_lines_per_file: 1500,
  },

  focus: {
    security: true,
    performance: true,
    correctness: true,
    style: false,
    tests: true,
    docs: false,
  },

  severity: {
    floor: 'minor',
    max_comments_per_file: 5,
    max_comments_total: 30,
  },

  context: {
    include: ['AGENTS.md', 'CLAUDE.md'],
    max_context_bytes: 50_000,
    // Deterministic cross-file impact pre-pass. Zero LLM cost (a few `git grep`
    // calls over the checkout), so on by default; opt out per-repo via
    // `context.blast_radius.enabled: false`.
    blast_radius: {
      enabled: true,
      max_symbols: 30,
      max_refs_per_symbol: 8,
    },
  },

  prompt: {
    additions: '',
  },

  review: {
    event: 'COMMENT',
    sticky: true,
    post_summary: true,
  },

  budget: {
    max_input_tokens: 500_000,
    max_output_tokens: 50_000,
  },

  security: {
    enabled: true,
    ignore_file: '.vor/security-ignore.yml',
    scanners: {
      dependency_cve: { enabled: true },
      secrets: { enabled: true, include_generic_entropy: false },
      // v0.4.0 enables sast by default — runs the repo's own ESLint on
      // changed TS/JS files. Zero LLM token cost; catches type errors,
      // unused vars, common pitfalls before they reach Sonnet. Opt out
      // by setting `security.scanners.sast.enabled: false`.
      //
      // v0.4.1 adds an opt-in custom Semgrep ruleset alongside the
      // existing `--config=auto`. The default path points at the bundled
      // rule pack under `.vor/semgrep-rules/` (N+1, sync-in-async,
      // raw SQL, missing auth). When the directory is absent, semgrep is
      // configured exactly as before — no behavior change for old configs.
      //
      // tsc subflag (default on) runs `tsc --noEmit` against the project
      // when tsconfig.json + node_modules/.bin/tsc are both present. Opt
      // out per-repo via `security.scanners.sast.tsc.enabled: false` (the
      // top-level `sast.enabled: false` flag still disables it along with
      // every other linter).
      sast: {
        enabled: true,
        semgrep: { custom_rules_path: '.vor/semgrep-rules' },
        tsc: { enabled: true },
      },
      container_cve: { enabled: false },
      // coverage-delta runs the project's existing coverage tool (vitest /
      // jest / pytest-cov) and emits a finding on every PR-added line that
      // isn't exercised by the test suite. Opt-in by default — full coverage
      // runs can be slow and require the project's test deps to be installed
      // in the workspace. Enable via
      // `security.scanners.coverage_delta.enabled: true`.
      coverage_delta: { enabled: false },
      // debris, migration-safety, and dependency-hygiene are custom,
      // zero-dependency scanners that only inspect PR-added lines (and, for
      // dependency-hygiene, the manifest at HEAD). They make no network
      // calls and spawn no external binaries, so they're on by default —
      // opt out per-repo via `security.scanners.<name>.enabled: false`.
      debris: { enabled: true },
      migration_safety: { enabled: true },
      dependency_hygiene: { enabled: true },
      conventions: { enabled: false },
      // image-ocr OCRs committed image files and runs the secret patterns over
      // the extracted text (credentials leaked inside screenshots). Off by
      // default — it needs the vendored OCR assets and adds OCR latency. Enable
      // via `security.scanners.image_ocr.enabled: true`.
      image_ocr: { enabled: false },
    },
    cache: { enabled: true },
    persistence: { enabled: false },
  },

  providers: {
    openai: {},
    ollama: {},
  },

  // Visual understanding of images via a cheap vision model. Off by default —
  // each call spends image-input tokens. Enable via
  // `image_understanding.enabled: true`; the model defaults per provider.
  image_understanding: {
    enabled: false,
  },

  // Software architecture standards enforcement. Off by default; opt in via
  // `architecture.enabled: true` and a preset (`hexagonal`, `ddd`, `clean`,
  // `layered`, `modular-monolith`, `custom`) or external `.vor/architecture.yml`.
  architecture: {
    enabled: false,
    severity: 'important',
    llm_enforcement: true,
    deterministic_enforcement: true,
    ignore_tests: true,
  },

  // Reference documentation & engineering standards reading + two-layer cache.
  // Off by default; opt in via `references.enabled: true` and `references.sources`.
  references: {
    enabled: false,
    sources: [],
    max_inline_bytes: 80_000,
    max_doc_bytes: 100_000,
    max_docs: 100,
    cache: {
      enabled: true,
      ttl_seconds: 86_400,
      stale_on_error: true,
      max_bytes: 50 * 1024 * 1024,
    },
    prompt_cache: {
      enabled: true,
      anthropic_ttl: '5m',
      auto_openai_cache_key: true,
      openai_retention: 'in_memory',
    },
  },

  experimental: {
    worker_delegation: {
      enabled: false,
      worker_model: 'claude-haiku-4-5',
    },
    // Default off — sequential ordering trades wall-clock for the chance
    // at a cost cut; needs A/B data per repo before flipping on.
    scanner_findings_in_user_prompt: false,
  },
};

/**
 * Higher cumulative token caps applied when the resolved provider is `ollama`
 * and the operator has not explicitly overridden `budget.*` in `.vor.yml`.
 */
export const OLLAMA_DEFAULT_BUDGET = {
  max_input_tokens: 1_500_000,
  max_output_tokens: 250_000,
} as const;
