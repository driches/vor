import { Box, Text } from 'ink';
import type { PrListItem, PrStateFilter } from '../../ports/pr-workbench.js';
import {
  computeViewportWindow,
  formatRelativeTime,
  sanitizeTerminalText,
  truncateText,
} from '../state.js';
import { TUI_THEME } from '../theme.js';

export interface PrListPaneProps {
  prs: readonly PrListItem[];
  selectedIndex: number;
  width: number;
  height: number;
  focused: boolean;
  loading: boolean;
  stateFilter: PrStateFilter;
  searchQuery: string;
  searchActive: boolean;
  configured: boolean;
  error: string | null;
}

export function PrListPane({
  prs,
  selectedIndex,
  width,
  height,
  focused,
  loading,
  stateFilter,
  searchQuery,
  searchActive,
  configured,
  error,
}: PrListPaneProps) {
  const innerWidth = Math.max(12, width - 4);
  // Each PR card occupies 2 rows (title row + metadata row).
  const cardsPerPage = Math.max(1, Math.floor((height - 5) / 2));
  const win = computeViewportWindow(prs.length, selectedIndex, cardsPerPage);
  const visible = prs.slice(win.start, win.end);

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      borderStyle="round"
      borderColor={focused ? TUI_THEME.brand : TUI_THEME.borderDim}
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={focused ? TUI_THEME.brandBright : TUI_THEME.text}>
          {`Pull Requests (${prs.length})`}
        </Text>
        <Text bold color={TUI_THEME.coral}>
          {` ${stateFilter.toUpperCase()} `}
        </Text>
      </Box>

      {searchActive || searchQuery ? (
        <Text color={TUI_THEME.brand} wrap="truncate-end">
          {`/${sanitizeTerminalText(searchQuery)}${searchActive ? '_' : ''}`}
        </Text>
      ) : (
        <Text color={TUI_THEME.dim}>s:state /:filter g:refresh</Text>
      )}

      {!configured ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={TUI_THEME.amber}>GitHub PRs unavailable.</Text>
          <Text color={TUI_THEME.muted}>Set GITHUB_TOKEN / GH_TOKEN</Text>
          <Text color={TUI_THEME.muted}>or run `gh auth login`,</Text>
          <Text color={TUI_THEME.muted}>and check origin remote</Text>
          <Text color={TUI_THEME.muted}>or pass --repo owner/repo.</Text>
          <Text color={TUI_THEME.brand}>Press 2 for Local or 3 for Runs.</Text>
        </Box>
      ) : error ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.red} wrap="wrap">
            {sanitizeTerminalText(error)}
          </Text>
        </Box>
      ) : loading ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>Loading pull requests…</Text>
        </Box>
      ) : prs.length === 0 ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>No matching pull requests.</Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {visible.map((pr, idx) => {
            const actualIndex = win.start + idx;
            const isSelected = actualIndex === selectedIndex;
            const markerColor = pr.merged
              ? TUI_THEME.brand
              : pr.draft
                ? TUI_THEME.dim
                : pr.state === 'closed'
                  ? TUI_THEME.red
                  : TUI_THEME.green;
            const titleLine = truncateText(
              `#${pr.number} ${pr.title}`,
              Math.max(8, innerWidth - 4),
            );
            const metaLine = truncateText(
              `@${pr.author} · ${pr.headRef} · ${formatRelativeTime(pr.updatedAt)}`,
              Math.max(8, innerWidth - 4),
            );
            return (
              <Box key={pr.number} flexDirection="column">
                <Box {...(isSelected ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}>
                  <Text color={isSelected ? TUI_THEME.brand : TUI_THEME.dim}>
                    {isSelected ? '▸ ' : '  '}
                  </Text>
                  <Text color={markerColor}>{'● '}</Text>
                  <Text
                    bold={isSelected}
                    color={isSelected ? TUI_THEME.text : TUI_THEME.muted}
                    wrap="truncate-end"
                  >
                    {titleLine}
                  </Text>
                </Box>
                <Box {...(isSelected ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}>
                  <Text color={TUI_THEME.dim}>{`    ${metaLine}`}</Text>
                </Box>
              </Box>
            );
          })}
          {prs.length > cardsPerPage ? (
            <Text color={TUI_THEME.dim}>{`[${win.start + 1}-${win.end}/${prs.length}]`}</Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
}
