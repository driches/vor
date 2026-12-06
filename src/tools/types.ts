/**
 * Shared types for tool handlers.
 */
import type { Octokit } from '@octokit/rest';
import type { FileReader } from '../github/file-reader.js';
import type { PRContext } from '../github/pr-context.js';
import type { RunContext } from '../agent/run-context.js';
import type { WorkerClient } from '../agent/worker.js';
import type { ReviewAggregator } from '../output/aggregator.js';
import type { ReviewConfig } from '../config/types.js';
import type { OcrEngine } from '../ocr/recognize.js';
import type { LoadedReferenceCorpus } from '../references/loader.js';
import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import type { VisionClient } from '../vision/describe-image.js';

export interface ToolDeps {
  octokit: Octokit;
  owner: string;
  repo: string;
  pull_number: number;
  prContext: PRContext;
  fileReader: FileReader;
  aggregator: ReviewAggregator;
  config: ReviewConfig;
  /** Local checkout root (GITHUB_WORKSPACE in CI). Used for grep_repo_at_ref. */
  workspaceDir: string;
  /**
   * Per-run mutable state (read ranges for validator enforcement, etc.).
   * Created fresh in runAgent per invocation; tool handlers may mutate it.
   */
  runContext: RunContext;
  /**
   * Repo context files whose full content is already in the system prompt's
   * "Repo context" block. `read_repo_context_file` answers for these without
   * repeating the content, because a second copy in the message history is
   * re-read on every later turn. Absent (eval harness, older callers) means
   * nothing is embedded and every file is returned in full.
   */
  embeddedContextFiles?: ReadonlySet<string>;
  /**
   * Optional Haiku worker client. Present only when
   * `experimental.worker_delegation.enabled` is true; tool factories that
   * need it should fail fast when it's missing.
   */
  worker?: WorkerClient;
  /**
   * OCR engine for `describe_image_at_ref`. Injected mainly so tests supply a
   * fake; when absent the tool falls back to a one-shot tesseract engine.
   */
  ocrEngine?: OcrEngine;
  /**
   * Vision client for `describe_image_at_ref`'s visual-understanding pass.
   * Present only when `image_understanding.enabled` is true and the resolved
   * provider supports it; absent means OCR-only.
   */
  visionClient?: VisionClient;
  /**
   * Pre-loaded reference documentation & standards corpus. Present only when
   * `references.enabled` is true and at least one document loaded; powers the
   * `read_reference_doc` tool for on-demand access without extra I/O.
   */
  references?: LoadedReferenceCorpus;
  /** Pre-resolved architecture spec when enabled, used to annotate changed files with layer/context. */
  architecture?: ResolvedArchitectureSpec | null;
  /**
   * Run-level abort signal (the agent's AbortController). Lets long tool work —
   * notably `describe_image_at_ref`'s OCR — stop when the run is aborted instead
   * of hanging the loop, which awaits each tool handler directly.
   */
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
