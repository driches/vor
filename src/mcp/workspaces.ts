/**
 * Multi-workspace registry for the MCP server with strict canonical path
 * confinement. Ensures client-supplied `workspace` arguments cannot escape
 * the server's configured root(s), even through symlinks or nested git repos.
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { repoRoot } from '../local/git.js';

export interface WorkspaceRegistryOptions {
  /** Default workspace directory when a tool omits `workspace`. */
  defaultWorkspace?: string;
  /** Additional allowlisted workspace roots (e.g. from `--workspace` / `VOR_MCP_WORKSPACES`). */
  allowedWorkspaces?: string[];
}

export interface WorkspaceRegistry {
  readonly defaultWorkspace: string;
  readonly allowedRoots: readonly string[];
  resolveWorkspace: (requested?: string) => string;
}

/** Split a comma-delimited env var into trimmed non-empty entries. */
export function parseListEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Resolve symlinks where possible so macOS `/var` ↔ `/private/var` matches. */
function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isContained(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function createWorkspaceRegistry(opts: WorkspaceRegistryOptions = {}): WorkspaceRegistry {
  const dedupedRoots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (root: string): void => {
    const canon = canonicalPath(root);
    if (!seen.has(canon)) {
      seen.add(canon);
      dedupedRoots.push(canon);
    }
  };

  for (const entry of opts.allowedWorkspaces ?? []) {
    addRoot(entry);
  }

  let defaultWorkspace: string;
  if (dedupedRoots.length > 0) {
    if (opts.defaultWorkspace !== undefined) {
      const explicitDefault = canonicalPath(repoRoot(opts.defaultWorkspace));
      addRoot(explicitDefault);
      defaultWorkspace = explicitDefault;
    } else {
      const firstRoot = dedupedRoots[0]!;
      const gitRoot = canonicalPath(repoRoot(firstRoot));
      defaultWorkspace = dedupedRoots.some((root) => isContained(root, gitRoot))
        ? gitRoot
        : firstRoot;
    }
  } else {
    const fallback = canonicalPath(repoRoot(opts.defaultWorkspace ?? process.cwd()));
    addRoot(fallback);
    defaultWorkspace = fallback;
  }

  const allowedRoots: readonly string[] = dedupedRoots;

  const resolveWorkspace = (requested?: string): string => {
    if (requested === undefined || requested.trim() === '') {
      return defaultWorkspace;
    }
    const rawTarget = isAbsolute(requested) ? requested : resolve(defaultWorkspace, requested);
    const canonicalTarget = canonicalPath(rawTarget);
    if (!allowedRoots.some((root) => isContained(root, canonicalTarget))) {
      throw new Error(
        `Workspace "${requested}" is outside the allowed workspace roots. ` +
          'Start `vor mcp` with --workspace <dir> to allow additional roots.',
      );
    }
    const gitRoot = canonicalPath(repoRoot(canonicalTarget));
    // Keep git-root normalization inside the allowlist so a non-git folder
    // nested inside an allowed root cannot climb up to a parent repo outside it.
    if (allowedRoots.some((root) => isContained(root, gitRoot))) {
      return gitRoot;
    }
    return canonicalTarget;
  };

  return {
    defaultWorkspace,
    allowedRoots,
    resolveWorkspace,
  };
}
