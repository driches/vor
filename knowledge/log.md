# Log

## 2026-12-27

- **Hexagonal architecture refactor** Switched `.vor/architecture.yml` to `preset: hexagonal` (`unmapped_policy: forbid`, `cycles.files: true`, `forbid_packages` on `domain`/`ports`/`application`), introduced `src/ports/` and `src/composition/{action,local}.ts`, split `src/orchestrator-core.ts` (`application`) from `src/orchestrator.ts` (`composition`), inverted outbound adapters (`github/source-control-adapter.ts`, `github/actions-logger.ts`, `llm/anthropic-worker.ts`, `local/git-source-control.ts`, `architecture/workspace-resolve.ts`), extracted pure domain utilities (`util/{reviewable-lines,path-safety,hash,vor-home,ocr-limit}.ts`, `output/comment-renderer.ts`, `references/source.ts`), and decoupled `adapters_in` (`cli/commands`, `mcp`, `dashboard`).

## 2026-11-25

- **Architecture standards, reference caching, and dogfooding** Added [standards-and-references](standards-and-references.md), expanded [architecture](architecture.md) (`read_reference_doc`, `src/architecture/`, `src/references/`, `.vor.yml` + `.vor/architecture.yml`), synced [scanners](scanners.md) (`architecture` scanner, `poetry.lock`/`go.sum`/`Cargo.lock` CVE support, 21 default secret patterns, `Scanner coverage`), updated [overview](overview.md) and [tech-stack](tech-stack.md) (Zod 4, current package versions), and linked the new concept page in [index](index.md).

## 2026-08-28

- **Review corrections** Made bundle links directory-relative, documented the complete scanner and tool registries including conditional paths, and moved knowledge-maintenance guidance to `AGENTS.md`.

## 2026-07-20

- **Scaffold** Initial knowledge bundle synthesized from repo structure, README, and manifests.
