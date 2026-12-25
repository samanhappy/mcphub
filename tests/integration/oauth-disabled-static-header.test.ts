import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanupAllServers, getServerByName } from '../../src/services/mcpService.js';
import { transports } from '../../src/services/sseService.js';
import { TestServerHelper } from '../utils/testServerHelper.js';

jest.mock('openid-client', () => ({
  discovery: jest.fn(),
  dynamicClientRegistration: jest.fn(),
  ClientSecretPost: jest.fn(),
  ClientSecretBasic: jest.fn(),
  None: jest.fn(),
}));

const listen = async (server: HttpServer) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const close = (server: HttpServer) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

const waitUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(10);
  expect(predicate()).toBe(true);
};

/**
 * Reproduces #1971: an upstream MCP server that authenticates with a static
 * non-Authorization header (`x-api-key`), rejects requests carrying an
 * `Authorization` header with 401, and serves an SPA HTML fallback (`200 OK`
 * with `<!doctype html>`) on unknown paths including `/.well-known/*`.
 */
it('connects with a static x-api-key header without touching /.well-known/* when oauth.enabled is false (#1971)', async () => {
  const seenPaths: string[] = [];
  const upstream: HttpServer = createServer(async (req, res) => {
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    seenPaths.push(reqPath);

    if (reqPath !== '/api/v2/mcp') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA</body></html>');
      return;
    }

    if (req.headers.authorization || req.headers['x-api-key'] !== 'tdarr-secret') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());

    if (method === 'server/discover') {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
      return;
    }

    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }

    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'tdarr-fixture', version: '3.0.0' },
        capabilities: { tools: {} },
      },
      'tools/list': {
        tools: [{ name: 'tdarr_status', inputSchema: { type: 'object' } }],
      },
    };

    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });

  const helper = new TestServerHelper();
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });

  try {
    const port = await listen(upstream);
    await helper.createTestServer({
      mcpServers: {
        tdarr: {
          type: 'streamable-http',
          url: `http://127.0.0.1:${port}/api/v2/mcp`,
          headers: { 'x-api-key': 'tdarr-secret' },
          oauth: { enabled: false },
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });

    await waitUntil(() => getServerByName('tdarr')?.status === 'connected');
    expect(getServerByName('tdarr')?.error).toBeNull();
    expect(getServerByName('tdarr')?.tools.map((t) => t.name)).toEqual(['tdarr-tdarr_status']);
    expect(seenPaths.some((p) => p.includes('.well-known'))).toBe(false);
  } finally {
    cleanupAllServers();
    for (const [id, context] of Object.entries(transports)) {
      await context.transport.close();
      delete transports[id];
    }
    await helper.closeTestServer();
    env.restore();
    await close(upstream);
  }
});
