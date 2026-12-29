---
type: Service
title: Vor — AI Code Review, Security, and Architecture Engine
description: Vor is an AI code review, security scanning, and architecture enforcement engine that runs via local CLI, web dashboard, MCP server (stdio and Streamable HTTP / Tailscale), and GitHub Actions on Anthropic Claude, OpenAI, or Ollama.
tags: [code-review, cli, mcp, tailscale, github-action, llm, security, architecture]
timestamp: 2026-12-29T00:00:00Z
---

# Vor — AI Code Review, Security, and Architecture Engine

Vor (`@driches/vor`, MIT, author Doug Riches) pairs deterministic security and architecture scanners with an agentic LLM reviewer (Claude, OpenAI, or Ollama) to emit diff-validated code suggestions and multi-file remediation guidance ("Grounded like a scanner. Adaptive like a reviewer."). Alongside the AI review, it runs deterministic [scanners](scanners.md) for security and quality issues (CVEs, secrets, SAST, debris, migration safety, dependency hygiene, plus opt-in conventions, coverage delta, and image OCR) and configurable [architecture standards](standards-and-references.md), and reads team documentation with two-layer disk + prompt caching.

It is provider-agnostic: the same orchestrator talks to Anthropic via `@anthropic-ai/sdk`, OpenAI via the Responses API, and Ollama (local daemon or Ollama Cloud) via OpenAI-compatible Chat Completions. The provider is inferred from the model id (`claude-*` → Anthropic; `gpt-*` / `o<digit>*` / `chatgpt-*` → OpenAI; `name:tag` / `*-cloud` / `*:cloud` → Ollama) or overridden explicitly with `provider`.

## Surfaces

- **Local CLI** (`bin.vor` → `dist/cli.js`): `vor review`, `vor arch`, `vor refs`, `vor runs`, `vor config`, `vor dashboard`, and `vor mcp`; also `scripts/local-review.ts`.
- **Web dashboard** (`vor dashboard`): loopback-only browser UI for browsing run history and starting local reviews.
- **MCP server** (`vor mcp`): stdio (default) and Streamable HTTP (`--transport http`) for local or Tailscale hosting, exposing 11 tools including `list_workspaces`, `review_local_changes`, `review_pr`, `review_diff`, `check_architecture`, `explain_architecture`, `list_references`, and `read_reference`.
- **GitHub Action** (`driches/vor@v0`, defined in `action.yml`): triggered on `pull_request`, `/review` issue comments, or `workflow_dispatch` with `pr_number`; supports `allow_auto_trigger: 'false'` and `dry_run`.
- Use Node 24 for development and the GitHub Action. Docs site: https://driches.github.io/vor/

See [architecture](architecture.md) for how the review loop is structured, [standards-and-references](standards-and-references.md) for architecture rules and cached reference docs, and [tech-stack](tech-stack.md) for dependencies.
