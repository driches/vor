# Configuration

Vor uses a single `.vor.yml` configuration file across every surface: local CLI (`vor review`), web dashboard (`vor dashboard`), MCP server (`vor mcp`), and GitHub Actions.

## Per-repo config (`.vor.yml`)

Drop this file at the root of any repo Vor reviews to control its behavior. All fields are optional — Vor has sensible defaults.

```yaml
model: claude-sonnet-4-6  # Claude: claude-sonnet-4-6 | claude-haiku-4-5 | claude-opus-4-7
                          # OpenAI: gpt-5.6-sol | gpt-4.1 | gpt-4o-mini | o4-mini | …
                          # Ollama: qwen3.8:27b-mlx | <model>:cloud | <model>-cloud
# provider: openai        # optional — anthropic | openai | ollama (inferred from model id)
max_turns: 40

exclude:
  paths:
    - "**/*.lock"
    - "dist/**"
    - "**/__generated__/**"
  max_diff_lines_per_file: 1500

focus:
  security: true
  performance: true
  correctness: true
  style: false      # default off — style is noisy
  tests: true
  docs: false

severity:
  floor: minor                     # critical | important | minor | nit
  max_comments_per_file: 5
  max_comments_total: 30

context:
  include:
    - AGENTS.md
    - CLAUDE.md
    - docs/architecture.md
  max_context_bytes: 50000
  blast_radius:
    enabled: true
    max_symbols: 30
    max_refs_per_symbol: 8

prompt:
  additions: |
    This codebase uses React Server Components. Flag any "use client"
    that isn't strictly necessary. We do not use class components.

review:
  event: COMMENT                   # COMMENT | REQUEST_CHANGES | APPROVE (GitHub Actions)
  sticky: true                     # dismiss prior agent reviews on each push (GitHub Actions)
  post_summary: true               # false = inline comments only, no summary body

budget:
  max_input_tokens: 500000
  max_output_tokens: 50000

providers:
  openai:
    # Optional OpenAI Responses API controls. Omit to use conservative defaults.
    # service_tier: flex                 # lower cost, slower/less available
    # prompt_cache_key: owner/repo       # stable low-cardinality cache routing key
    # prompt_cache_retention: 24h        # in_memory | 24h, model-dependent
    # reasoning_effort: low              # none | minimal | low | medium | high | xhigh | max
    # unsafe_reasoning_effort_override: future-value
    #                                      # explicit escape hatch; see below
    # text_verbosity: low                # GPT-5 text verbosity knob
  ollama:
    # Optional Ollama Chat Completions controls (local daemon or Ollama Cloud).
    # base_url: http://localhost:11434/v1 # default local; https://ollama.com/v1 for cloud
    # cloud: false                        # explicit false forces local even if OLLAMA_API_KEY is set
    # timeout_ms: 300000                  # per-request timeout in ms

security:
  enabled: true                                       # set false to skip all security scanners
  ignore_file: .vor/security-ignore.yml
  scanners:
    dependency_cve:
      enabled: true
      # osv_endpoint: https://osv.example.com          # optional self-hosted mirror
    secrets:
      enabled: true
      include_generic_entropy: false                  # opt-in; high false-positive rate
    sast:
      enabled: true                                   # on by default since v0.4.0; set false to disable
      semgrep:
        custom_rules_path: .vor/semgrep-rules
        # auto_config: false                          # strictly offline Semgrep (custom rules only)
      tsc:
        enabled: true
    debris:             { enabled: true }             # conflict markers, debuggers, focused tests, stray logs
    migration_safety:   { enabled: true }             # destructive DDL / NOT NULL without default
    dependency_hygiene: { enabled: true }             # npm lockfile drift, wildcard ranges, git/URL/file deps
    conventions:        { enabled: false }            # opt-in max_line_length, path & added-line regex rules
    coverage_delta:     { enabled: false }            # opt-in Vitest / Jest / pytest-cov uncovered added lines
    container_cve:      { enabled: false }            # v2 — not yet active
    image_ocr:                                        # off by default
      enabled: false                                  # OCR committed images, scan extracted text for secrets
      # max_image_bytes: 10485760                     # skip images larger than this
      # languages: [eng]                              # tesseract language packs
  cache:       { enabled: true }
  persistence: { enabled: false }                     # v2 hook point

# Visual understanding of images via a cost-effective vision model. Off by
# default — each call spends image-input tokens. Powers the
# `describe_image_at_ref` agent tool (OCR text + a short description of what the
# image shows). Anthropic provider only; OpenAI consumers get OCR-only.
image_understanding:
  enabled: false
  # model: claude-haiku-4-5                           # default cheap vision model
  # max_images: 10                                    # cap vision calls per run

# Software architecture standards enforcement (hexagonal, ddd, clean, layered,
# modular-monolith, custom). Off by default. See architecture-standards.md.
architecture:
  enabled: false
  # preset: hexagonal                                 # hexagonal | ddd | clean | layered | modular-monolith | custom
  # file: .vor/architecture.yml                       # optional standalone architecture config
  # root: src                                         # scope default preset globs under root dir
  # severity: important                               # critical | important | minor | nit
  # llm_enforcement: true
  # deterministic_enforcement: true
  # ignore_tests: true

# Reference documentation and engineering standards reading + two-layer caching.
# Off by default. See references.md.
references:
  enabled: false
  # max_inline_bytes: 80000                           # inline prompt prefix cap; overflow becomes on-demand
  # sources:
  #   - docs/standards.md
  #   - "docs/adr/**/*.md"
  #   - https://example.com/api-guide.html
  #   - github:acme/standards/docs/ddd.md@main
  # cache:
  #   enabled: true
  #   ttl_seconds: 86400
  #   stale_on_error: true
  # prompt_cache:
  #   anthropic_ttl: 5m                               # 5m | 1h
  #   auto_openai_cache_key: true
```

### Architecture standards & reference documentation

- **Architecture standards ([Architecture standards guide →](https://driches.github.io/vor/architecture-standards/)):** Runs independently of `security.enabled`, combining deterministic import/context checks on diffs and `vor arch check` with LLM prompt enforcement (`architecture.enabled`, `architecture.file`).
- **Reference documentation ([Reference documentation guide →](https://driches.github.io/vor/references/)):** Complements `context.include` with cached repo globs, remote URLs, and cross-repo `github:` docs delivered inline up to `max_inline_bytes` and on demand via `read_reference_doc`. Do not list the same file in both `context.include` and `references.sources`.

### OpenAI reasoning controls

For the highest-quality supported OpenAI configuration, use the normal,
validated field:

```yaml
model: gpt-5.6-sol
provider: openai
providers:
  openai:
    reasoning_effort: max
```

`reasoning_effort` is a closed catalog: `none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, or `max`. Unknown values and misspelled provider keys fail
validation; strict `vor config validate` reports the error, while review paths
using safe loading warn and fall back to the full default configuration.
Individual models may support only a subset; `gpt-5.6-sol` supports `max`.

If OpenAI documents a future effort value before Vor adds it, an operator can
explicitly opt out of catalog validation with
`unsafe_reasoning_effort_override`. It accepts only a short, log-safe provider
identifier, cannot be combined with `reasoning_effort`, is preserved in
`vor config show` and MCP `get_config` output, and emits a warning before a
review. The override forces the reasoning request shape, but Vor cannot
validate provider/model compatibility or cost impact; an unsupported value may
make the provider reject the request. Do not use this field to guess values.

GPT-5.6 Pro mode is not an effort value and is not exposed by Vor. Do not set
`reasoning_effort: pro` or route `pro` through the unsafe override. Pro needs a
separate `reasoning.mode` control and a validated multi-turn tool-call path
before Vor can support it.

GPT-5.6 uses OpenAI's current prompt-cache options rather than the legacy
`prompt_cache_retention` request field, so omit that field for GPT-5.6. Cost
reporting includes GPT-5.6 Sol's base input, output, cache-read, and cache-write
rates. OpenAI's whole-request surcharge above 272,000 input tokens is not yet
represented by Vor's aggregate per-model accounting, so `cost_usd` can
underestimate those unusually large requests. See OpenAI's
[GPT-5.6 Sol model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol)
and [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)
for current provider behavior and rates.

### Ollama (local & cloud)

Models matching `name:tag` (e.g. `qwen3.8:27b-mlx`), `*-cloud`, or `*:cloud` are automatically routed to the `ollama` provider. Bare Ollama Cloud model IDs (e.g. `kimi-k3.1-pro`, `nemotron-3.5-super`) should set `provider: ollama` explicitly. Local Ollama (`http://localhost:11434/v1`) requires no API key and tracks cost at `$0.0000`. Ollama Cloud (`https://ollama.com/v1`) uses `OLLAMA_API_KEY`. Setting `providers.ollama.cloud: false` explicitly keeps routing on the local daemon even if `OLLAMA_API_KEY` is present in the environment.

When `provider` resolves to `ollama` and `budget.*` is not explicitly set in `.vor.yml`, Vor raises the default cumulative token budgets to `1,500,000` input / `250,000` output tokens (while clamping per-request `max_tokens` to `32,768`) so reasoning/thinking models do not hit the paid-API `50k` cap mid-review.

### Recommended models

Benchmark-backed recommendations across `Qodo/PR-Review-Bench` (8 multi-file PRs, 52 truths), `CIRCL` CVEs + fix negative controls, and synthetic multi-domain cases:

| Use case | Model | Provider / Host | Key benchmark results | Notes |
| --- | --- | --- | --- | --- |
| Best overall quality & multi-file depth | `kimi-k3.1-pro` | `ollama` (Ollama Cloud) | `75%` Qodo recall, `100%` Adj. P (`0` FP), `4/4` CIRCL (`2/2` clean), `100%` hard cases | Set `provider: ollama` and `providers.ollama.cloud: true` |
| Best paid-API default | `claude-sonnet-4-6` | `anthropic` | `65%` Qodo recall, `97%` Adj. P (`1` FP), `100%` Tier 2 F1, `8/8` CIRCL | Supports Anthropic-only `image_understanding` and `worker_delegation` |
| Deep high-cache alternative | `deepseek-v4.1-flash:1214` | `ollama` (Ollama Cloud) | `58%` Qodo recall (`250k` cap), `100%` Adj. P (`0` FP), `93%` cache hit, `50%` on `tauri#1` | Benefits from Ollama's `250k` default output budget |
| Fastest cloud reviewer | `nemotron-3.5-super` | `ollama` (Ollama Cloud) | `7s/PR` Tier 2 (`95%` F1), `10m` Qodo (`48%` recall, `0` FP), `2/2` clean CIRCL | Set `provider: ollama`; weaker on C#/Rust repos (`aspnetcore#1`, `tauri#1`) |
| Best fully local / offline | `qwen3.8:27b-mlx` | `ollama` (local) | `98%` Tier 2 F1 (`100%` recall, `0` Neg-Ctrl FP), `3/3` completed CIRCL CVEs | Pass `--ollama-host http://localhost:11434` or `cloud: false` if `OLLAMA_API_KEY` is exported; raise `timeout_ms` for large PRs |

Models to avoid for Vor: `north-mini-code-1.0:mlx-mxfp8` (dropped tool calls on `7/9` Tier 2 cases) and `glm-5.4` (noisy at `5` FP on Tier 2). Full methodology and per-PR breakdowns live in [docs/eval-findings.md](https://github.com/driches/vor/blob/main/docs/eval-findings.md).

## GitHub Action inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `anthropic_api_key` | no | — | Anthropic API key. Store as a repo secret. Required when using a Claude model (the default). |
| `openai_api_key` | no | — | OpenAI API key. Required when `model` is an OpenAI model (`gpt-*`, `o<digit>*`, `chatgpt-*`). |
| `ollama_api_key` | no | — | Ollama Cloud API key. Not required for local Ollama daemons. |
| `ollama_host` | no | (inferred) | Optional Ollama base URL override (local daemon or Ollama Cloud). |
| `provider` | no | (inferred) | LLM provider override (`anthropic` \| `openai` \| `ollama`). Inferred from `model` when omitted. |
| `github_token` | no | `${{ github.token }}` | Needs `pull-requests: write` permission. |
| `model` | no | `.vor.yml` `model`, else `claude-sonnet-4-6` | Model ID. When set, overrides `model` in `.vor.yml`. Anthropic: `claude-sonnet-4-6`, `claude-haiku-4-5`, `claude-opus-4-7`. OpenAI: `gpt-5.6-sol`, `gpt-4.1`, `gpt-4o-mini`, `o4-mini`, etc. Ollama: `qwen3.8:27b-mlx`, `<model>:cloud`, etc. |
| `max_turns` | no | `.vor.yml` `max_turns`, else `40` | Max agent turns. When set, overrides `max_turns` in `.vor.yml`. Larger PRs may need more. |
| `config_path` | no | `.vor.yml` | Path in consumer repo to optional config file. |
| `dry_run` | no | `false` | If `true`, logs the review instead of posting. |
| `pr_number` | no | (auto) | PR number; auto-detected from `pull_request` events. |
| `allow_auto_trigger` | no | `true` | Set to `false` to restrict to manual `workflow_dispatch` triggers only. See [Trigger options](https://driches.github.io/vor/triggers/) for details. |

> **Precedence for `model` and `max_turns`:** action input, then `.vor.yml`, then the built-in default. Leave the input unset to let `.vor.yml` decide. An expression that always produces a value, such as `model: ${{ inputs.model || 'claude-sonnet-4-6' }}`, counts as set and overrides the config file on every run.

> **Codex models:** OpenAI ids prefixed `gpt-` (e.g. `gpt-5-codex`) are inferred automatically. A bare `codex-*` id isn't matched by the prefix rules — set `provider: openai` explicitly for those.

## GitHub Action outputs

| Output | Description |
|---|---|
| `review_id` | GitHub ID of the review that was created. |
| `comment_count` | Number of inline comments posted. |
| `ended` | `summary_posted` / `max_turns` / `output_truncated` / `budget_exceeded` / `aborted` / `error` / `skipped_draft` / `skipped_no_key_anthropic` / `skipped_no_key_openai` / `skipped_no_key_ollama`. `output_truncated` means the response hit the per-request output token cap mid-stream — bump `budget.max_output_tokens` rather than `max_turns`. |
| `cost_usd` | Estimated LLM API cost in USD for this run, using Vor's pricing catalog (`0` for local Ollama). |

> **OCR assets.** `image_ocr` and the OCR half of `describe_image_at_ref` need the bundled `tesseract.js` runtime and vendored language/WASM assets under `assets/ocr/` (see that directory's README). When absent they degrade to "no text" rather than failing the review. The vision half needs no local assets — it calls the configured model.
