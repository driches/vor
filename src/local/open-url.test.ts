import { spawn } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openExternalUrl } from './open-url.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ on: vi.fn(), unref: vi.fn() })),
}));

describe('openExternalUrl', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes a normalized HTTP(S) destination as one argument without a shell', async () => {
    for (const url of ['http://127.0.0.1:4310', 'https://github.com/org/repo/pull/1?a=1&b=2']) {
      openExternalUrl(url);
      await vi.dynamicImportSettled();
      expect(spawn).toHaveBeenLastCalledWith(
        expect.any(String),
        [new URL(url).href],
        expect.objectContaining({ shell: false }),
      );
    }
  });

  it('rejects control characters, non-HTTP schemes and malformed destinations', async () => {
    for (const url of [
      'file:///tmp/example',
      'mailto:user@example.org',
      'http://localhost/\npath',
      '--flag',
      '',
    ]) {
      openExternalUrl(url);
    }
    await vi.dynamicImportSettled();
    expect(spawn).not.toHaveBeenCalled();
  });
});
