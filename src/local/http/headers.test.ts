import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  API_SECURITY_HEADERS,
  DASHBOARD_ASSET_SECURITY_HEADERS,
  DASHBOARD_HTML_SECURITY_HEADERS,
  HSTS_HEADER_VALUE,
  applySecurityHeaders,
  buildSecurityHeaders,
  isHttpsRequest,
} from './headers.js';

function fakeReq(opts: {
  encrypted?: boolean;
  forwardedProto?: string | string[];
}): IncomingMessage {
  // Real, disconnected HTTP objects exercise Node's header semantics (#5067305419).
  const socket = Object.assign(new Socket(), { encrypted: opts.encrypted ?? false });
  const req = new IncomingMessage(socket);
  if (opts.forwardedProto !== undefined) req.headers['x-forwarded-proto'] = opts.forwardedProto;
  return req;
}

describe('http-headers', () => {
  it('defines strict CSP policies without unsafe-inline or unsafe-eval', () => {
    for (const headers of [API_SECURITY_HEADERS, DASHBOARD_HTML_SECURITY_HEADERS]) {
      expect(headers['Content-Security-Policy']).not.toContain('unsafe-inline');
      expect(headers['Content-Security-Policy']).not.toContain('unsafe-eval');
      expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['X-Frame-Options']).toBe('DENY');
      expect(headers['Referrer-Policy']).toBe('no-referrer');
      expect(headers['Cache-Control']).toBe('no-store');
    }
    expect(DASHBOARD_ASSET_SECURITY_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(DASHBOARD_ASSET_SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(DASHBOARD_ASSET_SECURITY_HEADERS['Referrer-Policy']).toBe('no-referrer');
  });

  it('detects HTTPS from TLS sockets and x-forwarded-proto', () => {
    expect(isHttpsRequest(fakeReq({}))).toBe(false);
    expect(isHttpsRequest(fakeReq({ encrypted: true }))).toBe(true);
    expect(isHttpsRequest(fakeReq({ forwardedProto: 'https' }))).toBe(true);
    expect(isHttpsRequest(fakeReq({ forwardedProto: 'HTTPS, http' }))).toBe(true);
    expect(isHttpsRequest(fakeReq({ forwardedProto: ['https', 'http'] }))).toBe(true);
    expect(isHttpsRequest(fakeReq({ forwardedProto: 'http' }))).toBe(false);
  });

  it('includes HSTS only for HTTPS requests', () => {
    const httpHeaders = buildSecurityHeaders(API_SECURITY_HEADERS, fakeReq({}));
    expect(httpHeaders['Strict-Transport-Security']).toBeUndefined();

    const httpsHeaders = buildSecurityHeaders(
      API_SECURITY_HEADERS,
      fakeReq({ forwardedProto: 'https' }),
    );
    expect(httpsHeaders['Strict-Transport-Security']).toBe(HSTS_HEADER_VALUE);
  });

  it('applies headers onto a response unless headers were already sent', () => {
    const req = fakeReq({ forwardedProto: 'https' });
    const res = new ServerResponse(req);
    applySecurityHeaders(res, API_SECURITY_HEADERS, req);
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    expect(res.getHeader('Strict-Transport-Security')).toBe(HSTS_HEADER_VALUE);

    const sentRes = new ServerResponse(req);
    sentRes.writeHead(200);
    applySecurityHeaders(sentRes, API_SECURITY_HEADERS);
    expect(sentRes.getHeader('X-Content-Type-Options')).toBeUndefined();
  });
});
