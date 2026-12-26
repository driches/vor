# Log

## 2026-12-26

- **Docs broadened beyond GitHub Actions** Updated [overview](overview.md) to reflect all four surfaces (local CLI, web dashboard, stdio + Streamable HTTP/Tailscale MCP server, GitHub Action) and all three providers (Anthropic, OpenAI, Ollama).
- **Streamable HTTP MCP server & Tailscale hosting** Updated [overview](overview.md), [architecture](architecture.md), and [tech-stack](tech-stack.md) for `vor mcp --transport http`, Tailscale Serve / Bearer-auth guards, multi-workspace allowlisting (`list_workspaces`), and remote review tools (`review_pr`, `review_diff`).

## 2026-11-25

- **Architecture standards, reference caching, and dogfooding** Added [standards-and-references](standards-and-references.md), expanded [architecture](architecture.md) (`read_reference_doc`, `src/architecture/`, `src/references/`, `.vor.yml` + `.vor/architecture.yml`), synced [scanners](scanners.md) (`architecture` scanner, `poetry.lock`/`go.sum`/`Cargo.lock` CVE support, 21 default secret patterns, `Scanner coverage`), updated [overview](overview.md) and [tech-stack](tech-stack.md) (Zod 4, current package versions), and linked the new concept page in [index](index.md).

## 2026-08-28

- **Review corrections** Made bundle links directory-relative, documented the complete scanner and tool registries including conditional paths, and moved knowledge-maintenance guidance to `AGENTS.md`.

## 2026-07-20

- **Scaffold** Initial knowledge bundle synthesized from repo structure, README, and manifests.
