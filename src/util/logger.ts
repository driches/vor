/**
 * Domain logger with automatic secret redaction, a pluggable `LogBackend`
 * (for `@actions/core`), an exclusive `LogSink` override (for full-screen TUI),
 * and additive `LogListener` subscribers.
 *
 * Defaults to console/stderr so core/domain/application code has zero
 * dependency on `@actions/core`. The GitHub Actions composition root installs
 * the `@actions/core` backend via `setLogBackend()` at startup.
 */

import { redact } from './secrets.js';

export type LogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error';
export type LogSink = (level: LogLevel, message: string) => void;

export interface LogBackend {
  debug: (m: string) => void;
  info: (m: string) => void;
  notice: (m: string) => void;
  warning: (m: string) => void;
  error: (m: string) => void;
  setSecret: (s: string) => void;
  setOutput: (k: string, v: string | number | boolean) => void;
  setFailed: (m: string) => void;
}

const defaultConsoleBackend: LogBackend = {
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

let backendImpl: LogBackend = defaultConsoleBackend;

/**
 * Install a concrete log backend (e.g. `@actions/core` in GitHub Actions).
 * Passing `null` restores the default console backend.
 * Returns the previous backend so tests can restore it in teardown.
 */
export function setLogBackend(backend: LogBackend | null): LogBackend {
  const prev = backendImpl;
  backendImpl = backend ?? defaultConsoleBackend;
  return prev;
}

/**
 * When true, all log output goes to stderr instead of the installed backend / stdout.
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

async function log(level: LogLevel, message: string): Promise<void> {
  const safe = redact(message);
  notifyListeners(level, safe);
  if (customSink !== null) {
    customSink(level, safe);
    return;
  }
  if (stderrOnly) {
    process.stderr.write(`${level === 'info' ? '' : `[${level}] `}${safe}\n`);
    return;
  }
  backendImpl[level](safe);
}

export const logger = {
  debug: (m: string) => log('debug', m),
  info: (m: string) => log('info', m),
  notice: (m: string) => log('notice', m),
  warn: (m: string) => log('warning', m),
  error: (m: string) => log('error', m),
  /** Tells the installed backend (e.g. GitHub Actions) to mask this string in all subsequent logs. */
  setSecret: async (s: string) => {
    // In stderr-only (MCP) or custom-sink (TUI) mode, skip backend entirely —
    // `core.setSecret` emits a `::add-mask::` workflow command on stdout.
    // Redaction still applies to our own log lines via `redact()`.
    if (stderrOnly || customSink !== null) return;
    backendImpl.setSecret(s);
  },
  setOutput: async (k: string, v: string | number | boolean) => {
    if (stderrOnly || customSink !== null) return; // `::set-output` would land on stdout.
    backendImpl.setOutput(k, v);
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
    backendImpl.setFailed(safe);
  },
};
