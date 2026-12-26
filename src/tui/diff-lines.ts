/**
 * Line-by-line unified diff parser for terminal and web diff viewers.
 * Tracks old (LEFT) and new (RIGHT) line numbers accurately so inline findings
 * and review threads can be anchored and jumped to directly.
 */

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
