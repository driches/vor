# Reference documentation & standards caching

Vor can read team and organization reference documentation — ADRs, coding standards, API style guides, and security runbooks — and cache them across two layers so reviews stay fast and token-efficient.

## How it works

```text
Configured sources (repo files/globs, HTTP/HTTPS URLs, cross-repo github:)
  │
  ▼
Layer 1 — Disk / CI content cache (~/.vor/cache/references or $VOR_CACHE_DIR)
  ├─ Local repo refs: keyed by ref + source fingerprint (mtime/size or SHA-256)
  └─ Remote URL / GitHub refs: fresh TTL -> zero-network cache hit; expired ->
     conditional ETag / If-Modified-Since (304 Not Modified) + stale_on_error fallback
  │
  ▼
Normalize & split into two tiers (byte-deterministic order, capped at max_docs / max_doc_bytes)
  ├─ Fits <= max_inline_bytes (and not mode: on_demand) ─► Inline system-prompt prefix
  └─ mode: on_demand or overflows max_inline_bytes ──────► Compact catalog + headings
  │
  ▼
Layer 2 — LLM prompt cache (stable prefix first, volatile repo/PR context after)
  ├─ System blocks: stable base + focus + inline org/repo refs (ordered url -> pinned github -> repo) before volatile architecture/context
  ├─ Anthropic: prompt_cache.anthropic_ttl ('5m' or '1h' when inline_docs > 0, <= 4 breakpoints total)
  └─ OpenAI: stable <=64-char repo prompt_cache_key ('vor:<owner>/<repo>') & optional openai_retention ('in_memory' | '24h')
  │
  ▼
During PR review: when on-demand docs exist, agent searches via read_reference_doc({ query }) and slices narrow line ranges (120 lines / 8 KB, 32 KB run cap)
```

## Choosing between `context.include` and `references`

Both feed documentation to the review agent, for different workloads:

| Capability | `context.include` (`AGENTS.md`, `CLAUDE.md`) | `references.sources` |
|---|---|---|
| Best for | Concise repo conventions always needed inline | ADRs, style guides, API specs, and multi-file standard libraries |
| Sources | Repo-relative file paths only | Repo paths/globs, HTTP/HTTPS URLs, cross-repo `github:` paths/globs |
| Delivery | Always embedded in system prompt (up to `max_context_bytes`) | Hybrid: inline prefix up to `max_inline_bytes` + on-demand `read_reference_doc` |
| Persistent disk & ETag cache | No | Yes (`vor refs sync`, `actions/cache`, `stale_on_error`) |
| LLM prompt-cache TTL / key derivation | Shared system prompt | Explicit `5m`/`1h` Anthropic TTL & derived OpenAI `prompt_cache_key` |

Do not list the same file in both `context.include` and `references.sources`, or the system prompt will carry it twice.

## Quick start

Configure `references:` in `.vor.yml`:

```yaml
references:
  enabled: true
  sources:
    - docs/standards.md
    - "docs/adr/**/*.md"
    - https://example.com/engineering/api-guide.html
    - github:acme/engineering-standards/docs/ddd.md@main
    - id: runbook
      title: Production Incident Runbook
      path: docs/runbook.md
      mode: on_demand
    - id: payments-adr
      path: docs/adr/payments-idempotency.md
      applies_to:
        - "src/payments/**"
        - "src/billing/**"
```

You can also scope a Markdown document directly in its YAML frontmatter when `applies_to` is omitted in `.vor.yml`:

```markdown
---
title: Payments Idempotency ADR
applies_to: ["src/payments/**"]
---
```

## Supported sources

Each entry in `references.sources` can be a shorthand string or an object:

| Shorthand / Field | Example | Behavior |
|---|---|---|
| Repo file (`path`) | `docs/standards.md` | Reads file at PR HEAD (or local working tree). |
| Repo glob (`glob`) | `docs/adr/**/*.md` | Expands matching repo files in sorted order. |
| Remote URL (`url`) | `https://example.com/guide.html` | Fetches HTTP/HTTPS text or markdown; strips HTML chrome (`script`/`style`/`nav`/`footer`) into clean markdown text. Cloud metadata hosts are blocked. |
| Cross-repo GitHub (`github`) | `github:org/repo/docs/std.md@main` | Reads files or globs from another GitHub repo (including private org repos using `github_token` / `GITHUB_TOKEN`). |

Object fields: `id`, `title`, `path`, `glob`, `url`, `github`, `mode` (`auto` | `inline` | `on_demand`), `ttl_seconds` (per-source TTL override), and `applies_to` (glob string or list of globs scoping when the doc is promoted inline on a PR).

## Hybrid inline + on-demand delivery & path scoping

Large reference libraries do not need to flood every turn's prompt:

- `inline` / `auto` documents are packed into the stable system-prompt prefix up to `max_inline_bytes` (default `80000` bytes). Unscoped docs stay in the cacheable prefix ahead of PR-scoped `applies_to` docs (`url` -> pinned `github:` -> floating `github:` -> `repo`).
- On PR reviews, docs with `applies_to` are promoted into the inline budget only when at least one changed PR file matches their globs; non-matching scoped docs stay `on_demand` without spending inline budget or emitting overflow warnings. Commands without PR file context (`vor refs sync`, `vor refs status`, `vor mcp`) pack the full corpus in declaration/mode order.
- Documents marked `mode: on_demand`, non-matching `applies_to` docs, or `auto` documents that exceed `max_inline_bytes` remain indexed in a compact catalog table (ID, title, size, key sections with line ranges such as `Token Rotation (L18-42)` across Markdown `H1–H4` headings and JSON/YAML OpenAPI `paths` endpoints).
- The agent queries on-demand docs using BM25-scored section search via `read_reference_doc({ query })` or `read_reference_doc({ id, query })` (scoring across title, heading, and multi-line section bodies with `±2`-line snippets and a per-doc diversity cap of `3` hits across corpus-wide searches), jumps directly to a heading via `read_reference_doc({ id, section })`, or reads bounded `read_reference_doc({ id, start_line, end_line })` slices (`120` lines / `8 KB` per call, `32 KB` per run).
- When all documents fit inline (`on_demand_docs.length === 0`), `read_reference_doc` is omitted from the tool list; inline IDs also return `{ ok: true, id, in_system_prompt: true }` without duplicating content.
- Failed URLs, missing refs, and truncations are reported under `### Reference coverage` in the PR review summary.
- Individual documents are capped at `max_doc_bytes` (default `100000`) and total documents at `max_docs` (default `100`).

## Two-layer caching

### 1. Persistent disk & CI content cache

Normalized documents and metadata (SHA-256 content hash, `ETag`, `Last-Modified`, resolved final URL, source fingerprint, headings, and timestamps) are stored in `references.cache.dir` (defaults to `$VOR_CACHE_DIR/references` or `~/.vor/cache/references`). Writes use exclusive temporary files plus atomic rename, deduplicating identical bodies under `blobs/<sha256>.txt` while capping total cache size at `references.cache.max_bytes` (default `52428800` / 50 MiB, enforced with LRU eviction).

- **TTL & conditional revalidation:** Remote HTTP/HTTPS and cross-repo GitHub entries within `ttl_seconds` (default `86400` / 24h) hit disk with zero network calls. Expired URLs send `If-None-Match` / `If-Modified-Since` headers (including after cached cross-origin redirects, without sending ETags to redirector origins) and refresh via `304 Not Modified` without re-downloading.
- **PR HEAD accuracy, blob-SHA keying, & local invalidation:** Repo sources on PRs resolve the tree once via `git.getTree` and key immutable blobs by Git blob SHA (`:blob:<sha>`), so unchanged standards files hit disk across PR commits with zero file re-fetches. If a referenced file is confirmed absent (`404`) at PR HEAD, Vor skips it with a warning rather than reading an obsolete checkout copy from disk (transient API errors still fall back to the workspace copy). In local CLI/MCP runs against `WORKTREE` or `HEAD`, keys include workspace and `mtime`/size metadata so local edits invalidate immediately.
- **Offline resilience:** When `stale_on_error: true` (default), transient HTTP/GitHub failures serve the last cached copy with a warning instead of dropping standards or failing the review.
- **Security guards:** Remote URL fetches resolve DNS and block loopback, private, link-local, and cloud-metadata IPs (including across HTTP redirects). Disk cache reads and writes validate SHA-256 content integrity and reject symlinks (`lstatSync` upfront plus `O_NOFOLLOW` on POSIX). Unauthenticated local reviews pass `githubOctokit: null` to block remote cross-repo `github:` fetches cleanly while still expanding local repo globs.

Persist the cache across GitHub Actions runs with `actions/cache`:

```yaml
- uses: actions/cache@v4
  with:
    path: ~/.vor/cache/references
    key: vor-refs-${{ github.repository }}-${{ hashFiles('.vor.yml') }}
    restore-keys: |
      vor-refs-${{ github.repository }}-
```

### 2. LLM prompt caching

The rendered reference section sits in the stable system-prompt block (`stable` before volatile `architecture`, `prompt.additions`, and `context.include`) and never embeds timestamps or cache hit/miss counters:

- **Anthropic (`prompt_cache.anthropic_ttl`):** Splits `system` into `[stable, volatile]` text blocks (keeping total `cache_control` breakpoints `<= 4` across `tools`, `system`, and the 2 sliding-window message breakpoints) so PR edits to `CLAUDE.md` or `.vor/architecture.yml` do not bust the cached reference prefix. Uses `{ type: 'ephemeral' }` (`5m` default) or `{ type: 'ephemeral', ttl: '1h' }` when `anthropic_ttl: 1h` is set **and** at least one inline reference document is loaded (`inline_docs.length > 0`). Conversation message breakpoints stay on the `5m` tier.
- **OpenAI (`prompt_cache.auto_openai_cache_key`, `prompt_cache.openai_retention`):** When enabled and `providers.openai.prompt_cache_key` is unset, derives a stable `<= 64`-char repo routing key (`vor:<owner>/<repo>`, SHA-256-shortened when longer than 64 characters) without embedding `corpus_digest`, letting OpenAI longest-prefix matching hit across partial doc edits. Set `prompt_cache.openai_retention: 24h` (or `providers.openai.prompt_cache_retention: 24h`) to request `24h` retention on capable OpenAI models when inline references are active.

## CLI & MCP tools

Inspect, pre-warm, and manage the reference cache locally or in CI:

```sh
vor refs sync                 # load sources and populate disk cache
vor refs sync --refresh       # bypass fresh TTLs and revalidate all sources
vor refs status               # inspect cached entries, tokens, cache/inline budgets, and overlaps
vor refs show <id> [--cached] # print normalized content for one doc (offline via --cached)
vor refs prune [--stale] [--orphans] [--dry-run]  # evict stale/orphaned entries and blobs
vor refs clear [--id <id>]    # clear cached entries and orphaned blobs
```

Cold miss vs warm hit example from `vor refs sync`:

```text
# First run (cold miss):
Loaded 7 doc(s) (1 inline ~319 est. tokens / 1277 bytes, 6 on-demand)
cache stats: 0 hit, 0 revalidated, 7 fetched/written, 0 stale-fallback

# Second run (warm hit, same corpus digest):
Loaded 7 doc(s) (1 inline ~319 est. tokens / 1277 bytes, 6 on-demand)
cache stats: 7 hit, 0 revalidated, 0 fetched/written, 0 stale-fallback
```

MCP server tools exposed by `vor mcp`:

- `list_references` — loads/caches configured sources and returns the catalog + cache stats
- `read_reference` — slices by `id` (with `section` or `start_line`/`end_line`), searches one doc (`{ id, query }`), or runs BM25 section search (`{ query }`) across all configured reference docs
