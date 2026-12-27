/**
 * Security guards for the Streamable HTTP MCP transport: bind/auth policy,
 * Host header DNS-rebinding protection (with Tailscale IP / `*.ts.net` support),
 * Origin checks, and constant-time Bearer token comparison.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

export interface HostCheckOptions {
  bindHost: string;
  allowedHosts: readonly string[];
}

export interface BindAuthPolicyOptions {
  host: string;
  token?: string;
  allowUnauthenticated?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '*']);

function stripBracketsAndTrailingDot(raw: string): string {
  let out = raw.trim().toLowerCase();
  if (out.startsWith('[') && out.endsWith(']')) {
    out = out.slice(1, -1);
  }
  if (out.endsWith('.')) {
    out = out.slice(0, -1);
  }
  return out;
}

/** True for loopback hostnames and IP literals (`127.0.0.1`, `::1`, `localhost`). */
export function isLoopbackHost(host: string): boolean {
  const normalized = stripBracketsAndTrailingDot(host);
  return LOOPBACK_HOSTS.has(normalized);
}

/** True for wildcard bind addresses (`0.0.0.0`, `::`, `*`). */
export function isWildcardHost(host: string): boolean {
  const normalized = stripBracketsAndTrailingDot(host);
  return WILDCARD_HOSTS.has(normalized);
}

/**
 * True for Tailscale-assigned addresses:
 * - IPv4 CGNAT range `100.64.0.0/10` (`100.64.0.0` - `100.127.255.255`)
 * - IPv6 ULA prefix `fd7a:115c:a1e0::/48`
 */
export function isTailscaleIp(host: string): boolean {
  const normalized = stripBracketsAndTrailingDot(host);
  if (isIPv4(normalized)) {
    const octets = normalized.split('.').map((part) => Number.parseInt(part, 10));
    if (octets.length !== 4) return false;
    return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
  }
  if (isIPv6(normalized)) {
    return normalized.startsWith('fd7a:115c:a1e0:');
  }
  return false;
}

/** True for MagicDNS Tailscale hostnames (`<node>.<tailnet>.ts.net`). */
export function isTailscaleHostname(hostname: string): boolean {
  const normalized = stripBracketsAndTrailingDot(hostname);
  return normalized.endsWith('.ts.net') && normalized.length > '.ts.net'.length;
}

/**
 * Extract the normalized hostname from an HTTP `Host` header (or bare host
 * string), stripping any `:port`, IPv6 brackets, and trailing DNS dot.
 * Returns `null` for malformed headers.
 */
export function extractHostname(hostHeader: string): string | null {
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@]/.test(trimmed)) return null;

  let hostname: string;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    hostname = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) return null;
    if (!isIPv6(hostname)) return null;
  } else if (isIPv6(trimmed)) {
    hostname = trimmed;
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      if (trimmed.indexOf(':', colonIdx + 1) !== -1) return null;
      const portPart = trimmed.slice(colonIdx + 1);
      if (!/^\d+$/.test(portPart)) return null;
      hostname = trimmed.slice(0, colonIdx);
    } else {
      hostname = trimmed;
    }
  }

  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return normalized.length > 0 ? normalized : null;
}

/**
 * Require a Bearer token whenever binding outside loopback, unless the operator
 * explicitly opted into unauthenticated access (e.g. gated strictly by Tailscale ACLs).
 */
export function assertBindAuthPolicy(opts: BindAuthPolicyOptions): void {
  if (isLoopbackHost(opts.host)) return;
  if (opts.token && opts.token.trim().length > 0) return;
  if (opts.allowUnauthenticated === true) return;

  throw new Error(
    `Refusing to bind MCP HTTP server to non-loopback host "${opts.host}" without authentication. ` +
      'Its tools invoke paid LLMs and read allowlisted repositories. ' +
      'Set VOR_MCP_TOKEN / --token, bind to 127.0.0.1 behind `tailscale serve`, ' +
      'or pass --allow-unauthenticated if access is strictly gated by Tailscale ACLs.',
  );
}

/** Check whether a normalized hostname matches loopback, Tailscale, bindHost, or allowlist. */
export function isHostnameAllowed(hostname: string, opts: HostCheckOptions): boolean {
  const normalized = stripBracketsAndTrailingDot(hostname);
  if (!normalized) return false;
  if (isLoopbackHost(normalized) || isTailscaleHostname(normalized) || isTailscaleIp(normalized)) {
    return true;
  }
  if (!isWildcardHost(opts.bindHost)) {
    const bindHostname = extractHostname(opts.bindHost);
    if (bindHostname && bindHostname === normalized) return true;
  }
  for (const rawEntry of opts.allowedHosts) {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, '');
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2);
      if (suffix.length > 0 && normalized.endsWith(`.${suffix}`)) return true;
      continue;
    }
    const parsedEntry = extractHostname(entry);
    if (parsedEntry && parsedEntry === normalized) return true;
  }
  return false;
}

/** DNS-rebinding guard for the HTTP `Host` header. */
export function isHostAllowed(hostHeader: string | undefined, opts: HostCheckOptions): boolean {
  if (!hostHeader) return false;
  const hostname = extractHostname(hostHeader);
  if (!hostname) return false;
  return isHostnameAllowed(hostname, opts);
}

/**
 * CSRF/origin guard. Non-browser MCP clients omit `Origin`, which is allowed;
 * browser origins must use HTTP(S) and match an allowed hostname.
 */
export function isOriginAllowed(originHeader: string | undefined, opts: HostCheckOptions): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hostname = stripBracketsAndTrailingDot(parsed.hostname);
  return isHostnameAllowed(hostname, opts);
}

/** Constant-time Bearer token check; returns true when no token is configured. */
export function isAuthorizedBearer(
  authHeader: string | undefined,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken) return true;
  if (!authHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return false;
  const providedDigest = createHash('sha256').update(match[1], 'utf-8').digest();
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf-8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}
