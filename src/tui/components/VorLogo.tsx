/**
 * Terminal adaptation of the official Vor logo (`site/src/assets/logo-dark.svg`):
 * almond eye outline in purple (#A78BFA), three diff-line iris bars with the
 * middle line highlighted in coral (#F0875F), paired with lowercase `vor`.
 */

import { Box, Text } from 'ink';
import { TUI_THEME } from '../theme.js';

export function VorInlineMark() {
  return (
    <Box>
      <Text bold color={TUI_THEME.brand}>
        {'⟨'}
      </Text>
      <Text bold color={TUI_THEME.coral}>
        {'≡'}
      </Text>
      <Text bold color={TUI_THEME.brand}>
        {'⟩'}
      </Text>
      <Text bold color="#f3f4f6">
        {' vor'}
      </Text>
    </Box>
  );
}

export function VorBannerLogo() {
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={TUI_THEME.brand}>{'   ╭───────╮'}</Text>
      </Box>
      <Box>
        <Text color={TUI_THEME.brand}>{' ╭─╯ '}</Text>
        <Text color="#d1d5db">{'─────'}</Text>
        <Text color={TUI_THEME.brand}>{' ╰─╮'}</Text>
      </Box>
      <Box>
        <Text color={TUI_THEME.brand}>{'⟨  '}</Text>
        <Text color={TUI_THEME.coral}>{'───────'}</Text>
        <Text color={TUI_THEME.brand}>{'  ⟩'}</Text>
        <Text bold color="#f3f4f6">
          {'  vor'}
        </Text>
      </Box>
      <Box>
        <Text color={TUI_THEME.brand}>{' ╰─╮ '}</Text>
        <Text color="#d1d5db">{'─────'}</Text>
        <Text color={TUI_THEME.brand}>{' ╭─╯'}</Text>
      </Box>
    </Box>
  );
}
