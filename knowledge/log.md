# Log

## 2026-12-29

- Updated the [toolchain](tech-stack.md) for the Octokit Core 7 plugin requirements, OpenAI SDK 7 and parse-diff 0.15.
- Updated the [overview](overview.md) and [toolchain](tech-stack.md) for Node 24 on GitHub-hosted Linux, Commander 15, Vitest 5 and TypeScript 7. Documented the private ESLint workspace and synchronized the MCP tool count with the current server.

## 2026-12-27

- **Hexagonal alignment for MCP subsystem (matching PR #188)** Added `src/ports/mcp.ts` and `hexagonal-mcp-inbound-ports-only` in `.vor/architecture.yml`; inverted `review_diff` and temp workspace I/O behind core ports in `src/composition/local.ts` (`createLocalSourceControl`, `createFsTempWorkspacePort`, `createRemoteRepo`) and `src/mcp/tools.ts` (`ports: { sourceControl, referenceRemoteRepo }`). Synced `explain_architecture` (11 MCP tools) in docs.
- **Hexagonal alignment for visualization subsystem (matching PR #188)** Added `src/ports/visualization.ts`, `src/composition/visualization.ts`, `src/visualization/{aggregate,publish,workspace-adapter}.ts`, and `hexagonal-visualization-core-io-free` in `.vor/architecture.yml`; moved `aggregateGraph` and `mermaid.ts` to `domain`, inverted workspace fs/git access behind `VisualizationWorkspacePort`, and wrapped PR diagram comment upserting in `createOctokitPrDiagramCommentPort` (`PrDiagramCommentPort`).
- **Hexagonal architecture refactor** Switched `.vor/architecture.yml` to `preset: hexagonal` (`unmapped_policy: forbid`, `cycles.files: true`, `forbid_packages` on `domain`/`ports`/`application`), introduced `src/ports/` and `src/composition/{action,local}.ts`, split `src/orchestrator-core.ts` (`application`) from `src/orchestrator.ts` (`composition`), inverted outbound adapters (`github/source-control-adapter.ts`, `github/actions-logger.ts`, `llm/anthropic-worker.ts`, `local/git-source-control.ts`, `architecture/workspace-resolve.ts`), extracted pure domain utilities (`util/{reviewable-lines,path-safety,hash,vor-home,ocr-limit}.ts`, `output/comment-renderer.ts`, `references/source.ts`), and decoupled `adapters_in` (`cli/commands`, `mcp`, `dashboard`).
- **Positioning refresh** Updated landing page (`site/src/content/docs/index.mdx`, `site/src/styles/custom.css`), site metadata (`site/astro.config.mjs`, `site/scripts/sync-docs.ts`), `README.md`, `package.json`, `action.yml`, and [overview](overview.md) to lead with "Grounded like a scanner. Adaptive like a reviewer."
- **Hexagonal alignment for PR workbench (matching PR #188)** Extracted `src/ports/pr-workbench.ts`, `src/composition/workbench.ts`, `src/util/vor-home.ts`, and `src/local/open-url.ts`; moved `NothingToReviewError` and `ReviewSkippedError` into `src/util/errors.ts`; decoupled `src/tui/` (except `launch.tsx`), `src/dashboard/`, and `src/cli/commands/{tui,dashboard}.ts` from concrete outbound adapters; enforced boundaries in `.vor/architecture.yml` and `scripts/verify-dist.ts`; updated [architecture](architecture.md).
- **Codex review gate hexagonal refactor and hardening** Split `.github/scripts/codex-review-gate.mjs` into zero-dependency hexagonal modules under `.github/scripts/codex-review-gate/` (`domain.mjs`, `ports.d.mts`, `use-case.mjs`, `github-adapter.mjs`, `step-summary-adapter.mjs`) with explicit layer mappings in `.vor/architecture.yml`; moved workflow concurrency to job level, renamed `jobs.gate.name`, added `BASE_REF_CHANGED_EVENT` / `headPushedAt` / `HeadRefForcePushedEvent` timeline checks, fixed edited-comment tamper detection, tightened `securityReview` and null `code_review.commit_sha` handling, and added shared-head PR aggregation. Updated [architecture](architecture.md).

## 2026-12-26

- **Ollama provider, raised default budgets, eval upgrades, and model recommendations** Updated [architecture](architecture.md), [tech-stack](tech-stack.md), `docs/local.md`, `docs/evals.md`, `docs/configuration.md`, `README.md`, and synced `site/src/content/docs/` for the three-provider core (Anthropic, OpenAI, Ollama local/cloud), `OLLAMA_DEFAULT_BUDGET` (`1.5M` in / `250k` out, `32,768` per-request clamp), `post_inline_comments` batching, the 40-case eval suite (`multi-file-invariant-chain`, `adversarial-near-miss-negative-control`), `Qodo/PR-Review-Bench` results (`kimi-k3.1-pro` at `75%` recall / `0` FP), and the benchmark-backed model recommendation table.
- **Interactive terminal PR dashboard & web PR workbench** Updated [architecture](architecture.md) and [tech-stack](tech-stack.md) for `src/tui/` (Ink 6 + React 19 bundled to `dist/tui.mjs`), the shared `src/local/pr-service.ts` + `github-auth.ts` workbench, logger live sinks/listeners, and the upgraded `vor dashboard` PR UI.
- **Docs broadened beyond GitHub Actions** Updated [overview](overview.md) to reflect all four surfaces (local CLI, web dashboard, stdio + Streamable HTTP/Tailscale MCP server, GitHub Action) and all three providers (Anthropic, OpenAI, Ollama).
- **Streamable HTTP MCP server & Tailscale hosting** Updated [overview](overview.md), [architecture](architecture.md), and [tech-stack](tech-stack.md) for `vor mcp --transport http`, Tailscale Serve / Bearer-auth guards, multi-workspace allowlisting (`list_workspaces`), and remote review tools (`review_pr`, `review_diff`).

## 2026-11-25

- **Architecture standards, reference caching, and dogfooding** Added [standards-and-references](standards-and-references.md), expanded [architecture](architecture.md) (`read_reference_doc`, `src/architecture/`, `src/references/`, `.vor.yml` + `.vor/architecture.yml`), synced [scanners](scanners.md) (`architecture` scanner, `poetry.lock`/`go.sum`/`Cargo.lock` CVE support, 21 default secret patterns, `Scanner coverage`), updated [overview](overview.md) and [tech-stack](tech-stack.md) (Zod 4, current package versions), and linked the new concept page in [index](index.md).

## 2026-08-28

- **Review corrections** Made bundle links directory-relative, documented the complete scanner and tool registries including conditional paths, and moved knowledge-maintenance guidance to `AGENTS.md`.

## 2026-07-20

- **Scaffold** Initial knowledge bundle synthesized from repo structure, README, and manifests.
