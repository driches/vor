import { execFileSync } from 'node:child_process';
import { tool } from './tool-helper.js';
import { z } from 'zod';
import { jsonResult, type ToolDeps } from './types.js';

const HARD_RESULT_CAP = 200;
const FULL_REPO_MIN_FILES = 20;

interface WorkspaceProbe {
  trackedCount: number;
  trackedSet: Set<string>;
  gitAvailable: boolean;
}

function probeWorkspaceCheckout(workspaceDir: string): WorkspaceProbe {
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: workspaceDir,
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const paths = raw.split('\0').filter(Boolean);
    return { trackedCount: paths.length, trackedSet: new Set(paths), gitAvailable: true };
  } catch {
    // Non-git or unreadable directory — treat as missing local checkout so callers fail fast.
    return { trackedCount: 0, trackedSet: new Set(), gitAvailable: false };
  }
}

export function makeGrepRepoAtRefTool(deps: ToolDeps) {
  let cachedProbe: WorkspaceProbe | undefined;
  const getProbe = (): WorkspaceProbe => {
    if (!cachedProbe) {
      cachedProbe = probeWorkspaceCheckout(deps.workspaceDir);
    }
    return cachedProbe;
  };

  return tool(
    'grep_repo_at_ref',
    'Searches the repo for a regex pattern at HEAD. Use this BEFORE commenting ' +
      '"this is unused" / "we have a helper for this" / "breaks the pattern". ' +
      'Optional path_glob to restrict scope. Runs against the local working tree ' +
      '(checked out at PR HEAD).',
    {
      pattern: z.string().min(1).describe('Regex pattern, ERE syntax (git grep -E).'),
      ref: z
        .enum(['head'])
        .default('head')
        .describe('Only "head" is supported (the checkout reflects PR HEAD).'),
      path_glob: z
        .string()
        .optional()
        .describe('Path glob to restrict the search, e.g., "src/**/*.ts".'),
      max_results: z
        .number()
        .int()
        .positive()
        .max(HARD_RESULT_CAP)
        .default(50)
        .describe('Max matches to return.'),
      case_sensitive: z.boolean().default(true),
    },
    async (args) => {
      const probe = getProbe();
      const nonDeletedPrFiles = deps.prContext.files
        .filter((f) => f.status !== 'removed')
        .map((f) => f.path);
      const anyPrFileTracked = nonDeletedPrFiles.some((p) => probe.trackedSet.has(p));

      // Guard against empty or config-only sandboxes where `git grep` would silently
      // return `[]`, burning agent turns and tempting phantom "undefined symbol" claims.
      const checkoutUnavailable =
        !probe.gitAvailable ||
        probe.trackedCount === 0 ||
        (probe.trackedCount < FULL_REPO_MIN_FILES &&
          nonDeletedPrFiles.length > 0 &&
          !anyPrFileTracked);

      if (checkoutUnavailable) {
        return jsonResult({
          matches: [],
          total: 0,
          truncated: false,
          workspace_status: 'checkout_unavailable',
          warning:
            'Local repository checkout is unavailable in this workspace. Do not retry grep_repo_at_ref and do not claim symbols or imports are missing globally; use read_file_at_ref instead.',
        });
      }

      const cap = Math.min(args.max_results, HARD_RESULT_CAP);
      if (!deps.repoSearch) {
        return jsonResult({
          matches: [],
          total: 0,
          truncated: false,
          error: 'repoSearch port is not configured',
        });
      }
      try {
        const result = await deps.repoSearch.grep({
          pattern: args.pattern,
          cwd: deps.workspaceDir,
          caseSensitive: args.case_sensitive,
          pathGlob: args.path_glob,
          maxResults: cap,
        });
        // Sparse PR-only workspace (only changed files + optional config) cannot prove absence.
        if (
          result.total === 0 &&
          probe.trackedCount < FULL_REPO_MIN_FILES &&
          probe.trackedCount <= nonDeletedPrFiles.length + 3
        ) {
          return jsonResult({
            ...result,
            workspace_status: 'partial_checkout',
            warning:
              'Local workspace contains only the changed PR files (not the full repository). Zero grep matches does not prove a symbol or import is undefined elsewhere in the codebase.',
          });
        }
        return jsonResult(result);
      } catch (err) {
        return jsonResult({
          matches: [],
          total: 0,
          truncated: false,
          error: (err as Error).message,
        });
      }
    },
  );
}
