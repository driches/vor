import { describe, expect, it, vi } from 'vitest';
import type { DashboardDeps } from './api.js';
import { csrfRejection, hostForUrl, parseBody, startDashboard } from './server.js';

const stubDeps: DashboardDeps = {
  runLocalReview: vi.fn(),
  saveRun: vi.fn(() => '/p'),
  listRuns: vi.fn(() => []),
  getRun: vi.fn(() => null),
  workspace: '/ws',
};

describe('hostForUrl', () => {
  it('brackets IPv6 literals and leaves IPv4/hostnames alone', () => {
    expect(hostForUrl('::1')).toBe('[::1]');
    expect(hostForUrl('127.0.0.1')).toBe('127.0.0.1');
    expect(hostForUrl('localhost')).toBe('localhost');
    expect(hostForUrl('[::1]')).toBe('[::1]'); // already bracketed
  });

  it('produces a URL Node can parse for an IPv6 host', () => {
    expect(() => new URL('/api/runs', `http://${hostForUrl('::1')}:4310`)).not.toThrow();
  });
});

describe('startDashboard bind guard', () => {
  it('refuses to bind to a non-loopback host', async () => {
    await expect(startDashboard({ port: 0, host: '0.0.0.0', deps: stubDeps })).rejects.toThrow(
      /loopback/i,
    );
    await expect(startDashboard({ port: 0, host: '192.168.1.10', deps: stubDeps })).rejects.toThrow(
      /loopback/i,
    );
  });

  it('resolves the assigned ephemeral port when port is 0 and applies security headers', async () => {
    const openedUrls: string[] = [];
    const handle = await startDashboard({
      port: 0,
      host: '127.0.0.1',
      open: true,
      deps: stubDeps,
      openUrl: (url) => {
        openedUrls.push(url);
      },
    });
    try {
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
      expect(openedUrls).toEqual([handle.url]);

      const runsRes = await fetch(`${handle.url}/api/runs`);
      expect(runsRes.status).toBe(200);
      expect(runsRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(runsRes.headers.get('x-frame-options')).toBe('DENY');

      const oversized = await fetch(`${handle.url}/api/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: handle.url,
        },
        body: JSON.stringify({ model: 'a'.repeat(1024 * 1024 + 64) }),
      });
      expect(oversized.status).toBe(413);
    } finally {
      await handle.close();
    }
  });
});

describe('parseBody', () => {
  it('treats an empty or whitespace body as a defaults review, not an error', () => {
    expect(parseBody('')).toEqual({ kind: 'empty' });
    expect(parseBody('   \n')).toEqual({ kind: 'empty' });
  });

  it('parses valid JSON', () => {
    expect(parseBody('{"target":"working-tree"}')).toEqual({
      kind: 'json',
      value: { target: 'working-tree' },
    });
  });

  it('flags malformed/truncated JSON as invalid rather than empty', () => {
    expect(parseBody('{"target":')).toEqual({ kind: 'invalid' });
    expect(parseBody('not json')).toEqual({ kind: 'invalid' });
  });
});

describe('csrfRejection', () => {
  const port = 4310;

  it('allows GET regardless of headers', () => {
    expect(csrfRejection('GET', {}, port)).toBeNull();
  });

  it('rejects a non-JSON POST (blocks cross-site HTML form posts) with 415', () => {
    const r = csrfRejection('POST', { contentType: 'application/x-www-form-urlencoded' }, port);
    expect(r?.status).toBe(415);
  });

  it('rejects a JSON POST from a foreign origin with 403', () => {
    const r = csrfRejection(
      'POST',
      { contentType: 'application/json', origin: 'http://evil.example' },
      port,
    );
    expect(r?.status).toBe(403);
  });

  it('allows a same-origin loopback JSON POST', () => {
    expect(
      csrfRejection(
        'POST',
        { contentType: 'application/json', origin: `http://127.0.0.1:${port}` },
        port,
      ),
    ).toBeNull();
  });

  it('allows a JSON POST with no Origin header (non-browser client)', () => {
    expect(csrfRejection('POST', { contentType: 'application/json; charset=utf-8' }, port)).toBeNull();
  });
});
