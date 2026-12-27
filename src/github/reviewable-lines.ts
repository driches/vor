/**
 * Computes which lines of a PR are addressable by a review comment.
 *
 * THE source of truth: an inline comment may only be posted on a line that
 * appears in this set. The validator rejects everything else.
 *
 * GitHub allows comments on:
 *   - RIGHT side: any `+` (added) or ` ` (context) line in a hunk
 *   - LEFT side:  any `-` (deleted) or ` ` (context) line in a hunk
 *
 * This module focuses on RIGHT side (the new file), which is what code review
 * comments should target 99% of the time. LEFT-side support can be added later.
 */

import type parseDiff from 'parse-diff';
import {
  collapseToRanges,
  formatRanges,
  isLineReviewable,
  type ReviewableLineMap,
} from '../util/reviewable-lines.js';

export { collapseToRanges, formatRanges, isLineReviewable, type ReviewableLineMap };

/**
 * Compute reviewable lines for a single file from its parsed diff chunks.
 * Returns RIGHT-side (new file) reviewable lines only.
 */
export function computeReviewableLines(chunks: parseDiff.Chunk[]): ReviewableLineMap {
  const set = new Set<number>();
  const addedSet = new Set<number>();
  const text = new Map<number, string>();

  for (const chunk of chunks) {
    for (const change of chunk.changes) {
      if (change.type === 'add') {
        set.add(change.ln);
        addedSet.add(change.ln);
        text.set(change.ln, stripDiffMarker(change.content));
      } else if (change.type === 'normal') {
        set.add(change.ln2);
        text.set(change.ln2, stripDiffMarker(change.content));
      }
      // 'del' changes are LEFT-side only — skip for RIGHT-side review comments.
    }
  }

  return {
    ranges: collapseToRanges(set),
    set,
    addedSet,
    text,
  };
}

/**
 * parse-diff includes the leading +/- /space in `content`. Strip it.
 */
function stripDiffMarker(content: string): string {
  if (content.length === 0) return content;
  const first = content[0];
  if (first === '+' || first === '-' || first === ' ') {
    return content.slice(1);
  }
  return content;
}
