import { Box, Text } from 'ink';
import type { ReviewEvent } from '../../types.js';
import { sanitizeTerminalText } from '../state.js';
import { TUI_THEME } from '../theme.js';
import { VorBannerLogo } from './VorLogo.js';

export function SubmitReviewModal({
  prNumber,
  event,
  body,
  selectedCount,
  selectedSummaryCount = 0,
  submitting,
  width,
  shaWarning,
}: {
  prNumber: number;
  event: ReviewEvent;
  body: string;
  selectedCount: number;
  selectedSummaryCount?: number;
  submitting: boolean;
  width: number;
  shaWarning?: string;
}) {
  const events: ReviewEvent[] = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_THEME.brand}
      paddingX={2}
      paddingY={1}
      width={Math.min(76, Math.max(40, width - 8))}
    >
      <Text bold color={TUI_THEME.brandBright}>
        {`◈ Submit GitHub Review for PR #${prNumber}`}
      </Text>
      <Box gap={2} marginTop={1}>
        <Text color={TUI_THEME.muted}>Event (Tab or ←/→):</Text>
        {events.map((ev) => (
          <Text
            key={ev}
            bold={event === ev}
            inverse={event === ev}
            color={
              ev === 'APPROVE'
                ? TUI_THEME.green
                : ev === 'REQUEST_CHANGES'
                  ? TUI_THEME.red
                  : TUI_THEME.coral
            }
          >
            {` ${ev} `}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={TUI_THEME.muted}>
          {selectedSummaryCount > 0
            ? `Attaching ${selectedCount} inline + ${selectedSummaryCount} summary-only finding(s).`
            : `Attaching ${selectedCount} selected inline finding(s).`}
        </Text>
      </Box>
      {shaWarning ? (
        <Box marginTop={0}>
          <Text color={TUI_THEME.amber}>{`Note: ${sanitizeTerminalText(shaWarning)}`}</Text>
        </Box>
      ) : null}
      <Box
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={TUI_THEME.borderDim}
        paddingX={1}
      >
        <Text color={TUI_THEME.dim}>Summary body:</Text>
        <Text color={TUI_THEME.text}>{`${sanitizeTerminalText(body || '')}_`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={TUI_THEME.dim}>
          {submitting ? 'Submitting review…' : 'Ctrl+S: submit  Esc: cancel  Backspace: delete'}
        </Text>
      </Box>
    </Box>
  );
}

export function TextInputModal({
  title,
  context,
  value,
  submitting,
  width,
}: {
  title: string;
  context: string;
  value: string;
  submitting: boolean;
  width: number;
}) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_THEME.brand}
      paddingX={2}
      paddingY={1}
      width={Math.min(76, Math.max(40, width - 8))}
    >
      <Text bold color={TUI_THEME.brandBright}>
        {`◈ ${title}`}
      </Text>
      <Text color={TUI_THEME.muted} wrap="truncate-end">
        {sanitizeTerminalText(context)}
      </Text>
      <Box marginTop={1} borderStyle="round" borderColor={TUI_THEME.borderDim} paddingX={1}>
        <Text color={TUI_THEME.text}>{`${sanitizeTerminalText(value)}_`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={TUI_THEME.dim}>
          {submitting ? 'Sending…' : 'Enter / Ctrl+S: send  Esc: cancel  Backspace: delete'}
        </Text>
      </Box>
    </Box>
  );
}

export function HelpModal({ width }: { width: number }) {
  const rows = [
    ['1 / 2 / 3', 'Switch mode: PRs / Local / Runs'],
    ['h / l / ← / →', 'Focus sidebar or detail pane'],
    ['j / k / ↑ / ↓', 'Navigate items or scroll content'],
    ['PgUp / PgDn', 'Scroll by half page'],
    ['o / f / t / v', 'PR tabs: Overview / Diff / Threads / Vor Review'],
    ['[ / ]', 'Cycle PR sub-tabs'],
    ['n / p', 'Next/prev Diff file, or scroll Thread replies & Finding details'],
    ['s', 'Cycle PR state filter (open / closed / all)'],
    ['/', 'Filter pull requests by number, title, author, branch'],
    ['R', 'Run Vor review on selected PR or local workspace'],
    ['T', 'Toggle PR checkout trust (enable/disable local linters on PRs)'],
    ['Space / a / x', 'Toggle finding / select all / clear all (Vor Review)'],
    ['d', 'Jump from selected finding to file & line in Diff tab'],
    ['S', 'Open Submit Review modal (approve / comment / request changes)'],
    ['c / C', 'Reply to selected thread / post general PR comment'],
    ['g', 'Refresh current view'],
    ['O', 'Open selected PR in browser'],
    ['? / q', 'Toggle help / quit'],
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_THEME.brand}
      paddingX={2}
      paddingY={1}
      width={Math.min(80, Math.max(46, width - 8))}
    >
      <VorBannerLogo />
      <Box marginTop={1}>
        <Text bold color={TUI_THEME.brandBright}>
          Keyboard Shortcuts
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {rows.map(([key, desc]) => (
          <Box key={key} gap={2}>
            <Box width={16}>
              <Text color={TUI_THEME.coral} bold>
                {key}
              </Text>
            </Box>
            <Text color={TUI_THEME.text}>{desc}</Text>
          </Box>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={TUI_THEME.dim}>Press ? or Esc to close.</Text>
      </Box>
    </Box>
  );
}
