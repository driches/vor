import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import type { ConventionsScannerConfig, SecurityConfig } from '../config/types.js';
import type { FileReader } from '../github/file-reader.js';
import type { ChangedFile } from '../types.js';
import { InMemoryScanCache } from './cache.js';
import { createConventionsScanner, type Logger } from './conventions.js';
import type { IgnoreList, ScannerDeps } from './types.js';

function makeFile(over: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: 'src/app.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    reviewable_lines: [[1, 10]],
    added_lines: new Set([1]),
    language: 'typescript',
    is_generated: false,
    is_binary: false,
    size_bytes: 200,
    head_line_text: new Map(),
    ...over,
  };
}

function makeDeps(opts: {
  files: ChangedFile[];
  conventions: ConventionsScannerConfig;
  ignoreList?: IgnoreList;
}): ScannerDeps {
  const security: SecurityConfig = {
    ...DEFAULT_CONFIG.security,
    scanners: {
      ...DEFAULT_CONFIG.security.scanners,
      conventions: opts.conventions,
    },
  };
  return {
    octokit: {} as Octokit,
    owner: 'o',
    repo: 'r',
    pull_number: 1,
    head_sha: 'deadbeef',
    changedFiles: opts.files,
    contextFiles: [],
    diff: '',
    workspaceDir: '/tmp',
    cache: new InMemoryScanCache(),
    ignoreList: opts.ignoreList ?? { matches: () => ({ ignored: false }) },
    fileReader: {} as FileReader,
    config: security,
    signal: new AbortController().signal,
  };
}

describe('createConventionsScanner', () => {
  it('enforces max_line_length only on PR-added lines while exempting URLs and excluded paths', async () => {
    const longLine = `const veryLongVariable = '${'x'.repeat(100)}';`;
    const longUrlLine = `const docsUrl = 'https://example.com/${'a'.repeat(110)}';`;
    const contextLong = `const preExistingLong = '${'y'.repeat(100)}';`;

    const files = [
      makeFile({
        path: 'src/feature.ts',
        added_lines: new Set([2, 3]),
        head_line_text: new Map([
          [1, contextLong],
          [2, longLine],
          [3, longUrlLine],
        ]),
      }),
      makeFile({
        path: 'src/feature.test.ts',
        added_lines: new Set([1]),
        head_line_text: new Map([[1, longLine]]),
      }),
    ];

    const scanner = createConventionsScanner();
    const res = await scanner.scan(
      makeDeps({
        files,
        conventions: {
          enabled: true,
          max_line_length: {
            limit: 110,
            paths: ['src/**'],
            exclude: ['**/*.test.ts'],
            ignore_urls: true,
            severity: 'minor',
          },
        },
      }),
    );

    expect(res.errors).toEqual([]);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.rule_id).toBe('conventions:max-line-length');
    expect(res.findings[0]!.file_path).toBe('src/feature.ts');
    expect(res.findings[0]!.line).toBe(2);
    expect(res.findings[0]!.category).toBe('readability');
  });

  it('enforces forbid_path_regex and require_path_regex only on added or renamed files', async () => {
    const files = [
      makeFile({
        path: 'packages/pbac/services/check.service.ts',
        status: 'added',
        reviewable_lines: [[1, 3]],
        added_lines: new Set([1]),
      }),
      makeFile({
        path: 'packages/pbac/services/legacy.service.ts',
        status: 'modified',
        reviewable_lines: [[5, 6]],
        added_lines: new Set([5]),
      }),
      makeFile({
        path: 'packages/pbac/repositories/PermissionRepo.ts',
        status: 'renamed',
        reviewable_lines: [[1, 2]],
        added_lines: new Set(),
      }),
      makeFile({
        path: 'packages/pbac/repositories/PrismaPermissionRepository.ts',
        status: 'added',
        reviewable_lines: [[1, 2]],
        added_lines: new Set([1]),
      }),
    ];

    const scanner = createConventionsScanner();
    const res = await scanner.scan(
      makeDeps({
        files,
        conventions: {
          enabled: true,
          rules: [
            {
              id: 'no-service-suffix',
              paths: ['packages/*/services/**'],
              forbid_path_regex: '\\.service\\.ts$',
              severity: 'minor',
              category: 'naming',
              message: 'Services must not use the `.service.ts` filename suffix.',
            },
            {
              id: 'prisma-repo-name',
              paths: ['packages/*/repositories/*.ts'],
              require_path_regex: '/Prisma[A-Z][A-Za-z]+Repository\\.ts$',
              severity: 'minor',
              category: 'naming',
              message: 'Repositories must follow `Prisma<Entity>Repository.ts` naming.',
            },
          ],
        },
      }),
    );

    expect(res.errors).toEqual([]);
    expect(res.findings).toHaveLength(2);
    expect(res.findings.map((f) => `${f.rule_id}:${f.file_path}:${f.line}`)).toEqual([
      'conventions:no-service-suffix:packages/pbac/services/check.service.ts:1',
      'conventions:prisma-repo-name:packages/pbac/repositories/PermissionRepo.ts:1',
    ]);
  });

  it('evaluates added_line_regex with unless_regex exemption and handles invalid regex cleanly', async () => {
    const files = [
      makeFile({
        path: 'tests/RedirectionTest.cs',
        status: 'modified',
        added_lines: new Set([1, 2]),
        head_line_text: new Map([
          [1, 'using Microsoft.VisualStudio.TestTools.UnitTesting;'],
          [2, 'using Xunit; // using Microsoft.VisualStudio.TestTools.UnitTesting'],
        ]),
      }),
    ];

    const scanner = createConventionsScanner();
    const res = await scanner.scan(
      makeDeps({
        files,
        conventions: {
          enabled: true,
          rules: [
            {
              id: 'broken-regex',
              added_line_regex: '[unterminated',
              message: 'Should report a non-fatal error.',
            },
            {
              id: 'xunit-only',
              paths: ['tests/**/*.cs'],
              added_line_regex: 'Microsoft\\.VisualStudio\\.TestTools\\.UnitTesting',
              unless_regex: 'using Xunit',
              severity: 'important',
              category: 'bug',
              message: 'Use xUnit rather than MSTest in this repository.',
            },
          ],
        },
      }),
    );

    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]!.fatal).toBe(false);
    expect(res.errors[0]!.message).toContain('broken-regex');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.rule_id).toBe('conventions:xunit-only');
    expect(res.findings[0]!.line).toBe(1);
  });

  it('honors IgnoreList suppressions and logs notice on expired ignore entries', async () => {
    const logger: Logger = {
      debug: vi.fn(),
      notice: vi.fn(),
      warn: vi.fn(),
    };
    const ignoreList: IgnoreList = {
      matches: () => ({ ignored: true, expired: true, reason: 'legacy migration' }),
    };
    const files = [
      makeFile({
        path: 'src/a.ts',
        added_lines: new Set([1]),
        head_line_text: new Map([[1, 'a'.repeat(120)]]),
      }),
    ];

    const scanner = createConventionsScanner({ logger });
    const res = await scanner.scan(
      makeDeps({
        files,
        conventions: {
          enabled: true,
          max_line_length: { limit: 100 },
        },
        ignoreList,
      }),
    );

    expect(res.findings).toEqual([]);
    expect(logger.notice).toHaveBeenCalledTimes(1);
  });
});
