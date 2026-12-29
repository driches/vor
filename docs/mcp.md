# MCP Server

`vor mcp` exposes Vor as a Model Context Protocol (MCP) server over **stdio** (default, for local coding agents) or **Streamable HTTP** (`--transport http`, for local daemons and Tailscale hosting).

## Tools

| Tool | Scope | Description |
|---|---|---|
| `list_workspaces` | Server | Return the default workspace and all allowlisted workspace roots. |
| `review_local_changes` | Workspace | Run scanners + AI agent on local changes (`working-tree`, `range`, or `auto`). Supports `workspace`, `model`, `provider`, and `ollama_host`. |
| `review_pr` | GitHub | Review a GitHub PR by `owner`, `repo`, and `pull_number` without a local checkout. Requires `GITHUB_TOKEN`. Defaults to `dry_run: true`. |
| `review_diff` | Stateless | Review a supplied unified `diff` with optional `files` and `config_yaml` in an isolated temporary directory. Always dry-run. |
| `list_runs` | Workspace | List recent local review runs, newest first. |
| `get_run` | Workspace | Fetch one local review run by `id`. |
| `get_config` | Workspace | Return the resolved `.vor.yml` configuration (with `.vor/architecture.yml` merged). |
| `check_architecture` | Workspace | Run a deterministic, zero-LLM-cost whole-repo architecture check. |
| `explain_architecture` | Workspace | Explain a file's architecture layer, bounded context, and import-rule evaluations. |
| `list_references` | Workspace | Load and cache configured reference docs, returning catalog metadata and cache stats. |
| `read_reference` | Workspace | Read a cached reference doc by ID/section/line range or search across the corpus. |

## Local stdio mode (default)

Use Node 24 for the MCP server. Check the Node version on the host that launches it.

```sh
claude mcp add vor -- npx -y @driches/vor mcp
```

To allow switching between multiple repositories:

```sh
claude mcp add vor -- npx -y @driches/vor mcp \
  --workspace /path/to/repo-a \
  --workspace /path/to/repo-b
```

## Local Streamable HTTP mode

```sh
vor mcp --transport http --port 4311
```

Health check:

```sh
curl http://127.0.0.1:4311/healthz
```

Stateless JSON-response mode (no session tracking; `POST /mcp` only):

```sh
vor mcp --transport http --port 4311 --stateless
```

## Hosting on Tailscale

### Option A: Loopback + `tailscale serve` (recommended)

Keep Vor bound to `127.0.0.1` and let Tailscale terminate HTTPS with your tailnet certificate:

```sh
export ANTHROPIC_API_KEY=... # or OPENAI_API_KEY / OLLAMA_API_KEY
export GITHUB_TOKEN=...      # optional, enables review_pr and github: references
vor mcp --transport http --host 127.0.0.1 --port 4311 \
  --workspace /path/to/repo-a \
  --workspace /path/to/repo-b
```

In another shell on the host:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:4311
```

Tailscale Serve proxies `https://<node>.<tailnet>.ts.net/mcp` to `http://127.0.0.1:4311/mcp`. Vor automatically accepts `*.ts.net` and Tailscale IP (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) `Host` and `Origin` headers.

You can optionally add `VOR_MCP_TOKEN` for defense-in-depth even when running behind `tailscale serve`.

### Option B: Direct Tailscale IP bind with Bearer token

If you bind directly to a non-loopback address (for example your Tailscale IP `100.x.y.z`), Vor refuses to start unless `VOR_MCP_TOKEN` / `--token` is set (or `--allow-unauthenticated` is explicitly passed for ACL-only setups):

```sh
export VOR_MCP_TOKEN="$(openssl rand -hex 32)"
vor mcp --transport http --host 100.x.y.z --port 4311
```

Connect from a remote Claude Code client:

```sh
claude mcp add --transport http vor https://<node>.<tailnet>.ts.net/mcp
```

With a Bearer token:

```sh
claude mcp add --transport http vor https://<node>.<tailnet>.ts.net/mcp \
  --header "Authorization: Bearer $VOR_MCP_TOKEN"
```

## Using with Ollama on the Tailscale host

`review_local_changes`, `review_pr`, and `review_diff` accept `provider: "ollama"` and an optional `ollama_host` (defaulting to `http://localhost:11434/v1` for local Ollama or `https://ollama.com/v1` when `OLLAMA_API_KEY` is set):

```sh
vor mcp --transport http --port 4311 --workspace /path/to/repo
```

Clients can then invoke `review_local_changes` or `review_diff` with `{ "provider": "ollama", "model": "qwen3.8:27b-mlx" }`.

## CLI flags and environment variables

| Flag | Env var | Default | Notes |
|---|---|---|---|
| `--transport <mode>` | `VOR_MCP_TRANSPORT` | `stdio` | `stdio` or `http`. |
| `--host <host>` | `VOR_MCP_HOST` | `127.0.0.1` | Bind host for HTTP mode. |
| `--port <n>` | `VOR_MCP_PORT` | `4311` | TCP port (`0..65535`). |
| `--path <path>` | `VOR_MCP_PATH` | `/mcp` | Endpoint path for Streamable HTTP. |
| `--token <secret>` | `VOR_MCP_TOKEN` | — | Bearer token (prefer env var over CLI flag). |
| `--allow-unauthenticated` | — | `false` | Permit non-loopback bind without a token (ACL-gated tailnets only). |
| `--allowed-host <host>` | `VOR_MCP_ALLOWED_HOSTS` | — | Repeatable / comma-separated extra `Host`/`Origin` allowlist (`*.suffix` supported). |
| `--workspace <dir>` | `VOR_MCP_WORKSPACES` | cwd repo root | Repeatable / comma-separated allowlisted workspace roots. |
| `--stateless` | — | `false` | Stateless JSON-response mode (`POST` only). |

## HTTP request limits

Both stateful and stateless MCP clients must send `Content-Type: application/json` on POST requests. The default request body limit is 10 MiB and the upload timeout is 30 seconds. Oversized bodies return `413`, incomplete uploads return `408` and other media types return `415`.

With Bearer authentication enabled, `GET /healthz` still reports availability but only authenticated callers receive the version. After 20 failed requests to the MCP endpoint in a minute from one address, additional authentication failures return `429` with a `Retry-After` header. A valid Bearer token continues to work even for callers sharing a proxy.

Ollama URLs must use HTTP or HTTPS and omit embedded credentials. Use `OLLAMA_API_KEY` on the server for authentication. Vor rejects link-local IP literals and known metadata hosts when parsing URLs. This check does not resolve DNS names.

## Security model

- **Path confinement:** Workspace arguments are canonicalized (`realpathSync`) and checked against allowlisted roots; git-root normalization cannot escape upward past an allowlist boundary.
- **Isolated remote reviews:** `review_pr` and `review_diff` execute in throwaway temporary directories cleaned up in `finally`. `review_diff` validates relative paths and enforces 5 MiB diff / 5 MiB total file / 200-file limits.
- **Bind/auth policy:** Non-loopback HTTP binds require a Bearer token (constant-time SHA-256 comparison) unless `--allow-unauthenticated` is explicitly passed.
- **Host & Origin checks:** Foreign `Host` and `Origin` headers are rejected with `403`. Loopback, `*.ts.net`, Tailscale IPs, the explicit bind host, and `--allowed-host` entries are accepted.
- **Dry-run default:** `review_pr` defaults to `dry_run: true`; `review_diff` is always dry-run.
- **Secret redaction:** `VOR_MCP_TOKEN` is registered with the logger secret redactor at startup.
