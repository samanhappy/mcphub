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

it('connects a 2026-07-28 Streamable HTTP server whose resources/list and resources/read omit cache hints', async () => {
  const helper = new TestServerHelper();
  const downstream = new LegacyMcpClient({ name: 'ollaya-compat-test', version: '1' });
  const current = () => getServerByName('ollaya-upstream')!;
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      'server/discover': {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {}, resources: {} },
      },
      'tools/list': {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'public',
        tools: [{ name: 'list_models', inputSchema: { type: 'object' } }],
      },
      'tools/call': {
        resultType: 'complete',
        content: [{ type: 'text', text: 'laya:en' }],
      },
      // Mimics rmcp 3.4.1 hand-written list_resources / read_resource omitting ttlMs & cacheScope.
      'resources/list': {
        resultType: 'complete',
        resources: [
          {
            uri: 'ollaya://models',
            name: 'models',
            description: 'Installed models',
            mimeType: 'application/json',
          },
        ],
      },
      'resources/templates/list': {
        resultType: 'complete',
        resourceTemplates: [],
      },
      'resources/read': {
        resultType: 'complete',
        contents: [
          {
            uri: params?.uri ?? 'ollaya://models',
            mimeType: 'application/json',
            text: '{"models":["laya:en"]}',
          },
        ],
      },
    };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await delay(10);
    expect(predicate()).toBe(true);
  };
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { baseURL } = await helper.createTestServer({
      mcpServers: {
        'ollaya-upstream': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`,
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      systemConfig: {
        routing: {
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'ollaya-compat-test-key',
        },
      },
    });
    await waitUntil(() => current()?.status === 'connected');
    expect(current().client?.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(current().tools).toHaveLength(1);
    expect(current().resources).toHaveLength(1);

    await downstream.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/ollaya-upstream`), {
        requestInit: { headers: { Authorization: 'Bearer ollaya-compat-test-key' } },
      }),
    );

    await expect(downstream.callTool({ name: 'list_models', arguments: {} })).resolves.toMatchObject(
      { content: [{ type: 'text', text: 'laya:en' }] },
    );
    // Real downstream transport and routing, with injected upstream list
    // failures. No provider credentials or real mutations are involved.
    const client = current().client!;
    const discoveryError = Object.assign(new Error('private upstream detail'), { status: 503 });
    const listSpy = jest.spyOn(client, 'listTools');
    const callSpy = jest.spyOn(client, 'callTool');
    try {
      listSpy.mockRejectedValueOnce(discoveryError);
      await expect(
        downstream.callTool({ name: 'list_models', arguments: {} }),
      ).resolves.toMatchObject({ content: [{ type: 'text', text: 'laya:en' }] });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(callSpy).toHaveBeenCalledTimes(1);

      listSpy.mockClear();
      callSpy.mockClear();
      listSpy.mockRejectedValueOnce(discoveryError).mockRejectedValueOnce(discoveryError);
      await expect(
        downstream.callTool({ name: 'list_models', arguments: {} }),
      ).resolves.toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Upstream tool discovery failed (transient-http); no tool was invoked.' }],
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(callSpy).not.toHaveBeenCalled();

      listSpy.mockClear();
      listSpy.mockRejectedValueOnce(discoveryError).mockRejectedValueOnce(discoveryError);
      await expect(downstream.listTools()).rejects.toThrow('Upstream tool discovery failed');
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(callSpy).not.toHaveBeenCalled();

      listSpy.mockClear();
      listSpy.mockRejectedValueOnce(Object.assign(new Error('private authorization detail'), { status: 403 }));
      await expect(
        downstream.callTool({ name: 'list_models', arguments: {} }),
      ).resolves.toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Upstream tool discovery failed (authorization); no tool was invoked.' }],
      });
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(callSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
    await expect(
      downstream.callTool({ name: 'list_models', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'laya:en' }] });
    await expect(downstream.listResources()).resolves.toMatchObject({
      resources: [expect.objectContaining({ uri: 'ollaya://models', name: 'models' })],
    });
    await expect(downstream.readResource({ uri: 'ollaya://models' })).resolves.toMatchObject({
      contents: [
        expect.objectContaining({ uri: 'ollaya://models', text: '{"models":["laya:en"]}' }),
      ],
    });
  } finally {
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

it('keeps tools routable when secondary resources/list fails with a deterministic schema error', async () => {
  const helper = new TestServerHelper();
  const downstream = new LegacyMcpClient({ name: 'partial-schema-test', version: '1' });
  const current = () => getServerByName('schema-partial')!;
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (method === 'prompts/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'schema-partial', version: '1' },
        capabilities: { tools: {}, prompts: {}, resources: {} },
      },
      'tools/list': { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'pong' }] },
      // Deterministic schema violation: resources must be an array.
      'resources/list': { resources: 'invalid' },
      'resources/templates/list': { resourceTemplates: [] },
    };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await delay(10);
    expect(predicate()).toBe(true);
  };
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { baseURL } = await helper.createTestServer({
      mcpServers: {
        'schema-partial': {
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
          bearerAuthKey: 'partial-schema-test-key',
        },
      },
    });
    await waitUntil(() => current()?.status === 'connected');
    expect(current().tools).toHaveLength(1);
    expect(current().prompts).toEqual([]);
    expect(current().resources).toEqual([]);
    expect(current().recovery).toBeUndefined();

    await downstream.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/schema-partial`), {
        requestInit: { headers: { Authorization: 'Bearer partial-schema-test-key' } },
      }),
    );
    await expect(downstream.callTool({ name: 'ping', arguments: {} })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });
  } finally {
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

it('clears partial caches and recovers when resources/list drops transiently after tools/list succeeds', async () => {
  const helper = new TestServerHelper();
  const downstream = new LegacyMcpClient({ name: 'transient-partial-test', version: '1' });
  const current = () => getServerByName('flaky-resources')!;
  let dropNextResourcesList = false;
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'resources/list' && dropNextResourcesList) {
      dropNextResourcesList = false;
      req.socket.destroy();
      return;
    }
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'flaky-resources', version: '1' },
        capabilities: { tools: {}, resources: {} },
      },
      'tools/list': { tools: [{ name: 'run', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ran' }] },
      'resources/list': { resources: [{ uri: 'test://doc', name: 'doc' }] },
      'resources/templates/list': { resourceTemplates: [] },
    };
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
        'flaky-resources': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`,
          protocolNegotiation: 'legacy',
          owner: 'admin',
        },
      },
      groups: [{ id: 'g1', name: 'team', servers: ['flaky-resources'], owner: 'admin' }],
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      systemConfig: {
        routing: {
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'transient-partial-test-key',
        },
      },
    });
    await waitUntil(() => current()?.status === 'connected' && current().tools.length === 1);
    await downstream.connect(
      new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/team`), {
        requestInit: { headers: { Authorization: 'Bearer transient-partial-test-key' } },
      }),
    );

    dropNextResourcesList = true;
    await reconnectServer('flaky-resources');
    const failedRuntime = current();
    await failedRuntime.connectingPromise;
    expect(failedRuntime.status).toBe('disconnected');
    // Partial tool cache must not leak into tools/list while the server is disconnected.
    expect(failedRuntime.tools).toEqual([]);
    expect((await downstream.listTools()).tools).toEqual([]);
    expect(failedRuntime.recovery?.nextAttemptAt).toBeGreaterThan(Date.now());

    await waitUntil(() => current() !== failedRuntime && current().status === 'connected', 8000);
    expect(current().tools).toHaveLength(1);
    expect(current().resources).toHaveLength(1);
    await expect(
      downstream.callTool({ name: 'flaky-resources-run', arguments: {} }),
    ).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ran' }],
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

it('marks a resources-only server disconnected when resources/list fails with a deterministic schema error', async () => {
  const helper = new TestServerHelper();
  const current = () => getServerByName('resources-only-bad')!;
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'resources-only-bad', version: '1' },
        capabilities: { resources: {} },
      },
      'resources/list': { resources: 'invalid' },
      'resources/templates/list': { resourceTemplates: [] },
    };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
  });

  const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await delay(10);
    expect(predicate()).toBe(true);
  };
  const env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    await helper.createTestServer({
      mcpServers: {
        'resources-only-bad': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`,
          protocolNegotiation: 'legacy',
          owner: 'admin',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    });
    await waitUntil(() => current()?.status === 'disconnected');
    await current().connectingPromise;
    expect(current().status).toBe('disconnected');
    expect(current().error).toContain('Failed to list data');
  } finally {
    cleanupAllServers();
    await helper.closeTestServer();
    env.restore();
    await new Promise<void>((resolve) => {
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    });
  }
}, 20000);
