# How it works

## One orchestrator across every surface

A single orchestrator (`src/orchestrator.ts`) drives every way of running Vor:

- **GitHub Actions & MCP `review_pr`** fetch PR metadata, files, and diffs via Octokit and post (or dry-run) a single PR review.
- **Local CLI (`vor review`), dashboard (`vor dashboard`), and MCP `review_local_changes`** run through a git-backed `FakeOctokit` against your working tree or a committed `<base>...<head>` range — no GitHub round-trip required.
- **MCP `review_diff`** parses a submitted unified diff with optional file contents and `.vor.yml` into an isolated temporary workspace for dry-run review.

## The review pipeline

1. The orchestrator fetches metadata, the file list, and the full unified diff from GitHub, local git, or the submitted diff.
2. It computes **reviewable line ranges** for each file — the added lines plus context lines inside diff hunks.
3. It loads `.vor.yml` (plus optional `.vor/architecture.yml`), any convention files listed in `context.include` (`AGENTS.md`, `CLAUDE.md`, etc.), and configured `references.sources` via the two-layer disk/ETag + prompt cache.
4. It builds a byte-deterministic system prompt that includes the repo's conventions, severity calibration, configured architecture rules/principles, inline reference docs, and any `prompt.additions`.
5. It runs a **cross-file impact pre-pass** (blast radius): for each public symbol the change adds or modifies, grep the checkout for references elsewhere in the codebase and fold the result into the agent's prompt.
6. The **agent loop** runs against Anthropic Claude, OpenAI (Responses API), or Ollama (local or cloud Chat Completions) with 9 base custom tools (and up to 3 conditional tools — `describe_image_at_ref`, `worker_check_usage_claim`, and `read_reference_doc` for on-demand/overflow reference docs) and no built-in filesystem or shell access:
   - Read: `get_pr_metadata`, `list_changed_files`, `get_pr_diff`, `read_file_at_ref`, `grep_repo_at_ref`, `read_repo_context_file` (plus conditional `describe_image_at_ref`, `worker_check_usage_claim`, `read_reference_doc`)
   - Write: `post_inline_comment` / `post_inline_comments` (validated), `post_summary` (terminates the loop), `skip_file`
7. In parallel, the deterministic scanners run:
   - Six default security/quality scanners: `dependency-cve` (OSV.dev), `secrets` (21 default patterns), `sast` (repo linters + optional offline Semgrep), `debris`, `migration-safety`, and `dependency-hygiene`.
   - Three opt-in scanners: `conventions`, `coverage-delta`, and `image-ocr`.
   - The independent `architecture` scanner (when enabled, regardless of `security.enabled`).
8. Every `post_inline_comment` / `post_inline_comments` call is validated against the reviewable line ranges. On rejection, the agent gets a structured `{ reason, hint }` listing valid ranges so it can self-correct and retry.
9. After `post_summary`, findings from the agent and all scanners are deduplicated, filtered by severity floor, per-file cap (preserving `critical` findings), and global cap, and any failed or missing scanners are reported in a `Scanner coverage` summary section. In GitHub Actions, if `review.sticky` is on, prior agent reviews are dismissed and a single review is posted via `octokit.pulls.createReview`. Local CLI, dashboard, and MCP return the same structured findings directly.

## Why hallucinated line numbers are impossible

The three failure modes that plague naive "ask the AI to review the diff" approaches:

1. **Output is prose, not actionable.** The agent has no free-text output channel. Findings can only reach the review via `post_inline_comment` / `post_inline_comments` or `post_summary`. Anything written to stdout is logged for debugging but never appears as a finding.

2. **Comments don't land inline.** The review carries a structured array of findings with `path`, `line`, `side`, `why_it_matters`, and ` ```suggestion ``` ` blocks (or multi-file `remediation` for architecture findings). GitHub Actions anchors each one to the exact diff line; CLI, dashboard, and MCP display the same anchored structure.

3. **Hallucinated lines.** The comment validator rejects any `(path, line)` pair outside `reviewable_lines` and returns the valid ranges as a structured hint so the agent retries with a real line. The agent cannot comment on a line that doesn't exist in the diff.

## Prior review awareness (GitHub PRs)

On a GitHub PR re-run, the orchestrator fetches the agent's prior inline threads on the PR (identified by a marker in the review body) plus any author replies. These are folded into the agent's prompt so it doesn't re-raise findings the author already closed or pushed back on ("won't fix", "by design", etc.).

A finding is still re-raised if the author acknowledged it without resolving it ("good catch", "fixing in next push") — pushback suppression requires explicit rejection, not just acknowledgment.

## Cross-file impact (blast radius)

Before the agent loop runs, a deterministic zero-token pre-pass extracts the public symbols the change adds or modifies (TypeScript/JavaScript exports, Python module-level `def`/`class`, exported Go funcs/types) from added lines, then uses the same `git grep` machinery as `grep_repo_at_ref` to find references elsewhere in the checkout. The result is a compact "Cross-file impact" block in the agent's prompt listing each changed symbol and the files that reference it.

The pass is bounded (`context.blast_radius.max_symbols` defaults to 30, `max_refs_per_symbol` to 8), excludes non-call-site paths (`dist/`, `node_modules/`, prose files like `CHANGELOG.md`), and degrades gracefully — a workspace that isn't a git checkout, or any grep failure, produces an empty map rather than failing the review. Disable per-repo with `context.blast_radius.enabled: false`.

## Architecture standards enforcement

Architecture checking runs independently of `security.enabled` in two complementary layers:

1. **Deterministic structural scan (`src/scanners/architecture.ts`)** extracts imports across TypeScript/JavaScript, Python, Go, Dart, Rust, Java/Kotlin, and C#, resolves relative paths, workspace aliases (`tsconfig.json`, `go.mod`/`go.work`, `pubspec.yaml`, Cargo/npm/pnpm workspaces), and external packages, classifies each file by layer and bounded context, and evaluates layer rules, `forbid_packages`/`allow_packages`, context isolation, and custom rules. On diff reviews, only violations on **added lines** (plus cross-boundary renames) are emitted, while whole-repo checks via `vor arch check` scan the entire repository and support cycle detection, coupling budgets, and `.vor/arch-baseline.json`.
2. **Semantic LLM enforcement (`src/architecture/prompt.ts`)** injects the resolved layer/context model and configured `principles` into the review agent's system prompt so the model catches design leaks static import graphs cannot see.

See [Architecture standards →](https://driches.github.io/vor/architecture-standards/) for the complete pipeline, worked examples, and CLI reference.

## Reference documentation & two-layer caching

Configured `references.sources` (repo files/globs, HTTP/HTTPS URLs, and cross-repo `github:` docs) flow through two caching layers:

1. **Layer 1 — Persistent disk & CI content cache (`src/references/cache.ts`)** stores SHA-256-verified content-addressed blobs under `~/.vor/cache/references` (or `$VOR_CACHE_DIR`), honoring `ttl_seconds`, `ETag`/`If-Modified-Since` `304` revalidation, `mtime`/size fingerprinting for local files, and `stale_on_error` fallback.
2. **Layer 2 — Deterministic prompt cache & hybrid delivery (`src/references/prompt.ts`)** packs `inline` and fitting `auto` documents (respecting `applies_to` path scoping on diffs) up to `max_inline_bytes` into a byte-stable system-prompt prefix, leaves overflow and `on_demand` docs in a compact catalog read via `read_reference_doc({ id | section | query })`, and pairs with Anthropic `5m`/`1h` TTLs or a derived OpenAI `prompt_cache_key`.

See [Reference documentation →](https://driches.github.io/vor/references/) for configuration, cache-tier trade-offs, and security guards.
