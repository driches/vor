import { Box, Text } from 'ink';
import type { LocalWorkspaceStatus, ReviewLogEntry } from '../../ports/pr-workbench.js';
import type { LocalRunRecord } from '../../local/types.js';
import {
  computeViewportWindow,
  doesLocalRunMatchWorkspace,
  renderDiffBar,
  sanitizeTerminalText,
  severityBadgeColor,
  truncateText,
  wrapTerminalLines,
  type LocalSubTab,
  type PaneFocus,
} from '../state.js';
import { TUI_THEME } from '../theme.js';
import { DiffView, EMPTY_FINDINGS } from './DiffView.js';

export interface LocalPaneProps {
  status: LocalWorkspaceStatus | null;
  focus: PaneFocus;
  subTab: LocalSubTab;
  fileIndex: number;
  scrollOffset: number;
  reviewRunning: boolean;
  reviewLogs: readonly ReviewLogEntry[];
  lastRun: LocalRunRecord | null;
  width: number;
  height: number;
}

export function LocalPane({
  status,
  focus,
  subTab,
  fileIndex,
  scrollOffset,
  reviewRunning,
  reviewLogs,
  lastRun,
  width,
  height,
}: LocalPaneProps) {
  const sidebarWidth = Math.max(28, Math.min(42, Math.floor(width * 0.3)));
  const detailWidth = Math.max(30, width - sidebarWidth);
  const files = status?.files ?? [];
  const win = computeViewportWindow(files.length, fileIndex, Math.max(1, height - 7));
  const bar = status ? renderDiffBar(status.additions, status.deletions, 10) : null;
  const matchingRun = doesLocalRunMatchWorkspace(lastRun, status) ? lastRun : null;
  const matchingSummaryFindings = matchingRun?.result.summary_findings ?? [];
  const matchingFindingCount =
    (matchingRun?.result.kept_comments.length ?? 0) + matchingSummaryFindings.length;
  const innerDetailWidth = Math.max(20, detailWidth - 4);
  const reviewLines: Array<{ text: string; color: string; bold?: boolean }> = [];
  if (matchingRun) {
    if (matchingRun.result.ended !== 'summary_posted') {
      reviewLines.push({
        text: truncateText(
          `! Review ended early (${matchingRun.result.ended}) — coverage may be incomplete.`,
          innerDetailWidth,
        ),
        color: TUI_THEME.amber,
        bold: true,
      });
    }
    reviewLines.push({
      text: `${matchingFindingCount} finding(s) · ${matchingRun.result.turns} turns · $${matchingRun.result.cost_usd.toFixed(4)} · ${matchingRun.result.ended}`,
      color: TUI_THEME.text,
    });
    for (const f of matchingRun.result.kept_comments) {
      for (const wrapped of wrapTerminalLines(
        `[${f.severity}] ${f.title} (${f.file_path}:${f.line})`,
        innerDetailWidth,
      )) {
        reviewLines.push({ text: wrapped, color: severityBadgeColor(f.severity), bold: true });
      }
      for (const para of f.why_it_matters.split(/\r?\n/)) {
        if (!para.trim()) continue;
        for (const wrapped of wrapTerminalLines(para, Math.max(10, innerDetailWidth - 2))) {
          reviewLines.push({ text: `  ${wrapped}`, color: TUI_THEME.muted });
        }
      }
      if (f.remediation) {
        for (const wrapped of wrapTerminalLines(
          `Refactor: ${f.remediation}`,
          Math.max(10, innerDetailWidth - 2),
        )) {
          reviewLines.push({ text: `  ${wrapped}`, color: TUI_THEME.brandBright });
        }
      }
      if (f.suggestion) {
        const sLines = f.suggestion.split(/\r?\n/);
        let first = true;
        for (const sl of sLines) {
          if (!sl.trim()) continue;
          const label = first ? `Fix: ${sl}` : sl;
          first = false;
          for (const wrapped of wrapTerminalLines(label, Math.max(10, innerDetailWidth - 2))) {
            reviewLines.push({ text: `  ${wrapped}`, color: TUI_THEME.green });
          }
        }
      }
    }
    // Include summary-only findings (e.g., OCR / unanchored renames) so local
    // runs never appear clean when actionable results exist.
    // addressing #5066869318 (Codex review).
    if (matchingSummaryFindings.length > 0) {
      reviewLines.push({ text: '', color: TUI_THEME.text });
      reviewLines.push({
        text: `SUMMARY-ONLY FINDINGS (${matchingSummaryFindings.length})`,
        color: TUI_THEME.brand,
        bold: true,
      });
      for (const sf of matchingSummaryFindings) {
        for (const wrapped of wrapTerminalLines(
          `[${sf.severity}] ${sf.title} (${sf.file_path})`,
          innerDetailWidth,
        )) {
          reviewLines.push({ text: wrapped, color: severityBadgeColor(sf.severity), bold: true });
        }
        for (const para of sf.description.split(/\r?\n/)) {
          if (!para.trim()) continue;
          for (const wrapped of wrapTerminalLines(para, Math.max(10, innerDetailWidth - 2))) {
            reviewLines.push({ text: `  ${wrapped}`, color: TUI_THEME.muted });
          }
        }
      }
    }
  }
  const reviewBodyRows = Math.max(1, height - 5);
  const reviewMaxScroll = Math.max(0, reviewLines.length - reviewBodyRows);
  const reviewScroll = Math.min(Math.max(0, scrollOffset), reviewMaxScroll);
  const visibleReviewLines = reviewLines.slice(reviewScroll, reviewScroll + reviewBodyRows);

  return (
    <Box width={width} height={height}>
      <Box
        width={sidebarWidth}
        height={height}
        flexDirection="column"
        borderStyle="round"
        borderColor={focus === 'list' ? TUI_THEME.brand : TUI_THEME.borderDim}
        paddingX={1}
      >
        <Text bold color={focus === 'list' ? TUI_THEME.brandBright : TUI_THEME.text}>
          Local Workspace
        </Text>
        {status && bar ? (
          <Box flexDirection="column">
            <Box gap={1}>
              <Text color={status.dirty ? TUI_THEME.coral : TUI_THEME.green}>
                {status.dirty ? '● dirty' : '● clean'}
              </Text>
              <Text color={TUI_THEME.brandBright}>{sanitizeTerminalText(status.branch)}</Text>
            </Box>
            <Box gap={1}>
              <Text color={TUI_THEME.green}>{`+${status.additions}`}</Text>
              <Text color={TUI_THEME.red}>{`-${status.deletions}`}</Text>
              <Box>
                <Text color={TUI_THEME.green}>{bar.plus}</Text>
                <Text color={TUI_THEME.red}>{bar.minus}</Text>
                <Text color={TUI_THEME.dim}>{bar.empty}</Text>
              </Box>
            </Box>
          </Box>
        ) : (
          <Text color={TUI_THEME.muted}>Loading workspace…</Text>
        )}
        <Text color={TUI_THEME.dim}>R: run local review</Text>

        <Box flexDirection="column" marginTop={1}>
          {files.length === 0 ? (
            <Text color={TUI_THEME.muted}>No local changes detected.</Text>
          ) : (
            files.slice(win.start, win.end).map((f, idx) => {
              const actual = win.start + idx;
              const isSel = actual === fileIndex;
              return (
                <Box
                  key={f.path}
                  gap={1}
                  {...(isSel ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}
                >
                  <Text color={isSel ? TUI_THEME.brand : TUI_THEME.dim}>{isSel ? '▸' : ' '}</Text>
                  <Text
                    bold={isSel}
                    color={isSel ? TUI_THEME.text : TUI_THEME.muted}
                    wrap="truncate-end"
                  >
                    {truncateText(f.path, sidebarWidth - 6)}
                  </Text>
                </Box>
              );
            })
          )}
        </Box>
      </Box>

      <Box
        width={detailWidth}
        height={height}
        flexDirection="column"
        borderStyle="round"
        borderColor={focus === 'detail' ? TUI_THEME.brand : TUI_THEME.borderDim}
        paddingX={1}
      >
        <Box gap={2}>
          <Text
            bold={subTab === 'diff'}
            color={subTab === 'diff' ? TUI_THEME.brandBright : TUI_THEME.dim}
            underline={subTab === 'diff'}
          >
            [f] Diff
          </Text>
          <Text
            bold={subTab === 'review'}
            color={subTab === 'review' ? TUI_THEME.brandBright : TUI_THEME.dim}
            underline={subTab === 'review'}
          >
            {`[v] Vor Review (${matchingFindingCount})`}
          </Text>
        </Box>

        {subTab === 'diff' ? (
          <DiffView
            files={files}
            fileIndex={fileIndex}
            scrollOffset={scrollOffset}
            width={Math.max(20, detailWidth - 4)}
            height={Math.max(4, height - 4)}
            findings={matchingRun?.result.kept_comments ?? EMPTY_FINDINGS}
          />
        ) : reviewRunning ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold color={TUI_THEME.coral}>
              ● Running local Vor review…
            </Text>
            {reviewLogs.slice(-Math.max(1, height - 6)).map((l, idx) => (
              <Text
                key={idx}
                color={l.level === 'debug' ? TUI_THEME.dim : TUI_THEME.muted}
                wrap="truncate-end"
              >
                {truncateText(`[${l.level}] ${l.message}`, detailWidth - 4)}
              </Text>
            ))}
          </Box>
        ) : !matchingRun ? (
          <Box marginTop={1}>
            {lastRun ? (
              <Text color={TUI_THEME.amber} wrap="wrap">
                Workspace changed since last local review — press R to re-run, or press 3 for Run
                History.
              </Text>
            ) : (
              <Text color={TUI_THEME.muted}>
                Press R to run a local review and save it to ~/.vor/runs.
              </Text>
            )}
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            {visibleReviewLines.map((line, idx) => (
              <Text key={idx} bold={Boolean(line.bold)} color={line.color} wrap="truncate-end">
                {line.text}
              </Text>
            ))}
            {reviewLines.length > reviewBodyRows ? (
              <Text color={TUI_THEME.dim}>
                {`lines ${reviewScroll + 1}-${reviewScroll + visibleReviewLines.length}/${reviewLines.length} · j/k:scroll`}
              </Text>
            ) : null}
          </Box>
        )}
      </Box>
    </Box>
  );
}
