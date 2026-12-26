import { Box, Text } from 'ink';
import { sanitizeTerminalText } from '../state.js';
import { TUI_THEME } from '../theme.js';

export interface FooterBarProps {
  hints: string;
  toast: { text: string; tone: 'info' | 'error' | 'success' } | null;
}

export function FooterBar({ hints, toast }: FooterBarProps) {
  const toastColor =
    toast?.tone === 'error'
      ? TUI_THEME.red
      : toast?.tone === 'success'
        ? TUI_THEME.green
        : TUI_THEME.coral;

  const pairs = hints
    .split(/\s{2,}/)
    .map((chunk) => {
      const idx = chunk.indexOf(':');
      if (idx < 0) return { key: '', label: chunk };
      return { key: chunk.slice(0, idx), label: chunk.slice(idx + 1) };
    })
    .filter((p) => p.label.length > 0);

  return (
    <Box
      height={2}
      paddingX={1}
      justifyContent="space-between"
      borderStyle="single"
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderColor={TUI_THEME.borderDim}
    >
      <Box gap={2}>
        {pairs.map((p, idx) => (
          <Box key={`${p.key}-${idx}`} gap={0}>
            {p.key ? (
              <Text bold color={TUI_THEME.brand}>
                {p.key}
              </Text>
            ) : null}
            <Text color={TUI_THEME.muted}>{p.key ? ` ${p.label}` : p.label}</Text>
          </Box>
        ))}
      </Box>
      {toast ? (
        <Text color={toastColor} bold wrap="truncate-end">
          {` ● ${sanitizeTerminalText(toast.text)}`}
        </Text>
      ) : null}
    </Box>
  );
}
