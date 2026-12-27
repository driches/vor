import { Box, Text } from 'ink';
import type { LocalRunRecord } from '../../local/types.js';
import {
  SEVERITY_ORDER,
  computeViewportWindow,
  formatShortTime,
  severityBadgeColor,
  truncateText,
  wrapTerminalLines,
  type PaneFocus,
} from '../state.js';
import { TUI_THEME } from '../theme.js';

export interface RunsPaneProps {
  runs: readonly LocalRunRecord[];
  selectedIndex: number;
  scrollOffset: number;
  focus: PaneFocus;
  width: number;
  height: number;
}

export function RunsPane({
  runs,
  selectedIndex,
  scrollOffset,
  focus,
  width,
  height,
}: RunsPaneProps) {
  const sidebarWidth = Math.max(28, Math.min(44, Math.floor(width * 0.34)));
  const detailWidth = Math.max(30, width - sidebarWidth);
  const safeIdx = runs.length > 0 ? Math.min(Math.max(selectedIndex, 0), runs.length - 1) : 0;
  const activeRun = runs[safeIdx] ?? null;
  const win = computeViewportWindow(runs.length, safeIdx, Math.max(1, height - 4));

  const innerWidth = Math.max(16, detailWidth - 4);
  const titleWrapWidth = Math.max(10, innerWidth - 2);
  const bodyWrapWidth = Math.max(10, innerWidth - 4);
  const detailLines: Array<{ text: string; color?: string; bold?: boolean }> = [];
  if (activeRun) {
    const target =
      activeRun.target === 'working-tree'
        ? `working tree vs ${activeRun.base.ref}`
        : `${activeRun.base.ref} → ${activeRun.head.ref}`;
    detailLines.push({
      text: truncateText(target, innerWidth),
      bold: true,
      color: TUI_THEME.brandBright,
    });
    detailLines.push({
      text: truncateText(
        `${activeRun.files} files · +${activeRun.additions}/-${activeRun.deletions} · ${activeRun.result.turns} turns · $${activeRun.result.cost_usd.toFixed(4)} · ${activeRun.result.ended}`,
        innerWidth,
      ),
      color: TUI_THEME.muted,
    });
    detailLines.push({
      text: truncateText(`id: ${activeRun.id}`, innerWidth),
      color: TUI_THEME.dim,
    });
    detailLines.push({ text: '' });

    const isIncomplete = activeRun.result.ended !== 'summary_posted';
    if (isIncomplete) {
      // Never present an incomplete saved run (budget/turn limit/error) as clean.
      // addressing #5068422387 (Codex review).
      for (const wrapped of wrapTerminalLines(
        `! Review ended early (${activeRun.result.ended}) — coverage may be incomplete.`,
        innerWidth,
      )) {
        detailLines.push({ text: wrapped, color: TUI_THEME.amber, bold: true });
      }
      detailLines.push({ text: '' });
    }

    const summaryFindings = activeRun.result.summary_findings ?? [];
    if (activeRun.result.kept_comments.length === 0 && summaryFindings.length === 0) {
      detailLines.push(
        isIncomplete
          ? { text: 'No findings recorded before review ended early.', color: TUI_THEME.amber }
          : { text: '✓ No findings.', color: TUI_THEME.green },
      );
    } else {
      // Wrap finding titles, explanations, remediation, and suggestions into
      // viewport rows before slicing so full saved details remain scrollable.
      // addressing #5063423629, #5066869318 (Codex review).
      for (const sev of SEVERITY_ORDER) {
        const group = activeRun.result.kept_comments.filter((c) => c.severity === sev);
        if (group.length === 0) continue;
        detailLines.push({
          text: `${sev.toUpperCase()} (${group.length})`,
          bold: true,
          color: severityBadgeColor(sev),
        });
        for (const c of group) {
          for (const wrapped of wrapTerminalLines(
            `${c.title} (${c.file_path}:${c.line})`,
            titleWrapWidth,
          )) {
            detailLines.push({ text: `  ${wrapped}`, bold: true, color: TUI_THEME.text });
          }
          for (const para of c.why_it_matters.split(/\r?\n/)) {
            if (!para.trim()) continue;
            for (const wrapped of wrapTerminalLines(para, bodyWrapWidth)) {
              detailLines.push({ text: `    ${wrapped}`, color: TUI_THEME.muted });
            }
          }
          if (c.remediation) {
            for (const wrapped of wrapTerminalLines(`Refactor: ${c.remediation}`, bodyWrapWidth)) {
              detailLines.push({ text: `    ${wrapped}`, color: TUI_THEME.brandBright });
            }
          }
          if (c.suggestion) {
            const sLines = c.suggestion.split(/\r?\n/);
            let first = true;
            for (const sl of sLines) {
              if (!sl.trim()) continue;
              const label = first ? `Fix: ${sl}` : sl;
              first = false;
              for (const wrapped of wrapTerminalLines(label, bodyWrapWidth)) {
                detailLines.push({ text: `    ${wrapped}`, color: TUI_THEME.green });
              }
            }
          }
        }
      }
      if (summaryFindings.length > 0) {
        detailLines.push({ text: '' });
        detailLines.push({
          text: `SUMMARY-ONLY FINDINGS (${summaryFindings.length})`,
          bold: true,
          color: TUI_THEME.brand,
        });
        for (const sf of summaryFindings) {
          for (const wrapped of wrapTerminalLines(
            `[${sf.severity}] ${sf.title} (${sf.file_path})`,
            titleWrapWidth,
          )) {
            detailLines.push({
              text: `  ${wrapped}`,
              bold: true,
              color: severityBadgeColor(sf.severity),
            });
          }
          for (const para of sf.description.split(/\r?\n/)) {
            if (!para.trim()) continue;
            for (const wrapped of wrapTerminalLines(para, bodyWrapWidth)) {
              detailLines.push({ text: `    ${wrapped}`, color: TUI_THEME.muted });
            }
          }
        }
      }
    }
  }

  const maxRows = Math.max(1, height - 3);
  const isScrollable = detailLines.length > maxRows;
  const bodyRows = isScrollable ? Math.max(1, maxRows - 1) : maxRows;
  const maxScroll = Math.max(0, detailLines.length - bodyRows);
  const clamped = Math.min(Math.max(scrollOffset, 0), maxScroll);
  const visibleLines = detailLines.slice(clamped, clamped + bodyRows);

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
          {`Run History (${runs.length})`}
        </Text>
        {runs.length === 0 ? (
          <Text color={TUI_THEME.muted}>No saved runs in ~/.vor/runs yet.</Text>
        ) : (
          runs.slice(win.start, win.end).map((r, idx) => {
            const actual = win.start + idx;
            const isSel = actual === safeIdx;
            const count = r.result.kept_comments.length + (r.result.summary_findings?.length ?? 0);
            const incomplete = r.result.ended !== 'summary_posted';
            const statusLabel =
              count === 0
                ? incomplete
                  ? 'incomplete'
                  : 'clean'
                : `${count}f${incomplete ? '!' : ''}`;
            const label = `${formatShortTime(r.timestamp)} · ${statusLabel} · $${r.result.cost_usd.toFixed(3)}`;
            return (
              <Box
                key={r.id}
                gap={1}
                {...(isSel ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}
              >
                <Text color={isSel ? TUI_THEME.brand : TUI_THEME.dim}>{isSel ? '▸' : ' '}</Text>
                <Text
                  bold={isSel}
                  color={isSel ? TUI_THEME.text : TUI_THEME.muted}
                  wrap="truncate-end"
                >
                  {truncateText(label, sidebarWidth - 5)}
                </Text>
              </Box>
            );
          })
        )}
      </Box>

      <Box
        width={detailWidth}
        height={height}
        flexDirection="column"
        borderStyle="round"
        borderColor={focus === 'detail' ? TUI_THEME.brand : TUI_THEME.borderDim}
        paddingX={1}
      >
        {!activeRun ? (
          <Text color={TUI_THEME.muted}>Select a run to inspect its findings.</Text>
        ) : (
          <>
            {visibleLines.map((l, idx) => (
              <Text key={idx} bold={Boolean(l.bold)} color={l.color} wrap="truncate-end">
                {l.text}
              </Text>
            ))}
            {isScrollable ? (
              <Text color={TUI_THEME.dim}>
                {`lines ${clamped + 1}-${clamped + visibleLines.length}/${detailLines.length} · j/k:scroll`}
              </Text>
            ) : null}
          </>
        )}
      </Box>
    </Box>
  );
}
