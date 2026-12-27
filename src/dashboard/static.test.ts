import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { serveStatic } from './static.js';

interface Captured {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer;
}

function fakeRes(captured: Captured): ServerResponse {
  return {
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      captured.headers = headers;
      return this;
    },
    end(data?: Buffer | string) {
      captured.body = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
    },
  } as unknown as ServerResponse;
}

describe('serveStatic', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'vor-assets-'));
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>vor</title>');
    writeFileSync(join(root, 'app.js'), 'console.log(1)');
    writeFileSync(join(root, 'secret.txt'), 'SHOULD-NOT-LEAK');
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('serves index.html at root with the right content type', () => {
    const cap: Captured = {};
    serveStatic(fakeRes(cap), root, '/');
    expect(cap.status).toBe(200);
    expect(cap.headers!['Content-Type']).toContain('text/html');
    expect(cap.body!.toString()).toContain('vor');
  });

  it('serves a js asset with the js content type', () => {
    const cap: Captured = {};
    serveStatic(fakeRes(cap), root, '/app.js');
    expect(cap.headers!['Content-Type']).toContain('javascript');
  });

  it('falls back to index.html for unknown SPA routes', () => {
    const cap: Captured = {};
    serveStatic(fakeRes(cap), root, '/runs/abc');
    expect(cap.status).toBe(200);
    expect(cap.body!.toString()).toContain('vor');
  });

  it('refuses path traversal out of the asset root', () => {
    const cap: Captured = {};
    serveStatic(fakeRes(cap), root, '/../../etc/passwd');
    // Confined to root → SPA shell, never the traversed file.
    expect(cap.body!.toString()).toContain('vor');
    expect(cap.body!.toString()).not.toContain('root:');
  });

  it('sets strict CSP without unsafe-inline and security headers on HTML and assets', () => {
    const htmlCap: Captured = {};
    serveStatic(fakeRes(htmlCap), root, '/');
    expect(htmlCap.headers!['Content-Security-Policy']).toContain("script-src 'self'");
    expect(htmlCap.headers!['Content-Security-Policy']).not.toContain('unsafe-inline');
    expect(htmlCap.headers!['X-Content-Type-Options']).toBe('nosniff');
    expect(htmlCap.headers!['X-Frame-Options']).toBe('DENY');
    expect(htmlCap.headers!['Referrer-Policy']).toBe('no-referrer');
    expect(htmlCap.headers!['Cache-Control']).toBe('no-store');

    const jsCap: Captured = {};
    serveStatic(fakeRes(jsCap), root, '/app.js');
    expect(jsCap.headers!['X-Content-Type-Options']).toBe('nosniff');
    expect(jsCap.headers!['X-Frame-Options']).toBe('DENY');
    expect(jsCap.headers!['Referrer-Policy']).toBe('no-referrer');
  });

  it('falls back to index.html for malformed percent-encoding and symlink escapes', () => {
    const badCap: Captured = {};
    serveStatic(fakeRes(badCap), root, '/%E0%A4%A');
    expect(badCap.status).toBe(200);
    expect(badCap.body!.toString()).toContain('vor');

    const outsideDir = mkdtempSync(join(tmpdir(), 'vor-outside-'));
    try {
      const outsideFile = join(outsideDir, 'leak.txt');
      writeFileSync(outsideFile, 'OUTSIDE-SECRET');
      symlinkSync(outsideFile, join(root, 'escape.txt'));
      const symCap: Captured = {};
      serveStatic(fakeRes(symCap), root, '/escape.txt');
      expect(symCap.status).toBe(200);
      expect(symCap.body!.toString()).toContain('vor');
      expect(symCap.body!.toString()).not.toContain('OUTSIDE-SECRET');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('returns 404 for an SPA index symlink escaping the confined root', () => {
    const badRoot = mkdtempSync(join(tmpdir(), 'vor-assets-index-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'vor-index-outside-'));
    try {
      const outsideFile = join(outsideDir, 'secret.html');
      writeFileSync(outsideFile, 'OUTSIDE-INDEX-SECRET');
      symlinkSync(outsideFile, join(badRoot, 'index.html'));
      writeFileSync(join(badRoot, 'app.js'), 'console.log(1)');
      for (const path of ['/', '/index.html', '/unknown/spa/route']) {
        const cap: Captured = {};
        serveStatic(fakeRes(cap), badRoot, path);
        expect(cap.status).toBe(404);
        expect(cap.body!.toString()).toBe('Not found');
      }
      const asset: Captured = {};
      serveStatic(fakeRes(asset), badRoot, '/app.js');
      expect(asset.status).toBe(200);
    } finally {
      rmSync(badRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

});
