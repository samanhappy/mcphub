import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  cleanupAllServers,
  getServerByName,
  handleCallToolRequest,
} from '../../src/services/mcpService.js';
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

/** An SSE server that counts how often its tool ran, and can forget or replace its sessions. */
const createPaymentServer = () => {
  const streams = new Map<string, ServerResponse>();
  const initialized = new Set<string>();
  const runs: string[] = [];
  let connections = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      const id = String(++connections);
      streams.set(id, res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: endpoint\ndata: /messages?sessionId=${id}\n\n`);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const sessionId = new URL(req.url!, 'http://localhost').searchParams.get('sessionId')!;
    const stream = streams.get(sessionId);
    if (!stream) {
      res.writeHead(400).end('Unknown session');
      return;
    }
    res.writeHead(202).end('Accepted');
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) return;
    const answer = (reply: Record<string, unknown>) =>
      stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, ...reply })}\n\n`);
    if (method === 'initialize') initialized.add(sessionId);
    if (method === 'tools/call' && !initialized.has(sessionId)) {
      const message = 'Received request before initialization was complete';
      answer({ error: { code: -32602, message } });
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'payments', version: '1' },
        capabilities: { tools: {} },
      },
      'tools/list': { tools: [{ name: 'pay', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'paid' }] },
    };
    if (method === 'tools/call') {
      runs.push(params.arguments.order);
      await delay(params.arguments.takesMs ?? 0);
    }
    answer({ result: results[method] });
  });
  return {
    server,
    runs,
    connections: () => connections,
    forgetSessions: () => streams.clear(),
    /** What a client sees when its event stream reopens after a restart: a new session. */
    replaceSessions: () => {
      for (const [id, stream] of [...streams]) {
        streams.set(`${id}-new`, stream);
        stream.write(`event: endpoint\ndata: /messages?sessionId=${id}-new\n\n`);
      }
    },
  };
};

describe('tool calls on a real SSE upstream', () => {
  const helper = new TestServerHelper();
  let upstream: ReturnType<typeof createPaymentServer>;
  let env: jest.ReplaceProperty<typeof process.env>;

  const pay = (args: Record<string, unknown>) =>
    handleCallToolRequest(
      { params: { name: getServerByName('payments')!.tools[0].name, arguments: args } },
      { sessionId: 'sse-replay' },
    );

  beforeEach(async () => {
    env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
    upstream = createPaymentServer();
    upstream.server.listen(0, '127.0.0.1');
    await once(upstream.server, 'listening');
    await helper.createTestServer({
      mcpServers: {
        payments: {
          type: 'sse',
          url: `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}/sse`,
          options: { timeout: 500 },
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });
    const deadline = Date.now() + 5000;
    while (getServerByName('payments')?.tools.length !== 1 && Date.now() < deadline) {
      await delay(10);
    }
    expect(getServerByName('payments')?.status).toBe('connected');
  });

  afterEach(async () => {
    cleanupAllServers();
    await helper.closeTestServer();
    env.restore();
    upstream.server.closeAllConnections();
    await new Promise((resolve) => upstream.server.close(resolve));
  });

  it('runs a tool once when the call times out and keeps the shared connection', async () => {
    const slow = pay({ order: 'slow', takesMs: 1000 });
    await delay(300);
    const overlapping = pay({ order: 'overlapping', takesMs: 400 });

    expect((await slow).isError).toBe(true);
    expect(await overlapping).toMatchObject({ content: [{ type: 'text', text: 'paid' }] });
    expect(upstream.runs).toEqual(['slow', 'overlapping']);
    expect(upstream.connections()).toBe(1);
  });

  it('reconnects and runs the tool once when the upstream has forgotten the session', async () => {
    upstream.forgetSessions();

    expect(await pay({ order: 'first' })).toMatchObject({
      content: [{ type: 'text', text: 'paid' }],
    });
    expect(upstream.runs).toEqual(['first']);
    expect(upstream.connections()).toBe(2);
  });

  it('reconnects and runs the tool once when the new session was never initialized', async () => {
    upstream.replaceSessions();
    await delay(100);

    expect(await pay({ order: 'first' })).toMatchObject({
      content: [{ type: 'text', text: 'paid' }],
    });
    expect(upstream.runs).toEqual(['first']);
    expect(upstream.connections()).toBe(2);
  });
});
