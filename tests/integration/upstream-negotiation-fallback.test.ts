import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { cleanupAllServers, getServerByName } from '../../src/services/mcpService.js';
import { transports } from '../../src/services/sseService.js';
import { TestServerHelper } from '../utils/testServerHelper.js';

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('openid-client', () => ({
  discovery: jest.fn(),
  dynamicClientRegistration: jest.fn(),
  ClientSecretPost: jest.fn(),
  ClientSecretBasic: jest.fn(),
  None: jest.fn(),
}));

const tool = { name: 'ping', inputSchema: { type: 'object' } };

/**
 * An upstream that answers the `server/discover` probe with `probeStatus` and
 * only speaks the legacy handshake. SDK v2 treats a 5xx probe answer as a hard
 * connect error, so auto negotiation never converges without a fallback.
 */
const createProbeFailingUpstream = (probeStatus: number) => {
  const methods: string[] = [];
  const server: HttpServer = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(method);
    if (method === 'server/discover') {
      res.writeHead(probeStatus).end();
      return;
    }
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'probe-fixture', version: '1' },
        capabilities: { tools: {} },
      },
      'tools/list': { tools: [tool] },
      'tools/call': { content: [{ type: 'text', text: 'pong' }] },
    };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });
  return { server, methods };
};

const listen = async (server: HttpServer) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const close = (server: HttpServer) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(10);
  expect(predicate()).toBe(true);
};

const teardown = async (
  helper: TestServerHelper,
  upstream: HttpServer,
  env: { restore(): void },
) => {
  cleanupAllServers();
  for (const [id, context] of Object.entries(transports)) {
    await context.transport.close();
    delete transports[id];
  }
  await helper.closeTestServer();
  env.restore();
  await close(upstream);
};

it('falls back to the legacy handshake when auto negotiation fails on a 5xx probe', async () => {
  const helper = new TestServerHelper();
  const current = () => getServerByName('probe-500-upstream')!;
  const { server: upstream } = createProbeFailingUpstream(500);
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    const port = await listen(upstream);
    await helper.createTestServer({
      mcpServers: {
        'probe-500-upstream': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });

    await waitUntil(() => current()?.status === 'connected');
    expect(current().error).toBeNull();
    expect(current().client?.getProtocolEra?.()).toBe('legacy');
    expect(current().tools).toHaveLength(1);
    // The SDK closes the transport it probed, so the runtime must keep the one
    // that actually connected.
    expect(current().transport).toBe(current().client?.transport);
  } finally {
    await teardown(helper, upstream, env);
  }
}, 20000);

it('does not fall back to the legacy handshake when the probe is rejected with 401', async () => {
  const helper = new TestServerHelper();
  const current = () => getServerByName('probe-401-upstream');
  const { server: upstream, methods } = createProbeFailingUpstream(401);
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    const port = await listen(upstream);
    await helper.createTestServer({
      mcpServers: {
        'probe-401-upstream': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });

    await waitUntil(() => methods.includes('server/discover'));
    await delay(500);
    expect(current()?.status).not.toBe('connected');
    // An auth wall is not an era verdict: downgrading here would send credentials
    // to a server that only ever asked us to authenticate.
    expect(methods).not.toContain('initialize');
  } finally {
    await teardown(helper, upstream, env);
  }
}, 20000);

it('falls back to the legacy handshake for per-session isolated clients', async () => {
  const helper = new TestServerHelper();
  const { server: upstream } = createProbeFailingUpstream(500);
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  let caller: LegacyMcpClient | undefined;
  try {
    const port = await listen(upstream);
    const { baseURL } = await helper.createTestServer({
      mcpServers: {
        'probe-500-isolated': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${port}/mcp`,
          owner: 'admin',
          perSessionClient: true,
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      systemConfig: {
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'fallback-test-token',
        },
      },
    });

    // createTestServer can return before the upstream finishes its initial
    // discovery, and tools/list reads the shared snapshot; wait for the cached
    // tools so the isolated listing is not served an empty in-flight snapshot.
    await waitUntil(() => getServerByName('probe-500-isolated')?.status === 'connected');

    caller = new LegacyMcpClient({ name: 'fallback-downstream', version: '1' });
    await caller.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/probe-500-isolated`), {
        requestInit: { headers: { Authorization: 'Bearer fallback-test-token' } },
      }),
    );

    await expect(caller.listTools()).resolves.toMatchObject({ tools: [{ name: 'ping' }] });
    await expect(caller.callTool({ name: 'ping', arguments: {} })).resolves.toMatchObject({
      content: [{ text: 'pong' }],
    });
  } finally {
    await caller?.close();
    await teardown(helper, upstream, env);
  }
}, 20000);

it('prefers modern STDIO and initializes a fresh session when a legacy probe exits', async () => {
  const helper = new TestServerHelper();
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  const modern = `
    import { McpServer } from '@modelcontextprotocol/server';
    import { serveStdio } from '@modelcontextprotocol/server/stdio';
    serveStdio(() => new McpServer({ name: 'modern', version: '1' }));
  `;
  const legacy = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'server/discover') process.exit(1);
      if (method === 'initialize') console.log(JSON.stringify({
        jsonrpc: '2.0', id, result: {
          protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'old', version: '1' }
        }
      }));
    });
  `;
  try {
    await helper.createTestServer({
      mcpServers: {
        modern: {
          type: 'stdio',
          command: process.execPath,
          args: ['--input-type=module', '-e', modern],
        },
        old: { command: process.execPath, args: ['-e', legacy] },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });
    for (const [name, version] of [['modern', '2026-07-28'], ['old', '2025-11-25']]) {
      await waitUntil(() => getServerByName(name)?.status === 'connected');
      expect(getServerByName(name)?.client?.getNegotiatedProtocolVersion?.()).toBe(version);
    }
  } finally {
    cleanupAllServers();
    await helper.closeTestServer();
    env.restore();
  }
});
