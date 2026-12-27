import { describe, expect, it } from 'vitest';
import { isSafeExternalHttpUrl } from './open-url.js';

describe('isSafeExternalHttpUrl', () => {
  it('accepts loopback and external HTTP(S) URLs', () => {
    expect(isSafeExternalHttpUrl('http://127.0.0.1:4310')).toBe('http://127.0.0.1:4310/');
    expect(isSafeExternalHttpUrl('https://github.com/org/repo/pull/1?a=1&b=2')).toBe(
      'https://github.com/org/repo/pull/1?a=1&b=2',
    );
  });

  it('rejects non-HTTP(S) schemes, control characters, and flag-like values', () => {
    expect(isSafeExternalHttpUrl('file:///etc/passwd')).toBeNull();
    expect(isSafeExternalHttpUrl('javascript:alert(1)')).toBeNull();
    expect(isSafeExternalHttpUrl('http://127.0.0.1:4310/\n--bad')).toBeNull();
    expect(isSafeExternalHttpUrl('--exec=calc.exe')).toBeNull();
    expect(isSafeExternalHttpUrl('')).toBeNull();
  });
});
