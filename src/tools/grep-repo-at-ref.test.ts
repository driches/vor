import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitGrepRepoSearch } from '../util/git-grep.js';
import { makeGrepRepoAtRefTool } from './grep-repo-at-ref.js';
import { buildFakeDeps, callTool, getResultJson } from './test-helpers.js';

/**
 * These tests shell out to `git grep` against the current repo (cwd).
 * They assert structural properties of the result, not specific matches,
 * so they're resilient to repo content changes.
 */
describe('grep_repo_at_ref tool', () => {
  it('returns matches for a pattern that exists in the repo', async () => {
    const deps = buildFakeDeps({ workspaceDir: process.cwd(), repoSearch: gitGrepRepoSearch });
    const tool = makeGrepRepoAtRefTool(deps);
    const r = getResultJson(
      await callTool(tool, {
        pattern: 'AGENT_REVIEW_MARKER',
        ref: 'head',
        max_results: 20,
        case_sensitive: true,
      }),
    ) as { matches: unknown[]; total: number };
    expect(r.matches.length).toBeGreaterThan(0);
  });

  it('returns empty matches for a pattern that does not exist', async () => {
    const deps = buildFakeDeps({ workspaceDir: process.cwd(), repoSearch: gitGrepRepoSearch });
    const tool = makeGrepRepoAtRefTool(deps);
    // Build the pattern at runtime so the literal string isn't in source
    const pattern = ['z', 'qq', 'no', 'such', 'sym', 'inrepo'].join('_') + '_zzz';
    const r = getResultJson(
      await callTool(tool, {
        pattern,
        ref: 'head',
        max_results: 20,
        case_sensitive: true,
      }),
    ) as { matches: unknown[] };
    expect(r.matches).toEqual([]);
  });

  it('caps results at max_results', async () => {
    const deps = buildFakeDeps({ workspaceDir: process.cwd(), repoSearch: gitGrepRepoSearch });
    const tool = makeGrepRepoAtRefTool(deps);
    const r = getResultJson(
      await callTool(tool, {
        pattern: 'import',
        ref: 'head',
        max_results: 3,
        case_sensitive: true,
      }),
    ) as { matches: unknown[]; truncated: boolean };
    expect(r.matches.length).toBeLessThanOrEqual(3);
  });

  it('returns checkout_unavailable when workspace has no repo checkout', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'vor-grep-empty-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: emptyDir });
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@t',
          '-c',
          'user.name=t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'init',
        ],
        {
          cwd: emptyDir,
        },
      );
      const deps = buildFakeDeps({ workspaceDir: emptyDir });
      const tool = makeGrepRepoAtRefTool(deps);
      const r = getResultJson(
        await callTool(tool, {
          pattern: 'foo',
          ref: 'head',
          max_results: 20,
          case_sensitive: true,
        }),
      ) as { matches: unknown[]; workspace_status?: string; warning?: string };
      expect(r.matches).toEqual([]);
      expect(r.workspace_status).toBe('checkout_unavailable');
      expect(r.warning).toContain('checkout is unavailable');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('returns partial_checkout warning when only changed PR files exist and grep finds 0 matches', async () => {
    const partialDir = mkdtempSync(join(tmpdir(), 'vor-grep-partial-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: partialDir });
      writeFileSync(join(partialDir, 'a.ts'), 'export const x = 1;\n', 'utf-8');
      execFileSync('git', ['add', 'a.ts'], { cwd: partialDir });
      execFileSync(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'partial'],
        {
          cwd: partialDir,
        },
      );
      const deps = buildFakeDeps({
        repoSearch: gitGrepRepoSearch,
        workspaceDir: partialDir,
        files: [
          {
            path: 'a.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            reviewable_lines: [[1, 1]],
            added_lines: new Set([1]),
            language: 'typescript',
            is_generated: false,
            is_binary: false,
            size_bytes: 20,
            head_line_text: new Map([[1, 'export const x = 1;']]),
          },
        ],
      });
      const tool = makeGrepRepoAtRefTool(deps);
      const r = getResultJson(
        await callTool(tool, {
          pattern: 'missing_helper_xyz',
          ref: 'head',
          max_results: 20,
          case_sensitive: true,
        }),
      ) as { matches: unknown[]; workspace_status?: string; warning?: string };
      expect(r.matches).toEqual([]);
      expect(r.workspace_status).toBe('partial_checkout');
      expect(r.warning).toContain('only the changed PR files');
    } finally {
      rmSync(partialDir, { recursive: true, force: true });
    }
  });
});
