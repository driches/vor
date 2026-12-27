/**
 * Domain logger with automatic secret redaction and a pluggable LogSink.
 *
 * Defaults to console/stderr so core/domain/application code has zero
 * dependency on `@actions/core`. The GitHub Actions composition root installs
 * the `@actions/core` sink via `setLogSink()` at startup.
 */

import { redact } from './secrets.js';

export type LogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error';

export interface LogSink {
  debug: (m: string) => void;
  info: (m: string) => void;
  notice: (m: string) => void;
  warning: (m: string) => void;
  error: (m: string) => void;
  setSecret: (s: string) => void;
  setOutput: (k: string, v: string | number | boolean) => void;
  setFailed: (m: string) => void;
}

const defaultConsoleSink: LogSink = {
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

let sinkImpl: LogSink = defaultConsoleSink;

/**
 * Install a concrete log sink (e.g. `@actions/core` in GitHub Actions).
 * Passing `null` restores the default console sink (useful in tests).
 */
export function setLogSink(sink: LogSink | null): void {
  sinkImpl = sink ?? defaultConsoleSink;
}

/**
 * When true, all log output goes to stderr instead of the installed sink / stdout.
 * The MCP server (`vor mcp`) sets this because stdout is reserved for JSON-RPC
 * framing — a stray log line on stdout corrupts the protocol stream.
 */
let stderrOnly = false;

/** Route every subsequent log line to stderr. One-way: there is no un-set. */
export function useStderr(): void {
  stderrOnly = true;
}

async function log(level: LogLevel, message: string): Promise<void> {
  const safe = redact(message);
  if (stderrOnly) {
    process.stderr.write(`${level === 'info' ? '' : `[${level}] `}${safe}\n`);
    return;
  }
  sinkImpl[level](safe);
}

export const logger = {
  debug: (m: string) => log('debug', m),
  info: (m: string) => log('info', m),
  notice: (m: string) => log('notice', m),
  warn: (m: string) => log('warning', m),
  error: (m: string) => log('error', m),
  /** Tells the installed sink (e.g. GitHub Actions) to mask this string in all subsequent logs. */
  setSecret: async (s: string) => {
    if (stderrOnly) return;
    sinkImpl.setSecret(s);
  },
  setOutput: async (k: string, v: string | number | boolean) => {
    if (stderrOnly) return;
    sinkImpl.setOutput(k, v);
  },
  setFailed: async (m: string) => {
    if (stderrOnly) {
      process.stderr.write(`[error] ${redact(m)}\n`);
      process.exitCode = 1;
      return;
    }
    sinkImpl.setFailed(redact(m));
  },
};
