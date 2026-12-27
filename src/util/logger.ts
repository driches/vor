/**
 * Logger that wraps @actions/core with automatic secret redaction.
 *
 * Falls back to console when @actions/core is unavailable (e.g., local dev).
 */

import { redact } from './secrets.js';

type Level = 'debug' | 'info' | 'notice' | 'warning' | 'error';

export type LogLevel = Level;
export type LogSink = (level: LogLevel, message: string) => void;

interface CoreLike {
  debug: (m: string) => void;
  info: (m: string) => void;
  notice: (m: string) => void;
  warning: (m: string) => void;
  error: (m: string) => void;
  setSecret: (s: string) => void;
  setOutput: (k: string, v: string | number | boolean) => void;
  setFailed: (m: string) => void;
}

let coreImpl: CoreLike | null = null;

/**
 * When true, all log output goes to stderr instead of @actions/core / stdout.
 * The MCP server (`vor mcp`) sets this because stdout is reserved for JSON-RPC
 * framing — a stray log line on stdout corrupts the protocol stream.
 */
let stderrOnly = false;

/** Exclusive sink (e.g. full-screen TUI) that suppresses stderr/stdout writes. */
let customSink: LogSink | null = null;

/** Additive listeners notified after redaction without changing the primary sink. */
const logListeners = new Set<LogSink>();

/** Route every subsequent log line to stderr. One-way: there is no un-set. */
export function useStderr(): void {
  stderrOnly = true;
}

/**
 * Install an exclusive log sink and return a disposer that restores the
 * previous sink. Used by the interactive TUI so orchestrator logs never write
 * directly to stderr while the alternate screen is active.
 */
export function setLogSink(sink: LogSink | null): () => void {
  const prev = customSink;
  customSink = sink;
  return () => {
    customSink = prev;
  };
}

/**
 * Register an additive listener for redacted log entries. Returns an
 * unsubscribe callback.
 */
export function addLogListener(listener: LogSink): () => void {
  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
}

function notifyListeners(level: LogLevel, safeMessage: string): void {
  for (const listener of logListeners) {
    try {
      listener(level, safeMessage);
    } catch {
      /* listener error must not break logging */
    }
  }
}

async function getCore(): Promise<CoreLike> {
  if (coreImpl) return coreImpl;
  try {
    const core = await import('@actions/core');
    coreImpl = {
      debug: core.debug,
      info: core.info,
      notice: core.notice,
      warning: core.warning,
      error: core.error,
      setSecret: core.setSecret,
      setOutput: core.setOutput,
      setFailed: core.setFailed,
    };
  } catch {
    coreImpl = {
      debug: (m) => console.debug(m),
      info: (m) => console.log(m),
      notice: (m) => console.log(m),
      warning: (m) => console.warn(m),
      error: (m) => console.error(m),
      setSecret: () => {
        /* noop in non-actions context */
      },
      setOutput: (k, v) => console.log(`::set-output name=${k}::${v}`),
      setFailed: (m) => {
        console.error(m);
        process.exitCode = 1;
      },
    };
  }
  return coreImpl;
}

async function log(level: Level, message: string): Promise<void> {
  const safe = redact(message);
  notifyListeners(level, safe);
  if (customSink !== null) {
    customSink(level, safe);
    return;
  }
  if (stderrOnly) {
    // Bypass @actions/core entirely — it writes to stdout, which the MCP
    // transport owns. Keep the level as a prefix so stderr stays readable.
    process.stderr.write(`${level === 'info' ? '' : `[${level}] `}${safe}\n`);
    return;
  }
  const core = await getCore();
  core[level](safe);
}

export const logger = {
  debug: (m: string) => log('debug', m),
  info: (m: string) => log('info', m),
  notice: (m: string) => log('notice', m),
  warn: (m: string) => log('warning', m),
  error: (m: string) => log('error', m),
  /** Tells GitHub Actions to mask this string in all subsequent logs. */
  setSecret: async (s: string) => {
    // In stderr-only (MCP) or custom-sink (TUI) mode, skip core entirely —
    // `core.setSecret` emits a `::add-mask::` workflow command on stdout.
    // Redaction still applies to our own log lines via `redact()`.
    if (stderrOnly || customSink !== null) return;
    const core = await getCore();
    core.setSecret(s);
  },
  setOutput: async (k: string, v: string | number | boolean) => {
    if (stderrOnly || customSink !== null) return; // `::set-output` would land on stdout.
    const core = await getCore();
    core.setOutput(k, v);
  },
  setFailed: async (m: string) => {
    const safe = redact(m);
    notifyListeners('error', safe);
    if (customSink !== null) {
      customSink('error', safe);
      return;
    }
    if (stderrOnly) {
      process.stderr.write(`[error] ${safe}\n`);
      process.exitCode = 1;
      return;
    }
    const core = await getCore();
    core.setFailed(safe);
  },
};
