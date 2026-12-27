/**
 * VOR's MCP tool surface — what other agents (e.g. Claude Code) can call over
 * stdio or Streamable HTTP.
 *
 * Handlers are plain async functions so they can be unit-tested directly, then
 * registered on an McpServer by `buildMcpServer`. Every handler validates its
 * input via the Zod shape the SDK enforces before it runs, consistent with
 * VOR's "tools validate before they take effect" invariant. Inputs are also
 * defensively confined to allowlisted workspaces or isolated temp directories.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { resolveWorkspaceArchitectureConfig } from '../architecture/loader.js';
import { resolveArchitectureSpec } from '../architecture/presets.js';
import { explainFileArchitecture, runRepoArchitectureCheck } from '../architecture/repo-scan.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { architecturePresetSchema } from '../config/schema.js';
import type { ReferencesConfig } from '../config/types.js';
import { isOllamaCloudUrl, normalizeOllamaBaseUrl } from '../ports/llm.js';
import type { LoadedReferenceCorpus, ReferenceLoaderPort } from '../ports/references.js';
import type { WorkspaceResolveLoader } from '../ports/runtime.js';
import type { RemoteRepoContentPort } from '../ports/source-control.js';
import type { RunOrchestratorPort } from '../ports/use-cases.js';
import type { ChangedFile } from '../types.js';
import {
  listReferenceCatalog,
  readReferenceSection,
  readReferenceSlice,
  searchReferenceCorpus,
} from '../references/search.js';
import type { LocalReviewOptions, LocalRunRecord } from '../local/types.js';
import { summarizeRun, type RunFinding } from '../local/summary.js';
import type { PostedComment } from '../types.js';
import { redact } from '../util/secrets.js';
import { createWorkspaceRegistry } from './workspaces.js';

export interface DiffOctokitBuildOptions {
  owner: string;
  repo: string;
  baseSha: string;
  headSha: string;
  files: Array<{
    path: string;
    status: ChangedFile['status'];
    additions: number;
    deletions: number;
    previous_path?: string;
  }>;
  diff: string;
  prMeta: {
    title: string;
    body: string;
    author: string;
    additions: number;
    deletions: number;
  };
  resolveBytes: (path: string) => Buffer | null;
}

export interface VorToolDeps {
  runLocalReview: (opts?: LocalReviewOptions) => Promise<LocalRunRecord>;
  saveRun: (record: LocalRunRecord) => string;
  listRuns: (workspace: string, opts?: { limit?: number }) => LocalRunRecord[];
  getRun: (workspace: string, id: string) => LocalRunRecord | null;
  repoRoot?: (cwd: string) => string;
  workspaceResolveLoader?: WorkspaceResolveLoader;
  loadReferences?: ReferenceLoaderPort;
  createOptionalRemoteRepo?: () => RemoteRepoContentPort | null;
  /** Optional remote repo adapter for `github:` reference loading. */
  remoteRepo?: RemoteRepoContentPort;
  /** Orchestrator entry point for `review_pr` and `review_diff`. */
  runOrchestrator?: RunOrchestratorPort;
  /** Diff parser used by `review_diff` (injected from composition root). */
  parseUnifiedDiff?: (diff: string) => ChangedFile[];
  /** Builds a local diff-backed Octokit-compatible client for `review_diff`. */
  createDiffOctokit?: (opts: DiffOctokitBuildOptions) => unknown;
  /** Creates a GitHub client for `github:` references during `review_diff`. */
  createReferenceOctokit?: (opts: { auth: string }) => unknown;
  /** Default working directory the tools operate on. Defaults to process.cwd(). */
  workspace?: string;
  /** Additional allowlisted workspace roots for multi-repo MCP hosting. */
  allowedWorkspaces?: string[];
  /** Credential overrides (defaulting to process.env). */
  githubToken?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  ollamaApiKey?: string;
  ollamaHost?: string;
}

const providerSchema = z.enum(['anthropic', 'openai', 'ollama']);
const githubNameSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._-]+$/, 'Invalid GitHub owner or repository name');
// Tool input shapes (Zod raw shapes, as the MCP SDK expects).
export const listWorkspacesInput = {};
export const reviewInput = {
  workspace: z.string().min(1).optional(),
  target: z.enum(['auto', 'working-tree', 'range']).optional(),
  base: z.string().optional(),
  head: z.string().optional(),
  model: z.string().optional(),
  provider: providerSchema.optional(),
  ollama_host: z.string().min(1).optional(),
  save: z.boolean().optional(),
};
export const listRunsInput = {
  workspace: z.string().min(1).optional(),
  limit: z.number().int().positive().max(200).optional(),
};
export const getRunInput = {
  workspace: z.string().min(1).optional(),
  id: z.string().min(1),
};
export const getConfigInput = {
  workspace: z.string().min(1).optional(),
  config_path: z.string().optional(),
};
export const checkArchitectureInput = {
  workspace: z.string().min(1).optional(),
  config_path: z.string().optional(),
  arch_config_path: z.string().optional(),
  preset: architecturePresetSchema.optional(),
  root: z.string().optional(),
  fail_on: z.enum(['critical', 'important', 'minor', 'nit']).optional(),
  use_baseline: z.boolean().optional(),
};
export const explainArchitectureInput = {
  workspace: z.string().min(1).optional(),
  file: z.string().min(1),
  config_path: z.string().optional(),
  arch_config_path: z.string().optional(),
  preset: architecturePresetSchema.optional(),
  root: z.string().optional(),
};
export const listReferencesInput = {
  workspace: z.string().min(1).optional(),
  config_path: z.string().optional(),
  refresh: z.boolean().optional(),
};
export const readReferenceInput = {
  workspace: z.string().min(1).optional(),
  config_path: z.string().optional(),
  id: z.string().min(1).optional(),
  section: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  start_line: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
  refresh: z.boolean().optional(),
};
export const reviewPrInput = {
  owner: githubNameSchema,
  repo: githubNameSchema,
  pull_number: z.number().int().positive(),
  dry_run: z.boolean().optional(),
  model: z.string().min(1).optional(),
  provider: providerSchema.optional(),
  ollama_host: z.string().min(1).optional(),
  max_turns: z.number().int().positive().max(100).optional(),
  config_path: z.string().min(1).optional(),
};
export const reviewDiffInput = {
  diff: z.string().min(1),
  files: z.record(z.string(), z.string()).optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  config_yaml: z.string().optional(),
  model: z.string().min(1).optional(),
  provider: providerSchema.optional(),
  ollama_host: z.string().min(1).optional(),
  max_turns: z.number().int().positive().max(100).optional(),
};

type ListWorkspacesArgs = z.infer<z.ZodObject<typeof listWorkspacesInput>>;
type ReviewArgs = z.infer<z.ZodObject<typeof reviewInput>>;
type ListRunsArgs = z.infer<z.ZodObject<typeof listRunsInput>>;
type GetRunArgs = z.infer<z.ZodObject<typeof getRunInput>>;
type GetConfigArgs = z.infer<z.ZodObject<typeof getConfigInput>>;
type CheckArchitectureArgs = z.infer<z.ZodObject<typeof checkArchitectureInput>>;
type ExplainArchitectureArgs = z.infer<z.ZodObject<typeof explainArchitectureInput>>;
type ListReferencesArgs = z.infer<z.ZodObject<typeof listReferencesInput>>;
type ReadReferenceArgs = z.infer<z.ZodObject<typeof readReferenceInput>>;
type ReviewPrArgs = z.infer<z.ZodObject<typeof reviewPrInput>>;
type ReviewDiffArgs = z.infer<z.ZodObject<typeof reviewDiffInput>>;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const REFERENCE_CORPUS_MEMO_TTL_MS = 10_000;
const MAX_REFERENCE_CORPUS_CACHE_ENTRIES = 16;
const MAX_DIFF_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_FILE_COUNT = 200;
const MAX_DIFF_FILES_TOTAL_BYTES = 5 * 1024 * 1024;

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: redact(message) }], isError: true };
}

function formatFindings(comments: readonly PostedComment[]): RunFinding[] {
  return comments.map((c) => ({
    severity: c.severity,
    file: c.file_path,
    line: c.line,
    category: c.category,
    title: c.title,
    why: c.why_it_matters,
    ...(c.suggestion !== undefined ? { suggestion: c.suggestion } : {}),
    ...(c.remediation !== undefined ? { remediation: c.remediation } : {}),
  }));
}

function missingKeyEnvVar(provider: string): string {
  if (provider === 'openai') return 'OPENAI_API_KEY';
  if (provider === 'ollama') return 'OLLAMA_API_KEY';
  return 'ANTHROPIC_API_KEY';
}

function normalizeRelativeRepoPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const slashNormalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (slashNormalized.length === 0) return null;
  if (slashNormalized.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(slashNormalized)) return null;
  const segments = slashNormalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) return null;
  return slashNormalized;
}

function isSafeRelativeConfigPath(configPath: string): boolean {
  return normalizeRelativeRepoPath(configPath) !== null;
}

export function createHandlers(deps: VorToolDeps) {
  const workspaces = createWorkspaceRegistry({
    ...(deps.workspace !== undefined ? { defaultWorkspace: deps.workspace } : {}),
    ...(deps.allowedWorkspaces !== undefined ? { allowedWorkspaces: deps.allowedWorkspaces } : {}),
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
  });
  const runOrchestratorImpl = deps.runOrchestrator;

  const resolveCredentials = () => {
    const githubToken = (deps.githubToken ?? process.env.GITHUB_TOKEN ?? '').trim();
    const anthropicApiKey = (deps.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY ?? '').trim();
    const openaiApiKey = (deps.openaiApiKey ?? process.env.OPENAI_API_KEY ?? '').trim();
    const ollamaApiKey = (deps.ollamaApiKey ?? process.env.OLLAMA_API_KEY ?? '').trim();
    const ollamaHost =
      (deps.ollamaHost ?? process.env.INPUT_OLLAMA_HOST ?? process.env.OLLAMA_HOST ?? '').trim() ||
      undefined;
    return { githubToken, anthropicApiKey, openaiApiKey, ollamaApiKey, ollamaHost };
  };

  // Never forward the server's OLLAMA_API_KEY to an untrusted client-supplied
  // ollama_host. Only Ollama Cloud or a host matching the operator-configured
  // server host may receive the credential (addressing #5062875537).
  const resolveMcpOllamaAuth = (
    clientHost: string | undefined,
    serverHost: string | undefined,
    serverApiKey: string,
  ): { ollamaHost: string | undefined; ollamaApiKey: string } => {
    const trimmedClientHost = clientHost?.trim() || undefined;
    if (trimmedClientHost === undefined) {
      return { ollamaHost: serverHost, ollamaApiKey: serverApiKey };
    }
    let trustedHost = isOllamaCloudUrl(trimmedClientHost);
    if (!trustedHost && serverHost !== undefined) {
      try {
        trustedHost =
          normalizeOllamaBaseUrl(trimmedClientHost) === normalizeOllamaBaseUrl(serverHost);
      } catch {
        /* invalid URL is untrusted */
        trustedHost = false;
      }
    }
    return {
      ollamaHost: trimmedClientHost,
      ollamaApiKey: trustedHost ? serverApiKey : '',
    };
  };

  const readWorkspaceConfig = (workspace: string, configPath?: string) => {
    // config_path is client-supplied; confine it to the workspace so `../`
    // can't coax tools into reading (and returning) a file outside the
    // repo. An escaping path falls back to defaults, as a missing file would.
    const root = resolve(workspace);
    const relArg = configPath ?? '.vor.yml';
    const path = resolve(root, relArg);
    const rel = relative(root, path);
    const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    if (!inside) {
      return DEFAULT_CONFIG;
    }
    const resolved = resolveWorkspaceArchitectureConfig({
      workspaceDir: workspace,
      configPath: relArg,
      strict: false,
    });
    return { ...resolved.reviewConfig, architecture: resolved.architecture };
  };

  const resolveRemoteRepo = (): RemoteRepoContentPort | null => {
    if (deps.remoteRepo) return deps.remoteRepo;
    return deps.createOptionalRemoteRepo ? deps.createOptionalRemoteRepo() : null;
  };

  // Bounded LRU-like memo scoped to this `createHandlers` instance so separate
  // MCP servers and test workspaces never share corpus state.
  const corpusCache = new Map<string, { loadedAt: number; corpus: LoadedReferenceCorpus }>();
  const getReferenceCorpus = async (
    workspace: string,
    config: ReferencesConfig,
    forceRefresh = false,
  ): Promise<LoadedReferenceCorpus> => {
    const key = `${workspace}\0${JSON.stringify(config)}`;
    const now = Date.now();
    const cached = corpusCache.get(key);
    if (!forceRefresh && cached && now - cached.loadedAt < REFERENCE_CORPUS_MEMO_TTL_MS) {
      return cached.corpus;
    }
    const remoteRepo = resolveRemoteRepo();
    if (!deps.loadReferences) {
      throw new Error('MCP reference loader port is not configured.');
    }
    const corpus = await deps.loadReferences({
      config,
      workspaceDir: workspace,
      remoteRepo: remoteRepo ?? null,
      forceRefresh,
    });
    if (corpusCache.has(key)) {
      corpusCache.delete(key);
    } else if (corpusCache.size >= MAX_REFERENCE_CORPUS_CACHE_ENTRIES) {
      const oldestKey = corpusCache.keys().next().value;
      if (oldestKey !== undefined) corpusCache.delete(oldestKey);
    }
    corpusCache.set(key, { loadedAt: now, corpus });
    return corpus;
  };

  const resolveWs = (
    requested?: string,
  ): { ok: true; ws: string } | { ok: false; res: ToolResult } => {
    try {
      return { ok: true, ws: workspaces.resolveWorkspace(requested) };
    } catch (err) {
      return { ok: false, res: fail((err as Error).message) };
    }
  };

  return {
    list_workspaces: async (_args: ListWorkspacesArgs): Promise<ToolResult> => {
      return ok({
        default_workspace: workspaces.defaultWorkspace,
        allowed_roots: [...workspaces.allowedRoots],
      });
    },

    review_local_changes: async (args: ReviewArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      const creds = resolveCredentials();
      const ollamaAuth = resolveMcpOllamaAuth(
        args.ollama_host,
        creds.ollamaHost,
        creds.ollamaApiKey,
      );
      try {
        const record = await deps.runLocalReview({
          workspace: wsResult.ws,
          target: args.target ?? 'auto',
          ...(args.base !== undefined ? { base: args.base } : {}),
          ...(args.head !== undefined ? { head: args.head } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.provider !== undefined ? { provider: args.provider } : {}),
          ...(ollamaAuth.ollamaHost !== undefined ? { ollamaHost: ollamaAuth.ollamaHost } : {}),
          ...(args.ollama_host !== undefined || ollamaAuth.ollamaApiKey
            ? { ollamaApiKey: ollamaAuth.ollamaApiKey }
            : {}),
        });
        if (args.save !== false) deps.saveRun(record);
        return ok(summarizeRun(record));
      } catch (err) {
        return fail(`Review failed: ${(err as Error).message}`);
      }
    },

    list_runs: async (args: ListRunsArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      const records = deps.listRuns(wsResult.ws, { limit: args.limit ?? 20 });
      return ok(records.map(summarizeRun));
    },

    get_run: async (args: GetRunArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      const record = deps.getRun(wsResult.ws, args.id);
      if (!record) return fail(`No run found with id ${args.id}.`);
      return ok(summarizeRun(record));
    },

    get_config: async (args: GetConfigArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      return ok(readWorkspaceConfig(wsResult.ws, args.config_path));
    },

    check_architecture: async (args: CheckArchitectureArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      try {
        const resolved = resolveWorkspaceArchitectureConfig({
          workspaceDir: wsResult.ws,
          ...(args.config_path !== undefined ? { configPath: args.config_path } : {}),
          ...(args.arch_config_path !== undefined ? { archConfigPath: args.arch_config_path } : {}),
          ...(args.preset !== undefined ? { preset: args.preset } : {}),
          ...(args.root !== undefined ? { root: args.root } : {}),
          strict: true,
        });

        if (!resolved.architecture.enabled) {
          return fail(
            'No architecture configuration found. Configure `architecture` in .vor.yml, create .vor/architecture.yml, or pass a `preset`.',
          );
        }

        const spec = resolveArchitectureSpec(resolved.architecture);
        const result = await runRepoArchitectureCheck({
          ...(deps.workspaceResolveLoader
            ? { workspaceResolveLoader: deps.workspaceResolveLoader }
            : {}),
          workspaceDir: wsResult.ws,
          spec,
          excludePaths: resolved.reviewConfig.exclude.paths,
          ignoreFilePath: resolved.reviewConfig.security.ignore_file,
          ...(args.fail_on !== undefined ? { failOn: args.fail_on } : {}),
          ...(args.use_baseline !== undefined ? { useBaseline: args.use_baseline } : {}),
        });
        // Omit raw baseline fingerprints so large repos do not bloat MCP context windows.
        const { all_fingerprints: _omitted, ...summary } = result;
        void _omitted;
        return ok(summary);
      } catch (err) {
        return fail(`Architecture check failed: ${(err as Error).message}`);
      }
    },

    explain_architecture: async (args: ExplainArchitectureArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      try {
        const resolved = resolveWorkspaceArchitectureConfig({
          workspaceDir: wsResult.ws,
          ...(args.config_path !== undefined ? { configPath: args.config_path } : {}),
          ...(args.arch_config_path !== undefined ? { archConfigPath: args.arch_config_path } : {}),
          ...(args.preset !== undefined ? { preset: args.preset } : {}),
          ...(args.root !== undefined ? { root: args.root } : {}),
          strict: true,
        });

        if (!resolved.architecture.enabled) {
          return fail(
            'No architecture configuration found. Configure `architecture` in .vor.yml, create .vor/architecture.yml, or pass a `preset`.',
          );
        }

        const spec = resolveArchitectureSpec(resolved.architecture);
        const explanation = explainFileArchitecture(
          wsResult.ws,
          args.file,
          spec,
          resolved.reviewConfig.exclude.paths,
          undefined,
          deps.workspaceResolveLoader,
        );
        return ok(explanation);
      } catch (err) {
        return fail(`Architecture explain failed: ${(err as Error).message}`);
      }
    },

    list_references: async (args: ListReferencesArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      try {
        const cfg = readWorkspaceConfig(wsResult.ws, args.config_path);
        if (!cfg.references.enabled) {
          return ok({
            enabled: false,
            docs: [],
            message:
              'Reference documentation is not enabled in .vor.yml (`references.enabled: true`).',
          });
        }
        const corpus = await getReferenceCorpus(wsResult.ws, cfg.references, Boolean(args.refresh));
        return ok({
          enabled: true,
          corpus_digest: corpus.corpus_digest,
          total_inline_bytes: corpus.total_inline_bytes,
          total_bytes: corpus.total_bytes,
          cache_dir: corpus.cache_dir,
          cache_stats: corpus.cache_stats,
          warnings: corpus.warnings,
          docs: listReferenceCatalog(corpus),
        });
      } catch (err) {
        return fail(`Failed to list references: ${(err as Error).message}`);
      }
    },

    read_reference: async (args: ReadReferenceArgs): Promise<ToolResult> => {
      const wsResult = resolveWs(args.workspace);
      if (!wsResult.ok) return wsResult.res;
      try {
        const cfg = readWorkspaceConfig(wsResult.ws, args.config_path);
        if (!cfg.references.enabled) {
          return fail(
            'Reference documentation is not enabled in .vor.yml (`references.enabled: true`).',
          );
        }
        const corpus = await getReferenceCorpus(wsResult.ws, cfg.references, Boolean(args.refresh));
        if (args.id && args.query) {
          const doc = corpus.docs.find((d) => d.id === args.id);
          if (!doc) {
            return fail(
              `Reference document '${args.id}' was not found. Available IDs: ${corpus.docs.map((d) => d.id).join(', ')}`,
            );
          }
          const matches = searchReferenceCorpus(corpus, args.query, { id: args.id });
          return ok({ query: args.query, id: args.id, match_count: matches.length, matches });
        }
        if (args.section && !args.id) {
          return fail(
            `'section' requires 'id'. Available IDs: ${corpus.docs.map((d) => d.id).join(', ')}`,
          );
        }
        if (args.id) {
          const slice = args.section
            ? readReferenceSection(corpus, { id: args.id, section: args.section })
            : readReferenceSlice(corpus, {
                id: args.id,
                ...(args.start_line !== undefined ? { start_line: args.start_line } : {}),
                ...(args.end_line !== undefined ? { end_line: args.end_line } : {}),
              });
          if (!slice.ok) {
            return fail(`${slice.error} Available IDs: ${slice.available_ids.join(', ')}`);
          }
          return ok(slice);
        }
        if (args.query) {
          const matches = searchReferenceCorpus(corpus, args.query);
          return ok({ query: args.query, match_count: matches.length, matches });
        }
        return ok({ total_docs: corpus.docs.length, docs: listReferenceCatalog(corpus) });
      } catch (err) {
        return fail(`Failed to read reference: ${(err as Error).message}`);
      }
    },

    review_pr: async (args: ReviewPrArgs): Promise<ToolResult> => {
      if (!runOrchestratorImpl) {
        return fail('MCP orchestrator port is not configured.');
      }
      const creds = resolveCredentials();
      if (!creds.githubToken) {
        return fail(
          'GITHUB_TOKEN is not configured on the MCP server. Set GITHUB_TOKEN to review GitHub pull requests.',
        );
      }
      const configPath = args.config_path ?? '.vor.yml';
      if (!isSafeRelativeConfigPath(configPath)) {
        return fail(`Invalid config_path "${configPath}". Must be a safe relative path.`);
      }
      const ollamaAuth = resolveMcpOllamaAuth(
        args.ollama_host,
        creds.ollamaHost,
        creds.ollamaApiKey,
      );
      // Isolate remote PR reviews from the host checkout so local files and
      // `.vor.yml` never bleed into a GitHub PR review.
      const tempDir = mkdtempSync(join(tmpdir(), 'vor-mcp-pr-'));
      try {
        const result = await runOrchestratorImpl({
          owner: args.owner,
          repo: args.repo,
          pull_number: args.pull_number,
          anthropic_api_key: creds.anthropicApiKey,
          openai_api_key: creds.openaiApiKey,
          ...(ollamaAuth.ollamaApiKey ? { ollama_api_key: ollamaAuth.ollamaApiKey } : {}),
          ...(ollamaAuth.ollamaHost !== undefined ? { ollama_host: ollamaAuth.ollamaHost } : {}),
          github_token: creds.githubToken,
          ...(args.model !== undefined ? { model_override: args.model } : {}),
          ...(args.provider !== undefined ? { provider_override: args.provider } : {}),
          ...(args.max_turns !== undefined ? { max_turns_override: args.max_turns } : {}),
          config_path: configPath,
          dry_run: args.dry_run ?? true,
          workspace_dir: tempDir,
          allow_exec_scanners: false,
        });
        if (result.ended.startsWith('skipped_no_key_')) {
          const provider = result.ended.slice('skipped_no_key_'.length);
          return fail(
            `Review skipped: the resolved provider (${provider}) has no API key. Set ${missingKeyEnvVar(provider)} and retry.`,
          );
        }
        return ok({
          owner: args.owner,
          repo: args.repo,
          pull_number: args.pull_number,
          dry_run: result.dry_run,
          ended: result.ended,
          turns: result.turns,
          cost_usd: result.cost_usd,
          comment_count: result.comment_count,
          findings: formatFindings(result.kept_comments),
        });
      } catch (err) {
        return fail(`PR review failed: ${(err as Error).message}`);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },

    review_diff: async (args: ReviewDiffArgs): Promise<ToolResult> => {
      if (!runOrchestratorImpl || !deps.parseUnifiedDiff || !deps.createDiffOctokit) {
        return fail('MCP diff review ports are not configured.');
      }
      if (Buffer.byteLength(args.diff, 'utf-8') > MAX_DIFF_BYTES) {
        return fail(`Supplied diff exceeds the ${MAX_DIFF_BYTES / (1024 * 1024)} MiB limit.`);
      }
      const parsedFiles = deps.parseUnifiedDiff(args.diff);
      if (parsedFiles.length === 0) {
        return fail('No reviewable files found in the supplied unified diff.');
      }

      const contentMap = new Map<string, string>();
      if (args.files) {
        const entries = Object.entries(args.files);
        if (entries.length > MAX_DIFF_FILE_COUNT) {
          return fail(
            `Too many files supplied (${entries.length}); maximum is ${MAX_DIFF_FILE_COUNT}.`,
          );
        }
        let totalBytes = 0;
        for (const [rawKey, content] of entries) {
          const relPath = normalizeRelativeRepoPath(rawKey);
          if (!relPath) {
            return fail(
              `Invalid file path "${rawKey}". File keys must be safe repo-relative paths without ".." or leading slashes.`,
            );
          }
          totalBytes += Buffer.byteLength(content, 'utf-8');
          if (totalBytes > MAX_DIFF_FILES_TOTAL_BYTES) {
            return fail(
              `Supplied files exceed the ${MAX_DIFF_FILES_TOTAL_BYTES / (1024 * 1024)} MiB total limit.`,
            );
          }
          contentMap.set(relPath, content);
        }
      }
      if (args.config_yaml !== undefined) {
        contentMap.set('.vor.yml', args.config_yaml);
      }

      if (!runOrchestratorImpl) {
        return fail('MCP orchestrator port is not configured.');
      }
      const creds = resolveCredentials();
      const ollamaAuth = resolveMcpOllamaAuth(
        args.ollama_host,
        creds.ollamaHost,
        creds.ollamaApiKey,
      );
      const additions = parsedFiles.reduce((sum, f) => sum + f.additions, 0);
      const deletions = parsedFiles.reduce((sum, f) => sum + f.deletions, 0);

      const tempDir = mkdtempSync(join(tmpdir(), 'vor-mcp-diff-'));
      try {
        for (const [relPath, content] of contentMap) {
          const dest = resolve(tempDir, relPath);
          const rel = relative(tempDir, dest);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
            return fail(`Invalid file path "${relPath}". Path escapes temporary workspace.`);
          }
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, content, 'utf-8');
        }

        const octokit = deps.createDiffOctokit({
          owner: 'remote',
          repo: 'diff',
          baseSha: 'remote-base',
          headSha: 'remote-head',
          files: parsedFiles.map((f) => ({
            path: f.path,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            ...(f.previous_path !== undefined ? { previous_path: f.previous_path } : {}),
          })),
          diff: args.diff,
          prMeta: {
            title: args.title ?? 'Submitted diff review',
            body: args.description ?? '',
            author: args.author ?? 'mcp-client',
            additions,
            deletions,
          },
          resolveBytes: (path) => {
            const normalized = normalizeRelativeRepoPath(path);
            if (!normalized) return null;
            const content = contentMap.get(normalized);
            return content !== undefined ? Buffer.from(content, 'utf-8') : null;
          },
        });

        const result = await runOrchestratorImpl({
          owner: 'remote',
          repo: 'diff',
          pull_number: 0,
          anthropic_api_key: creds.anthropicApiKey,
          openai_api_key: creds.openaiApiKey,
          ...(ollamaAuth.ollamaApiKey ? { ollama_api_key: ollamaAuth.ollamaApiKey } : {}),
          ...(ollamaAuth.ollamaHost !== undefined ? { ollama_host: ollamaAuth.ollamaHost } : {}),
          github_token: creds.githubToken || 'remote-diff-placeholder-token',
          ...(args.model !== undefined ? { model_override: args.model } : {}),
          ...(args.provider !== undefined ? { provider_override: args.provider } : {}),
          ...(args.max_turns !== undefined ? { max_turns_override: args.max_turns } : {}),
          config_path: '.vor.yml',
          dry_run: true,
          workspace_dir: tempDir,
          allow_exec_scanners: false,
          octokitFactory: () => octokit,
          referenceOctokitFactory:
            creds.githubToken && deps.createReferenceOctokit
              ? deps.createReferenceOctokit
              : () => null,
        });

        if (result.ended.startsWith('skipped_no_key_')) {
          const provider = result.ended.slice('skipped_no_key_'.length);
          return fail(
            `Review skipped: the resolved provider (${provider}) has no API key. Set ${missingKeyEnvVar(provider)} and retry.`,
          );
        }

        return ok({
          files: parsedFiles.length,
          additions,
          deletions,
          ended: result.ended,
          turns: result.turns,
          cost_usd: result.cost_usd,
          comment_count: result.comment_count,
          findings: formatFindings(result.kept_comments),
        });
      } catch (err) {
        return fail(`Diff review failed: ${(err as Error).message}`);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

export type VorHandlers = ReturnType<typeof createHandlers>;
