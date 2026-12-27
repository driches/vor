import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildSanitizedGhEnv,
  detectGitHubRepo,
  parseGitHubRemoteUrl,
  parseRepoSlug,
  resolveGitHubApiBaseUrl,
  resolveGitHubToken,
} from './github-auth.js';

describe('parseGitHubRemoteUrl', () => {
  it('parses SSH, ssh://, HTTPS, and enterprise URLs', () => {
    expect(parseGitHubRemoteUrl('git@github.com:driches/vor.git')).toEqual({
      owner: 'driches',
      repo: 'vor',
    });
    expect(parseGitHubRemoteUrl('ssh://git@github.com/driches/vor.git')).toEqual({
      owner: 'driches',
      repo: 'vor',
    });
    expect(parseGitHubRemoteUrl('https://github.com/driches/vor.git')).toEqual({
      owner: 'driches',
      repo: 'vor',
    });
    expect(parseGitHubRemoteUrl('https://github.com/driches/vor')).toEqual({
      owner: 'driches',
      repo: 'vor',
    });
    expect(parseGitHubRemoteUrl('https://ghe.internal.example/org/service.git')).toEqual({
      owner: 'org',
      repo: 'service',
      host: 'ghe.internal.example',
    });
    expect(parseGitHubRemoteUrl('git@github.corp.example:acme/app.git')).toEqual({
      owner: 'acme',
      repo: 'app',
      host: 'github.corp.example',
    });
    expect(resolveGitHubApiBaseUrl(undefined)).toBeUndefined();
    expect(resolveGitHubApiBaseUrl('github.com')).toBeUndefined();
    expect(resolveGitHubApiBaseUrl('ghe.internal.example')).toBe(
      'https://ghe.internal.example/api/v3',
    );
  });

  it('returns null for invalid or unsupported remotes', () => {
    expect(parseGitHubRemoteUrl('')).toBeNull();
    expect(parseGitHubRemoteUrl('file:///tmp/repo.git')).toBeNull();
    expect(parseGitHubRemoteUrl('not a url')).toBeNull();
  });
});

describe('parseRepoSlug', () => {
  it('parses valid owner/repo slugs and rejects invalid shapes', () => {
    expect(parseRepoSlug('driches/vor')).toEqual({ owner: 'driches', repo: 'vor' });
    expect(parseRepoSlug('driches/vor.git')).toEqual({ owner: 'driches', repo: 'vor' });
    expect(() => parseRepoSlug('vor')).toThrow(/owner\/repo/);
    expect(() => parseRepoSlug('a/b/c')).toThrow(/owner\/repo/);
    expect(() => parseRepoSlug('../evil')).toThrow(/owner\/repo/);
  });
});

describe('detectGitHubRepo', () => {
  it('prefers explicit override', () => {
    expect(detectGitHubRepo('/nonexistent', 'acme/widget')).toEqual({
      owner: 'acme',
      repo: 'widget',
    });
  });

  it('reads origin remote from git workspace and returns null when absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-gh-auth-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      expect(detectGitHubRepo(dir)).toBeNull();
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:driches/vor.git'], {
        cwd: dir,
        stdio: 'ignore',
      });
      expect(detectGitHubRepo(dir)).toEqual({ owner: 'driches', repo: 'vor' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveGitHubToken', () => {
  const origGithub = process.env.GITHUB_TOKEN;
  const origGh = process.env.GH_TOKEN;
  const origGhHost = process.env.GH_HOST;
  const origGhEnterprise = process.env.GH_ENTERPRISE_TOKEN;

  afterEach(() => {
    if (origGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origGithub;
    if (origGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = origGh;
    if (origGhHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = origGhHost;
    if (origGhEnterprise === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
    else process.env.GH_ENTERPRISE_TOKEN = origGhEnterprise;
  });

  it('follows precedence option > GITHUB_TOKEN > GH_TOKEN > gh-cli', () => {
    process.env.GITHUB_TOKEN = 'env-github';
    process.env.GH_TOKEN = 'env-gh';
    const ghSpy = vi.fn(() => 'cli-token');

    expect(resolveGitHubToken({ token: 'opt-token', execGhToken: ghSpy })).toEqual({
      token: 'opt-token',
      source: 'option',
    });
    expect(resolveGitHubToken({ execGhToken: ghSpy })).toEqual({
      token: 'env-github',
      source: 'GITHUB_TOKEN',
    });

    delete process.env.GITHUB_TOKEN;
    expect(resolveGitHubToken({ execGhToken: ghSpy })).toEqual({
      token: 'env-gh',
      source: 'GH_TOKEN',
    });

    delete process.env.GH_TOKEN;
    expect(resolveGitHubToken({ execGhToken: ghSpy })).toEqual({
      token: 'cli-token',
      source: 'gh-cli',
    });
    expect(ghSpy).toHaveBeenCalledOnce();
    expect(ghSpy).toHaveBeenCalledWith('github.com');
  });

  it('does not send GITHUB_TOKEN or GH_TOKEN to non-github.com hosts', () => {
    process.env.GITHUB_TOKEN = 'env-github';
    process.env.GH_TOKEN = 'env-gh';
    delete process.env.GH_HOST;
    delete process.env.GH_ENTERPRISE_TOKEN;
    const ghSpy = vi.fn(() => null);

    expect(resolveGitHubToken({ host: 'gitlab.example', execGhToken: ghSpy })).toBeNull();
    expect(ghSpy).toHaveBeenCalledWith('gitlab.example');

    process.env.GH_HOST = 'ghe.example.com';
    process.env.GH_ENTERPRISE_TOKEN = 'ent-token';
    expect(resolveGitHubToken({ host: 'ghe.example.com', execGhToken: ghSpy })).toEqual({
      token: 'ent-token',
      source: 'GH_ENTERPRISE_TOKEN',
    });
    expect(resolveGitHubToken({ host: 'other.example.com', execGhToken: () => null })).toBeNull();
    expect(resolveGitHubToken({ host: 'ghe.example.com', execGhToken: () => 'cli-ent' })).toEqual({
      token: 'ent-token',
      source: 'GH_ENTERPRISE_TOKEN',
    });

    delete process.env.GH_HOST;
    delete process.env.GH_ENTERPRISE_TOKEN;
    const entSpy = vi.fn(() => 'cli-ent');
    expect(resolveGitHubToken({ host: 'ghe.example.com', execGhToken: entSpy })).toEqual({
      token: 'cli-ent',
      source: 'gh-cli',
    });
    expect(entSpy).toHaveBeenCalledWith('ghe.example.com');
  });

  it('returns null when no token source is available', () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    expect(resolveGitHubToken({ execGhToken: () => null })).toBeNull();
  });

  it('strips credential environment variables from gh subprocess env', () => {
    const sanitized = buildSanitizedGhEnv({
      PATH: '/usr/bin',
      HOME: '/home/dev',
      GITHUB_TOKEN: 'ghp_1',
      GH_TOKEN: 'ghp_2',
      GH_ENTERPRISE_TOKEN: 'ghe_3',
      GITHUB_ENTERPRISE_TOKEN: 'ghe_4',
      GH_HOST: 'ghe.example',
    });
    expect(sanitized.PATH).toBe('/usr/bin');
    expect(sanitized.HOME).toBe('/home/dev');
    expect(sanitized.GITHUB_TOKEN).toBeUndefined();
    expect(sanitized.GH_TOKEN).toBeUndefined();
    expect(sanitized.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(sanitized.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(sanitized.GH_HOST).toBeUndefined();
  });
});
