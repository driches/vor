/**
 * Outbound logging adapter backed by `@actions/core`.
 * Installed by the GitHub Actions composition root (`src/index.ts`).
 */

import * as core from '@actions/core';
import { setLogBackend, type LogBackend } from '../util/logger.js';

function createActionsLogBackend(): LogBackend {
  return {
    debug: core.debug,
    info: core.info,
    notice: core.notice,
    warning: core.warning,
    error: core.error,
    setSecret: core.setSecret,
    setOutput: core.setOutput,
    setFailed: core.setFailed,
  };
}

export function installActionsLogger(): void {
  setLogBackend(createActionsLogBackend());
}
