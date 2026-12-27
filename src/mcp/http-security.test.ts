import { describe, expect, it } from 'vitest';
import {
  assertBindAuthPolicy,
  extractHostname,
  isAuthorizedBearer,
  isHostAllowed,
  isLoopbackHost,
  isOriginAllowed,
  isTailscaleHostname,
  isTailscaleIp,
} from './http-security.js';

describe('http-security helpers', () => {
  it('identifies loopback hosts', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LOCALHOST.')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('100.64.0.1')).toBe(false);
  });

  it('identifies Tailscale IPv4 and IPv6 addresses', () => {
    expect(isTailscaleIp('100.64.0.1')).toBe(true);
    expect(isTailscaleIp('100.127.255.254')).toBe(true);
    expect(isTailscaleIp('100.63.255.255')).toBe(false);
    expect(isTailscaleIp('100.128.0.1')).toBe(false);
    expect(isTailscaleIp('fd7a:115c:a1e0::1')).toBe(true);
    expect(isTailscaleIp('[fd7a:115c:a1e0::abcd]')).toBe(true);
    expect(isTailscaleIp('fe80::1')).toBe(false);
  });

  it('identifies Tailscale MagicDNS hostnames', () => {
    expect(isTailscaleHostname('my-mac.tailnet.ts.net')).toBe(true);
    expect(isTailscaleHostname('MY-MAC.TAILNET.TS.NET.')).toBe(true);
    expect(isTailscaleHostname('.ts.net')).toBe(false);
    expect(isTailscaleHostname('ts.net')).toBe(false);
    expect(isTailscaleHostname('evil.example')).toBe(false);
  });

  it('extracts normalized hostnames and rejects malformed headers', () => {
    expect(extractHostname('127.0.0.1:4311')).toBe('127.0.0.1');
    expect(extractHostname('[::1]:4311')).toBe('::1');
    expect(extractHostname('::1')).toBe('::1');
    expect(extractHostname('My-Box.Tailnet.ts.net:443')).toBe('my-box.tailnet.ts.net');
    expect(extractHostname('evil.example/path')).toBeNull();
    expect(extractHostname('user@evil.example')).toBeNull();
    expect(extractHostname('bad host')).toBeNull();
    expect(extractHostname('host:abc')).toBeNull();
    expect(extractHostname('[::1')).toBeNull();
  });

  it('enforces bind/auth policy', () => {
    expect(() => assertBindAuthPolicy({ host: '127.0.0.1' })).not.toThrow();
    expect(() => assertBindAuthPolicy({ host: '::1' })).not.toThrow();
    expect(() => assertBindAuthPolicy({ host: '0.0.0.0' })).toThrow(/without authentication/i);
    expect(() => assertBindAuthPolicy({ host: '100.64.0.10' })).toThrow(/without authentication/i);
    expect(() =>
      assertBindAuthPolicy({ host: '100.64.0.10', token: 'secret-token' }),
    ).not.toThrow();
    expect(() =>
      assertBindAuthPolicy({ host: '100.64.0.10', allowUnauthenticated: true }),
    ).not.toThrow();
  });

  it('validates Host and Origin headers including Tailscale and allowlist entries', () => {
    const opts = { bindHost: '127.0.0.1', allowedHosts: ['review.internal', '*.corp.local'] };

    expect(isHostAllowed('127.0.0.1:4311', opts)).toBe(true);
    expect(isHostAllowed('localhost:4311', opts)).toBe(true);
    expect(isHostAllowed('my-mac.tailnet.ts.net', opts)).toBe(true);
    expect(isHostAllowed('100.80.12.34:4311', opts)).toBe(true);
    expect(isHostAllowed('review.internal:443', opts)).toBe(true);
    expect(isHostAllowed('api.corp.local', opts)).toBe(true);
    expect(isHostAllowed('evil.example', opts)).toBe(false);
    expect(isHostAllowed(undefined, opts)).toBe(false);

    expect(isOriginAllowed(undefined, opts)).toBe(true);
    expect(isOriginAllowed('https://my-mac.tailnet.ts.net', opts)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:4311', opts)).toBe(true);
    expect(isOriginAllowed('https://evil.example', opts)).toBe(false);
    expect(isOriginAllowed('not-a-url', opts)).toBe(false);
    expect(isOriginAllowed('javascript://localhost', opts)).toBe(false);
  });

  it('validates Bearer tokens in constant time', () => {
    expect(isAuthorizedBearer(undefined, undefined)).toBe(true);
    expect(isAuthorizedBearer(undefined, 'top-secret')).toBe(false);
    expect(isAuthorizedBearer('Basic abc', 'top-secret')).toBe(false);
    expect(isAuthorizedBearer('Bearer wrong', 'top-secret')).toBe(false);
    expect(isAuthorizedBearer('Bearer top-secret', 'top-secret')).toBe(true);
    expect(isAuthorizedBearer('bearer top-secret', 'top-secret')).toBe(true);
  });
});
