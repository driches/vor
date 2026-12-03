# How it works

## The review pipeline

1. The action fetches PR metadata, the file list, and the full unified diff via the GitHub API.
2. It computes **reviewable line ranges** for each file — the added lines plus context lines inside diff hunks.
3. It loads `.vor.yml` (plus optional `.vor/architecture.yml`), any convention files listed in `context.include` (CLAUDE.md, AGENTS.md, etc.) from PR HEAD, and configured `references.sources` via the two-layer disk/ETag + prompt cache.
4. It builds a byte-deterministic system prompt that includes the repo's conventions, severity calibration, configured architecture rules/principles, inline reference docs, and any `prompt.additions`.
5. It runs a **cross-file impact pre-pass** (blast radius): for each public symbol the PR adds or modifies, grep the checkout for references elsewhere in the codebase. The result is folded into the agent's prompt so it can check call-site compatibility before posting a breaking-change finding.
6. The **agent loop** runs with 9 base custom tools (and up to 3 conditional tools — `describe_image_at_ref`, `worker_check_usage_claim`, and `read_reference_doc` for on-demand/overflow reference docs) with no built-in filesystem or shell access:
   - Read: `get_pr_metadata`, `list_changed_files`, `get_pr_diff`, `read_file_at_ref`, `grep_repo_at_ref`, `read_repo_context_file` (plus conditional `describe_image_at_ref`, `worker_check_usage_claim`, `read_reference_doc`)
   - Write: `post_inline_comment` (validated), `post_summary` (terminates the loop), `skip_file`
7. In parallel, the deterministic scanners run: `dependency-cve` queries OSV.dev for vulnerabilities in changed lockfiles; `secrets` scans added diff lines for credential patterns; `sast` runs the repo's own linters against changed files; and `architecture` (when enabled, independent of `security.enabled`) checks import/layer/context boundaries against `.vor.yml` / `.vor/architecture.yml`.
8. Every `post_inline_comment` call is validated against the reviewable line ranges. On rejection, the agent gets a structured `{ reason, hint }` listing the actual valid ranges so it can self-correct and retry.
9. After `post_summary`, findings from the agent and all scanners are filtered by severity floor, per-file cap, and global cap. If `review.sticky` is on, prior reviews from this agent on the PR are dismissed. A single review is posted via `octokit.pulls.createReview`.

## Why hallucinated line numbers are impossible

The three failure modes that plague naive "ask the AI to review the PR" approaches:

1. **Output is prose, not actionable.** The agent has no free text output channel. Findings can only reach the PR via `post_inline_comment` or `post_summary`. Anything written to stdout is logged for debugging but invisible to the PR.

2. **Comments don't land inline.** The action uses `pulls.createReview` with a `comments[]` array that carries `path`, `line`, `side`, and ` ```suggestion ``` ` blocks. GitHub anchors each one to the exact diff line.

3. **Hallucinated lines.** The `post_inline_comment` validator rejects any `(path, line)` pair outside `reviewable_lines` and returns the valid ranges as a structured hint so the agent retries with a real line. The agent cannot post on a line that doesn't exist in the diff.

## Prior review awareness

On a re-run, the orchestrator fetches the agent's prior inline threads on the PR (identified by a marker in the review body) plus any author replies. These are folded into the agent's prompt so it doesn't re-raise findings the author already closed or pushed back on ("won't fix", "by design", etc.).

A finding is still re-raised if the author acknowledged it without resolving it ("good catch", "fixing in next push") — pushback suppression requires explicit rejection, not just acknowledgment.

## Cross-file impact (blast radius)

Before the agent loop runs, a deterministic zero-token pre-pass extracts the public symbols the PR adds or modifies (TypeScript/JavaScript exports, Python module-level `def`/`class`, exported Go funcs/types) from the diff's added lines, then uses the same `git grep` machinery as the `grep_repo_at_ref` tool to find references to each one elsewhere in the checkout. The result is a compact "Cross-file impact" block in the agent's prompt listing each changed symbol and the files that reference it.

The pass is bounded (`context.blast_radius.max_symbols` defaults to 30, `max_refs_per_symbol` to 8), excludes non-call-site paths (`dist/`, `node_modules/`, prose files like `CHANGELOG.md`), and degrades gracefully — a workspace that isn't a git checkout, or any grep failure, produces an empty map rather than failing the review. Disable per-repo with `context.blast_radius.enabled: false`.

## Architecture standards enforcement

Architecture checking runs independently of `security.enabled` in two complementary layers:

1. **Deterministic structural scan (`src/scanners/architecture.ts`)** extracts imports across TypeScript/JavaScript, Python, Go, Dart, Rust, Java/Kotlin, and C#, resolves relative paths, workspace aliases (`tsconfig.json`, `go.mod`/`go.work`, `pubspec.yaml`), and external packages, classifies each file by layer and bounded context, and evaluates layer rules, `forbid_packages`/`allow_packages`, context isolation, and custom rules. On PRs, only violations on **PR-added lines** are emitted (preventing pre-existing debt in untouched lines from spamming unrelated PRs), while whole-repo CI runs via `vor arch check` scan the entire repository and support `.vor/arch-baseline.json`.
2. **Semantic LLM enforcement (`src/architecture/prompt.ts`)** injects the resolved layer/context model and configured `principles` into the review agent's system prompt so the model catches design leaks static import graphs cannot see.

See [Architecture standards →](https://driches.github.io/vor/architecture-standards/) for the complete 5-stage pipeline, worked examples, and CLI reference.

## Reference documentation & two-layer caching

Configured `references.sources` (repo files/globs, HTTP/HTTPS URLs, and cross-repo `github:` docs) flow through two caching layers:

1. **Layer 1 — Persistent disk & CI content cache (`src/references/cache.ts`)** stores SHA-256-verified normalized documents under `~/.vor/cache/references` (or `$VOR_CACHE_DIR`), honoring `ttl_seconds`, `ETag`/`If-Modified-Since` `304` revalidation, `mtime`/size fingerprinting for local files, and `stale_on_error` fallback.
2. **Layer 2 — Deterministic prompt cache & hybrid delivery (`src/references/prompt.ts`)** packs `inline` and fitting `auto` documents up to `max_inline_bytes` into a byte-stable system-prompt prefix (no timestamps or hit counters), leaves overflow and `on_demand` docs in a compact catalog read via `read_reference_doc({ id | query })`, and pairs with Anthropic `5m`/`1h` TTLs or a derived OpenAI `prompt_cache_key`.

See [Reference documentation →](https://driches.github.io/vor/references/) for configuration, cache-tier trade-offs, and security guards.
