import { InMemoryTransport, Server as UpstreamServer } from '@modelcontextprotocol/server';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
// Mock openid-client before importing services
jest.mock('openid-client', () => ({
  discovery: jest.fn(),
  dynamicClientRegistration: jest.fn(),
  ClientSecretPost: jest.fn(() => jest.fn()),
  ClientSecretBasic: jest.fn(() => jest.fn()),
  None: jest.fn(() => jest.fn()),
  calculatePKCECodeChallenge: jest.fn(),
  randomPKCECodeVerifier: jest.fn(),
  buildAuthorizationUrl: jest.fn(),
  authorizationCodeGrant: jest.fn(),
  refreshTokenGrant: jest.fn(),
}));

// Keep the real OAuth bearer module and only substitute the token resolver so a
// test can control which protected-resource URI is accepted. The mock instance
// is published on globalThis because jest.mock factories are hoisted above the
// module-level bindings they would otherwise close over.
jest.mock('../../src/utils/oauthBearer.js', () => {
  const actual = jest.requireActual('../../src/utils/oauthBearer.js');
  const resolveOAuthUserFromToken = jest.fn(async () => null);
  (globalThis as Record<string, unknown>).__resolveOAuthUserFromTokenMock =
    resolveOAuthUserFromToken;
  return { ...actual, resolveOAuthUserFromToken };
});

import { Server } from 'http';
import { AppServer } from '../../src/server.js';
// Keep an independent v1 client to verify the v2 server's wire compatibility.
import { Client } from '@modelcontextprotocol/sdk-v1/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk-v1/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk-v1/client/streamableHttp.js';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { TestServerHelper } from '../utils/testServerHelper.js';
import * as mockSettings from '../utils/mockSettings.js';
import {
  broadcastToolListChanged,
  broadcastPromptListChanged,
  broadcastResourceListChanged,
  cleanupAllServers,
  deleteMcpServer,
  getServerByName,
  updateServerToolsCache,
} from '../../src/services/mcpService.js';
import type { ServerInfo } from '../../src/types/index.js';
import {
  closeModernMcpHandler,
  sweepIdleHttpSessions,
  transports,
} from '../../src/services/sseService.js';
import { MCP_APPS_CAPABILITIES } from '../../src/utils/mcpApps.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { getSystemConfigDao, getBearerKeyDao, getGroupDao } from '../../src/dao/index.js';
import { bearerKeyMatches } from '../../src/utils/bearerKeyToken.js';

describe('Real Client Transport Integration Tests', () => {
  let _appServer: AppServer;
  let httpServer: Server;
  let baseURL: string;
  let testServerHelper: TestServerHelper;

  beforeAll(async () => {
    const settings = mockSettings.createMockSettings({
      users: ['testuser', 'state-alice', 'state-bob'].map((username) => ({
        username,
        password: 'unused',
        isAdmin: false,
      })),
      bearerKeys: [
        {
          id: 'system',
          name: 'system',
          token: 'test-auth-token-123',
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
        ...['alice', 'alice-second', 'bob'].map((name) => ({
          id: name,
          name,
          token: `state-${name}-token`,
          kind: 'user' as const,
          owner: name === 'bob' ? 'state-bob' : 'state-alice',
          enabled: true,
          accessType: 'all' as const,
        })),
      ],
      systemConfig: {
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-auth-token-123',
        },
        enableSessionRebuild: true,
      },
    });
    testServerHelper = new TestServerHelper();
    const result = await testServerHelper.createTestServer(settings);

    _appServer = result.appServer;
    httpServer = result.httpServer;
    baseURL = result.baseURL;

    // AppServer initializes upstreams asynchronously; wait for discovery to finish before tests replace the fixture.
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const info = getServerByName('test-server-1');
      if (info?.status === 'connected' && info.tools?.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(getServerByName('test-server-1')?.status).toBe('connected');
    expect(getServerByName('test-server-1')?.tools?.length).toBeGreaterThan(0);
  }, 60000);

  afterAll(async () => {
    // Clean up all MCP server connections first
    cleanupAllServers();

    // Close the test server properly using the helper
    if (testServerHelper) {
      await testServerHelper.closeTestServer();
    } else if (httpServer) {
      // Fallback to direct close if helper is not available
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }

    // Wait a bit to ensure all async operations complete
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  it('applies the ambiguous legacy route policy to MCP, SSE, smart routing and OpenAPI', async () => {
    const dao = getSystemConfigDao();
    const config = await dao.get();
    const groups = getGroupDao();
    const group = await groups.create({
      name: 'test-server-1',
      visibility: 'public',
      owner: 'admin',
      servers: [{ name: 'test-server-1', tools: [] }],
    });
    const headers = { Authorization: 'Bearer state-alice-token' };
    const spec = (key: string) => fetch(`${baseURL}/openapi/${key}/openapi.json`, { headers });
    const expectDenied = async () => {
      for (const route of ['mcp', 'sse', 'mcp/$smart']) {
        const response = await fetch(`${baseURL}/${route}/${group.name}`, {
          headers: { ...headers, Accept: 'text/event-stream' },
        });
        await response.body?.cancel();
        expect(response.status).toBe(403);
      }
      expect((await spec(group.name)).status).toBe(403);
      expect((await spec(group.id)).status).toBe(200);
    };
    const spy = jest.spyOn(dao, 'get');
    try {
      await expectDenied();
      const routing = { ...config.routing, groupServerNameConflict: 'prefer-group' as const };
      spy.mockResolvedValue({ ...config, routing });
      const response = await spec(group.name);
      expect(response.status).toBe(200);
      expect((await response.json()).paths).toEqual({});
      const options = { requestInit: { headers } };
      for (const transport of [
        new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/${group.name}`), options),
        new SSEClientTransport(new URL(`${baseURL}/sse/${group.name}`), options),
      ]) {
        const client = new Client({ name: 'collision', version: '1.0' });
        try {
          await client.connect(transport);
          // The upstream has tools, but this group publishes none.
          expect((await client.listTools()).tools).toEqual([]);
        } finally {
          await client.close();
        }
      }
      spy.mockResolvedValue({ ...config, routing: { ...routing, enableGroupNameRoute: false } });
      await expectDenied();
    } finally {
      spy.mockRestore();
      await groups.delete(group.id);
    }
  });

  describe('SSE Client Transport Tests', () => {
    it('should connect using real SSEClientTransport', async () => {
      const sseUrl = new URL(`${baseURL}/sse`);
      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };

      const transport = new SSEClientTransport(sseUrl, options);

      const client = new Client(
        {
          name: 'real-sse-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;
        console.log('SSE Client connected successfully');

        // Test list tools
        const tools = await client.listTools({});
        console.log('Available tools (SSE):', JSON.stringify(tools, null, 2));

        await client.close();
        console.log('SSE Client closed successfully');
      } catch (err) {
        error = err;
        console.error('SSE Client test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it('should connect using real SSEClientTransport with group', async () => {
      const testGroup = 'integration-test-group';
      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };
      const sseUrl = new URL(`${baseURL}/sse/${testGroup}`);

      const transport = new SSEClientTransport(sseUrl, options);

      const client = new Client(
        {
          name: 'real-sse-group-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;

        console.log(`SSE Client with group ${testGroup} connected successfully`);

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (SSE with group):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('SSE Client with group test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it('should connect using real SSEClientTransport with single server', async () => {
      const testServer = 'test-server-1';
      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };
      const sseUrl = new URL(`${baseURL}/sse/${testServer}`);

      const transport = new SSEClientTransport(sseUrl, options);

      const client = new Client(
        {
          name: 'real-sse-server-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;

        console.log(`SSE Client with server ${testServer} connected successfully`);

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (SSE with server):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('SSE Client with server test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);
  });

  it('migrates SSE route scopes to legacy HTTP without upgrading protocol or sharing sessions', async () => {
    const info = getServerByName('test-server-1')!;
    const visibility = info.visibility;
    info.visibility = 'public';
    try {
      for (const suffix of ['', '/integration-test-group', '/test-server-1']) {
        for (const prefix of ['', '/testuser']) {
          const options = {
            requestInit: { headers: { Authorization: 'Bearer test-auth-token-123' } },
          };
          const sse = new Client({ name: 'migration-sse', version: '1.0.0' });
          const http = new Client({ name: 'migration-http', version: '1.0.0' });
          const httpTransport = new StreamableHTTPClientTransport(
            new URL(`${baseURL}${prefix}/mcp${suffix}`),
            options,
          );
          try {
            await sse.connect(
              new SSEClientTransport(new URL(`${baseURL}${prefix}/sse${suffix}`), options),
            );
            const before = await sse.listTools();
            const sseSessions = new Set(Object.keys(transports));
            expect(before.tools.length).toBeGreaterThan(0);
            await http.connect(httpTransport);
            expect((await http.listTools()).tools).toEqual(before.tools);
            expect(httpTransport.sessionId).toBeDefined();
            expect(sseSessions.has(httpTransport.sessionId!)).toBe(false);
            expect(httpTransport.protocolVersion).toBe('2025-11-25');
          } finally {
            await Promise.all([sse.close(), http.close()]);
          }
        }
      }
    } finally {
      info.visibility = visibility;
    }
  }, 60000);

  describe('MCP 2026-07-28 Dual-stack Tests', () => {
    it('rejects invalid modern protocol metadata before upstream dispatch or legacy session creation', async () => {
      const info = getServerByName('test-server-1')!;
      const original = { tools: info.tools, openApiClient: info.openApiClient };
      const call = jest.fn(async () => ({ accepted: true }));
      info.tools = [{ name: 'test-server-1-protocol-check', inputSchema: { type: 'object' } }];
      info.openApiClient = { callTool: call } as unknown as ServerInfo['openApiClient'];
      const sessions = Object.keys(transports).sort();
      const versionKey = 'io.modelcontextprotocol/protocolVersion';
      const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
      const cases = [
        { header: '', meta: { [versionKey]: '2099-01-01', [capabilitiesKey]: {} } },
        { header: '', meta: { [versionKey]: 2026, [capabilitiesKey]: {} } },
        { header: '2099-01-01', meta: { [versionKey]: '2099-01-01', [capabilitiesKey]: {} } },
        { header: '2026-07-28', meta: { [versionKey]: '2025-11-25', [capabilitiesKey]: {} } },
        { header: '2025-11-25', meta: { [versionKey]: '2026-07-28', [capabilitiesKey]: {} } },
        { header: '2026-07-28', meta: {} },
        { header: '2026-07-28', meta: { [versionKey]: 2026, [capabilitiesKey]: {} } },
        {
          header: '2026-07-28',
          meta: { [versionKey]: '2026-07-28', [capabilitiesKey]: 'invalid' },
        },
      ];
      try {
        for (const { header, meta, valid } of [
          ...cases.map((entry) => ({ ...entry, valid: false })),
          {
            header: '2026-07-28',
            meta: { [versionKey]: '2026-07-28', [capabilitiesKey]: {} },
            valid: true,
          },
        ]) {
          const response = await fetch(`${baseURL}/mcp/test-server-1`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer test-auth-token-123',
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              ...(header ? { 'MCP-Protocol-Version': header } : {}),
              'Mcp-Method': 'tools/call',
              'Mcp-Name': 'protocol-check',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'protocol-check', arguments: { timezone: 'UTC' }, _meta: meta },
            }),
          });
          expect({ header, meta, status: response.status }).toMatchObject({
            status: valid ? 200 : 400,
          });
          expect(response.headers.get('mcp-session-id')).toBeNull();
          if (valid) {
            expect((await response.json()).result.isError).not.toBe(true);
            expect(call).toHaveBeenCalledTimes(1);
          } else {
            expect((await response.json()).error).toBeDefined();
            expect(call).not.toHaveBeenCalled();
          }
          expect(Object.keys(transports).every((id) => sessions.includes(id))).toBe(true);
        }
      } finally {
        Object.assign(info, original);
      }
    });

    it('ignores legacy session scope when authorizing modern global routing', async () => {
      const transport = new StreamableHTTPClientTransport(
        new URL(`${baseURL}/mcp/integration-test-group`),
        { requestInit: { headers: { Authorization: 'Bearer test-auth-token-123' } } },
      );
      const client = new Client({ name: 'legacy-route-boundary', version: '1.0.0' });
      const dao = getSystemConfigDao();
      const systemConfig = await dao.get();
      let configSpy: jest.SpyInstance | undefined;
      try {
        await client.connect(transport);
        expect(transport.sessionId).toBeDefined();
        configSpy = jest.spyOn(dao, 'get');
        for (const enableGlobalRoute of [false, true]) {
          configSpy.mockResolvedValue({
            ...systemConfig,
            routing: { ...systemConfig?.routing, enableGlobalRoute },
          });
          for (const sessionSource of ['none', 'header', 'query']) {
            const response = await fetch(
              `${baseURL}/mcp${sessionSource === 'query' ? `?sessionId=${transport.sessionId}` : ''}`,
              {
                method: 'POST',
                headers: {
                  Authorization: 'Bearer test-auth-token-123',
                  'Content-Type': 'application/json',
                  Accept: 'application/json, text/event-stream',
                  'MCP-Protocol-Version': '2026-07-28',
                  'Mcp-Method': 'tools/list',
                  ...(sessionSource === 'header' ? { 'Mcp-Session-Id': transport.sessionId! } : {}),
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/list',
                  params: {
                    _meta: {
                      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                      'io.modelcontextprotocol/clientCapabilities': {},
                    },
                  },
                }),
              },
            );
            expect({ source: sessionSource, status: response.status }).toEqual({
              source: sessionSource,
              status: enableGlobalRoute ? 200 : 403,
            });
            if (enableGlobalRoute) {
              expect((await response.json()).result.tools).toBeDefined();
            } else {
              expect(await response.text()).toContain('Global routes are disabled');
            }
          }
        }
      } finally {
        configSpy?.mockRestore();
        await client.close();
      }
    });

    it('validates routing headers before dispatch and preserves route and auth boundaries', async () => {
      const info = getServerByName('test-server-1')!;
      const original = {
        tools: info.tools,
        openApiClient: info.openApiClient,
        status: info.status,
      };
      const call = jest.fn(async () => ({ ok: true }));
      info.status = 'connected';
      info.tools = [{ name: 'test-server-1-header-test', inputSchema: { type: 'object' } }];
      info.openApiClient = { callTool: call } as unknown as ServerInfo['openApiClient'];
      const sessionsBefore = new Set(Object.keys(transports));
      const send = (route: string, name: string, headers: Record<string, string>) =>
        fetch(`${baseURL}${route}`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-auth-token-123',
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            ...headers,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name,
              arguments: {},
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        });
      try {
        for (const [route, name] of [
          ['/mcp', 'test-server-1-header-test'],
          ['/mcp/integration-test-group', 'test-server-1-header-test'],
          ['/mcp/test-server-1', 'header-test'],
        ]) {
          const response = await send(route, name, {
            'Mcp-Method': 'tools/call',
            'Mcp-Name': name,
          });
          expect(response.status).toBe(200);
          expect((await response.json()).result.isError).not.toBe(true);
        }
        const name = 'test-server-1-header-test';
        const encoded = await send('/mcp', name, {
          'mcp-method': 'tools/call',
          'mcp-name': `=?base64?${Buffer.from(name).toString('base64')}?=`,
        });
        expect(encoded.status).toBe(200);
        expect((await encoded.json()).result.isError).not.toBe(true);
        expect(call).toHaveBeenCalledTimes(4);
        for (const headers of [
          { 'Mcp-Name': name },
          { 'Mcp-Method': 'tools/call' },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': name },
          { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'other-tool' },
          { 'Mcp-Method': 'tools/call', 'Mcp-Name': '=?base64?!!!?=' },
        ]) {
          const response = await send('/mcp', name, headers as Record<string, string>);
          expect(response.status).toBe(400);
          expect((await response.json()).error.code).toBe(-32020);
          expect(call).toHaveBeenCalledTimes(4);
        }
        const denied = await send('/mcp', name, {
          'Mcp-Method': 'tools/call',
          'Mcp-Name': name,
          Authorization: 'Bearer invalid-key',
        });
        expect(denied.status).toBe(401);
        expect(call).toHaveBeenCalledTimes(4);
        expect(Object.keys(transports).every((id) => sessionsBefore.has(id))).toBe(true);
      } finally {
        Object.assign(info, original);
      }
    });

    it('binds explicit application state to authenticated routes without downstream sessions', async () => {
      const info = getServerByName('test-server-1')!;
      const original = {
        visibility: info.visibility,
        tools: info.tools,
        config: info.config,
        openApiClient: info.openApiClient,
        status: info.status,
      };
      const call = jest.fn(async (_name, _args, _headers, _raw, id) => ({
        state: id,
        user: UserContextService.getInstance().getCurrentUser()?.username,
      }));
      const clear = jest.fn();
      info.status = 'connected';
      info.visibility = 'public';
      info.tools = [{ name: 'test-server-1-stateful', inputSchema: { type: 'object' } }];
      info.config = {
        ...info.config,
        visibility: 'public',
        openapi: { ...info.config?.openapi, cookieSession: true },
      } as ServerInfo['config'];
      info.openApiClient = {
        callTool: call,
        clearSessionCookies: clear,
      } as unknown as ServerInfo['openApiClient'];
      const sessionIdsBefore = new Set(Object.keys(transports));
      const clients: ModernClient[] = [];
      const connect = async (route: string, handle?: string, token = 'test-auth-token-123') => {
        const client = new ModernClient(
          { name: 'state-test', version: '1.0.0' },
          { versionNegotiation: { mode: 'auto' } },
        );
        clients.push(client);
        await client.connect(
          new ModernStreamableHTTPClientTransport(new URL(`${baseURL}${route}`), {
            requestInit: {
              headers: {
                Authorization: `Bearer ${token}`,
                ...(handle ? { 'X-MCPHub-State-Id': handle } : {}),
              },
            },
          }),
        );
        return client;
      };
      try {
        const handle = '65b523af-e4d0-4d99-8e06-461a62a14967';
        const a = await connect('/mcp', handle);
        const b = await connect('/mcp', handle);
        const c = await connect('/mcp/test-server-1', handle);
        for (const client of [a, b]) {
          expect(
            (await client.callTool({ name: 'test-server-1-stateful', arguments: {} })).isError,
          ).not.toBe(true);
        }
        expect(call).toHaveBeenCalledTimes(2);
        expect(call.mock.calls[0][4]).toBe(call.mock.calls[1][4]);
        expect((await c.callTool({ name: 'stateful', arguments: {} })).isError).not.toBe(true);
        expect(call).toHaveBeenCalledTimes(3);
        expect(call.mock.calls[2][4]).not.toBe(call.mock.calls[0][4]);
        const userStates: string[] = [];
        for (const [token, username] of [
          ['state-alice-token', 'state-alice'],
          ['state-alice-second-token', 'state-alice'],
          ['state-bob-token', 'state-bob'],
        ]) {
          const userClient = await connect('/mcp/test-server-1', handle, token);
          const first = await userClient.callTool({ name: 'stateful', arguments: {} });
          const second = await userClient.callTool({ name: 'stateful', arguments: {} });
          expect(first.isError).not.toBe(true);
          expect(second.isError).not.toBe(true);
          const identity = JSON.parse((first.content[0] as { text: string }).text);
          expect(identity.user).toBe(username);
          expect(JSON.parse((second.content[0] as { text: string }).text).state).toBe(
            identity.state,
          );
          userStates.push(identity.state);
        }
        expect(new Set([...userStates, call.mock.calls[0][4], call.mock.calls[2][4]]).size).toBe(5);
        const callsBeforeDenied = call.mock.calls.length;
        const denied = await fetch(`${baseURL}/state-bob/mcp/test-server-1`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer state-alice-token',
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'stateful',
            'X-MCPHub-State-Id': handle,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'stateful',
              arguments: {},
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        });
        expect(denied.status).toBe(403);
        expect(denied.headers.get('mcp-session-id')).toBeNull();
        await denied.text();
        expect(call).toHaveBeenCalledTimes(callsBeforeDenied);
        const missing = await connect('/mcp');
        expect(
          (await missing.callTool({ name: 'test-server-1-stateful', arguments: {} })).isError,
        ).toBe(true);
        expect(call).toHaveBeenCalledTimes(callsBeforeDenied);
        expect(Object.keys(transports).every((id) => sessionIdsBefore.has(id))).toBe(true);
      } finally {
        await Promise.all(clients.map((client) => client.close()));
        Object.assign(info, original);
      }
    }, 60000);

    it('uses authenticated OpenAI conversation metadata as fallback state for modern stateful tools', async () => {
      const info = getServerByName('test-server-1')!;
      const original = {
        visibility: info.visibility,
        tools: info.tools,
        config: info.config,
        openApiClient: info.openApiClient,
        status: info.status,
      };
      const call = jest.fn(async (_name, _args, _headers, _raw, id) => ({ state: id }));
      const sessionIdsBefore = new Set(Object.keys(transports));
      const clients: ModernClient[] = [];
      const connect = async (token = 'test-auth-token-123') => {
        const client = new ModernClient(
          { name: 'openai-mcp (Codex)', version: '1.0.0' },
          { versionNegotiation: { mode: 'auto' } },
        );
        clients.push(client);
        await client.connect(
          new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        return client;
      };
      const callWithSession = (client: ModernClient, session: string) =>
        client.callTool({
          name: 'test-server-1-stateful',
          arguments: {},
          _meta: { 'openai/session': session },
        });

      try {
        const a = await connect();
        const b = await connect();
        const c = await connect();
        info.status = 'connected';
        info.visibility = 'public';
        info.tools = [{ name: 'test-server-1-stateful', inputSchema: { type: 'object' } }];
        info.config = {
          ...info.config,
          visibility: 'public',
          openapi: { ...info.config?.openapi, cookieSession: true },
        } as ServerInfo['config'];
        info.openApiClient = {
          callTool: call,
          clearSessionCookies: jest.fn(),
        } as unknown as ServerInfo['openApiClient'];

        const first = await callWithSession(a, 'v1/work-session-A');
        const second = await callWithSession(b, 'v1/work-session-A');
        const third = await callWithSession(c, 'v1/work-session-B');
        expect(first.isError).not.toBe(true);
        expect(second.isError).not.toBe(true);
        expect(third.isError).not.toBe(true);
        expect(call).toHaveBeenCalledTimes(3);
        expect(call.mock.calls[0][4]).toBe(call.mock.calls[1][4]);
        expect(call.mock.calls[2][4]).not.toBe(call.mock.calls[0][4]);
        expect(call.mock.calls[0][4]).toMatch(/:openai:[0-9a-f]{64}$/);
        expect(call.mock.calls[0][4]).not.toContain('work-session-A');
        expect(Object.keys(transports).every((id) => sessionIdsBefore.has(id))).toBe(true);
      } finally {
        await Promise.all(clients.map((client) => client.close()));
        Object.assign(info, original);
      }
    }, 60000);

    it('advertises private positive list TTLs from real upstream envelopes without renewing discovery age', async () => {
      const info = getServerByName('test-server-1')!;
      const original = { client: info.client, tools: info.tools, visibility: info.visibility };
      const upstream = new UpstreamServer(
        { name: 'ttl-upstream', version: '1' },
        {
          supportedProtocolVersions: ['2025-11-25'],
          capabilities: { tools: {}, resources: {} },
        },
      );
      const listTools = jest.fn(async () => ({
        tools: [{ name: 'positive-list', inputSchema: { type: 'object' } }],
        ttlMs: 60000,
        cacheScope: 'public' as const,
      }));
      upstream.setRequestHandler('tools/list', listTools);
      upstream.setRequestHandler('resources/templates/list', async () => ({
        resourceTemplates: [{ name: 'Template', uriTemplate: 'test://{id}' }],
        ttlMs: 60000,
      }));
      const client = new LegacyMcpClient({ name: 'ttl-client', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const now = performance.now();
      const time = jest.spyOn(performance, 'now').mockReturnValue(now);
      const sessions = new Set(Object.keys(transports));
      const send = async (method: string, token = 'test-auth-token-123') => {
        const response = await fetch(`${baseURL}/mcp/test-server-1`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': method,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: {
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('mcp-session-id')).toBeNull();
        return (await response.json()).result;
      };
      try {
        await upstream.connect(serverTransport);
        await client.connect(clientTransport);
        info.client = client;
        info.visibility = 'public';
        const { tools } = await client.listTools({});
        updateServerToolsCache(info, tools);
        expect(await send('tools/list')).toMatchObject({ ttlMs: 5000, cacheScope: 'private' });
        expect(await send('resources/templates/list')).toMatchObject({
          ttlMs: 5000,
          cacheScope: 'private',
        });
        for (const token of ['state-alice-token', 'state-bob-token']) {
          expect(await send('tools/list', token)).toMatchObject({
            ttlMs: 5000,
            cacheScope: 'private',
          });
        }
        time.mockReturnValue(now + 59000);
        expect(await send('tools/list')).toMatchObject({ ttlMs: 1000, cacheScope: 'private' });
        time.mockReturnValue(now + 60001);
        expect(await send('tools/list')).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
        expect(listTools).toHaveBeenCalledTimes(1);
        expect(Object.keys(transports).every((id) => sessions.has(id))).toBe(true);
      } finally {
        time.mockRestore();
        Object.assign(info, original);
        await client.close();
        await upstream.close();
      }
    });

    it('restricts upstream resource cache hints on the modern HTTP wire', async () => {
      const info = getServerByName('test-server-1')!;
      const resources = info.resources;
      info.resources = [{ uri: 'test://cache-hints', name: 'Cache hints' }];
      const read = jest.spyOn(info.client!, 'readResource').mockResolvedValue({
        contents: [{ uri: 'test://cache-hints', text: 'resource' }],
        ttlMs: 60000,
        cacheScope: 'public',
        _meta: { trace: 'preserved' },
      });
      try {
        const response = await fetch(`${baseURL}/mcp/test-server-1`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-auth-token-123',
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'resources/read',
            'Mcp-Name': 'test://cache-hints',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'resources/read',
            params: {
              uri: 'test://cache-hints',
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        });
        expect(response.status).toBe(200);
        const { result } = await response.json();
        expect(result.cacheScope).toBe('private');
        expect(result.ttlMs).toBeGreaterThan(0);
        expect(result.ttlMs).toBeLessThanOrEqual(60000);
        expect(result.contents).toEqual([{ uri: 'test://cache-hints', text: 'resource' }]);
        expect(result._meta).toMatchObject({ trace: 'preserved' });
        expect(read).toHaveBeenCalledWith({ uri: 'test://cache-hints' }, { cacheMode: 'bypass' });
      } finally {
        read.mockRestore();
        info.resources = resources;
      }
    });

    it('evaluates MCP Apps capabilities independently on each modern HTTP request', async () => {
      const info = getServerByName('test-server-1')!;
      const tools = info.tools;
      info.tools = [
        {
          name: 'test-server-1-app-public',
          description: 'Public',
          inputSchema: { type: 'object' },
          _meta: { ui: { resourceUri: 'ui://test/app' } },
        },
        {
          name: 'test-server-1-app-only',
          description: 'App only',
          inputSchema: { type: 'object' },
          _meta: { ui: { resourceUri: 'ui://test/app', visibility: ['app'] } },
        },
      ];
      try {
        // Revisit the ordinary capability set after the Apps request to catch leakage.
        for (const capabilities of [{}, MCP_APPS_CAPABILITIES, {}]) {
          const response = await fetch(`${baseURL}/mcp/test-server-1`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer test-auth-token-123',
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'MCP-Protocol-Version': '2026-07-28',
              'Mcp-Method': 'tools/list',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/list',
              params: {
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientCapabilities': capabilities,
                },
              },
            }),
          });
          expect(response.status).toBe(200);
          const { result } = await response.json();
          const enabled = capabilities === MCP_APPS_CAPABILITIES;
          expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(
            enabled ? ['app-public', 'app-only'] : ['app-public'],
          );
          if (enabled) expect(result.tools[0]._meta.ui.resourceUri).toBe('ui://test/app');
          else expect(result.tools[0]._meta?.ui).toBeUndefined();
        }
      } finally {
        info.tools = tools;
      }
    });

    it.each([
      ['tools', broadcastToolListChanged],
      ['prompts', broadcastPromptListChanged],
      ['resources', broadcastResourceListChanged],
    ] as const)('notifies an already-connected modern %s subscriber', async (kind, broadcast) => {
      const client = new ModernClient(
        { name: 'list-change-test', version: '1' },
        { versionNegotiation: { mode: 'auto' } },
      );
      const transport = new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer test-auth-token-123' } },
      });
      const received = jest.fn();
      const unrequested = jest.fn();
      const otherKind = kind === 'tools' ? 'prompts' : 'tools';
      client.setNotificationHandler(`notifications/${kind}/list_changed`, received);
      client.setNotificationHandler(`notifications/${otherKind}/list_changed`, unrequested);
      const info = getServerByName('test-server-1')!;
      const originalTools = info.tools;
      try {
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe('modern');
        const subscription = await client.listen({ [`${kind}ListChanged`]: true });
        if (kind === 'tools') {
          updateServerToolsCache(info, [
            { name: 'new-subscribed-tool', inputSchema: { type: 'object' } },
          ]);
        }
        if (otherKind === 'tools') broadcastToolListChanged();
        else broadcastPromptListChanged();
        broadcast();
        const deadline = Date.now() + 2000;
        while (!received.mock.calls.length && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(received).toHaveBeenCalledTimes(1);
        expect(unrequested).not.toHaveBeenCalled();
        if (kind === 'tools') {
          expect((await client.listTools({})).tools).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: 'test-server-1-new-subscribed-tool' }),
            ]),
          );
        }
        await subscription.close();
      } finally {
        info.tools = originalTools;
        await client.close();
        await closeModernMcpHandler();
        expect(() => broadcast()).not.toThrow();
      }
    });

    it('should serve modern requests without creating a downstream session', async () => {
      const sessionIdsBefore = new Set(Object.keys(transports));
      const transport = new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      });
      const client = new ModernClient(
        {
          name: 'modern-http-test-client',
          version: '1.0.0',
        },
        {
          versionNegotiation: { mode: 'auto' },
        },
      );

      try {
        await client.connect(transport);

        expect(client.getProtocolEra()).toBe('modern');

        const tools = await client.listTools({});
        expect(Array.isArray(tools.tools)).toBe(true);
        for (const result of [
          tools,
          await client.listPrompts({}),
          await client.listResources({}),
          await client.listResourceTemplates({}),
        ]) {
          expect(result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
        }

        // 2026-07-28 HTTP is per-request/stateless and must not populate
        // MCPHub's legacy downstream session map.
        expect(Object.keys(transports).every((sessionId) => sessionIdsBefore.has(sessionId))).toBe(
          true,
        );
      } finally {
        await client.close();
      }
    }, 60000);
  });

  describe('StreamableHTTP Client Transport Tests', () => {
    it('should connect using real StreamableHTTPClientTransport', async () => {
      const mcpUrl = new URL(`${baseURL}/mcp`);
      const options: any = {
        requestInit: {
          headers: {
            Authorization: `Bearer test-auth-token-123`,
          },
        },
      };

      const transport = new StreamableHTTPClientTransport(mcpUrl, options);

      const client = new Client(
        {
          name: 'real-http-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;
        console.log('HTTP Client connected successfully');

        // Test list tools
        const tools = await client.listTools({});
        console.log('Available tools (HTTP):', JSON.stringify(tools, null, 2));

        await client.close();
        console.log('HTTP Client closed successfully');
      } catch (err) {
        error = err;
        console.error('HTTP Client test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it('should connect using real StreamableHTTPClientTransport with group', async () => {
      const testGroup = 'integration-test-group';
      const mcpUrl = new URL(`${baseURL}/mcp/${testGroup}`);
      const options: any = {
        requestInit: {
          headers: {
            Authorization: `Bearer test-auth-token-123`,
          },
        },
      };

      const transport = new StreamableHTTPClientTransport(mcpUrl, options);

      const client = new Client(
        {
          name: 'real-http-group-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;

        console.log(`HTTP Client with group ${testGroup} connected successfully`);

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (HTTP with group):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('HTTP Client with group test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it('keeps an open HTTP stream alive and expires the abandoned session after an idle hour', async () => {
      const url = new URL('/mcp/integration-test-group', baseURL);
      const headers = { Authorization: 'Bearer test-auth-token-123' };
      const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      const client = new Client({ name: 'idle-test', version: '1' }, { capabilities: {} });
      const hour = 60 * 60 * 1000;
      try {
        await client.connect(transport);
        await client.listTools({});
        const id = transport.sessionId!;
        expect(transports[id]).toBeDefined();
        sweepIdleHttpSessions(Date.now() + 2 * hour);
        expect(transports[id]).toBeDefined();
        await client.close();
        // Let the server observe the client's socket close.
        for (let i = 0; i < 50 && transports[id]; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          sweepIdleHttpSessions(Date.now() + hour - 5000);
          expect(transports[id]).toBeDefined();
          sweepIdleHttpSessions(Date.now() + hour);
        }
        expect(transports[id]).toBeUndefined();
        // This fixture enables owner-bound rebuild. A POST should restore the session.
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            ...headers,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'mcp-session-id': id,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(await response.text()).toContain('"tools"');
        expect(response.status).toBe(200);
        expect(transports[id]).toBeDefined();
        sweepIdleHttpSessions(Date.now() + hour);
        expect(transports[id]).toBeUndefined();
      } finally {
        await client.close();
      }
    });

    it('restores a system key session when a GET is first after a restart', async () => {
      const url = new URL('/mcp/integration-test-group', baseURL);
      const headers = { Authorization: 'Bearer test-auth-token-123' };
      const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      const client = new Client({ name: 'restart-test', version: '1' }, { capabilities: {} });
      await client.connect(transport);
      const id = transport.sessionId!;
      await client.close();
      // What a restart does: the hub no longer knows the session.
      delete transports[id];
      deleteMcpServer(id);

      const stream = new AbortController();
      try {
        const response = await fetch(url, {
          headers: { ...headers, Accept: 'text/event-stream', 'mcp-session-id': id },
          signal: stream.signal,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/event-stream');
        expect(transports[id]).toBeDefined();
      } finally {
        stream.abort();
        delete transports[id];
        deleteMcpServer(id);
      }
    });

    it('continues an existing HTTP session through equivalent group routes', async () => {
      const testGroup = 'integration-test-group';
      const transport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp/${testGroup}`), {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      });
      const client = new Client(
        {
          name: 'real-http-equivalent-route-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      try {
        await client.connect(transport, {});
        await client.listTools({});

        const sessionId = transport.sessionId;
        expect(sessionId).toBeDefined();

        for (const route of ['/mcp', `/mcp/$smart/${testGroup}`]) {
          const response = await fetch(baseURL + route, {
            method: 'POST',
            headers: {
              Accept: 'application/json, text/event-stream',
              Authorization: 'Bearer test-auth-token-123',
              'Content-Type': 'application/json',
              'mcp-session-id': sessionId as string,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/list',
              params: {},
            }),
          });

          expect(response.ok).toBe(true);
          await response.arrayBuffer();
        }
      } finally {
        await client.close();
      }
    }, 60000);

    it('should connect using real StreamableHTTPClientTransport with single server', async () => {
      const testServer = 'test-server-1';
      const mcpUrl = new URL(`${baseURL}/mcp/${testServer}`);
      const options: any = {
        requestInit: {
          headers: {
            Authorization: `Bearer test-auth-token-123`,
          },
        },
      };

      const transport = new StreamableHTTPClientTransport(mcpUrl, options);

      const client = new Client(
        {
          name: 'real-http-server-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;

        console.log(`HTTP Client with server ${testServer} connected successfully`);

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (HTTP with server):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('HTTP Client with server test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it.each([false, true])(
      'serves cached tool names after session rebuild (Apps: %s)',
      async (appsCapable) => {
        const testGroup = 'integration-test-group';
        const mcpUrl = new URL(`${baseURL}/mcp/${testGroup}`);
        const options: any = {
          requestInit: {
            headers: {
              Authorization: 'Bearer test-auth-token-123',
            },
          },
        };

        const transport = new StreamableHTTPClientTransport(mcpUrl, options);
        const client = new Client(
          {
            name: 'real-http-rebuild-test-client',
            version: '1.0.0',
          },
          {
            capabilities: {
              ...(appsCapable
                ? {
                    extensions: {
                      'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
                    },
                  }
                : {}),
              tools: {},
              resources: {},
              prompts: {},
            },
          },
        );

        const createTimeout = (ms: number) =>
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new Error(`Timed out after ${ms}ms waiting for rebuilt session response`));
            }, ms);
          });

        const waitForTools = async () => {
          const maxAttempts = 30;

          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const listedTools = await client.listTools({});

            if (listedTools.tools.length > 0) {
              return listedTools;
            }

            await new Promise((resolve) => setTimeout(resolve, 500));
          }

          throw new Error('Timed out waiting for upstream tools to become available');
        };

        let sessionId: string | undefined;

        try {
          await client.connect(transport, {});

          const tools = await waitForTools();
          sessionId = transport.sessionId;

          expect(sessionId).toBeDefined();
          expect(tools.tools.length).toBeGreaterThan(0);

          const toolName = tools.tools[0]?.name;

          expect(toolName).toBeDefined();

          delete transports[sessionId as string];
          deleteMcpServer(sessionId as string);

          const result = await Promise.race([
            client.callTool({ name: toolName as string, arguments: {} }),
            createTimeout(5000),
          ]);

          expect(result.isError).not.toBe(true);
          expect(result).toEqual(
            expect.objectContaining({
              content: expect.arrayContaining([
                expect.objectContaining({
                  type: 'text',
                }),
              ]),
            }),
          );
        } finally {
          if (sessionId) {
            delete transports[sessionId];
            deleteMcpServer(sessionId);
          }

          await client.close();
        }
      },
      60000,
    );
  });

  describe('Real Client Authentication Tests', () => {
    let _authAppServer: AppServer;
    let _authHttpServer: Server;
    let authBaseURL: string;

    beforeAll(async () => {
      const authSettings = mockSettings.createMockSettingsWithAuth();
      const authTestServerHelper = new TestServerHelper();
      const authResult = await authTestServerHelper.createTestServer(authSettings);

      _authAppServer = authResult.appServer;
      _authHttpServer = authResult.httpServer;
      authBaseURL = authResult.baseURL;
    }, 60000);

    // `INSTALL_BASE_URL` wins over the request Host in the production audience
    // resolver. Other suites in the same Jest worker set it and rely on their
    // own cleanup, so an inherited value would silently change the audience
    // these tests assert on. Pin it off for this describe only; the shared test
    // defaults are untouched.
    let savedInstallBaseUrl: string | undefined;
    beforeEach(() => {
      savedInstallBaseUrl = process.env.INSTALL_BASE_URL;
      delete process.env.INSTALL_BASE_URL;
    });
    afterEach(() => {
      if (savedInstallBaseUrl === undefined) delete process.env.INSTALL_BASE_URL;
      else process.env.INSTALL_BASE_URL = savedInstallBaseUrl;
    });

    afterAll(async () => {
      if (_authHttpServer) {
        _authHttpServer.close();
      }
    });

    it.each(['POST', 'GET', 'DELETE'])(
      'returns 404 for expired sessions with rebuild disabled (%s)',
      async (method) => {
        const response = await fetch(authBaseURL + '/mcp', {
          method,
          headers: {
            Authorization: 'Bearer test-auth-token-123',
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'mcp-session-id': 'expired-session-1144',
          },
          ...(method === 'POST'
            ? {
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
              }
            : {}),
        });
        expect(response.status).toBe(404);
        expect(await response.text()).toContain('Please reinitialize the session');
      },
    );

    it('should fail to connect with SSEClientTransport without auth', async () => {
      const sseUrl = new URL(`${authBaseURL}/sse`);
      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };
      const transport = new SSEClientTransport(sseUrl, options);

      const client = new Client(
        {
          name: 'real-sse-test-client-no-auth',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let error: any = null;

      try {
        await client.connect(transport, {});

        // Should not reach here due to auth failure
        await client.listTools({});

        await client.close();
      } catch (err) {
        error = err;
        console.log('Expected auth error:', err);

        try {
          await client.close();
        } catch (closeErr) {
          // Ignore close errors after connection failure
        }
      }

      expect(error).toBeDefined();
      if (error) {
        expect(error.message).toContain('401');
      }
    }, 60000);

    it('should connect with SSEClientTransport with valid auth', async () => {
      const sseUrl = new URL(`${authBaseURL}/sse`);

      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };

      const transport = new SSEClientTransport(sseUrl, options);

      const client = new Client(
        {
          name: 'real-sse-auth-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;
        console.log('SSE Client with auth connected successfully');

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (SSE with auth):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('SSE Client with auth test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);

    it('binds the SSE POST /messages follow-up to the resource recorded on GET /sse/:group', async () => {
      // Regression (P1): a legacy SSE client authenticates `GET /sse/:group` and
      // is handed a different URL for the MCP traffic (`POST /messages`). The
      // audience check must reuse the URI that authorized the session, so the
      // resolver has to observe the GET resource on both requests.
      const token = 'oauth-resource-token';
      const expectedResource = `${authBaseURL}/sse/integration-test-group`;

      // The point of this regression is that a *non-static* bearer token is
      // validated by the OAuth resolver. If the token ever collided with a
      // configured bearer key, `validateBearerAuth` would authenticate it
      // before reaching the resolver and the test would silently prove
      // nothing. Fail loudly instead of relying on key-configuration luck.
      const enabledKeys = await getBearerKeyDao().findEnabled();
      expect(enabledKeys.some((key) => bearerKeyMatches(key, token))).toBe(false);

      const resolveMock = (globalThis as Record<string, unknown>)
        .__resolveOAuthUserFromTokenMock as jest.Mock | undefined;
      expect(resolveMock).toBeDefined();
      resolveMock!.mockClear();
      resolveMock!.mockImplementation(async (presented: string, resource?: string) =>
        presented === token && resource === expectedResource
          ? { username: 'testuser', password: '', isAdmin: true }
          : null,
      );

      // Only calls for our token count; the resolver is shared with earlier
      // requests in this file that use the static key.
      const seenResources = () =>
        resolveMock!.mock.calls
          .filter(([presented]) => presented === token)
          .map(([, resource]) => resource);

      const transport = new SSEClientTransport(
        new URL(`${authBaseURL}/sse/integration-test-group`),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      );

      const client = new Client(
        {
          name: 'sse-oauth-resource-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      try {
        // connect() performs the GET /sse handshake and the first POST /messages
        // (initialize), which is exactly the GET→POST exchange under test.
        await client.connect(transport, {});
        // The GET alone must have gone through OAuth validation against the
        // /sse/:group audience.
        expect(seenResources()).toContain(expectedResource);

        // A second POST /messages (tools/list) must still authenticate against the
        // resource recorded on the SSE GET, not against `/messages` itself.
        const tools = await client.listTools({});
        expect(Array.isArray(tools.tools)).toBe(true);
        expect(tools.tools.length).toBeGreaterThan(0);

        // The resolver must see the original GET audience on both requests and
        // never the /messages URL the legacy client posts to.
        const resources = seenResources();
        expect(resources.length).toBeGreaterThanOrEqual(2);
        expect(new Set(resources)).toEqual(new Set([expectedResource]));
        expect(resources).not.toContain(`${authBaseURL}/messages`);
        expect(resources).not.toContain(`${authBaseURL}/testuser/messages`);
      } finally {
        await client.close();
        resolveMock!.mockReset();
        resolveMock!.mockImplementation(async () => null);
      }
    }, 60000);

    it('rejects an unknown bearer token that matches no static key and no OAuth resource', async () => {
      // Negative control for the regression above: if the SSE transport could
      // still fall back to static-key auth (or skip bearer validation), an
      // invalid token would connect. It must fail at the handshake instead.
      const token = 'oauth-resource-token';
      const resolveMock = (globalThis as Record<string, unknown>)
        .__resolveOAuthUserFromTokenMock as jest.Mock | undefined;
      expect(resolveMock).toBeDefined();
      resolveMock!.mockClear();
      // Resolver sees the request but rejects every audience.
      resolveMock!.mockImplementation(async () => null);

      const transport = new SSEClientTransport(
        new URL(`${authBaseURL}/sse/integration-test-group`),
        { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      );
      const client = new Client(
        { name: 'sse-oauth-negative-control', version: '1.0.0' },
        { capabilities: { tools: {}, resources: {}, prompts: {} } },
      );

      let error: unknown;
      let consultedResources: unknown[];
      try {
        await client.connect(transport, {});
      } catch (err) {
        error = err;
      } finally {
        // Capture the resolver calls before resetting the shared mock.
        consultedResources = resolveMock!.mock.calls
          .filter(([presented]) => presented === token)
          .map(([, resource]) => resource);
        await client.close().catch(() => undefined);
        resolveMock!.mockReset();
        resolveMock!.mockImplementation(async () => null);
      }

      expect(error).toBeDefined();
      expect((error as Error).message).toContain('401');
      // The resolver was consulted against the /sse audience, proving the
      // request is not satisfied by a static key before OAuth validation.
      expect(consultedResources).toEqual([`${authBaseURL}/sse/integration-test-group`]);
    }, 60000);

    it('should connect with StreamableHTTPClientTransport with auth', async () => {
      const mcpUrl = new URL(`${authBaseURL}/mcp`);

      const options = {
        requestInit: {
          headers: {
            Authorization: 'Bearer test-auth-token-123',
          },
        },
      };

      const transport = new StreamableHTTPClientTransport(mcpUrl, options);

      const client = new Client(
        {
          name: 'real-http-auth-test-client',
          version: '1.0.0',
        },
        {
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
        },
      );

      let isConnected = false;
      let error: any = null;

      try {
        await client.connect(transport, {});
        isConnected = true;

        console.log('HTTP Client with auth connected successfully');

        // Test basic operations
        const tools = await client.listTools({});
        console.log('Available tools (HTTP with auth):', JSON.stringify(tools, null, 2));

        await client.close();
      } catch (err) {
        error = err;
        console.error('HTTP Client with auth test failed:', err);

        if (isConnected) {
          try {
            await client.close();
          } catch (closeErr) {
            console.error('Error closing client:', closeErr);
          }
        }
      }

      expect(error).toBeNull();
      expect(isConnected).toBe(true);
    }, 60000);
  });
});
