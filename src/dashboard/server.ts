/**
 * Local dashboard HTTP server (node:http, zero extra deps). Binds to loopback
 * only and additionally checks the Host header to blunt DNS-rebinding attempts,
 * because POST /api/review triggers a paid LLM call.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { OpenExternalUrlPort } from '../ports/pr-workbench.js';
import { API_SECURITY_HEADERS, applySecurityHeaders } from '../util/http-headers.js';
import { packageVersion } from '../util/package-version.js';
import { logger } from '../util/logger.js';
import { handleApi, type DashboardDeps } from './api.js';
import { materializeDashboard, serveStatic } from './static.js';

export interface DashboardOptions {
  port: number;
  host?: string;
  open?: boolean;
  /** Injected dashboard deps from the composition root (`src/composition/workbench.ts`) or tests. */
  deps: DashboardDeps;
  /** Optional external browser opener injected by the composition root. */
  openUrl?: OpenExternalUrlPort;
}

export interface DashboardServerHandle {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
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
  const allowed = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
  return allowed.has(origin);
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
  if (!(headers.contentType ?? '').includes('application/json')) {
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

/**
 * Classify a request body. Distinguishes an empty body (no body sent — a
 * "review now with defaults" POST) from a non-empty body that isn't valid JSON,
 * so the caller can 400 the latter instead of silently starting a default
 * review (which would spend LLM credits and ignore the caller's intent).
 */
const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 30_000;

export type ParsedBody =
  | { kind: 'empty' }
  | { kind: 'json'; value: unknown }
  | { kind: 'too_large' }
  | { kind: 'timeout' }
  | { kind: 'invalid' };

export function parseBody(text: string): ParsedBody {
  if (text.trim().length === 0) return { kind: 'empty' };
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    return { kind: 'invalid' };
  }
}

async function readBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs = BODY_TIMEOUT_MS,
): Promise<ParsedBody> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }

  return new Promise<ParsedBody>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ParsedBody): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ kind: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | Uint8Array): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finish({ kind: 'too_large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (chunks.length === 0) {
        finish({ kind: 'empty' });
        return;
      }
      finish(parseBody(Buffer.concat(chunks).toString('utf-8')));
    };

    const onError = (): void => {
      finish({ kind: 'invalid' });
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onError);
  });
}

export async function startDashboard(opts: DashboardOptions): Promise<DashboardServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  assertLoopbackBind(host); // before anything else — never bind externally
  // Read history under the repo root so it matches the slug runLocalReview saves
  // to (it normalizes to the root); otherwise a review started from a nested dir
  // would never appear in /api/runs.
  const deps = opts.deps;
  const assetDir = materializeDashboard(packageVersion());
  // Resolved after `server.listen` so `--port 0` (ephemeral port) works
  // consistently in Host/Origin guards, logs, and browser launch (#5066613851).
  let listeningPort = opts.port;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const authority = `${hostForUrl(host)}:${listeningPort}`;
      if (!hostAllowed(req, listeningPort)) {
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
          listeningPort,
        );
        if (rejection) {
          res.writeHead(rejection.status, { 'Content-Type': 'text/plain' });
          res.end(rejection.message);
          return;
        }
        let body: unknown;
        if (method === 'POST') {
          const parsed = await readBody(req);
          if (parsed.kind === 'too_large') {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: 'payload_too_large',
                message: 'Request body exceeds 1 MiB limit.',
              }),
            );
            return;
          }
          if (parsed.kind === 'timeout') {
            res.writeHead(408, { 'Content-Type': 'application/json' });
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

  const addr = server.address();
  if (typeof addr === 'object' && addr !== null) {
    listeningPort = addr.port;
  }

  const urlStr = `http://${hostForUrl(host)}:${listeningPort}`;
  await logger.info(`VOR dashboard running at ${urlStr} (workspace: ${deps.workspace})`);
  await logger.info('Press Ctrl+C to stop.');
  if (opts.open) opts.openUrl?.(urlStr);

  return {
    host,
    port: listeningPort,
    url: urlStr,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}
