import { useMemo } from 'react';
import { Box, Text } from 'ink';
import type { PrFileDiff, PrReviewThread } from '../../ports/pr-workbench.js';
import type { PostedComment } from '../../types.js';
import {
  buildWrappedAnnotatedDiffRows,
  computeDiffTextWidth,
  parseDiffLines,
} from '../diff-lines.js';
import { sanitizeTerminalText, severityBadgeColor } from '../state.js';
import { TUI_THEME } from '../theme.js';

export const EMPTY_FINDINGS: readonly PostedComment[] = [];
export const EMPTY_THREADS: readonly PrReviewThread[] = [];

export interface DiffViewProps {
  files: readonly PrFileDiff[];
  fileIndex: number;
  scrollOffset: number;
  width: number;
  height: number;
  findings?: readonly PostedComment[];
  threads?: readonly PrReviewThread[];
}

function statusLetter(status: PrFileDiff['status']): { ch: string; color: string } {
  switch (status) {
    case 'added':
      return { ch: 'A', color: TUI_THEME.green };
    case 'removed':
      return { ch: 'D', color: TUI_THEME.red };
    case 'renamed':
      return { ch: 'R', color: TUI_THEME.blue };
    default:
      return { ch: 'M', color: TUI_THEME.amber };
  }
}

export function DiffView({
  files,
  fileIndex,
  scrollOffset,
  width,
  height,
  findings = EMPTY_FINDINGS,
  threads = EMPTY_THREADS,
}: DiffViewProps) {
  const safeIdx = files.length > 0 ? Math.min(Math.max(fileIndex, 0), files.length - 1) : 0;
  const file = files[safeIdx] ?? null;
  const filePath = file?.path ?? '';
  const filePatch = file?.patch ?? '';
  const maxTextWidth = computeDiffTextWidth(width);

  // Cache parsed, annotated, and grapheme-wrapped rows across scroll updates
  // so single-line scrolling only slices the visible viewport.
  // addressing #5066869320 (Codex review).
  const rows = useMemo(() => {
    if (!file) return [];
    const lines = parseDiffLines(filePatch);
    const fileFindings = findings.filter((f) => f.file_path === filePath);
    const fileThreads = threads.filter((t) => t.path === filePath && t.line !== null);

    // Reuse buildWrappedAnnotatedDiffRows so DiffView wraps full source lines
    // without dropping trailing characters and shares exact row indices with
    // finding jump navigation. addressing #5063218855, #5063450446 (Codex review).
    const wrappedRows = buildWrappedAnnotatedDiffRows(
      lines,
      fileFindings,
      fileThreads,
      maxTextWidth,
    );
    return wrappedRows.map((entry) => {
      if (entry.kind === 'line') {
        const l = entry.line;
        const oldNum =
          !entry.isContinuation && l.oldLine !== null ? String(l.oldLine).padStart(4, ' ') : '    ';
        const newNum =
          !entry.isContinuation && l.newLine !== null ? String(l.newLine).padStart(4, ' ') : '    ';
        const prefix = entry.isContinuation
          ? '↳'
          : l.kind === 'add'
            ? '+'
            : l.kind === 'del'
              ? '-'
              : ' ';
        const color =
          l.kind === 'add'
            ? '#b7f5c4'
            : l.kind === 'del'
              ? '#ffc1be'
              : l.kind === 'hunk'
                ? TUI_THEME.brandBright
                : l.kind === 'header'
                  ? TUI_THEME.dim
                  : TUI_THEME.muted;
        const bg =
          l.kind === 'add'
            ? TUI_THEME.addBg
            : l.kind === 'del'
              ? TUI_THEME.delBg
              : l.kind === 'hunk'
                ? TUI_THEME.hunkBg
                : undefined;
        return {
          key: `l-${entry.lineIndex}-${entry.chunkIndex}`,
          oldNum,
          newNum,
          prefix,
          text: entry.text,
          color,
          ...(bg ? { bg } : {}),
          gutterColor: entry.isContinuation
            ? TUI_THEME.dim
            : l.kind === 'add'
              ? TUI_THEME.green
              : l.kind === 'del'
                ? TUI_THEME.red
                : TUI_THEME.dim,
        };
      }

      if (entry.kind === 'finding') {
        const f = entry.finding;
        return {
          key: `f-${entry.lineIndex}-${entry.findingIndex}-${entry.chunkIndex}`,
          oldNum: '    ',
          newNum: '    ',
          prefix: entry.isContinuation ? '↳' : '◈',
          text: entry.text,
          color: severityBadgeColor(f.severity),
          bg: TUI_THEME.rowHighlightBg,
          gutterColor: severityBadgeColor(f.severity),
        };
      }

      const t = entry.thread;
      return {
        key: `t-${entry.lineIndex}-${entry.threadIndex}-${entry.chunkIndex}`,
        oldNum: '    ',
        newNum: '    ',
        prefix: entry.isContinuation ? '↳' : '◈',
        text: entry.text,
        color: t.isVorFinding ? TUI_THEME.brandBright : TUI_THEME.coral,
        bg: TUI_THEME.rowHighlightBg,
        gutterColor: TUI_THEME.brand,
      };
    });
  }, [file, filePatch, filePath, findings, threads, maxTextWidth]);

  if (!file) {
    return (
      <Box padding={1}>
        <Text color={TUI_THEME.muted}>No changed files to display.</Text>
      </Box>
    );
  }

  const badge = statusLetter(file.status);

  const viewportRows = Math.max(1, height - 3);
  const maxScroll = Math.max(0, rows.length - viewportRows);
  const clampedScroll = Math.min(Math.max(scrollOffset, 0), maxScroll);
  const visible = rows.slice(clampedScroll, clampedScroll + viewportRows);

  return (
    <Box flexDirection="column" height={height}>
      <Box justifyContent="space-between" marginTop={0}>
        <Box gap={1}>
          <Text bold color={badge.color}>
            {`[${badge.ch}]`}
          </Text>
          <Text bold color={TUI_THEME.text} wrap="truncate-end">
            {sanitizeTerminalText(file.path)}
          </Text>
        </Box>
        <Box gap={1}>
          <Text color={TUI_THEME.green}>{`+${file.additions}`}</Text>
          <Text color={TUI_THEME.red}>{`-${file.deletions}`}</Text>
          <Text color={TUI_THEME.dim}>{`file ${safeIdx + 1}/${files.length}`}</Text>
        </Box>
      </Box>

      {file.isBinary ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>Binary file — patch omitted.</Text>
        </Box>
      ) : rows.length === 0 ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>No textual diff available for this file.</Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {visible.map((row) => (
            <Box key={row.key} {...(row.bg ? { backgroundColor: row.bg } : {})}>
              <Text color={row.gutterColor}>{`${row.oldNum} ${row.newNum} │ `}</Text>
              <Text color={row.color} wrap="truncate-end">
                {`${row.prefix} ${row.text}`}
              </Text>
            </Box>
          ))}
        </Box>
      )}

      <Box justifyContent="space-between">
        <Text color={TUI_THEME.dim}>n/p: file j/k: scroll PgUp/PgDn: page</Text>
        {rows.length > viewportRows ? (
          <Text color={TUI_THEME.dim}>
            {`${clampedScroll + 1}-${Math.min(rows.length, clampedScroll + viewportRows)}/${rows.length}`}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}
