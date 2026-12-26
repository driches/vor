import { Box, Text } from 'ink';
import type { LocalRunRecord } from '../../local/types.js';
import {
  SEVERITY_ORDER,
  computeViewportWindow,
  formatShortTime,
  severityBadgeColor,
  truncateText,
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

  const detailLines: Array<{ text: string; color?: string; bold?: boolean }> = [];
  if (activeRun) {
    const target =
      activeRun.target === 'working-tree'
        ? `working tree vs ${activeRun.base.ref}`
        : `${activeRun.base.ref} → ${activeRun.head.ref}`;
    detailLines.push({ text: target, bold: true, color: TUI_THEME.brandBright });
    detailLines.push({
      text: `${activeRun.files} files · +${activeRun.additions}/-${activeRun.deletions} · ${activeRun.result.turns} turns · $${activeRun.result.cost_usd.toFixed(4)} · ${activeRun.result.ended}`,
      color: TUI_THEME.muted,
    });
    detailLines.push({ text: `id: ${activeRun.id}`, color: TUI_THEME.dim });
    detailLines.push({ text: '' });

    if (activeRun.result.kept_comments.length === 0) {
      detailLines.push({ text: '✓ No findings.', color: TUI_THEME.green });
    } else {
      for (const sev of SEVERITY_ORDER) {
        const group = activeRun.result.kept_comments.filter((c) => c.severity === sev);
        if (group.length === 0) continue;
        detailLines.push({
          text: `${sev.toUpperCase()} (${group.length})`,
          bold: true,
          color: severityBadgeColor(sev),
        });
        for (const c of group) {
          detailLines.push({
            text: `  ${c.title} (${c.file_path}:${c.line})`,
            bold: true,
            color: TUI_THEME.text,
          });
          detailLines.push({ text: `    ${c.why_it_matters}`, color: TUI_THEME.muted });
          if (c.remediation) {
            detailLines.push({
              text: `    Refactor: ${c.remediation}`,
              color: TUI_THEME.brandBright,
            });
          }
          if (c.suggestion) {
            detailLines.push({
              text: `    Fix: ${c.suggestion.replace(/\n/g, ' ')}`,
              color: TUI_THEME.green,
            });
          }
        }
      }
    }
  }

  const bodyRows = Math.max(1, height - 3);
  const maxScroll = Math.max(0, detailLines.length - bodyRows);
  const clamped = Math.min(Math.max(scrollOffset, 0), maxScroll);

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
            const count = r.result.kept_comments.length;
            const label = `${formatShortTime(r.timestamp)} · ${count === 0 ? 'clean' : `${count}f`} · $${r.result.cost_usd.toFixed(3)}`;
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
          detailLines.slice(clamped, clamped + bodyRows).map((l, idx) => (
            <Text key={idx} bold={l.bold} color={l.color} wrap="truncate-end">
              {truncateText(l.text, detailWidth - 4)}
            </Text>
          ))
        )}
      </Box>
    </Box>
  );
}
