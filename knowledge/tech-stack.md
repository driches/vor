---
type: Dependency
title: Tech Stack and Key Dependencies
description: TypeScript ESM project targeting Node 24 using the Anthropic and OpenAI SDKs, Octokit, zod 4, and vitest, with Svelte (dashboard) and Astro (site) subprojects.
tags: [typescript, node, dependencies, tooling]
timestamp: 2026-12-29T00:00:00Z
---

# Tech Stack and Key Dependencies

The project uses TypeScript 7 with ESM and defaults to Node 24 (`.nvmrc`). The required `test` job runs on GitHub-hosted Linux with Node 24. The package supports Node `^22.13.0 || ^24.0.0 || >=26.0.0`. The build script uses esbuild 0.28.2 to target Node 22.13. Vitest 5 runs the tests. ESLint loads the parser and plugin through the private `scripts/lint` workspace so they can use the TypeScript 6 compiler API. Prettier handles formatting.

## Runtime dependencies

- **LLM providers**: `@anthropic-ai/sdk` (^0.39.0), `openai` (^7.82.1) — the three-provider core (Anthropic Claude, OpenAI Responses, and Ollama local/cloud Chat Completions via the `openai` SDK) of [the review loop](architecture.md).
- **GitHub**: `@actions/core` (3.0.1), `@octokit/rest` (^22.0.1) with `@octokit/plugin-retry` (^8.1.1) and `@octokit/plugin-throttling` (^11.0.5). All three use Octokit Core 7.
- **MCP**: `@modelcontextprotocol/sdk` (^1.32.3) — stdio and Streamable HTTP servers expose local/PR/diff review, multi-workspace, run-history, configuration, architecture check, and reference-doc tools.
- **Diff/parsing**: `parse-diff` (^0.15.0), `semver`, `yaml`.
- **Schemas**: `zod` (^4.6.7) validates tool and configuration inputs and emits JSON Schemas via Zod 4's built-in JSON Schema conversion.
- **CLI**: `commander` (^15.1.0).
- **TUI**: `ink` (^6.8.0) and `react` (^19.3.1), bundled separately into ESM `dist/tui.mjs`.

## Optional dependencies

- `tesseract.js` / `tesseract.js-core` (^7.0.0) — offline OCR for the opt-in `image-ocr` scanner and conditional `describe_image_at_ref` agent tool. Vendored runtime assets under `assets/ocr/` ship in the package.

## Subprojects

- Dashboard: Svelte (`^5.63.0`) via `@sveltejs/vite-plugin-svelte`, built with Vite (`vite build dashboard`).
- Docs site: Astro (`^7.4.13`) + Starlight (`^0.43.4`) in `site/` (`site/astro.config.mjs`), separate package.json (`engines.node >= 22.23.4`).
