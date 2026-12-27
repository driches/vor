/**
 * Core-owned inbound & orchestrator use-case ports.
 */

import type { LocalReviewOptions, LocalRunRecord } from '../local/types.js';
import type { OrchestratorOutput } from '../types.js';
import type {
  LLMProvider,
  LLMProviderFactory,
  OcrOnceFn,
  OllamaCompleteOptions,
  ProviderId,
  StructuredWorkerFactory,
  VisionClientFactory,
} from './llm.js';
import type { ReferenceLoaderPort } from './references.js';
import type { RepoSearchPort, WorkspaceFileReaderPort, WorkspaceResolveLoader } from './runtime.js';
import type { ScannerRegistryPort } from './security.js';
import type { RemoteRepoContentPort, SourceControlPort } from './source-control.js';

export type { OrchestratorOutput };

/**
 * Outbound ports consumed by `runReviewOrchestrator` in `src/orchestrator-core.ts`.
 * Supplied by composition roots (`src/composition/action.ts`, tests, eval harnesses).
 */
export interface OrchestratorPorts {
  sourceControl: SourceControlPort;
  /**
   * Optional separate client for cross-repository `github:` reference sources.
   * When explicitly `null`, cross-repo GitHub fetches are disabled (unauthenticated
   * local mode). When `undefined`, falls back to `sourceControl.remoteRepo`.
   */
  referenceRemoteRepo?: RemoteRepoContentPort | null;
  loadReferences: ReferenceLoaderPort;
  providerFactory: LLMProviderFactory;
  workerFactory?: StructuredWorkerFactory;
  visionFactory?: VisionClientFactory;
  ocrRecognizeOnce?: OcrOnceFn;
  repoSearch: RepoSearchPort;
  workspaceResolveLoader: WorkspaceResolveLoader;
  buildScanners: ScannerRegistryPort;
  workspaceFiles: WorkspaceFileReaderPort;
}

/**
 * Input contract for the composition-root `runOrchestrator()` facade.
 * Preserves legacy optional factory hooks (`providerFactory`, `octokitFactory`,
 * `referenceOctokitFactory`) for existing eval harnesses and integration tests.
 */
export interface OrchestratorInput {
  owner: string;
  repo: string;
  pull_number: number;
  anthropic_api_key: string;
  openai_api_key: string;
  ollama_api_key?: string;
  ollama_host?: string;
  github_token: string;
  model_override?: string;
  provider_override?: ProviderId;
  max_turns_override?: number;
  config_path: string;
  config_fallback_dir?: string;
  dry_run: boolean;
  workspace_dir: string;
  signal?: AbortSignal;
  allow_workspace_execution?: boolean;
  allow_exec_scanners?: boolean;
  /** Optional complete port bundle override (preferred hexagonal DI seam). */
  ports?: Partial<OrchestratorPorts>;
  providerFactory?: (input: {
    modelId: string;
    apiKey: string;
    providerHint?: ProviderId;
    ollama?: OllamaCompleteOptions;
  }) => LLMProvider;
  /**
   * Legacy Octokit override (kept for `scripts/local-review.ts` and tests).
   * Typed structurally as `unknown` at the port boundary so `src/ports/` stays
   * free of `@octokit/rest`.
   */
  octokitFactory?: (opts: { auth: string }) => unknown;
  referenceOctokitFactory?: (opts: { auth: string }) => unknown | null;
}

export type RunOrchestratorPort = (input: OrchestratorInput) => Promise<OrchestratorOutput>;

export type RunLocalReviewPort = (opts?: LocalReviewOptions) => Promise<LocalRunRecord>;
