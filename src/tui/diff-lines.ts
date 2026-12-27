/**
 * Line-by-line unified diff parser for terminal and web diff viewers.
 * Tracks old (LEFT) and new (RIGHT) line numbers accurately so inline findings
 * and review threads can be anchored and jumped to directly.
 */

import { wrapCodeLine } from './state.js';

export type DiffLineKind = 'header' | 'hunk' | 'add' | 'del' | 'context';

export interface DiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseDiffLines(patch: string): DiffLine[] {
  if (!patch) return [];
  const rawLines = patch.split('\n');
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of rawLines) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[2]!, 10);
      inHunk = true;
      out.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (!inHunk) {
      out.push({ kind: 'header', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith('diff --git ') || line.startsWith('index ')) {
      inHunk = false;
      out.push({ kind: 'header', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith('\\')) {
      out.push({ kind: 'header', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith('+')) {
      out.push({ kind: 'add', oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }

    if (line.startsWith('-')) {
      out.push({ kind: 'del', oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      out.push({ kind: 'context', oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
      continue;
    }

    out.push({ kind: 'context', oldLine, newLine, text: line });
    oldLine += 1;
    newLine += 1;
  }

  return out;
}

/**
 * Find the rendered diff-line index matching a target file line and side.
 * Returns -1 when the line is not present in the patch.
 */
export function findDiffLineIndex(
  lines: readonly DiffLine[],
  targetLine: number | null,
  side: 'LEFT' | 'RIGHT' = 'RIGHT',
): number {
  if (targetLine === null) return -1;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (side === 'LEFT' && l.oldLine === targetLine) return i;
    if (side === 'RIGHT' && l.newLine === targetLine) return i;
  }
  return -1;
}

/**
 * Filter inline annotations (findings or review threads) matching the exact
 * side and line number of a parsed diff row.
 * addressing #5062752439 (Codex review).
 */
export function annotationsForDiffLine<
  T extends { side: 'LEFT' | 'RIGHT'; line: number | null; outdated?: boolean },
>(items: readonly T[], diffLine: DiffLine): T[] {
  return items.filter((item) => {
    if (item.outdated === true || item.line === null) return false;
    return item.side === 'LEFT' ? diffLine.oldLine === item.line : diffLine.newLine === item.line;
  });
}

export type AnnotatedDiffRow<F, T> =
  | { kind: 'line'; lineIndex: number; line: DiffLine }
  | { kind: 'finding'; lineIndex: number; findingIndex: number; finding: F }
  | { kind: 'thread'; lineIndex: number; threadIndex: number; thread: T };

/**
 * Build the exact rendered row sequence shared by `DiffView` and finding jump
 * offset calculation so inline annotations never push jump targets off-screen.
 * addressing #5063218855 (Codex review).
 */
export function buildAnnotatedDiffRows<
  F extends { side: 'LEFT' | 'RIGHT'; line: number | null; outdated?: boolean },
  T extends { side: 'LEFT' | 'RIGHT'; line: number | null; outdated?: boolean },
>(
  lines: readonly DiffLine[],
  fileFindings: readonly F[],
  fileThreads: readonly T[],
): AnnotatedDiffRow<F, T>[] {
  const rows: AnnotatedDiffRow<F, T>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    rows.push({ kind: 'line', lineIndex: i, line: l });
    const lineFindings = annotationsForDiffLine(fileFindings, l);
    for (let fi = 0; fi < lineFindings.length; fi += 1) {
      rows.push({ kind: 'finding', lineIndex: i, findingIndex: fi, finding: lineFindings[fi]! });
    }
    const lineThreads = annotationsForDiffLine(fileThreads, l);
    for (let ti = 0; ti < lineThreads.length; ti += 1) {
      rows.push({ kind: 'thread', lineIndex: i, threadIndex: ti, thread: lineThreads[ti]! });
    }
  }
  return rows;
}

/**
 * Find the rendered row index in `buildAnnotatedDiffRows` output matching a
 * target file line and side. Returns -1 when absent.
 * addressing #5063218855 (Codex review).
 */
export function findAnnotatedDiffRowIndex<F, T>(
  rows: readonly AnnotatedDiffRow<F, T>[],
  targetLine: number | null,
  side: 'LEFT' | 'RIGHT' = 'RIGHT',
): number {
  if (targetLine === null) return -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== 'line') continue;
    if (side === 'LEFT' && row.line.oldLine === targetLine) return i;
    if (side === 'RIGHT' && row.line.newLine === targetLine) return i;
  }
  return -1;
}

export function computeDiffTextWidth(paneWidth: number): number {
  return Math.max(12, paneWidth - 16);
}

export type WrappedDiffRow<F, T> =
  | {
      kind: 'line';
      lineIndex: number;
      chunkIndex: number;
      isContinuation: boolean;
      line: DiffLine;
      text: string;
    }
  | {
      kind: 'finding';
      lineIndex: number;
      findingIndex: number;
      chunkIndex: number;
      isContinuation: boolean;
      finding: F;
      text: string;
    }
  | {
      kind: 'thread';
      lineIndex: number;
      threadIndex: number;
      chunkIndex: number;
      isContinuation: boolean;
      thread: T;
      text: string;
    };

/**
 * Wrap each annotated diff line, finding, and thread into `maxTextWidth`
 * chunks so full source lines remain accessible in narrow terminals and
 * finding jump offsets match the exact rendered row indices.
 * addressing #5063450446 (Codex review).
 */
export function buildWrappedAnnotatedDiffRows<
  F extends {
    side: 'LEFT' | 'RIGHT';
    line: number | null;
    outdated?: boolean;
    severity: string;
    title: string;
  },
  T extends {
    side: 'LEFT' | 'RIGHT';
    line: number | null;
    outdated?: boolean;
    isVorFinding?: boolean;
    comments: ReadonlyArray<{ author: string; body: string }>;
  },
>(
  lines: readonly DiffLine[],
  fileFindings: readonly F[],
  fileThreads: readonly T[],
  maxTextWidth: number,
): WrappedDiffRow<F, T>[] {
  const baseRows = buildAnnotatedDiffRows(lines, fileFindings, fileThreads);
  const out: WrappedDiffRow<F, T>[] = [];
  for (const entry of baseRows) {
    if (entry.kind === 'line') {
      const chunks = wrapCodeLine(entry.line.text, maxTextWidth);
      for (let ci = 0; ci < chunks.length; ci += 1) {
        out.push({
          kind: 'line',
          lineIndex: entry.lineIndex,
          chunkIndex: ci,
          isContinuation: ci > 0,
          line: entry.line,
          text: chunks[ci]!,
        });
      }
    } else if (entry.kind === 'finding') {
      const label = `VOR [${entry.finding.severity}] ${entry.finding.title}`;
      const chunks = wrapCodeLine(label, maxTextWidth);
      for (let ci = 0; ci < chunks.length; ci += 1) {
        out.push({
          kind: 'finding',
          lineIndex: entry.lineIndex,
          findingIndex: entry.findingIndex,
          chunkIndex: ci,
          isContinuation: ci > 0,
          finding: entry.finding,
          text: chunks[ci]!,
        });
      }
    } else {
      const first = entry.thread.comments[0];
      const label = `${entry.thread.isVorFinding ? 'VOR thread' : 'thread'} @${first?.author ?? 'unknown'}: ${first?.body.split('\n')[0] ?? ''}`;
      const chunks = wrapCodeLine(label, maxTextWidth);
      for (let ci = 0; ci < chunks.length; ci += 1) {
        out.push({
          kind: 'thread',
          lineIndex: entry.lineIndex,
          threadIndex: entry.threadIndex,
          chunkIndex: ci,
          isContinuation: ci > 0,
          thread: entry.thread,
          text: chunks[ci]!,
        });
      }
    }
  }
  return out;
}

export function findWrappedDiffRowIndex<F, T>(
  rows: readonly WrappedDiffRow<F, T>[],
  targetLine: number | null,
  side: 'LEFT' | 'RIGHT' = 'RIGHT',
): number {
  if (targetLine === null) return -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== 'line' || row.isContinuation) continue;
    if (side === 'LEFT' && row.line.oldLine === targetLine) return i;
    if (side === 'RIGHT' && row.line.newLine === targetLine) return i;
  }
  return -1;
}
