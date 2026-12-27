import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { isJsonContentType, readJsonBody } from './body.js';

describe('HTTP JSON bodies', () => {
  it('requires the JSON media type and permits parameters', () => {
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('application/jsonp')).toBe(false);
    expect(isJsonContentType('text/plain; note=application/json')).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });

  it('limits both declared and streamed bytes', async () => {
    const req = new IncomingMessage(new Socket());
    req.headers['content-length'] = '9';
    await expect(readJsonBody(req, 8)).resolves.toEqual({ kind: 'too_large' });

    const chunked = new IncomingMessage(new Socket());
    const body = readJsonBody(chunked, 8);
    chunked.emit('data', Buffer.from('{"n":'));
    chunked.emit('data', Buffer.from('123}'));
    await expect(body).resolves.toEqual({ kind: 'too_large' });
    expect(chunked.listenerCount('data')).toBe(0);
  });

  it('times out incomplete uploads and releases the request listeners', async () => {
    vi.useFakeTimers();
    try {
      const req = new IncomingMessage(new Socket());
      const body = readJsonBody(req, 64);
      req.emit('data', Buffer.from('{"n":'));
      vi.advanceTimersByTime(30_000);
      await expect(body).resolves.toEqual({ kind: 'timeout' });
      expect(req.listenerCount('data')).toBe(0);
      expect(req.listenerCount('end')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
