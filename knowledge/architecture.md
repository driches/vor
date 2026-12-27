---
type: Architecture
title: Review Loop and Repo Structure
description: An orchestrator-owned, provider-agnostic loop exposes nine constrained base tools plus conditional image-inspection, Anthropic worker-verification, and on-demand reference-doc tools, with no built-in filesystem or shell access.
tags: [architecture, orchestrator, tool-use, agent]
timestamp: 2026-12-26T00:00:00Z
---

# Review Loop and Repo Structure

## The tool-use loop

A custom tool-use loop gives the model nine base tools with **no built-in filesystem/shell access**: `get_pr_metadata`, `list_changed_files`, `get_pr_diff`, `read_file_at_ref`, `grep_repo_at_ref`, `read_repo_context_file`, `post_inline_comment`, `post_summary`, and `skip_file`.

Three configuration-gated tools can expand the active set up to twelve:

- `describe_image_at_ref` is added when `image_understanding.enabled` is true. It returns OCR text and, when supported by the provider (currently Anthropic), a visual description of an image at HEAD or BASE; OpenAI and Ollama runs fall back to OCR only.
- `worker_check_usage_claim` is added only when experimental worker delegation is enabled and the resolved provider is Anthropic. OpenAI and Ollama runs disable worker delegation, so this tool is not registered for them. It delegates focused unused-symbol, single-caller, or pattern-verification claims to a cheaper worker and returns a structured verdict.
- `read_reference_doc` is added when `references.enabled` is true and at least one configured reference document is loaded into the corpus (see [standards-and-references](standards-and-references.md)). It slices or searches on-demand and overflow reference docs by id or query.

The loop also supports `post_inline_comments` batching (1–10 validated findings per call). When the resolved provider is `ollama` and no explicit `.vor.yml` `budget.*` override is configured, the orchestrator promotes default cumulative token budgets from `500k`/`50k` to `1.5M` input / `250k` output tokens (`OLLAMA_DEFAULT_BUDGET`), while `OllamaProvider` clamps per-request `max_tokens` to `32,768`.

Before accepting an inline finding, `post_inline_comment` validates `(file_path, line)` against the actual diff — the agent cannot comment on lines that do not exist. On rejection it gets a structured hint listing the real reviewable lines so it can self-correct.

## Architecture invariants (from AGENTS.md, via CLAUDE.md)

- The **orchestrator core owns the flow** (`src/orchestrator-core.ts`), wired by thin composition roots (`src/orchestrator.ts`, `src/composition/action.ts`, `src/composition/local.ts`).
- **Hexagonal boundaries (Ports & Adapters)** are enforced by `.vor/architecture.yml` (`preset: hexagonal`, `unmapped_policy: forbid`, `cycles.files: true`):
  - `domain`: pure types, schemas, evaluators, formatters, deterministic rule engines, and `src/visualization/{types,aggregate,mermaid}.ts` (zero I/O, zero vendor SDKs).
  - `ports` (`src/ports/`): core-owned inbound/outbound port interfaces (`llm`, `source-control`, `references`, `security`, `runtime`, `workspace-fs`, `use-cases`, `visualization`).
  - `application`: `src/orchestrator-core.ts`, `src/agent/{runner,worker,preflight}.ts`, `src/tools/**`, port-backed scanners/analyzers, and `src/visualization/{graph-builder,semantic-flow,publish}.ts`.
  - `adapters_in`: driving adapters (`src/cli/commands/**`, `src/cli/{output,render}.ts`, `src/mcp/**`, `src/dashboard/**`).
  - `adapters_out`: driven adapters (`src/github/**`, `src/llm/**`, `src/ocr/**`, `src/vision/**`, `src/util/{child-process,git-grep}.ts`, `src/architecture/workspace-resolve.ts`, `src/references/{cache,loader}.ts`, `src/scanners/{osv-client,sast,coverage-delta}.ts`, `src/local/{git,git-octokit,git-source-control,store}.ts`, `src/visualization/{pr-comment,workspace-adapter}.ts`).
  - `composition`: `src/index.ts`, `src/orchestrator.ts`, `src/composition/**`, `src/scanners/registry.ts`, `src/local/review.ts`, `src/cli/index.ts`, `src/visualization/index.ts`.
- **Scanners are deterministic** — see [scanners](scanners.md).
- **Tools validate before they take effect.**

## Source layout

`src/` modules (top-level per the digest): `orchestrator.ts`, `types.ts`, `index.ts`, plus directories `agent`, `architecture`, `cli`, `config`, `context`, `dashboard`, `eval`, `github`, `llm`, `local`, `mcp`, `ocr`, `output`, `references`, `scanners`, `tools`, `tui`, `util`, `vision`. Tests sit alongside source (`src/orchestrator.test.ts`) with fixtures in `tests/fixtures`.

Notable support modules:

- `src/architecture/` loads and resolves architecture specs (`.vor.yml` or `.vor/architecture.yml`), extracts multi-language imports, evaluates layer/context/custom rules, renders prompt guidance, and runs whole-repo boundary scans.
- `src/references/` loads repo, HTTP/HTTPS URL, and cross-repo `github:` docs with two-layer caching (content-addressed disk/ETag store plus deterministic system-prompt packing) and full-text snippet search.
- `src/local/` builds git-backed PR context, runs the production orchestrator against a range or working tree, persists local run history, and provides the shared GitHub auth/PR workbench service (`github-auth.ts`, `pr-service.ts`) used by both `vor tui` and `vor dashboard`.
- `src/tui/` provides the full-screen Ink 6 + React 19 interactive terminal PR dashboard (bundled separately to ESM `dist/tui.mjs`, loaded dynamically by `vor` / `vor tui`).
- `src/mcp/` exposes local review, remote PR review (`review_pr`), submitted-diff review (`review_diff`), multi-workspace discovery (`list_workspaces`), run history, configuration, architecture checks (`check_architecture`, `explain_architecture`), and cached references (`list_references`, `read_reference`) over both stdio and Streamable HTTP (local loopback / Tailscale Serve or Bearer-authenticated bind).
- `src/ocr/` provides offline Tesseract text extraction for the image scanner and image-reading agent tool.
- `src/vision/` provides the optional model-backed visual description used by `describe_image_at_ref`.

## Sibling components

- `src/ports/mcp.ts` — pure hexagonal port contracts (`McpToolDeps`, `TempWorkspacePort`, `CreateDiffSourceControlPort`, `ParseUnifiedDiffPort`, `CreateRemoteRepoPort`) keeping `src/mcp/**` and `src/cli/commands/mcp.ts` decoupled from outbound adapters (`@octokit/rest`, `node:fs` temp workspaces, `src/local/*`, `src/github/*`, `src/references/loader.ts`), enforced by `hexagonal-mcp-inbound-ports-only` in `.vor/architecture.yml`.
- `src/ports/visualization.ts` — pure hexagonal port contracts (`VisualizationWorkspacePort`, `PrDiagramCommentPort`, `BuildArchitectureGraphInput`/`Ports`/`Port`, `GenerateSemanticFlowInput`/`Result`/`Port`, `PublishPrDiagramInput`/`Result`/`Port`) keeping visualization `domain`/`application` modules free of I/O and vendor SDKs, enforced by `hexagonal-visualization-core-io-free` in `.vor/architecture.yml`.
- `src/composition/visualization.ts` — composition root wiring `createNodeVisualizationWorkspacePort`, `resolveWorkspaceArchitectureConfig`/`resolveArchitectureSpec`, `loadWorkspaceResolveContext`, and `createOctokitPrDiagramCommentPort` into visualization use cases (`buildWorkspaceArchitectureGraph`, `createPublishPrDiagramPort`).
- `src/ports/pr-workbench.ts` — pure hexagonal port contracts and DTOs for the PR workbench (`PrWorkbenchPort`/`PrService`, `LaunchTuiPort`, `OpenExternalUrlPort`, `LoadDashboardReferencesPort`), keeping `src/tui/` (except `launch.tsx`), `src/dashboard/`, and `src/cli/commands/{tui,dashboard}.ts` decoupled from outbound adapters (`src/local/*`, `src/github/*`, `src/llm/*`, `src/references/loader.ts`).
- `src/composition/workbench.ts` — composition root wiring concrete local adapters (`pr-service`, `review`, `store`, `git`, `open-url`, `references/loader`) into `vor tui` and `vor dashboard` (matching PR #188's hexagonal pattern).
- `.github/scripts/codex-review-gate.mjs` and `.github/scripts/codex-review-gate/` — zero-dependency Node 24 ESM Codex review gate split along the same hexagonal layers (`domain.mjs`, `ports.d.mts`, `use-case.mjs`, `github-adapter.mjs`, `step-summary-adapter.mjs`, and composition root `codex-review-gate.mjs`), mapped explicitly in `.vor/architecture.yml`.
- `dashboard/` — a Svelte + Vite app (`svelte.config.js`, `vite.config.ts`), built via `npm run build:dashboard`.
- `site/` — an Astro-based documentation site (`astro.config.mjs`) with its own package.json.
- `scripts/` — build (`build.ts`), `verify-dist.ts`, `local-review.ts`, `smoke-openai.ts`, `test-blast-radius.ts`, `plant.ts`, and the `golden/` eval harness (see [conventions](conventions.md)).
- `.vor/` & `.vor.yml` — the repo dogfoods itself: `.vor.yml` enables `architecture` (pointing at `.vor/architecture.yml`) and `references` (indexing `knowledge/`), alongside `security-ignore.yml` and `semgrep-rules`.
- `dist/` is a committed build artifact; `verify-dist` checks it stays in sync with `src/`.
- `docs/strategy/differentiation.md` is the maintainer-facing positioning and competitive-strategy memo; it is not synchronized to the public docs site.
