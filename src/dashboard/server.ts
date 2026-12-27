/**
 * Local dashboard HTTP server (node:http, zero extra deps). Binds to loopback
 * only and additionally checks the Host header to blunt DNS-rebinding attempts,
 * because POST /api/review triggers a paid LLM call.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { OpenExternalUrlPort } from '../ports/pr-workbench.js';
import { isJsonContentType, readJsonBody } from '../local/http/body.js';
import { API_SECURITY_HEADERS, applySecurityHeaders } from '../local/http/headers.js';
import { packageVersion } from '../util/package-version.js';
import { logger } from '../util/logger.js';
import { handleApi, type DashboardDeps } from './api.js';
import { materializeDashboard, serveStatic } from './static.js';

export { parseBody, type ParsedBody } from '../local/http/body.js';

export interface DashboardOptions {
  port: number;
  host?: string;
  open?: boolean;
  /** Injected dashboard deps from the composition root (`src/composition/workbench.ts`) or tests. */
  deps: DashboardDeps;
  /** Optional external browser opener injected by the composition root. */
  openUrl?: OpenExternalUrlPort;
}

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Addresses the server may bind to. The Host-header guard is client-controlled
 *  (a LAN client can spoof `Host: localhost`), so the real protection is binding
 *  to loopback in the first place. */
const LOOPBACK_BIND = new Set(['127.0.0.1', '::1', 'localhost']);

/** Refuse to bind anywhere a LAN/WAN peer could reach: the dashboard has no auth
 *  and POST /api/review triggers a paid LLM call. */
function assertLoopbackBind(host: string): void {
  if (!LOOPBACK_BIND.has(host)) {
    throw new Error(
      `Refusing to bind the dashboard to non-loopback host "${host}". It has no ` +
        `auth and POST /api/review triggers a paid LLM call, so it serves ` +
        `loopback only (127.0.0.1, ::1, localhost).`,
    );
  }
}

/** Allow a request Origin only when absent (non-browser clients like the CLI or
 *  curl) or a same-origin loopback value. A foreign Origin is rejected. */
function originAllowed(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  // Browsers omit the default HTTP port from Origin.
  return ['127.0.0.1', 'localhost', '[::1]'].some((host) => {
    const base = `http://${host}`;
    return origin === `${base}:${port}` || (port === 80 && origin === base);
  });
}

/**
 * CSRF check for state-changing API requests. A malicious page can make the
 * browser POST to loopback with a simple form, but it cannot set
 * `Content-Type: application/json` (that forces a CORS preflight we never
 * approve) nor a same-origin Origin. Require both, so a drive-by POST can't
 * trigger a paid review. GET is read-only and the same-origin policy already
 * blocks reading responses cross-site. Returns a rejection or null (allowed).
 */
export function csrfRejection(
  method: string,
  headers: { contentType?: string; origin?: string },
  port: number,
): { status: number; message: string } | null {
  if (method === 'GET') return null;
  if (!isJsonContentType(headers.contentType)) {
    return { status: 415, message: 'Unsupported Media Type: send application/json' };
  }
  if (!originAllowed(headers.origin, port)) {
    return { status: 403, message: 'Forbidden: cross-origin request' };
  }
  return null;
}

/** Bracket an IPv6 literal (e.g. `::1` → `[::1]`) so it's valid in an HTTP URL
 *  authority. IPv4 / hostnames pass through unchanged. */
export function hostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Reject requests whose Host header isn't loopback (DNS-rebinding guard). */
function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const name = host.replace(new RegExp(`:${port}$`), '').trim();
  return ALLOWED_HOSTS.has(name);
}

const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

export async function startDashboard(opts: DashboardOptions): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  assertLoopbackBind(host); // before anything else — never bind externally
  // Host/Origin checks and browser launch must agree on the port (#5066613851).
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('Expected a dashboard port between 1 and 65535.');
  }
  const authority = `${hostForUrl(host)}:${opts.port}`;
  // Read history under the repo root so it matches the slug runLocalReview saves
  // to (it normalizes to the root); otherwise a review started from a nested dir
  // would never appear in /api/runs.
  const deps = opts.deps;
  const assetDir = materializeDashboard(packageVersion());

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (!hostAllowed(req, opts.port)) {
        applySecurityHeaders(res, API_SECURITY_HEADERS, req);
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      const url = new URL(req.url ?? '/', `http://${authority}`);
      const method = req.method ?? 'GET';

      if (url.pathname.startsWith('/api/')) {
        applySecurityHeaders(res, API_SECURITY_HEADERS, req);
        const rejection = csrfRejection(
          method,
          { contentType: req.headers['content-type'], origin: req.headers.origin },
          opts.port,
        );
        if (rejection) {
          res.writeHead(rejection.status, { 'Content-Type': 'text/plain' });
          res.end(rejection.message);
          return;
        }
        let body: unknown;
        if (method === 'POST') {
          const parsed = await readJsonBody(req, MAX_BODY_BYTES);
          if (parsed.kind === 'too_large') {
            res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(
              JSON.stringify({
                error: 'payload_too_large',
                message: 'Request body exceeds 1 MiB limit.',
              }),
            );
            return;
          }
          if (parsed.kind === 'timeout') {
            res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(
              JSON.stringify({
                error: 'request_timeout',
                message: 'Request body read timed out.',
              }),
            );
            return;
          }
          if (parsed.kind === 'invalid') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ error: 'invalid_json', message: 'Request body is not valid JSON.' }),
            );
            return;
          }
          body = parsed.kind === 'json' ? parsed.value : undefined;
        }
        const result = await handleApi(method, url.pathname, body, deps, url.searchParams);
        res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result.body));
        return;
      }

      serveStatic(res, assetDir, url.pathname, req);
    })().catch((err: Error) => {
      void logger.error(`dashboard request failed: ${err.message}`);
      if (!res.headersSent) {
        applySecurityHeaders(res, API_SECURITY_HEADERS, req);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
      }
      res.end('Internal error');
    });
  });

  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(opts.port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const urlStr = `http://${authority}`;
  await logger.info(`VOR dashboard running at ${urlStr} (workspace: ${deps.workspace})`);
  await logger.info('Press Ctrl+C to stop.');
  if (opts.open && LOOPBACK_URL_RE.test(urlStr)) opts.openUrl?.(urlStr);
}
