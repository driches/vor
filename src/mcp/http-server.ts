/**
 * Streamable HTTP MCP transport for local and Tailscale hosting.
 *
 * Uses Node's built-in `node:http` with the MCP SDK's
 * `StreamableHTTPServerTransport` (zero extra npm dependencies). Defaults to
 * loopback binding (`127.0.0.1`) so it can sit behind `tailscale serve` HTTPS;
 * non-loopback binds require a Bearer token (`VOR_MCP_TOKEN` / `--token`) unless
 * `allowUnauthenticated` is explicitly set.
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { API_SECURITY_HEADERS, applySecurityHeaders } from '../util/http-headers.js';
import { logger } from '../util/logger.js';
import { packageVersion } from '../util/package-version.js';
import { registerSecret } from '../util/secrets.js';
import {
  assertBindAuthPolicy,
  isAuthorizedBearer,
  isHostAllowed,
  isOriginAllowed,
} from './http-security.js';
import { buildMcpServer } from './server.js';
import { defaultDeps, type VorToolDeps } from './tools.js';

export interface HttpMcpServerOptions {
  host?: string;
  port?: number;
  path?: string;
  token?: string;
  allowUnauthenticated?: boolean;
  allowedHosts?: string[];
  stateless?: boolean;
  sessionTtlMs?: number;
  maxSessions?: number;
  maxBodyBytes?: number;
  authFailureLimit?: number;
  authFailureWindowMs?: number;
  deps?: VorToolDeps;
}

export interface HttpMcpServerHandle {
  host: string;
  port: number;
  path: string;
  url: string;
  healthUrl: string;
  close: () => Promise<void>;
}

interface ActiveSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4311;
const DEFAULT_PATH = '/mcp';
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 30_000;
const DEFAULT_AUTH_FAILURE_LIMIT = 20;
const DEFAULT_AUTH_FAILURE_WINDOW_MS = 60_000;
const MAX_AUTH_FAILURE_KEYS = 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

function normalizeEndpointPath(raw: string | undefined): string {
  const trimmed = (raw ?? DEFAULT_PATH).trim();
  if (!trimmed || trimmed === '/') return DEFAULT_PATH;
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withSlash.replace(/\/+$/, '');
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function writeJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
): void {
  writeJson(
    res,
    status,
    {
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    },
    headers,
  );
}

type BodyParseResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'too_large' }
  | { kind: 'timeout' }
  | { kind: 'invalid_json' };

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = DEFAULT_BODY_TIMEOUT_MS,
): Promise<BodyParseResult> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }

  return new Promise<BodyParseResult>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: BodyParseResult): void => {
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
      const text = Buffer.concat(chunks).toString('utf-8');
      if (text.trim().length === 0) {
        finish({ kind: 'invalid_json' });
        return;
      }
      try {
        finish({ kind: 'ok', value: JSON.parse(text) });
      } catch {
        finish({ kind: 'invalid_json' });
      }
    };

    const onError = (): void => {
      finish({ kind: 'invalid_json' });
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onError);
  });
}

export async function startHttpMcpServer(
  opts: HttpMcpServerOptions = {},
): Promise<HttpMcpServerHandle> {
  const host = opts.host?.trim() || DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  const endpointPath = normalizeEndpointPath(opts.path);
  const token = opts.token?.trim() || undefined;
  const allowedHosts = opts.allowedHosts ?? [];
  const stateless = opts.stateless ?? false;
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const authFailureLimit = opts.authFailureLimit ?? DEFAULT_AUTH_FAILURE_LIMIT;
  const authFailureWindowMs = opts.authFailureWindowMs ?? DEFAULT_AUTH_FAILURE_WINDOW_MS;
  const deps = opts.deps ?? defaultDeps();
  const authFailures = new Map<string, { count: number; resetAt: number }>();

  const recordAuthFailure = (clientKey: string, now: number): void => {
    const existing = authFailures.get(clientKey);
    if (!existing || now >= existing.resetAt) {
      if (authFailures.has(clientKey)) {
        authFailures.delete(clientKey);
      } else if (authFailures.size >= MAX_AUTH_FAILURE_KEYS) {
        const oldestKey = authFailures.keys().next().value;
        if (oldestKey !== undefined) authFailures.delete(oldestKey);
      }
      authFailures.set(clientKey, { count: 1, resetAt: now + authFailureWindowMs });
      return;
    }
    existing.count += 1;
  };

  const authRateLimitRetryAfterSec = (clientKey: string, now: number): number | null => {
    const entry = authFailures.get(clientKey);
    if (!entry) return null;
    if (now >= entry.resetAt) {
      authFailures.delete(clientKey);
      return null;
    }
    if (entry.count < authFailureLimit) return null;
    return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  };

  if (token) {
    registerSecret(token);
  }
  // Enforce bind/auth policy before creating or binding any socket.
  assertBindAuthPolicy({
    host,
    ...(token !== undefined ? { token } : {}),
    allowUnauthenticated: opts.allowUnauthenticated ?? false,
  });

  const hostCheckOpts = { bindHost: host, allowedHosts };
  const sessions = new Map<string, ActiveSession>();

  const closeSession = async (sessionId: string, entry: ActiveSession): Promise<void> => {
    sessions.delete(sessionId);
    try {
      await entry.transport.close();
    } catch {
      /* session transport already closed */
    }
    try {
      await entry.server.close();
    } catch {
      /* session server already closed */
    }
  };

  const sweepExpiredSessions = (now: number): void => {
    for (const [sid, entry] of sessions) {
      if (now - entry.lastActivity > sessionTtlMs) {
        void closeSession(sid, entry);
      }
    }
  };

  const sweepTimer = stateless
    ? undefined
    : setInterval(() => {
        sweepExpiredSessions(Date.now());
      }, SESSION_SWEEP_INTERVAL_MS);
  sweepTimer?.unref();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    applySecurityHeaders(res, API_SECURITY_HEADERS, req);
    void (async () => {
      if (!isHostAllowed(req.headers.host, hostCheckOpts)) {
        writeJson(res, 403, {
          error: 'forbidden_host',
          message: 'Forbidden: Host header is not allowed.',
        });
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = (req.method ?? 'GET').toUpperCase();

      if (url.pathname === '/healthz' && method === 'GET') {
        const includeVersion = !token || isAuthorizedBearer(req.headers.authorization, token);
        writeJson(res, 200, {
          status: 'ok',
          name: 'vor',
          ...(includeVersion ? { version: packageVersion() } : {}),
          transport: 'streamable-http',
          mode: stateless ? 'stateless' : 'stateful',
        });
        return;
      }

      if (url.pathname !== endpointPath) {
        writeJson(res, 404, { error: 'not_found' });
        return;
      }

      if (!isOriginAllowed(req.headers.origin, hostCheckOpts)) {
        writeJson(res, 403, {
          error: 'forbidden_origin',
          message: 'Forbidden: Origin header is not allowed.',
        });
        return;
      }

      // Authenticate before rate limiting so a bad client sharing a proxy
      // address cannot lock out an authorized client. Only failed auth counts;
      // valid requests also do not erase another client's failure window.
      if (token && !isAuthorizedBearer(req.headers.authorization, token)) {
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        const retryAfter = authRateLimitRetryAfterSec(clientKey, now);
        if (retryAfter !== null) {
          writeJson(
            res,
            429,
            {
              error: 'too_many_requests',
              message: 'Too many failed authentication attempts.',
            },
            { 'Retry-After': String(retryAfter) },
          );
          return;
        }
        recordAuthFailure(clientKey, now);
        writeJson(
          res,
          401,
          { error: 'unauthorized', message: 'Missing or invalid Bearer token.' },
          { 'WWW-Authenticate': 'Bearer realm="vor-mcp"' },
        );
        return;
      }

      if (stateless) {
        if (method !== 'POST') {
          writeJsonRpcError(res, 405, -32000, 'Method Not Allowed', { Allow: 'POST' });
          return;
        }
        if (!(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
          writeJsonRpcError(res, 415, -32000, 'Unsupported Media Type: expected application/json');
          return;
        }
        const parsed = await readJsonBody(req, maxBodyBytes);
        if (parsed.kind === 'too_large') {
          writeJsonRpcError(res, 413, -32000, 'Request body too large');
          return;
        }
        if (parsed.kind === 'timeout') {
          writeJsonRpcError(res, 408, -32000, 'Request body read timed out');
          return;
        }
        if (parsed.kind === 'invalid_json') {
          writeJsonRpcError(res, 400, -32700, 'Parse error: invalid JSON body');
          return;
        }
        const mcpServer = buildMcpServer(deps);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on('close', () => {
          void transport.close().catch(() => {
            /* already closed */
          });
          void mcpServer.close().catch(() => {
            /* already closed */
          });
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsed.value);
        return;
      }

      if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
        writeJsonRpcError(res, 405, -32000, 'Method Not Allowed', {
          Allow: 'GET, POST, DELETE',
        });
        return;
      }

      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      let parsedBody: unknown;
      if (method === 'POST') {
        if (!(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
          writeJsonRpcError(res, 415, -32000, 'Unsupported Media Type: expected application/json');
          return;
        }
        const parsed = await readJsonBody(req, maxBodyBytes);
        if (parsed.kind === 'too_large') {
          writeJsonRpcError(res, 413, -32000, 'Request body too large');
          return;
        }
        if (parsed.kind === 'timeout') {
          writeJsonRpcError(res, 408, -32000, 'Request body read timed out');
          return;
        }
        if (parsed.kind === 'invalid_json') {
          writeJsonRpcError(res, 400, -32700, 'Parse error: invalid JSON body');
          return;
        }
        parsedBody = parsed.value;
      }

      if (sessionId) {
        const entry = sessions.get(sessionId);
        if (!entry) {
          writeJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }
        entry.lastActivity = Date.now();
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (method === 'POST' && isInitializeRequest(parsedBody)) {
        sweepExpiredSessions(Date.now());
        if (sessions.size >= maxSessions) {
          writeJsonRpcError(res, 503, -32002, 'Too many active MCP sessions');
          return;
        }

        const tailscaleUser = req.headers['tailscale-user-login'];
        if (typeof tailscaleUser === 'string' && tailscaleUser.trim()) {
          await logger.debug(`MCP session initialized by Tailscale user ${tailscaleUser.trim()}`);
        }

        const mcpServer = buildMcpServer(deps);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, {
              server: mcpServer,
              transport,
              lastActivity: Date.now(),
            });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
          void mcpServer.close().catch(() => {
            /* already closed */
          });
        };

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
        } catch (err) {
          if (!transport.sessionId || !sessions.has(transport.sessionId)) {
            await transport.close().catch(() => {
              /* cleanup best effort */
            });
            await mcpServer.close().catch(() => {
              /* cleanup best effort */
            });
          }
          throw err;
        }
        return;
      }

      writeJsonRpcError(res, 400, -32000, 'Bad Request: No valid session ID provided');
    })().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      void logger.error(`MCP HTTP request failed: ${message}`);
      if (!res.headersSent) {
        writeJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    });
  });

  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  const origin = `http://${formatHostForUrl(host)}:${actualPort}`;
  const url = `${origin}${endpointPath}`;
  const healthUrl = `${origin}/healthz`;

  await logger.info(
    `VOR MCP HTTP server listening at ${url} (mode=${stateless ? 'stateless' : 'stateful'}, auth=${token ? 'bearer' : 'none'})`,
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (sweepTimer) clearInterval(sweepTimer);
    const active = Array.from(sessions.entries());
    await Promise.all(active.map(([sid, entry]) => closeSession(sid, entry)));
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  return {
    host,
    port: actualPort,
    path: endpointPath,
    url,
    healthUrl,
    close,
  };
}
