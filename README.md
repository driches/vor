# Vor

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Vor" width="420">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/driches/vor/actions/workflows/ci.yml"><img src="https://github.com/driches/vor/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/driches/vor/releases"><img src="https://img.shields.io/github/v/release/driches/vor?include_prereleases&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/driches/vor" alt="MIT License"></a>
  <a href="https://github.com/marketplace/actions/vor"><img src="https://img.shields.io/badge/Marketplace-GitHub%20Action-2088FF?logo=github" alt="GitHub Marketplace"></a>
  <a href="https://github.com/driches/vor/discussions"><img src="https://img.shields.io/github/discussions/driches/vor" alt="Discussions"></a>
</p>

<p align="center">
  <strong><a href="https://driches.github.io/vor/">Documentation &amp; site →</a></strong>
</p>

> **Grounded like a scanner. Adaptive like a reviewer.** Static tools miss intent; raw LLM prompts guess on vibes. Vor pairs deterministic security and architecture checks with an agentic LLM (Claude, OpenAI, or local/cloud Ollama) that investigates callers, reads your ADRs and rules, and validates every finding against the real diff — in your terminal, web dashboard, MCP server, or GitHub Actions.

## How you can run Vor

One orchestrator and one `.vor.yml` config power every surface:

| Surface | Best for | Entry point |
|---|---|---|
| **Local CLI** | Pre-push reviews, non-GitHub repos, offline/local Ollama reviews, whole-repo architecture checks, and reference cache management | `npx @driches/vor review` |
| **Web Dashboard** | Browsing past local review runs and launching new reviews from a browser (loopback-only UI) | `vor dashboard` |
| **MCP Server** | Exposing Vor to coding agents over **stdio** (local) or **Streamable HTTP** (local or Tailscale-hosted) with 11 tools including `review_pr`, `review_diff`, and multi-workspace allowlisting | `vor mcp` |
| **GitHub Action** | Automated PR reviews with inline comments, one-click suggestions, and sticky updates in CI | `uses: driches/vor@v0` |

## Why Vor

**Deterministic checks first, adaptive AI judgment second.** Six deterministic scanners run by default at zero token cost (dependency CVEs via OSV.dev, 21 high-confidence secret patterns, multi-language SAST with optional offline Semgrep, debris detection, SQL migration safety, and npm dependency hygiene), plus three opt-ins (repo conventions, coverage delta, and image OCR) — while a tool-using agent maps cross-file blast radius, inspects callers and cached ADRs, and catches the logic and design flaws static tools miss.

**Architecture boundaries and team standards are first-class.** Enforce hexagonal, DDD, clean, layered, modular-monolith, or custom rules across PRs and entire repositories (`vor arch check`), and feed cached ADRs, style guides, and runbooks straight into reviews with two-layer disk + prompt caching.

**No third-party code-review vendor sees your code.** Diffs and context go directly to the LLM provider you configure — Anthropic, OpenAI, or your own local Ollama daemon at \$0 API cost. No separate SaaS, no per-seat subscription, and cost is metered per run via `cost_usd`.

**Comments can't land on lines that don't exist.** Every inline finding is validated against the actual diff before being emitted. On rejection, the agent gets a structured hint with valid ranges and self-corrects — hallucinated line numbers are structurally impossible.

**One engine everywhere.** Run the exact same pipeline from your terminal before pushing, in a browser dashboard, from remote agents over Tailscale via MCP, or automatically on every GitHub pull request.

## Getting started

### 1. Local CLI & dashboard

Use Node 24 for the CLI, dashboard and MCP server. The GitHub Action sets up its own Node 24 runtime.

Review uncommitted changes or a branch range directly against local git — works on any repo, including offline with local Ollama.

```sh
# Use ANTHROPIC_API_KEY, OPENAI_API_KEY, or local Ollama (no key required)
npx @driches/vor review                                        # review uncommitted changes
npx @driches/vor review --range --base origin/main --head HEAD # review a branch range
npx @driches/vor review --provider ollama --model qwen3.8:27b-mlx

# Zero-LLM-cost deterministic commands
npx @driches/vor arch check                                    # enforce architecture rules across the repo
npx @driches/vor refs sync                                     # warm cached reference documentation
npx @driches/vor config validate                               # validate .vor.yml and architecture config

# Local web UI (http://127.0.0.1:4310, loopback only)
vor dashboard
```

See [Local usage →](https://driches.github.io/vor/local/) for the full CLI reference.

### 2. MCP server (local stdio or Tailscale Streamable HTTP)

Expose 11 tools (`list_workspaces`, `review_local_changes`, `review_pr`, `review_diff`, `list_runs`, `get_run`, `get_config`, `check_architecture`, `explain_architecture`, `list_references`, `read_reference`) to Claude Code or any MCP client:

```sh
# Local stdio (default)
claude mcp add vor -- npx -y @driches/vor mcp

# Local or Tailscale Streamable HTTP with multi-workspace allowlisting
vor mcp --transport http --host 127.0.0.1 --port 4311 \
  --workspace /path/to/repo-a \
  --workspace /path/to/repo-b
tailscale serve --bg --https=443 http://127.0.0.1:4311

# Connect a remote client over your tailnet
claude mcp add --transport http vor https://<node>.<tailnet>.ts.net/mcp
```

Non-loopback HTTP binds require `VOR_MCP_TOKEN` / `--token` unless `--allow-unauthenticated` is explicitly passed. See [MCP Server →](https://driches.github.io/vor/mcp/) for Bearer auth, stateless mode, Ollama overrides, and client configs.

### 3. GitHub Action

Add `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY` / `OLLAMA_API_KEY`) as a repo secret and create `.github/workflows/vor.yml`:

```yaml
name: Vor
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      pr_number:
        description: 'PR number to review'
        required: true

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: driches/vor@v0
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          pr_number: ${{ inputs.pr_number }}
```

By default, GitHub reviews post as `COMMENT` — Vor never auto-blocks. Want comment-triggered (`/review`) or manual-only runs? See [Trigger options →](https://driches.github.io/vor/triggers/).

## What a review looks like

Every surface produces the same structured findings:

- **Anchored inline findings** tied to specific diff lines — not a wall of text at the bottom
- **Severity tags** — `[CRITICAL · bug]`, `[IMPORTANT · security]`, `[MINOR · readability]`
- **Concrete suggestions** — ` ```suggestion ``` ` blocks (one-click apply in GitHub) or multi-file `remediation` steps for architecture findings
- **A "why it matters" sentence** — user impact or maintainability cost, not just "this is wrong"
- **A summary** with strengths, overall assessment (`Approve` / `Comment` / `Request changes`), reasoning, and `Scanner coverage` if any scanner failed or lacked a binary
- **Provenance tags** — deterministic findings tagged `_via OSV · GHSA-…_`, `_via secrets scan_`, `_via architecture scan · <rule>_`, and reference violations citing `[doc-id]`

Local CLI, dashboard, and MCP return the findings in your terminal, browser, or tool output; GitHub Actions posts them inline in a single sticky PR review.

## LLM providers

The provider is inferred from the model ID, or set explicitly with `provider` / `--provider`:

- **Anthropic Claude** — `claude-sonnet-4-6` (default), `claude-haiku-4-5`, `claude-opus-4-7` (`ANTHROPIC_API_KEY`)
- **OpenAI (Responses API)** — `gpt-5.6-sol`, `gpt-4.1`, `gpt-4o-mini`, `o4-mini`, `gpt-5-codex` (`OPENAI_API_KEY`)
- **Ollama (local & cloud)** — local models via `name:tag` (e.g. `qwen3.8:27b-mlx` at `http://localhost:11434/v1`, no API key required) or Ollama Cloud via `*:cloud` / `*-cloud` or explicit `provider: ollama` (`OLLAMA_API_KEY`, `OLLAMA_HOST`)

### Recommended models

Based on our multi-tier evals (real multi-file PRs in `Qodo/PR-Review-Bench`, `CIRCL` CVEs, and synthetic correctness/reference/negative-control suites):

| Use case | Model | Provider / Host | Key results |
| --- | --- | --- | --- |
| Best overall quality & multi-file depth | `kimi-k3.1-pro` | `ollama` (Ollama Cloud) | `75%` Qodo recall, `100%` Adj. P (`0` FP), `4/4` CIRCL CVEs (`2/2` clean), `100%` hard cases |
| Best paid-API default & Anthropic-only features | `claude-sonnet-4-6` | `anthropic` | `65%` Qodo recall, `97%` Adj. P (`1` FP), `100%` Tier 2 F1; supports `image_understanding` & `worker_delegation` |
| Deep high-cache alternative | `deepseek-v4.1-flash:1214` | `ollama` (Ollama Cloud) | `58%` Qodo recall (`250k` cap), `100%` Adj. P (`0` FP), `93%` cache hit, `50%` on `tauri#1` |
| Fastest cloud reviewer | `nemotron-3.5-super` | `ollama` (Ollama Cloud) | `7s/PR` Tier 2, `10m` Qodo (`48%` recall, `0` FP), `2/2` clean CIRCL controls |
| Best fully local / offline | `qwen3.8:27b-mlx` | `ollama` (local) | `98%` Tier 2 F1 (`100%` recall, `0` Neg-Ctrl FP), `3/3` completed CIRCL CVEs at `$0` API cost |

Avoid `north-mini-code-1.0:mlx-mxfp8` (dropped tool calls on `7/9` Tier 2 cases) and note that `glm-5.4` was noisier (`5` FP on Tier 2). See [docs/eval-findings.md](docs/eval-findings.md) for the full benchmark breakdown.

## Security & quality scanning

Deterministic scanners run in parallel with the AI review at zero token cost:

- **Dependency CVEs** (default on) — queries [OSV.dev](https://osv.dev) for changed lockfiles: npm (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`), PyPI (`requirements.txt`, `poetry.lock`), Go (`go.sum`), and crates.io (`Cargo.lock`)
- **Secrets** (default on) — 21 high-confidence credential patterns across added lines (AWS, GitHub, Anthropic/OpenAI, GitLab, Slack, Stripe, Google, npm, Hugging Face, SendGrid, DigitalOcean, PEM keys, JWTs), masked before output
- **SAST** (default on) — ESLint, `tsc`, knip, Ruff, `dart analyze`, golangci-lint, actionlint, and Semgrep (including strictly offline `.vor/semgrep-rules/` mode)
- **Debris, migration safety & dependency hygiene** (default on) — conflict markers, debuggers, focused tests, stray logs, destructive DDL / `NOT NULL` without default, lockfile drift, wildcard ranges, and non-registry deps
- **Conventions, coverage delta & image OCR** (opt-in) — custom regex/line-length rules, uncovered added lines (Vitest/Jest/pytest-cov), and OCR secret scanning inside screenshots/images (plus optional LLM visual understanding via `describe_image_at_ref`)

→ [Security scanning docs](https://driches.github.io/vor/security-scanning/)

## Architecture standards

Enforce `hexagonal`, `ddd`, `clean`, `layered`, `modular-monolith`, or `custom` boundaries on diffs and across entire repositories:

- **Multi-language import & monorepo resolution** — TypeScript/JavaScript, Python, Go, Dart, Rust, Java/Kotlin, and C# at zero token cost
- **Graph analysis & baselines** — circular dependency detection, fan-in/fan-out coupling budgets, `strict_layers`, and `.vor/arch-baseline.json` (`vor arch check`)
- **Semantic LLM enforcement** — injects your configured layers, contexts, and `principles` into the review prompt

→ [Architecture standards docs](https://driches.github.io/vor/architecture-standards/)

## Reference documentation

Feed ADRs, style guides, API specs, and runbooks into reviews without bloating prompt cost:

- **Multiple source types** — repo files/globs, HTTP/HTTPS URLs (HTML converted to Markdown), and cross-repo `github:` docs with optional `applies_to` path scoping
- **Two-layer caching** — atomic content-addressed disk/ETag cache (`vor refs sync`, `vor refs status`, `vor refs prune`) plus deterministic prompt-cache prefix packing (`5m`/`1h` Anthropic TTL, OpenAI cache keys)
- **On-demand reading & citations** — BM25 section search via `read_reference_doc` and mandatory `[doc-id]` rule citations

→ [Reference documentation docs](https://driches.github.io/vor/references/)

## Configuration

Drop a `.vor.yml` in your repo root to configure the model, provider, focus areas, severity floor, comment caps, exclusions, token budgets, scanners, architecture rules, and reference sources — shared identically across CLI, dashboard, MCP, and GitHub Actions.

→ [Full configuration reference](https://driches.github.io/vor/configuration/)

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for branch naming, the dogfood workflow, and the release process. Good first contributions are tagged [`good first issue`](https://github.com/driches/vor/labels/good%20first%20issue). By contributing you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Support

- **Questions, ideas, show-and-tell** → [GitHub Discussions](https://github.com/driches/vor/discussions)
- **Bugs and feature requests** → [Open an issue](https://github.com/driches/vor/issues/new/choose)
- **Security vulnerabilities** → [GitHub Security Advisories](https://github.com/driches/vor/security/advisories/new) — please don't file public issues for vulnerabilities

See [SUPPORT.md](SUPPORT.md) for more.

## License

MIT
