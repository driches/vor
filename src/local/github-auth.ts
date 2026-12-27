/**
 * GitHub repository detection and token resolution shared by the interactive
 * terminal dashboard (`vor tui`) and the local web dashboard (`vor dashboard`).
 */

import { execFileSync } from 'node:child_process';
import { registerSecret } from '../util/secrets.js';
import { git } from './git.js';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  /** Lowercase hostname when the remote is not github.com (e.g. GitHub Enterprise). */
  host?: string;
}

export type TokenSource = 'option' | 'GITHUB_TOKEN' | 'GH_TOKEN' | 'GH_ENTERPRISE_TOKEN' | 'gh-cli';

export interface ResolvedGitHubToken {
  token: string;
  source: TokenSource;
}

const VALID_SEGMENT = /^[A-Za-z0-9._-]+$/;

function toRepoRef(owner: string, repo: string, host?: string): GitHubRepoRef | null {
  const cleanOwner = owner.trim();
  const cleanRepo = repo.trim().replace(/\.git$/i, '');
  if (!cleanOwner || !cleanRepo) return null;
  if (!VALID_SEGMENT.test(cleanOwner) || !VALID_SEGMENT.test(cleanRepo)) return null;
  if (cleanOwner === '.' || cleanOwner === '..' || cleanRepo === '.' || cleanRepo === '..') {
    return null;
  }
  const normalizedHost = host?.trim().toLowerCase();
  return normalizedHost && normalizedHost !== 'github.com'
    ? { owner: cleanOwner, repo: cleanRepo, host: normalizedHost }
    : { owner: cleanOwner, repo: cleanRepo };
}

/**
 * Resolve the GitHub REST API base URL for a repository host. Returns
 * `undefined` for github.com (letting Octokit use its default endpoint) and
 * `https://<host>/api/v3` for GitHub Enterprise hosts.
 * addressing #5062998792 (Codex review).
 */
export function resolveGitHubApiBaseUrl(host?: string): string | undefined {
  const normalized = host?.trim().toLowerCase();
  if (!normalized || normalized === 'github.com') return undefined;
  return `https://${normalized}/api/v3`;
}

/**
 * Parse a GitHub repository slug (`owner/repo`). Throws with a clear message
 * when invalid so explicit `--repo` flags fail loudly.
 */
export function parseRepoSlug(slug: string): GitHubRepoRef {
  const trimmed = slug.trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2) {
    throw new Error(`Invalid repository slug "${slug}". Expected "owner/repo".`);
  }
  const ref = toRepoRef(parts[0]!, parts[1]!);
  if (!ref) {
    throw new Error(`Invalid repository slug "${slug}". Expected "owner/repo".`);
  }
  return ref;
}

/**
 * Parse SSH (`git@host:owner/repo.git`, `ssh://git@host/owner/repo.git`) and
 * HTTPS (`https://host/owner/repo.git`) git remote URLs. Supports github.com
 * and GitHub Enterprise hosts.
 */
export function parseGitHubRemoteUrl(url: string): GitHubRepoRef | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  // SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^(?:[^@/\s]+@)?([^:/\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (scpMatch && !trimmed.includes('://')) {
    return toRepoRef(scpMatch[2]!, scpMatch[3]!, scpMatch[1]);
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
      return null;
    }
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
    if (segments.length < 2) return null;
    // Use the trailing two segments so enterprise subpaths still resolve cleanly.
    return toRepoRef(
      segments[segments.length - 2]!,
      segments[segments.length - 1]!,
      parsed.hostname,
    );
  } catch {
    /* not a parseable URL */
    return null;
  }
}

/**
 * Detect the target GitHub repository from an explicit override or the
 * workspace's `origin` git remote. Returns null when no origin remote exists
 * or it cannot be parsed.
 */
export function detectGitHubRepo(workspace: string, override?: string): GitHubRepoRef | null {
  if (override !== undefined && override.trim().length > 0) {
    return parseRepoSlug(override);
  }
  try {
    const remoteUrl = git(['remote', 'get-url', 'origin'], workspace);
    return parseGitHubRemoteUrl(remoteUrl);
  } catch {
    /* no origin remote configured or not a git checkout */
    return null;
  }
}

/**
 * Strip credential-bearing GitHub CLI environment variables before invoking
 * `gh auth token --hostname <host>` so inherited `GH_ENTERPRISE_TOKEN` or
 * `GH_HOST` values cannot be returned for an unrelated host.
 * addressing #5066660184 (Codex review).
 */
export function buildSanitizedGhEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  delete env.GH_HOST;
  return env;
}

function defaultExecGhToken(host?: string): string | null {
  try {
    // Always pass --hostname (including github.com) and strip credential env
    // vars so `gh auth token` retrieves only credentials stored for that host.
    // addressing #5063380493, #5066660184 (Codex review).
    const targetHost = host?.trim().toLowerCase() || 'github.com';
    const token = execFileSync('gh', ['auth', 'token', '--hostname', targetHost], {
      encoding: 'utf-8',
      timeout: 3000,
      env: buildSanitizedGhEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return token.length > 0 ? token : null;
  } catch {
    /* gh CLI unavailable or not authenticated */
    return null;
  }
}

/**
 * Resolve a GitHub token scoped to the target repository host.
 * `GITHUB_TOKEN` and `GH_TOKEN` are scoped strictly to `github.com`; for
 * non-`github.com` hosts, only `GH_ENTERPRISE_TOKEN` (when `GH_HOST` matches
 * the exact host) or host-scoped `gh auth token --hostname <host>` is used so
 * github.com credentials are never forwarded to arbitrary git remote origins.
 * addressing #5063218840 (Codex review).
 */
export function resolveGitHubToken(opts?: {
  token?: string;
  host?: string;
  execGhToken?: (host?: string) => string | null;
}): ResolvedGitHubToken | null {
  const fromOpt = opts?.token?.trim();
  if (fromOpt) {
    registerSecret(fromOpt);
    return { token: fromOpt, source: 'option' };
  }

  const normalizedHost = opts?.host?.trim().toLowerCase();
  const isEnterpriseHost = Boolean(normalizedHost && normalizedHost !== 'github.com');

  if (isEnterpriseHost) {
    const ghHost = process.env.GH_HOST?.trim().toLowerCase();
    const fromEnterpriseEnv = process.env.GH_ENTERPRISE_TOKEN?.trim();
    if (ghHost === normalizedHost && fromEnterpriseEnv) {
      registerSecret(fromEnterpriseEnv);
      return { token: fromEnterpriseEnv, source: 'GH_ENTERPRISE_TOKEN' };
    }
    const fromCli = (opts?.execGhToken ?? defaultExecGhToken)(normalizedHost)?.trim();
    if (fromCli) {
      registerSecret(fromCli);
      return { token: fromCli, source: 'gh-cli' };
    }
    return null;
  }

  const fromGithubEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromGithubEnv) {
    registerSecret(fromGithubEnv);
    return { token: fromGithubEnv, source: 'GITHUB_TOKEN' };
  }

  const fromGhEnv = process.env.GH_TOKEN?.trim();
  if (fromGhEnv) {
    registerSecret(fromGhEnv);
    return { token: fromGhEnv, source: 'GH_TOKEN' };
  }

  const fromCli = (opts?.execGhToken ?? defaultExecGhToken)(normalizedHost || 'github.com')?.trim();
  if (fromCli) {
    registerSecret(fromCli);
    return { token: fromCli, source: 'gh-cli' };
  }

  return null;
}
