import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPatch } from 'diff';
import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from './diff-parser.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const fixtures = resolve(__dirname, '../../tests/fixtures/diffs');

function load(name: string): string {
  return readFileSync(resolve(fixtures, name), 'utf-8');
}

describe('parseUnifiedDiff', () => {
  it('parses a simple single-file diff', () => {
    const files = parseUnifiedDiff(load('simple-add.patch'));
    expect(files).toHaveLength(1);
    const f = files[0]!;
    expect(f.path).toBe('src/foo.ts');
    expect(f.status).toBe('modified');
    expect(f.language).toBe('typescript');
    expect(f.is_generated).toBe(false);
    expect(f.is_binary).toBe(false);
    // Reviewable should include all added lines on RIGHT side
    expect(f.reviewable_lines.length).toBeGreaterThan(0);
  });

  it('anchors generated patches on HEAD after a zero-context insertion shifts the next hunk', () => {
    const path = 'src/line shifts.ts';
    const patch = createPatch(
      path,
      'first\nsecond\nold\n',
      'inserted\nfirst\nsecond\nnew\n',
      '',
      '',
      { context: 0 },
    );

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      path,
      additions: 2,
      deletions: 1,
      reviewable_lines: [
        [1, 1],
        [4, 4],
      ],
      added_lines: new Set([1, 4]),
      head_line_text: new Map([
        [1, 'inserted'],
        [4, 'new'],
      ]),
    });
  });

  it('detects generated files', () => {
    const files = parseUnifiedDiff(load('multi-file.patch'));
    const pkg = files.find((f) => f.path === 'package.json');
    expect(pkg).toBeDefined();
    // package.json itself isn't auto-classified as generated, but lockfiles are
    expect(pkg!.is_generated).toBe(false);
  });

  it('handles multiple hunks in one file', () => {
    const files = parseUnifiedDiff(load('multi-hunk.patch'));
    expect(files).toHaveLength(1);
    const f = files[0]!;
    expect(f.path).toBe('src/util.ts');
    // Two hunks → two separate ranges
    expect(f.reviewable_lines.length).toBeGreaterThanOrEqual(2);
  });

  it('detects added files (new mode)', () => {
    const files = parseUnifiedDiff(load('multi-file.patch'));
    const idx = files.find((f) => f.path === 'src/index.ts');
    expect(idx).toBeDefined();
    expect(idx!.status).toBe('added');
  });

  it('detects deleted files', () => {
    const files = parseUnifiedDiff(load('multi-file.patch'));
    const old = files.find((f) => f.path === 'src/old.ts' || f.previous_path === 'src/old.ts');
    expect(old).toBeDefined();
    expect(old!.status).toBe('removed');
  });

  it('records additions and deletions counts', () => {
    const files = parseUnifiedDiff(load('simple-add.patch'));
    const f = files[0]!;
    expect(f.additions).toBeGreaterThan(0);
    expect(f.deletions).toBeGreaterThan(0);
  });

  it('detects programming language from extension', () => {
    expect(parseUnifiedDiff(load('multi-hunk.patch'))[0]!.language).toBe('typescript');
  });

  it('records head_line_text for added lines', () => {
    const files = parseUnifiedDiff(load('simple-add.patch'));
    const f = files[0]!;
    // Some line should have text content
    expect(f.head_line_text.size).toBeGreaterThan(0);
  });

  it('returns empty array for empty diff', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });

  it('keeps pure 100%-similarity text renames non-binary while marking binary files binary', () => {
    const pureRenameDiff = [
      'diff --git a/src/adapters/out/order.ts b/src/domain/order.ts',
      'similarity index 100%',
      'rename from src/adapters/out/order.ts',
      'rename to src/domain/order.ts',
      'diff --git a/docs/logo.png b/docs/brand.png',
      'similarity index 100%',
      'rename from docs/logo.png',
      'rename to docs/brand.png',
      'Binary files a/docs/logo.png and b/docs/brand.png differ',
    ].join('\n');
    const files = parseUnifiedDiff(`${pureRenameDiff}\n`);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({
      path: 'src/domain/order.ts',
      previous_path: 'src/adapters/out/order.ts',
      status: 'renamed',
      is_binary: false,
      reviewable_lines: [],
    });
    expect(files[1]).toMatchObject({
      path: 'docs/brand.png',
      previous_path: 'docs/logo.png',
      status: 'renamed',
      is_binary: true,
    });
  });
});
