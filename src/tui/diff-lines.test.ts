import { describe, expect, it } from 'vitest';
import { findDiffLineIndex, parseDiffLines } from './diff-lines.js';

describe('parseDiffLines', () => {
  it('tracks old and new line numbers across hunks', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,3 +20,4 @@',
      ' context',
      '-removed',
      '+added1',
      '+added2',
      ' tail',
    ].join('\n');

    const lines = parseDiffLines(patch);
    expect(lines.slice(0, 3).every((l) => l.kind === 'header')).toBe(true);
    expect(lines[3]?.kind).toBe('hunk');
    expect(lines[4]).toEqual({ kind: 'context', oldLine: 10, newLine: 20, text: 'context' });
    expect(lines[5]).toEqual({ kind: 'del', oldLine: 11, newLine: null, text: 'removed' });
    expect(lines[6]).toEqual({ kind: 'add', oldLine: null, newLine: 21, text: 'added1' });
    expect(lines[7]).toEqual({ kind: 'add', oldLine: null, newLine: 22, text: 'added2' });
    expect(lines[8]).toEqual({ kind: 'context', oldLine: 12, newLine: 23, text: 'tail' });

    expect(findDiffLineIndex(lines, 22, 'RIGHT')).toBe(7);
    expect(findDiffLineIndex(lines, 11, 'LEFT')).toBe(5);
    expect(findDiffLineIndex(lines, 999, 'RIGHT')).toBe(-1);
  });

  it('handles empty patches cleanly', () => {
    expect(parseDiffLines('')).toEqual([]);
  });
});
