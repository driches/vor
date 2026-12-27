/**
 * Shared types for tool handlers.
 * Uses only core-owned ports (`src/ports/*`) and domain types.
 */
import type { RunContext } from '../agent/run-context.js';
import type { ReviewAggregator } from '../output/aggregator.js';
import type { ReviewConfig } from '../config/types.js';
import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import type { OcrEngine, OcrOnceFn, StructuredWorkerClient, VisionClient } from '../ports/llm.js';
import type { LoadedReferenceCorpus } from '../ports/references.js';
import type { RepoSearchPort } from '../ports/runtime.js';
import type { PRContext, RepoFileReaderPort } from '../ports/source-control.js';

export interface ToolDeps {
  owner: string;
  repo: string;
  pull_number: number;
  prContext: PRContext;
  fileReader: RepoFileReaderPort;
  aggregator: ReviewAggregator;
  config: ReviewConfig;
  /** Local checkout root (GITHUB_WORKSPACE in CI). Used for grep_repo_at_ref. */
  workspaceDir: string;
  /**
   * Per-run mutable state (read ranges for validator enforcement, etc.).
   * Created fresh in runAgent per invocation; tool handlers may mutate it.
   */
  runContext: RunContext;
  /** Optional repo-search port (`git grep`) injected by the composition root. */
  repoSearch?: RepoSearchPort;
  /**
   * Repo context files whose full content is already in the system prompt's
   * "Repo context" block.
   */
  embeddedContextFiles?: ReadonlySet<string>;
  /**
   * Optional structured worker client. Present only when
   * `experimental.worker_delegation.enabled` is true.
   */
  worker?: StructuredWorkerClient;
  /**
   * OCR engine for `describe_image_at_ref`.
   */
  ocrEngine?: OcrEngine;
  /**
   * One-shot OCR fallback injected by the composition root when `ocrEngine` is
   * absent so `src/tools/` never imports `tesseract.js` / `src/ocr/`.
   */
  ocrRecognizeOnce?: OcrOnceFn;
  /**
   * Vision client for `describe_image_at_ref`'s visual-understanding pass.
   */
  visionClient?: VisionClient;
  /**
   * Pre-loaded reference documentation & standards corpus.
   */
  references?: LoadedReferenceCorpus;
  /** Pre-resolved architecture spec when enabled. */
  architecture?: ResolvedArchitectureSpec | null;
  /** Run-level abort signal (the agent's AbortController). */
  signal?: AbortSignal;
}

/** Helper: build the text-content shape MCP tools return. */
export function textResult(
  text: string,
  isError = false,
): {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
} {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Helper for JSON-shaped responses. */
export function jsonResult(value: unknown): {
  content: { type: 'text'; text: string }[];
} {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  };
}

/** Whitelist of repo context files the agent can request. */
export const REPO_CONTEXT_FILES = [
  'CLAUDE.md',
  'AGENTS.md',
  '.vor.yml',
  'package.json',
  'tsconfig.json',
  'README.md',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.js',
  'eslint.config.js',
  'eslint.config.mjs',
  '.prettierrc',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
] as const;
export type RepoContextFile = (typeof REPO_CONTEXT_FILES)[number];
