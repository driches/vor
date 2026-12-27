/**
 * Shared `git grep` runner over a local checkout. Extracted from the
 * `grep_repo_at_ref` tool so the agent tool and the deterministic
 * blast-radius pre-pass (src/context/blast-radius.ts) share one
 * implementation instead of each spawning git their own way.
 *
 * Searches the working tree at whatever ref is checked out (in CI that's the
 * PR HEAD). Returns structured matches; never throws on "no matches" (git
 * grep's exit code 1) — only on a real spawn/exec failure.
 */

import { spawn } from 'node:child_process';
import type { GrepMatch, GrepResult, RepoSearchOptions, RepoSearchPort } from '../ports/runtime.js';
import { killChild } from './child-process.js';

export type { GrepMatch, GrepResult };
export type GitGrepOptions = RepoSearchOptions;

const DEFAULT_TIMEOUT_MS = 10_000;

export async function runGitGrep(opts: GitGrepOptions): Promise<GrepResult> {
  // -F and -E are mutually exclusive; pick one. Fixed-string mode is for raw
  // identifiers that may carry regex metacharacters (see `fixedString`).
  const args = ['grep', '-n', opts.fixedString ? '-F' : '-E'];
  if (!(opts.caseSensitive ?? true)) args.push('-i');
  if (opts.wholeWord) args.push('-w');
  // Limit lines per file is not directly supported; cap globally below.
  args.push('--no-color', '--');
  args.push(opts.pattern);
  if (opts.pathGlob) args.push(opts.pathGlob);
  // Exclude pathspecs. `literal` magic keeps glob metacharacters in real paths
  // (e.g. `app/[id]/page.tsx`) from over-excluding siblings. When every
  // pathspec is an exclude, git applies them to the implicit top-level tree
  // (i.e. "everything except these").
  for (const ex of opts.excludePaths ?? []) args.push(`:(exclude,literal)${ex}`);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: opts.cwd });
    let stdout = '';
    let stderr = '';
    let lineCount = 0;
    let resolved = false;
    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      killChild(child);
      reject(new Error(`git grep timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (b) => {
      if (resolved) return;
      const chunk = b.toString('utf-8');
      stdout += chunk;
      // Bound memory and time: git grep on a symbol that's common in a large
      // repo can stream far more than we keep. Once we've buffered more than
      // the cap's worth of complete lines, kill the process and parse what we
      // have — parseGrepOutput discards the excess anyway, and the extra line
      // past the cap is enough for it to flag `truncated`. Without this, a
      // single hot symbol could stream output until the timeout (× up to 30
      // sequential symbols per review).
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 10) lineCount++;
      }
      if (lineCount > opts.maxResults) {
        resolved = true;
        clearTimeout(timer);
        killChild(child);
        resolve(parseGrepOutput(stdout, opts.maxResults));
      }
    });
    child.stderr.on('data', (b) => {
      stderr += b.toString('utf-8');
    });
    child.on('close', (code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      // git grep returns 1 when no matches; that's not an error
      if (code !== 0 && code !== 1) {
        reject(new Error(`git grep exited ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(parseGrepOutput(stdout, opts.maxResults));
    });
    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

export function parseGrepOutput(out: string, cap: number): GrepResult {
  const lines = out.split('\n').filter((l) => l.length > 0);
  const matches: GrepMatch[] = [];
  for (const line of lines) {
    // Format: "path:line:text"
    const m = line.match(/^([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    matches.push({
      path: m[1]!,
      line: Number.parseInt(m[2]!, 10),
      text: m[3]!,
    });
    if (matches.length >= cap) break;
  }
  return {
    matches,
    total: lines.length,
    truncated: lines.length > cap,
  };
}

/** Outbound `RepoSearchPort` adapter backed by local `git grep`. */
export const gitGrepRepoSearch: RepoSearchPort = {
  grep: runGitGrep,
};
