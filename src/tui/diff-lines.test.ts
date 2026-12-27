import { describe, expect, it } from 'vitest';
import {
  annotationsForDiffLine,
  buildAnnotatedDiffRows,
  buildWrappedAnnotatedDiffRows,
  findAnnotatedDiffRowIndex,
  findDiffLineIndex,
  findWrappedDiffRowIndex,
  parseDiffLines,
} from './diff-lines.js';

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

  it('matches LEFT annotations to oldLine and RIGHT annotations to newLine', () => {
    const items = [
      { id: 'left', side: 'LEFT' as const, line: 10 },
      { id: 'right', side: 'RIGHT' as const, line: 10 },
      { id: 'outdated-null', side: 'RIGHT' as const, line: null, outdated: true },
      { id: 'outdated-line', side: 'RIGHT' as const, line: 10, outdated: true },
    ];
    const delRow = { kind: 'del' as const, oldLine: 10, newLine: null, text: 'old' };
    const addRow = { kind: 'add' as const, oldLine: null, newLine: 10, text: 'new' };

    expect(annotationsForDiffLine(items, delRow).map((x) => x.id)).toEqual(['left']);
    expect(annotationsForDiffLine(items, addRow).map((x) => x.id)).toEqual(['right']);
  });

  it('handles empty patches cleanly', () => {
    expect(parseDiffLines('')).toEqual([]);
  });

  it('computes jump row indices accounting for preceding annotations', () => {
    const patchLines = ['@@ -1,0 +1,32 @@'];
    for (let i = 1; i <= 32; i += 1) {
      patchLines.push(`+const line${i} = ${i};`);
    }
    const lines = parseDiffLines(patchLines.join('\n'));
    const threads = Array.from({ length: 20 }, (_, i) => ({
      side: 'RIGHT' as const,
      line: i + 1,
      outdated: false,
    }));
    const rows = buildAnnotatedDiffRows(lines, [], threads);
    const rawIdx = findDiffLineIndex(lines, 30, 'RIGHT');
    const annotatedIdx = findAnnotatedDiffRowIndex(rows, 30, 'RIGHT');
    expect(annotatedIdx).toBe(rawIdx + 20);
    expect(findAnnotatedDiffRowIndex(rows, null, 'RIGHT')).toBe(-1);
    expect(findAnnotatedDiffRowIndex(rows, 999, 'RIGHT')).toBe(-1);
  });

  it('tracks exact jump indices when preceding diff lines wrap across multiple rows', () => {
    const patch = [
      '@@ -1,0 +1,2 @@',
      '+const veryLongLine = someFunctionCall(argOne, argTwo, argThree);',
      '+const target = true;',
    ].join('\n');
    const lines = parseDiffLines(patch);
    const wrapped = buildWrappedAnnotatedDiffRows(lines, [], [], 20);
    const targetIdx = findWrappedDiffRowIndex(wrapped, 2, 'RIGHT');
    expect(targetIdx).toBeGreaterThan(2);
    expect(wrapped[targetIdx]?.kind).toBe('line');
    expect(wrapped[targetIdx]?.text).toContain('const target');
    expect(wrapped.some((r) => r.isContinuation)).toBe(true);
    expect(findWrappedDiffRowIndex(wrapped, null, 'RIGHT')).toBe(-1);
  });
});
