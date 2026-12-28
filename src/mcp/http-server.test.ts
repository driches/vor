import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startHttpMcpServer, type HttpMcpServerHandle } from './http-server.js';
import type { McpToolDeps } from '../ports/mcp.js';

const handles: HttpMcpServerHandle[] = [];
const tempDirs: string[] = [];

function createTestRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vor-http-mcp-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.vor.yml'), 'max_turns: 11\n');
  return realpathSync(dir);
}

function makeDeps(workspace: string): McpToolDeps {
  return {
    workspace,
    runLocalReview: vi.fn(),
    saveRun: vi.fn(() => '/tmp/run.json'),
    listRuns: vi.fn(() => []),
    getRun: vi.fn(() => null),
    runOrchestrator: vi.fn(),
  };
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('startHttpMcpServer', () => {
  it('refuses non-loopback bind without auth before listening', async () => {
    await expect(
      startHttpMcpServer({ host: '0.0.0.0', port: 0, deps: makeDeps('/tmp') }),
    ).rejects.toThrow(/without authentication/i);
  });

  it('serves /healthz and supports full MCP SDK stateful sessions', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const healthRes = await fetch(handle.healthUrl);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      name: string;
      transport: string;
      mode: string;
    };
    expect(health).toMatchObject({
      status: 'ok',
      name: 'vor',
      transport: 'streamable-http',
      mode: 'stateful',
    });

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(handle.url));
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual(
        [
          'check_architecture',
          'explain_architecture',
          'get_config',
          'get_run',
          'list_references',
          'list_runs',
          'list_workspaces',
          'read_reference',
          'review_diff',
          'review_local_changes',
          'review_pr',
        ].sort(),
      );

      const wsRes = await client.callTool({ name: 'list_workspaces', arguments: {} });
      const wsBody = JSON.parse((wsRes.content as { type: string; text: string }[])[0]!.text) as {
        default_workspace: string;
        allowed_roots: string[];
      };
      expect(wsBody.default_workspace).toBe(repo);
      expect(wsBody.allowed_roots).toEqual([repo]);

      const cfgRes = await client.callTool({ name: 'get_config', arguments: {} });
      const cfgBody = JSON.parse((cfgRes.content as { type: string; text: string }[])[0]!.text) as {
        max_turns: number;
      };
      expect(cfgBody.max_turns).toBe(11);
    } finally {
      await transport.terminateSession();
      await client.close();
    }
  });

  it('enforces Bearer token auth when configured', async () => {
    const repo = createTestRepo();
    const token = 'test-tailscale-token-12345';
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      token,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const noAuth = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toContain('Bearer');

    const badAuth = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(badAuth.status).toBe(401);

    const client = new Client({ name: 'auth-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.length).toBe(11);
    } finally {
      await client.close();
    }
  });

  it('enforces Host and Origin guards and allows Tailscale hostnames', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    // Node's fetch (undici) forbids overriding the `Host` header per the Fetch
    // spec, so use `node:http` to send arbitrary Host headers.
    const getWithHost = (urlStr: string, hostHeader: string): Promise<number> =>
      new Promise((resolveStatus, reject) => {
        const u = new URL(urlStr);
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'GET',
            headers: { Host: hostHeader },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });

    expect(await getWithHost(handle.healthUrl, 'evil.example')).toBe(403);

    const badOrigin = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: '{}',
    });
    expect(badOrigin.status).toBe(403);

    expect(await getWithHost(handle.healthUrl, 'my-mac.tailnet.ts.net')).toBe(200);

    const tsOrigin = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Origin: 'https://my-mac.tailnet.ts.net',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    // Allowed past Origin guard; fails session check with 400.
    expect(tsOrigin.status).toBe(400);
  });

  it('handles stateful session, invalid JSON, and body size edge cases', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 128,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const noSession = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(noSession.status).toBe(400);

    const unknownSession = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'nonexistent-session',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unknownSession.status).toBe(404);

    const invalidJson = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(invalidJson.status).toBe(400);

    const tooLarge = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(256) }),
    });
    expect(tooLarge.status).toBe(413);
  });

  it('supports stateless JSON-response mode and rejects GET with 405', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      stateless: true,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const getRes = await fetch(handle.url, { method: 'GET' });
    expect(getRes.status).toBe(405);

    const postRes = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_workspaces', arguments: {} },
      }),
    });
    expect(postRes.status).toBe(200);
    const body = (await postRes.json()) as {
      result: { content: { type: string; text: string }[] };
    };
    const payload = JSON.parse(body.result.content[0]!.text) as { default_workspace: string };
    expect(payload.default_workspace).toBe(repo);
  });

  it('sets strict security headers on all responses and HSTS only over HTTPS', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const httpRes = await fetch(handle.healthUrl);
    expect(httpRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(httpRes.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    expect(httpRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(httpRes.headers.get('x-frame-options')).toBe('DENY');
    expect(httpRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(httpRes.headers.get('permissions-policy')).toContain('camera=()');
    expect(httpRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(httpRes.headers.get('cache-control')).toBe('no-store');
    expect(httpRes.headers.get('strict-transport-security')).toBeNull();

    const httpsRes = await fetch(handle.healthUrl, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    expect(httpsRes.headers.get('strict-transport-security')).toBe(
      'max-age=63072000; includeSubDomains',
    );
  });

  it('rejects non-JSON POST requests with 415', async () => {
    const repo = createTestRepo();
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const res = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    expect(res.status).toBe(415);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('omits version on /healthz when token auth is configured and request is unauthenticated', async () => {
    const repo = createTestRepo();
    const token = 'healthz-secret-token-12345';
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      token,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    const anonRes = await fetch(handle.healthUrl);
    expect(anonRes.status).toBe(200);
    const anonBody = (await anonRes.json()) as { status: string; version?: string };
    expect(anonBody.status).toBe('ok');
    expect(anonBody.version).toBeUndefined();

    const authRes = await fetch(handle.healthUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authRes.status).toBe(200);
    const authBody = (await authRes.json()) as { status: string; version?: string };
    expect(authBody.status).toBe('ok');
    expect(typeof authBody.version).toBe('string');
  });

  it('rate-limits repeated failed Bearer authentication attempts with 429', async () => {
    const repo = createTestRepo();
    const token = 'rate-limit-secret-token-12345';
    const handle = await startHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      token,
      stateless: true,
      authFailureLimit: 2,
      authFailureWindowMs: 60_000,
      deps: makeDeps(repo),
    });
    handles.push(handle);

    // Force all attempts onto the same connection, reproducing a shared
    // loopback / proxy socket address rather than isolated clients.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    let firstSocket: Socket | undefined;
    const send = (authorization: string): Promise<{ status: number; retryAfter?: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          handle.url,
          {
            agent,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              Authorization: `Bearer ${authorization}`,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                retryAfter: res.headers['retry-after'],
              }),
            );
          },
        );
        req.on('socket', (socket) => {
          if (!firstSocket) firstSocket = socket;
          else if (socket !== firstSocket) reject(new Error('Expected the same HTTP socket'));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
      });

    try {
      expect((await send('wrong-token')).status).toBe(401);
      expect((await send('wrong-token')).status).toBe(401);
      const throttled = await send('wrong-token');
      expect(throttled.status).toBe(429);
      expect(throttled.retryAfter).toBeTruthy();
      expect((await send(token)).status).toBe(200);
      expect((await send('wrong-token')).status).toBe(429);
    } finally {
      agent.destroy();
    }
  });
});
