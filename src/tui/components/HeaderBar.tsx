import { Box, Text } from 'ink';
import type { TokenSource } from '../../ports/pr-workbench.js';
import { sanitizeTerminalText, type TuiMode } from '../state.js';
import { TUI_THEME } from '../theme.js';
import { VorInlineMark } from './VorLogo.js';

export interface HeaderBarProps {
  mode: TuiMode;
  repoLabel: string | null;
  authenticated: boolean;
  authSource: TokenSource | null;
  busyLabel: string | null;
}

export function HeaderBar({
  mode,
  repoLabel,
  authenticated,
  authSource,
  busyLabel,
}: HeaderBarProps) {
  const tabs: Array<{ id: TuiMode; key: string; label: string }> = [
    { id: 'prs', key: '1', label: 'PRs' },
    { id: 'local', key: '2', label: 'Local' },
    { id: 'runs', key: '3', label: 'Runs' },
  ];

  return (
    <Box
      height={2}
      paddingX={1}
      justifyContent="space-between"
      borderStyle="single"
      borderTop={false}
      borderLeft={false}
      borderRight={false}
      borderColor={TUI_THEME.borderDim}
    >
      <Box gap={1}>
        <VorInlineMark />
        <Text color={TUI_THEME.coral}>·</Text>
        <Text color={repoLabel ? TUI_THEME.text : TUI_THEME.muted}>
          {repoLabel ? sanitizeTerminalText(repoLabel) : 'local-only'}
        </Text>
        <Text color={TUI_THEME.dim}>·</Text>
        <Text color={authenticated ? TUI_THEME.green : TUI_THEME.amber}>
          {authenticated ? `● auth:${authSource ?? 'ok'}` : '○ no-token'}
        </Text>
      </Box>

      <Box gap={1}>
        {tabs.map((tab) => {
          const active = mode === tab.id;
          return (
            <Text
              key={tab.id}
              bold={active}
              color={active ? TUI_THEME.brandDark : TUI_THEME.muted}
              {...(active ? { backgroundColor: TUI_THEME.brand } : {})}
            >
              {` ${tab.key} ${tab.label} `}
            </Text>
          );
        })}
        {busyLabel ? (
          <Text bold color={TUI_THEME.coral}>
            {` ● ${busyLabel}`}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}
