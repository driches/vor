import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTuiCommand, type TuiCommandDeps } from './tui.js';

function makeDeps(): TuiCommandDeps {
  return {
    workspace: () => '/tmp/vor-test',
    launchTui: vi.fn(async () => {}),
  };
}

describe('runTuiCommand flag validation', () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it('rejects non-numeric, zero, and negative --pr values', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const deps = makeDeps();

    for (const bad of ['abc', '0', '-5', '12x']) {
      process.exitCode = undefined;
      await runTuiCommand({ pr: bad }, deps);
      expect(process.exitCode).toBe(1);
    }

    expect(stderrSpy).toHaveBeenCalledTimes(4);
    expect(deps.launchTui).not.toHaveBeenCalled();
  });

  it('rejects invalid --state values', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const deps = makeDeps();
    process.exitCode = undefined;

    await runTuiCommand({ state: 'merged' }, deps);
    expect(process.exitCode).toBe(1);
    expect(stderrSpy).toHaveBeenCalledOnce();
    expect(deps.launchTui).not.toHaveBeenCalled();
  });
});
