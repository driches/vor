import { Box, Text } from 'ink';
import type { LocalWorkspaceStatus, ReviewLogEntry } from '../../local/pr-service.js';
import type { LocalRunRecord } from '../../local/types.js';
import {
  computeViewportWindow,
  renderDiffBar,
  sanitizeTerminalText,
  severityBadgeColor,
  truncateText,
  type LocalSubTab,
  type PaneFocus,
} from '../state.js';
import { TUI_THEME } from '../theme.js';
import { DiffView } from './DiffView.js';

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
            {`[v] Vor Review (${lastRun?.result.kept_comments.length ?? 0})`}
          </Text>
        </Box>

        {subTab === 'diff' ? (
          <DiffView
            files={files}
            fileIndex={fileIndex}
            scrollOffset={scrollOffset}
            width={Math.max(20, detailWidth - 4)}
            height={Math.max(4, height - 4)}
            findings={lastRun?.result.kept_comments ?? []}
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
        ) : !lastRun ? (
          <Box marginTop={1}>
            <Text color={TUI_THEME.muted}>
              Press R to run a local review and save it to ~/.vor/runs.
            </Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            <Text color={TUI_THEME.text}>
              {`${lastRun.result.kept_comments.length} finding(s) · ${lastRun.result.turns} turns · $${lastRun.result.cost_usd.toFixed(4)} · ${lastRun.result.ended}`}
            </Text>
            {lastRun.result.kept_comments.slice(0, Math.max(1, height - 6)).map((f, idx) => (
              <Box key={idx} gap={1}>
                <Text bold color={severityBadgeColor(f.severity)}>
                  {`[${f.severity}]`}
                </Text>
                <Text color={TUI_THEME.text} wrap="truncate-end">
                  {truncateText(`${f.title} (${f.file_path}:${f.line})`, detailWidth - 16)}
                </Text>
              </Box>
            ))}
          </Box>
        )}
      </Box>
    </Box>
  );
}
