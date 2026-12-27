/**
 * Pure reviewable-line helpers shared across domain, application, and adapter
 * layers without depending on `parse-diff` or GitHub API types.
 */

import type { LineRange } from '../types.js';

export interface ReviewableLineMap {
  /** Inclusive ranges of reviewable lines on HEAD, e.g., [[12,15], [23,30]]. */
  ranges: LineRange[];
  /** Set of every reviewable line for O(1) lookup (added + context). */
  set: ReadonlySet<number>;
  /** Set of lines on HEAD that were ADDED by the PR (the '+' lines only).
   *  Strict subset of `set` — context lines around hunks are NOT in this set. */
  addedSet: ReadonlySet<number>;
  /** Map of line number → exact text content on HEAD (used to verify suggestion ≠ existing). */
  text: Map<number, string>;
}

/** Convert a set of line numbers to inclusive [start, end] ranges. */
export function collapseToRanges(lines: Iterable<number>): LineRange[] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  if (sorted.length === 0) return [];

  const ranges: [number, number][] = [];
  let start = sorted[0]!;
  let end = sorted[0]!;

  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i]!;
    if (n === end + 1) {
      end = n;
    } else {
      ranges.push([start, end]);
      start = n;
      end = n;
    }
  }
  ranges.push([start, end]);
  return ranges;
}

/** True if `line` falls within any range in `ranges`. */
export function isLineReviewable(line: number, ranges: readonly LineRange[]): boolean {
  for (const [s, e] of ranges) {
    if (line >= s && line <= e) return true;
  }
  return false;
}

/** Human-friendly format for ranges, e.g., "12-15, 23-30, 89". */
export function formatRanges(ranges: readonly LineRange[]): string {
  return ranges.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(', ');
}
