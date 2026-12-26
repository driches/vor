/**
 * Entry point for the full-screen Ink terminal dashboard. Bundled separately to
 * `dist/tui.mjs` (ESM) so Ink and React never enter `dist/index.js` or `dist/cli.js`.
 */

import { render } from 'ink';
import type { ProviderId } from '../llm/types.js';
import { createPrService, type PrStateFilter } from '../local/pr-service.js';
import { setLogSink } from '../util/logger.js';
import { App } from './App.js';

export interface LaunchTuiOptions {
  workspace: string;
  repo?: string;
  pr?: number;
  state?: PrStateFilter;
  model?: string;
  provider?: ProviderId;
  ollamaHost?: string;
  configPath?: string;
  trustPrCode?: boolean;
}

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[H';
const EXIT_ALT_SCREEN = '\x1b[?25h\x1b[?1049l';

export async function launchTui(opts: LaunchTuiOptions): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    process.stderr.write(
      'vor tui requires an interactive terminal (TTY). Use `vor review` or `vor dashboard` instead.\n',
    );
    process.exitCode = 1;
    return;
  }

  const service = createPrService({
    workspace: opts.workspace,
    ...(opts.repo !== undefined ? { repoOverride: opts.repo } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    ...(opts.ollamaHost !== undefined ? { ollamaHost: opts.ollamaHost } : {}),
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.trustPrCode === true ? { trustPrCode: true } : {}),
  });

  // Suppress direct stderr/stdout logger writes while the alternate screen is active;
  // live review panels subscribe via `addLogListener` inside `createPrService`.
  const restoreLogSink = setLogSink(() => {
    /* silenced during full-screen TUI */
  });

  let restored = false;
  const restoreScreen = () => {
    if (restored) return;
    restored = true;
    restoreLogSink();
    process.stdout.write(EXIT_ALT_SCREEN);
  };

  const onSignal = () => {
    restoreScreen();
    process.exit(130);
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.stdout.write(ENTER_ALT_SCREEN);

  try {
    const instance = render(
      <App
        service={service}
        {...(opts.pr !== undefined ? { initialPr: opts.pr } : {})}
        {...(opts.state !== undefined ? { initialState: opts.state } : {})}
        {...(opts.model !== undefined ? { defaultModel: opts.model } : {})}
        {...(opts.provider !== undefined ? { defaultProvider: opts.provider } : {})}
        {...(opts.ollamaHost !== undefined ? { defaultOllamaHost: opts.ollamaHost } : {})}
        {...(opts.configPath !== undefined ? { defaultConfigPath: opts.configPath } : {})}
        {...(opts.trustPrCode === true ? { defaultTrustPrCode: true } : {})}
      />,
      { exitOnCtrlC: false },
    );
    await instance.waitUntilExit();
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    restoreScreen();
  }
}
