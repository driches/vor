import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTuiCommand } from './tui.js';

describe('runTuiCommand flag validation', () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it('rejects non-numeric, zero, and negative --pr values', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    for (const bad of ['abc', '0', '-5', '12x']) {
      process.exitCode = undefined;
      await runTuiCommand({ pr: bad });
      expect(process.exitCode).toBe(1);
    }

    expect(stderrSpy).toHaveBeenCalledTimes(4);
  });

  it('rejects invalid --state values', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.exitCode = undefined;

    await runTuiCommand({ state: 'merged' });
    expect(process.exitCode).toBe(1);
    expect(stderrSpy).toHaveBeenCalledOnce();
  });
});
