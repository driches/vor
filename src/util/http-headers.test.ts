import { describe, expect, it } from 'vitest';
import {
  API_SECURITY_HEADERS,
  DASHBOARD_HTML_SECURITY_HEADERS,
  HSTS_HEADER_VALUE,
  applySecurityHeaders,
  buildSecurityHeaders,
  isHttpsRequest,
  type HttpRequestLike,
  type HttpResponseLike,
} from './http-headers.js';

function fakeReq(
  headers: Record<string, string | string[] | undefined> = {},
  encrypted = false,
): HttpRequestLike {
  return { headers, socket: { encrypted } };
}

describe('isHttpsRequest', () => {
  it('returns true for encrypted sockets', () => {
    expect(isHttpsRequest(fakeReq({}, true))).toBe(true);
  });

  it('returns true when X-Forwarded-Proto starts with https', () => {
    expect(isHttpsRequest(fakeReq({ 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(isHttpsRequest(fakeReq({ 'x-forwarded-proto': 'HTTPS, http' }))).toBe(true);
  });

  it('returns false for plain HTTP requests', () => {
    expect(isHttpsRequest(fakeReq())).toBe(false);
    expect(isHttpsRequest(fakeReq({ 'x-forwarded-proto': 'http' }))).toBe(false);
  });
});

describe('buildSecurityHeaders', () => {
  it('omits HSTS on HTTP and includes it on HTTPS', () => {
    const httpHeaders = buildSecurityHeaders(API_SECURITY_HEADERS, fakeReq());
    expect(httpHeaders['Strict-Transport-Security']).toBeUndefined();
    expect(httpHeaders['Content-Security-Policy']).toContain("default-src 'none'");

    const httpsHeaders = buildSecurityHeaders(
      DASHBOARD_HTML_SECURITY_HEADERS,
      fakeReq({ 'x-forwarded-proto': 'https' }),
    );
    expect(httpsHeaders['Strict-Transport-Security']).toBe(HSTS_HEADER_VALUE);
    expect(httpsHeaders['Content-Security-Policy']).toContain("script-src 'self'");
    expect(httpsHeaders['Content-Security-Policy']).toContain("script-src-attr 'none'");
    expect(httpsHeaders['Content-Security-Policy']).not.toContain('unsafe-eval');
    expect(httpsHeaders['Content-Security-Policy']).toContain("style-src 'self'");
    expect(httpHeaders['Content-Security-Policy']).not.toContain('unsafe-inline');
    expect(httpHeaders['Content-Security-Policy']).not.toContain('unsafe-eval');
  });
});

describe('applySecurityHeaders', () => {
  it('sets headers only when headers have not yet been sent', () => {
    const applied = new Map<string, string>();
    const openRes: HttpResponseLike = {
      headersSent: false,
      setHeader: (name, value) => {
        applied.set(name, value);
      },
    };
    applySecurityHeaders(openRes, API_SECURITY_HEADERS, fakeReq({}, true));
    expect(applied.get('X-Content-Type-Options')).toBe('nosniff');
    expect(applied.get('Strict-Transport-Security')).toBe(HSTS_HEADER_VALUE);

    const skipped = new Map<string, string>();
    const sentRes: HttpResponseLike = {
      headersSent: true,
      setHeader: (name, value) => {
        skipped.set(name, value);
      },
    };
    applySecurityHeaders(sentRes, API_SECURITY_HEADERS, fakeReq({}, true));
    expect(skipped.size).toBe(0);
  });
});
