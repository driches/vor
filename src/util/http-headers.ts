/**
 * Shared HTTP security headers for local HTTP surfaces (dashboard and MCP).
 * Zero internal dependencies so it stays in the `util` architecture layer.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export const HSTS_HEADER_VALUE = 'max-age=63072000; includeSubDomains';

export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export const DASHBOARD_HTML_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export const DASHBOARD_ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'private, max-age=3600',
};

/**
 * True when the request arrived over TLS directly or behind a reverse proxy
 * that set `X-Forwarded-Proto: https` (first hop in comma-separated list).
 */
export function isHttpsRequest(req: IncomingMessage): boolean {
  if (Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted)) {
    return true;
  }
  const forwarded = req.headers['x-forwarded-proto'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (!raw) return false;
  const firstProto = raw.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

/** Return a copy of `base` headers, adding HSTS only when the request is HTTPS. */
export function buildSecurityHeaders(
  base: Readonly<Record<string, string>>,
  req?: IncomingMessage,
): Record<string, string> {
  const headers: Record<string, string> = { ...base };
  if (req && isHttpsRequest(req)) {
    headers['Strict-Transport-Security'] = HSTS_HEADER_VALUE;
  }
  return headers;
}

/** Apply security headers to a response before headers are sent. */
export function applySecurityHeaders(
  res: ServerResponse,
  base: Readonly<Record<string, string>>,
  req?: IncomingMessage,
): void {
  if (res.headersSent) return;
  const headers = buildSecurityHeaders(base, req);
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
}
