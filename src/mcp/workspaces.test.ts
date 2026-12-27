import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../local/git.js';
import { createWorkspaceRegistry, parseListEnv } from './workspaces.js';

describe('parseListEnv', () => {
  it('splits comma-delimited entries and drops blanks', () => {
    expect(parseListEnv(undefined)).toEqual([]);
    expect(parseListEnv('')).toEqual([]);
    expect(parseListEnv('  ,  ')).toEqual([]);
    expect(parseListEnv(' /repo/a , /repo/b ,, /repo/c ')).toEqual([
      '/repo/a',
      '/repo/b',
      '/repo/c',
    ]);
  });
});

describe('createWorkspaceRegistry', () => {
  it('defaults to the repo root and rejects paths outside it', () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-ws-single-'));
    const other = mkdtempSync(join(tmpdir(), 'vor-ws-other-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, 'packages/app'), { recursive: true });
    try {
      const reg = createWorkspaceRegistry({
        defaultWorkspace: join(repo, 'packages/app'),
        repoRoot,
      });
      const realRepo = realpathSync(repo);
      expect(reg.defaultWorkspace).toBe(realRepo);
      expect(reg.allowedRoots).toEqual([realRepo]);
      expect(reg.resolveWorkspace()).toBe(realRepo);
      expect(reg.resolveWorkspace('packages/app')).toBe(realRepo);
      expect(() => reg.resolveWorkspace(other)).toThrow(/outside the allowed workspace roots/i);
      expect(() => reg.resolveWorkspace('../escape')).toThrow(
        /outside the allowed workspace roots/i,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('allows switching between multiple allowlisted repos', () => {
    const repoA = mkdtempSync(join(tmpdir(), 'vor-ws-a-'));
    const repoB = mkdtempSync(join(tmpdir(), 'vor-ws-b-'));
    const outside = mkdtempSync(join(tmpdir(), 'vor-ws-out-'));
    execFileSync('git', ['init', '-q'], { cwd: repoA });
    execFileSync('git', ['init', '-q'], { cwd: repoB });
    try {
      const reg = createWorkspaceRegistry({ allowedWorkspaces: [repoA, repoB], repoRoot });
      const realA = realpathSync(repoA);
      const realB = realpathSync(repoB);
      expect(reg.defaultWorkspace).toBe(realA);
      expect(reg.allowedRoots).toEqual([realA, realB]);
      expect(reg.resolveWorkspace(repoB)).toBe(realB);
      expect(() => reg.resolveWorkspace(outside)).toThrow(/outside the allowed workspace roots/i);
    } finally {
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects an allowed subdirectory whose enclosing git repo escapes the allowlist', () => {
    const parentRepo = mkdtempSync(join(tmpdir(), 'vor-ws-parent-'));
    execFileSync('git', ['init', '-q'], { cwd: parentRepo });
    const child = join(parentRepo, 'allowed-subdir');
    mkdirSync(child, { recursive: true });
    try {
      const reg = createWorkspaceRegistry({ allowedWorkspaces: [child], repoRoot });
      const realChild = realpathSync(child);
      expect(reg.defaultWorkspace).toBe(realChild);
      expect(() => reg.resolveWorkspace()).toThrow(/outside the allowed workspace roots/i);
      expect(() => reg.resolveWorkspace(child)).toThrow(/outside the allowed workspace roots/i);
      expect(() => reg.resolveWorkspace(parentRepo)).toThrow(
        /outside the allowed workspace roots/i,
      );
    } finally {
      rmSync(parentRepo, { recursive: true, force: true });
    }
  });

  it('allows a standalone non-git directory within the allowlist', () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), 'vor-ws-nongit-'));
    try {
      const reg = createWorkspaceRegistry({ allowedWorkspaces: [nonGitDir], repoRoot });
      const realDir = realpathSync(nonGitDir);
      expect(reg.defaultWorkspace).toBe(realDir);
      expect(reg.resolveWorkspace()).toBe(realDir);
      expect(reg.resolveWorkspace(nonGitDir)).toBe(realDir);
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});
