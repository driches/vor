/**
 * Pure state helpers for the interactive terminal PR dashboard.
 */

import type { PrListItem } from '../local/pr-service.js';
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

export function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, 1);
  return `${text.slice(0, maxLen - 1)}…`;
}

export function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Anchor submitted inline findings to the commit SHA that was actually
 * reviewed, flagging when the displayed PR detail is on a different SHA.
 * addressing #5062179370 (Codex review).
 */
export function resolveSubmissionCommitSha(
  prHeadSha: string,
  reviewHeadSha: string | null,
  selectedFindingCount: number,
): { commitId: string; shaMismatch: boolean } {
  if (selectedFindingCount > 0 && reviewHeadSha) {
    return {
      commitId: reviewHeadSha,
      shaMismatch: reviewHeadSha !== prHeadSha,
    };
  }
  return { commitId: prHeadSha, shaMismatch: false };
}
