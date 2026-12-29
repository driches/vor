# Local usage

Run Vor directly against your local git repository — for pre-push reviews, non-GitHub repositories, fully local/offline Ollama reviews, whole-repo architecture checks, reference cache management, the local web dashboard, and MCP hosting. Every local review runs in dry-run mode; nothing is posted to GitHub.

Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` for cloud models, or run locally with Ollama (`http://localhost:11434/v1`, no API key required). For Ollama Cloud, set `OLLAMA_API_KEY` (and optionally `OLLAMA_HOST`).

Run history and dashboard assets live under `~/.vor/` (override with `VOR_HOME`).

## Install

Use Node 24 to match the development and GitHub Actions environment. The next release supports Node `^22.13.0 || ^24.0.0 || >=26.0.0` and drops Node 20.

Run without installing:

```sh
npx @driches/vor review
```

Install once for a shorter command:

```sh
npm i -g @driches/vor
vor review
```

## Review commands

```sh
# Review uncommitted changes (auto-detects working tree vs branch range)
vor review

# Review a branch against a base
vor review --range --base origin/main --head HEAD

# Run fully locally with Ollama (no API key required)
vor review --provider ollama --model qwen3.8:27b-mlx

# Run against Ollama Cloud (requires OLLAMA_API_KEY)
OLLAMA_API_KEY=... vor review --provider ollama --model kimi-k3.1-pro

# Target a custom Ollama host (local LAN/Tailscale or force local when OLLAMA_API_KEY is exported)
vor review --provider ollama --ollama-host http://localhost:11434 --model qwen3.8:27b-mlx
vor review --provider ollama --ollama-host http://100.x.y.z:11434/v1 --model qwen3.8:27b-mlx

# Use a specific config file, skip saving history, or emit JSON
vor review --config .vor.yml --no-save --json
```

If `OLLAMA_API_KEY` is exported globally in your shell, Vor defaults `--provider ollama` to Ollama Cloud (`https://ollama.com/v1`). Pass `--ollama-host http://localhost:11434` or set `providers.ollama.cloud: false` in `.vor.yml` to pin a local daemon. See [Recommended models](https://driches.github.io/vor/configuration/#recommended-models) for benchmark-backed picks across cloud and local models.

## Run history

```sh
vor runs list              # list past runs stored under ~/.vor/runs
vor runs show <id>         # show a specific run in full
```

## Config inspection

```sh
vor config show            # print the resolved .vor.yml for this directory
vor config validate        # validate .vor.yml (and referenced architecture file)
```

These commands do not require an API key and do not make provider requests.
`config show` includes any explicitly unsafe provider override in the resolved
output, and both commands warn when one is present.

## Architecture checks

Enforce configured architecture standards across the entire repository with zero LLM calls (no API key required):

```sh
vor arch check             # check repo against .vor.yml / .vor/architecture.yml
vor arch check --preset hexagonal --root src   # ad-hoc preset check
vor arch check --update-baseline               # snapshot pre-existing violations
vor arch explain src/domain/order.ts           # inspect layer/context & imports for one file
vor arch init --preset hexagonal --write       # generate starter .vor/architecture.yml
vor arch presets                               # list built-in presets
```

## Reference documentation cache

Sync, inspect, prune, and manage cached reference docs and engineering standards:

```sh
vor refs sync              # load configured reference sources into disk cache
vor refs sync --refresh    # force-revalidate / re-fetch remote sources
vor refs status            # show cached entries, age, TTL, and ETag state
vor refs show <id>         # print normalized text for one reference doc
vor refs prune             # remove stale/orphan cache entries
vor refs clear             # clear cached reference entries
```

## Dashboard

A local web UI for browsing run history and kicking off new reviews:

```sh
vor dashboard              # serves http://127.0.0.1:4310 (loopback only)
```

Use `--port` to select a port from 1 through 65535. The dashboard accepts JSON POST requests up to 1 MiB and allows 30 seconds to upload the body. These limits apply to both local reviews and GitHub PR submissions.

## MCP server

Expose Vor to agents (e.g. Claude Code) over stdio or Streamable HTTP (local or Tailscale). Available tools: `list_workspaces`, `review_local_changes`, `review_pr`, `review_diff`, `list_runs`, `get_run`, `get_config`, `check_architecture`, `explain_architecture`, `list_references`, `read_reference`.

```sh
# Local stdio
claude mcp add vor -- npx -y @driches/vor mcp

# Local or Tailscale Streamable HTTP
vor mcp --transport http --port 4311
```

See [MCP Server](https://driches.github.io/vor/mcp/) for Tailscale Serve setup, Bearer token auth, multi-workspace allowlisting, and remote client configuration.
