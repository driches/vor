import { describe, expect, it, vi } from 'vitest';
import { addLogListener, logger, setLogSink, type LogLevel } from './logger.js';
import { registerSecret } from './secrets.js';

describe('logger sink and listeners', () => {
  it('delivers redacted messages to exclusive sink and restores previous sink on dispose', async () => {
    const secret = 'ghp_TestSecretToken1234567890';
    registerSecret(secret);

    const outer: Array<{ level: LogLevel; message: string }> = [];
    const inner: Array<{ level: LogLevel; message: string }> = [];

    const restoreOuter = setLogSink((level, message) => outer.push({ level, message }));
    try {
      await logger.info(`outer ${secret}`);
      const restoreInner = setLogSink((level, message) => inner.push({ level, message }));
      try {
        await logger.warn(`inner ${secret}`);
        await logger.setFailed(`fail ${secret}`);
      } finally {
        restoreInner();
      }
      await logger.error('back to outer');
    } finally {
      restoreOuter();
    }

    expect(outer).toHaveLength(2);
    expect(outer[0]?.message).not.toContain(secret);
    expect(outer[0]?.message).toContain('***');
    expect(outer[1]).toEqual({ level: 'error', message: 'back to outer' });

    expect(inner).toHaveLength(2);
    expect(inner[0]?.level).toBe('warning');
    expect(inner[0]?.message).not.toContain(secret);
    expect(inner[1]?.level).toBe('error');
    expect(inner[1]?.message).not.toContain(secret);
  });

  it('notifies additive listeners with redacted output and unsubscribes cleanly', async () => {
    const secret = 'sk-ant-TestListenerSecret99999';
    registerSecret(secret);

    const sinkSpy = vi.fn();
    const restoreSink = setLogSink(sinkSpy);
    const seen: Array<{ level: LogLevel; message: string }> = [];
    const unsubscribe = addLogListener((level, message) => seen.push({ level, message }));
    const brokenUnsub = addLogListener(() => {
      throw new Error('boom');
    });

    try {
      await logger.info(`first ${secret}`);
      unsubscribe();
      await logger.info('second');
    } finally {
      brokenUnsub();
      restoreSink();
    }

    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).not.toContain(secret);
    expect(sinkSpy).toHaveBeenCalledTimes(2);
  });
});
