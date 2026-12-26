/**
 * Pure state helpers for the interactive terminal PR dashboard.
 */

import type { LocalWorkspaceStatus, PrListItem } from '../local/pr-service.js';
import type { LocalRunRecord } from '../local/types.js';
import type { PostedComment, Severity, SummaryOnlyFinding } from '../types.js';

import { TUI_THEME } from './theme.js';

export type TuiMode = 'prs' | 'local' | 'runs';
export type PrSubTab = 'overview' | 'diff' | 'threads' | 'review';
export type LocalSubTab = 'diff' | 'review';
export type PaneFocus = 'list' | 'detail';

export const SEVERITY_ORDER: readonly Severity[] = ['critical', 'important', 'minor', 'nit'];

export const PR_SUB_TABS: readonly PrSubTab[] = ['overview', 'diff', 'threads', 'review'];

export function severityBadgeColor(severity: Severity | string): string {
  switch (severity) {
    case 'critical':
      return TUI_THEME.red;
    case 'important':
      return TUI_THEME.coral;
    case 'minor':
      return TUI_THEME.blue;
    default:
      return TUI_THEME.muted;
  }
}

/**
 * Compute proportional green/red/empty segments for a compact diffstat bar.
 */
export function renderDiffBar(
  additions: number,
  deletions: number,
  width = 8,
): { plus: string; minus: string; empty: string } {
  const safeWidth = Math.max(1, width);
  const total = Math.max(0, additions) + Math.max(0, deletions);
  if (total === 0) {
    return { plus: '', minus: '', empty: '░'.repeat(safeWidth) };
  }
  let plusCount = Math.round((Math.max(0, additions) / total) * safeWidth);
  if (additions > 0 && plusCount === 0) plusCount = 1;
  let minusCount = Math.round((Math.max(0, deletions) / total) * safeWidth);
  if (deletions > 0 && minusCount === 0) minusCount = 1;
  while (plusCount + minusCount > safeWidth) {
    if (plusCount >= minusCount && plusCount > 0) plusCount -= 1;
    else if (minusCount > 0) minusCount -= 1;
  }
  const emptyCount = Math.max(0, safeWidth - plusCount - minusCount);
  return {
    plus: '█'.repeat(plusCount),
    minus: '█'.repeat(minusCount),
    empty: '░'.repeat(emptyCount),
  };
}

export function formatRelativeTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return d.toISOString().slice(5, 10);
}

export function findingKey(finding: PostedComment, index: number): string {
  return `${index}:${finding.file_path}:${finding.line}:${finding.title}`;
}

export function initTriageSelection(findings: readonly PostedComment[]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (let i = 0; i < findings.length; i += 1) {
    map[findingKey(findings[i]!, i)] = true;
  }
  return map;
}

export function toggleFindingSelection(
  current: Record<string, boolean>,
  finding: PostedComment,
  index: number,
): Record<string, boolean> {
  const key = findingKey(finding, index);
  return { ...current, [key]: !(current[key] ?? true) };
}

export function selectAllFindings(findings: readonly PostedComment[]): Record<string, boolean> {
  return initTriageSelection(findings);
}

export function clearAllFindings(findings: readonly PostedComment[]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (let i = 0; i < findings.length; i += 1) {
    map[findingKey(findings[i]!, i)] = false;
  }
  return map;
}

export function selectedFindings(
  findings: readonly PostedComment[],
  selection: Record<string, boolean>,
): PostedComment[] {
  return findings.filter((f, i) => selection[findingKey(f, i)] ?? true);
}

export function summaryFindingKey(finding: SummaryOnlyFinding, index: number): string {
  return `${index}:${finding.kind}:${finding.file_path}:${finding.rule_id}:${finding.title}`;
}

export function initSummaryTriageSelection(
  findings: readonly SummaryOnlyFinding[],
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (let i = 0; i < findings.length; i += 1) {
    map[summaryFindingKey(findings[i]!, i)] = true;
  }
  return map;
}

export function toggleSummaryFindingSelection(
  current: Record<string, boolean>,
  finding: SummaryOnlyFinding,
  index: number,
): Record<string, boolean> {
  const key = summaryFindingKey(finding, index);
  return { ...current, [key]: !(current[key] ?? true) };
}

export function selectAllSummaryFindings(
  findings: readonly SummaryOnlyFinding[],
): Record<string, boolean> {
  return initSummaryTriageSelection(findings);
}

export function clearAllSummaryFindings(
  findings: readonly SummaryOnlyFinding[],
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (let i = 0; i < findings.length; i += 1) {
    map[summaryFindingKey(findings[i]!, i)] = false;
  }
  return map;
}

export function selectedSummaryFindings(
  findings: readonly SummaryOnlyFinding[],
  selection: Record<string, boolean>,
): SummaryOnlyFinding[] {
  return findings.filter((f, i) => selection[summaryFindingKey(f, i)] ?? true);
}

export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  if (index < 0) return 0;
  if (index >= length) return length - 1;
  return index;
}

export function filterPrs(prs: readonly PrListItem[], query: string): PrListItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...prs];
  return prs.filter(
    (pr) =>
      String(pr.number).includes(q) ||
      pr.title.toLowerCase().includes(q) ||
      pr.author.toLowerCase().includes(q) ||
      pr.headRef.toLowerCase().includes(q) ||
      pr.labels.some((l) => l.toLowerCase().includes(q)),
  );
}

export interface ViewportWindow {
  start: number;
  end: number;
}

/**
 * Compute a scrollable viewport `[start, end)` that keeps `selected` visible
 * inside a pane of height `pageSize`.
 */
export function computeViewportWindow(
  total: number,
  selected: number,
  pageSize: number,
): ViewportWindow {
  const safePage = Math.max(1, pageSize);
  if (total <= safePage) {
    return { start: 0, end: total };
  }
  const safeSel = clampIndex(selected, total);
  const half = Math.floor(safePage / 2);
  let start = safeSel - half;
  if (start < 0) start = 0;
  if (start + safePage > total) start = total - safePage;
  return { start, end: start + safePage };
}

/**
 * Strip ANSI/VT/C1 terminal control sequences (including OSC 52 clipboard
 * writes, OSC 8 hyperlinks, CSI, DCS/SOS/PM/APC — even when unterminated) and
 * raw C0/C1 control characters from untrusted text before writing to Ink stdout.
 * Linear character-code scan avoids control-regex lint rules and ReDoS.
 * addressing #5063026078 (Codex review).
 */
export function sanitizeTerminalText(text: string): string {
  let out = '';
  const len = text.length;
  let i = 0;

  while (i < len) {
    const code = text.charCodeAt(i);

    if (code === 0x1b) {
      if (i + 1 >= len) break;
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ params intermediates final(0x40..0x7e)
        i += 2;
        while (i < len) {
          const c = text.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... (BEL, ST ESC \, or EOS)
        i += 2;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // DCS / SOS / PM / APC: ESC (P|X|^|_) ... (ST ESC \ or EOS)
        i += 2;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      // Other 2-byte / intermediate ESC sequences
      i += 2;
      while (i < len && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) {
        i += 1;
      }
      continue;
    }

    if (code === 0x9b) {
      // 8-bit C1 CSI
      i += 1;
      while (i < len) {
        const c = text.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }

    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 OSC / DCS / SOS / PM / APC
      i += 1;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x09) {
      out += '  ';
      i += 1;
      continue;
    }
    if (code === 0x0a || code === 0x0d) {
      out += ' ';
      i += 1;
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }

    out += text[i]!;
    i += 1;
  }

  return out;
}

export function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  const clean = sanitizeTerminalText(text);
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, 1);
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Sanitize untrusted source code and split it into exact `width`-column chunks
 * preserving leading indentation and every trailing character. Used by `DiffView`
 * so long changed lines stay completely inspectable in narrow terminals.
 * addressing #5063450446 (Codex review).
 */
export function wrapCodeLine(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const clean = sanitizeTerminalText(text);
  if (clean.length <= safeWidth) return [clean];
  const chunks: string[] = [];
  for (let offset = 0; offset < clean.length; offset += safeWidth) {
    chunks.push(clean.slice(offset, offset + safeWidth));
  }
  return chunks;
}

/**
 * Sanitize untrusted text and wrap it to `width` columns at word boundaries
 * without dropping characters (hard-splitting tokens longer than `width`).
 * Used by scrollable TUI detail panes so full finding explanations stay readable.
 * addressing #5063135290 (Codex review).
 */
export function wrapTerminalLines(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const clean = sanitizeTerminalText(text);
  if (!clean) return [];

  const lines: string[] = [];
  const words = clean.split(' ');
  let current = '';

  for (const word of words) {
    if (!word) {
      if (current && current.length + 1 <= safeWidth) {
        current += ' ';
      }
      continue;
    }

    if (!current) {
      if (word.length <= safeWidth) {
        current = word;
      } else {
        let offset = 0;
        while (offset < word.length) {
          lines.push(word.slice(offset, offset + safeWidth));
          offset += safeWidth;
        }
        const last = lines.pop();
        if (last !== undefined) current = last;
      }
      continue;
    }

    if (current.length + 1 + word.length <= safeWidth) {
      current += ` ${word}`;
      continue;
    }

    lines.push(current);
    if (word.length <= safeWidth) {
      current = word;
    } else {
      let offset = 0;
      while (offset < word.length) {
        lines.push(word.slice(offset, offset + safeWidth));
        offset += safeWidth;
      }
      const last = lines.pop();
      current = last ?? '';
    }
  }

  if (current) lines.push(current);
  return lines;
}

export function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Anchor submitted reviews (including approvals and summary-only reviews) to
 * the commit SHA that was actually reviewed, flagging when the displayed PR
 * detail has moved to a different SHA.
 * addressing #5062179370, #5063380501 (Codex review).
 */
export function resolveSubmissionCommitSha(
  prHeadSha: string,
  reviewHeadSha: string | null,
): { commitId: string; shaMismatch: boolean } {
  if (reviewHeadSha) {
    return {
      commitId: reviewHeadSha,
      shaMismatch: reviewHeadSha !== prHeadSha,
    };
  }
  return { commitId: prHeadSha, shaMismatch: false };
}

/**
 * Check whether a saved local review run matches the current workspace
 * snapshot strictly by reviewed diff content fingerprint, target, and SHA so
 * edits with identical aggregate totals never display stale findings.
 * addressing #5063423623, #5063450440 (Codex review).
 */
export function doesLocalRunMatchWorkspace(
  run: LocalRunRecord | null,
  status: LocalWorkspaceStatus | null,
): boolean {
  if (!run || !status) return false;
  if (
    !run.diff_fingerprint ||
    !status.diffFingerprint ||
    run.diff_fingerprint !== status.diffFingerprint
  ) {
    return false;
  }
  if (status.dirty) {
    return run.target === 'working-tree' && run.base.sha === status.headSha;
  }
  return run.target === 'range' && run.head.sha === status.headSha;
}
