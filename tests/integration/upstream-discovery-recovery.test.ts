import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import {
  cleanupAllServers,
  getServerByName,
  reconnectServer,
} from '../../src/services/mcpService.js';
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

it('recovers a legacy Streamable HTTP server after tools/list loses its connection', async () => {
  const helper = new TestServerHelper();
  const downstream = new LegacyMcpClient({ name: 'discovery-test', version: '1' });
  const current = () => getServerByName('clock-upstream')!;
  let dropNextList = false;
  let statusAtDrop: ReturnType<typeof current>['status'] | undefined;
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'tools/list' && dropNextList) {
      dropNextList = false;
      statusAtDrop = current().status;
      req.socket.destroy();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'clock-fixture', version: '1' },
        capabilities: { tools: {} },
      },
      'tools/list': { tools: [{ name: 'clock', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'clock available' }] },
    };
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await delay(10);
    expect(predicate()).toBe(true);
  };
  const jitter = jest.spyOn(Math, 'random').mockReturnValue(0);
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { baseURL } = await helper.createTestServer({
      mcpServers: {
        'clock-upstream': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`,
          protocolNegotiation: 'legacy',
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      systemConfig: {
        routing: {
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'discovery-recovery-test-key',
        },
      },
    });
    await waitUntil(() => current()?.status === 'connected' && current().tools.length === 1);
    await downstream.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/clock-upstream`), {
        requestInit: { headers: { Authorization: 'Bearer discovery-recovery-test-key' } },
      }),
    );

    dropNextList = true;
    await reconnectServer('clock-upstream');
    const failedRuntime = current();
    await failedRuntime.connectingPromise;
    await waitUntil(() => statusAtDrop !== undefined);
    expect(failedRuntime.status).toBe('disconnected');
    expect(statusAtDrop).toBe('connecting');
    expect(failedRuntime.tools).toEqual([]);
    expect(failedRuntime.recovery?.nextAttemptAt).toBeGreaterThan(Date.now());

    await waitUntil(() => current() !== failedRuntime && current().status === 'connected', 8000);
    expect(current().recovery).toBeUndefined();
    await expect(downstream.callTool({ name: 'clock', arguments: {} })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'clock available' }],
    });
  } finally {
    jitter.mockRestore();
    await downstream.close();
    cleanupAllServers();
    for (const [id, context] of Object.entries(transports)) {
      await context.transport.close();
      delete transports[id];
    }
    await helper.closeTestServer();
    env.restore();
    await new Promise<void>((resolve) => {
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    });
  }
}, 20000);
