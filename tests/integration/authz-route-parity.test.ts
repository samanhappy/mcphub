jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import http, { type Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  Client,
  StreamableHTTPClientTransport,
  type ClientOptions,
} from '@modelcontextprotocol/client';
import { Server as McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { clearSettingsCache, getNameSeparator } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import {
  getBuiltinPromptDao,
  getBuiltinResourceDao,
  getGroupDao,
  getServerDao,
  getSystemConfigDao,
  getUserDao,
} from '../../src/dao/index.js';
import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';
import { auth } from '../../src/middlewares/auth.js';
import { smartRoutingPathMiddleware } from '../../src/utils/smartRoutingPath.js';
import {
  sseUserContextMiddleware,
  userContextMiddleware,
} from '../../src/middlewares/userContext.js';
import { callTool } from '../../src/controllers/toolController.js';
import {
  executeToolViaOpenAPI,
  getGroupOpenAPISpec,
  getOpenAPISpec,
} from '../../src/controllers/openApiController.js';
import {
  cleanupAllServers,
  deleteMcpServer,
  getServerByName,
  handleCallToolRequest,
  handleGetPromptRequest,
  handleListPromptsRequest,
  handleListResourcesRequest,
  handleListToolsRequest,
  handleReadResourceRequest,
  initUpstreamServers,
} from '../../src/services/mcpService.js';
import {
  handleDescribeToolRequest,
  handleSearchToolsRequest,
} from '../../src/services/smartRoutingService.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
  handleSseConnection,
  handleSseMessage,
  transports,
} from '../../src/services/sseService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationAction,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { apiAuthGateRateLimiter, mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { setCachedSystemConfig } from '../../src/utils/systemConfigCache.js';
import type { McpSettings } from '../../src/types/index.js';
import type { ToolPolicyRule } from '../../src/types/toolPolicy.js';
import { createUserToken } from '../utils/testHelpers.js';
import { MCP_APPS_CAPABILITIES } from '../../src/utils/mcpApps.js';

const mockLogToolCall = jest.fn();
const mockSearchToolsByVector = jest.fn();

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({ createOAuthProvider: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
  searchToolsByVector: (...args: unknown[]) => mockSearchToolsByVector(...args),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: mockLogToolCall }),
}));
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: (result: unknown) => result,
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

const alice = 'alice';
const bob = 'bob';
const TEAM_A_ID = '11111111-1111-4111-8111-111111111111';
const upstreamToolCalls: Array<{ server: string; name: string }> = [];
const upstreamContentCalls: Array<{ method: string; name: string }> = [];
const downstreamResourceReads: string[] = [];
const clients: Client[] = [];
const activeSseResponses: http.IncomingMessage[] = [];

let app: express.Express;
let httpServer: HttpServer;
let baseUrl: string;
let directory: string;

const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  USE_DB: process.env.USE_DB,
  MCPHUB_REPLICA_MODE: process.env.MCPHUB_REPLICA_MODE,
};

const sep = () => getNameSeparator();

const buildUpstreamServer = (
  serverName: string,
  tools: Array<{ name: string; description: string }>,
  promptName: string,
  resourceUri: string,
): express.RequestHandler => {
  return async (req, res) => {
    const upstream = new McpServer(
      { name: `${serverName}-fixture`, version: '1.0.0' },
      { capabilities: { tools: {}, prompts: {}, resources: {} } },
    );

    upstream.setRequestHandler('tools/list', async () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: 'object',
          properties: {
            note: { type: 'string' },
          },
        },
      })),
    }));

    upstream.setRequestHandler('tools/call', async ({ params }) => {
      upstreamToolCalls.push({ server: serverName, name: params.name });
      return {
        content: [{ type: 'text', text: `${serverName}:${params.name}:ok` }],
      };
    });

    upstream.setRequestHandler('prompts/list', async () => ({
      ttlMs: 60_000,
      prompts: [{ name: promptName, description: `${serverName} prompt` }],
    }));

    upstream.setRequestHandler('prompts/get', async ({ params }) => {
      upstreamContentCalls.push({ method: 'prompts/get', name: params.name });
      return {
        ttlMs: 60_000,
        description: `${serverName} prompt`,
        messages: [
          {
            role: 'user' as const,
            content: { type: 'text' as const, text: `prompt:${serverName}:${params.name}` },
          },
        ],
      };
    });

    upstream.setRequestHandler('resources/list', async () => ({
      ttlMs: 60_000,
      resources: [{ uri: resourceUri, name: `${serverName}-resource`, mimeType: 'text/plain' }],
    }));

    upstream.setRequestHandler('resources/templates/list', async () => ({
      ttlMs: 60_000,
      resourceTemplates: [{ uriTemplate: `${resourceUri}/{id}`, name: `${serverName}-template` }],
    }));

    upstream.setRequestHandler('resources/read', async ({ params }) => {
      upstreamContentCalls.push({ method: 'resources/read', name: params.uri });
      return {
        ttlMs: 60_000,
        cacheScope: 'public' as const,
        _meta: { fixture: serverName },
        contents: [
          {
            uri: params.uri,
            mimeType: 'text/plain',
            text: `resource:${serverName}:${params.uri}`,
          },
        ],
      };
    });

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void upstream.close();
    });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
};

const connectMcpClient = async (
  route: string,
  token: string,
  protocolVersion?: string,
  options: Pick<ClientOptions, 'capabilities' | 'defaultCacheTtlMs'> = {},
) => {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}${route}`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client(
    { name: 'authz-parity-client', version: '1.0.0' },
    {
      capabilities: {},
      ...options,
      ...(protocolVersion
        ? {
            versionNegotiation: {
              mode: protocolVersion === 'legacy' ? ('legacy' as const) : { pin: protocolVersion },
            },
          }
        : {}),
    },
  );
  await client.connect(transport);
  clients.push(client);
  return client;
};

const initLegacyStreamableSession = async (route: string, token?: string): Promise<string> => {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'legacy-client', version: '1.0.0' },
      },
    }),
  });
  expect(response.status).toBe(200);
  const sessionId = response.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  // Drain response body so keep-alive sockets do not hang.
  await response.text();
  return sessionId!;
};

const openLegacySseSession = (
  route: string,
  token?: string,
): Promise<{ sessionId: string; close: () => void }> =>
  new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}${route}`);
    const req = http.request(
      url,
      {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        activeSseResponses.push(res);
        if (res.statusCode !== 200) {
          reject(new Error(`Unexpected SSE status: ${res.statusCode}`));
          res.resume();
          return;
        }
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          const match = buffer.match(/sessionId=([a-zA-Z0-9-]+)/);
          if (match) {
            resolve({
              sessionId: match[1],
              close: () => {
                req.destroy();
                res.destroy();
              },
            });
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });

const buildInitialSettings = (serverBaseUrl: string): McpSettings => {
  const toolPolicies: ToolPolicyRule[] = [
    {
      id: 'policy-sys-deny-secret',
      effect: 'deny',
      keyId: 'sys-all-key',
      serverId: 'srv-a-id',
      tool: 'secret_tool',
    },
    {
      id: 'policy-group-deny-secret',
      effect: 'deny',
      groupId: TEAM_A_ID,
      serverId: 'srv-a-id',
      tool: 'secret_tool',
    },
  ];

  return {
    mcpServers: {
      'server-a': {
        id: 'srv-a-id',
        type: 'streamable-http',
        url: `${serverBaseUrl}/upstream/server-a`,
        owner: 'admin',
        visibility: 'public',
        enabled: true,
      },
      'server-b': {
        id: 'srv-b-id',
        type: 'streamable-http',
        url: `${serverBaseUrl}/upstream/server-b`,
        owner: 'admin',
        visibility: 'public',
        enabled: true,
      },
    },
    users: [
      { id: 'uid-admin', username: 'admin', password: 'unused', isAdmin: true },
      { id: 'uid-alice', username: alice, password: 'unused', isAdmin: false },
      { id: 'uid-bob', username: bob, password: 'unused', isAdmin: false },
    ],
    groups: [
      {
        id: TEAM_A_ID,
        name: 'team-a',
        owner: 'admin',
        visibility: 'public',
        servers: [{ name: 'server-a', tools: ['ping', 'secret_tool'] }],
      },
      {
        id: 'alice-priv-id',
        name: 'alice-priv',
        owner: alice,
        visibility: 'private',
        servers: [{ name: 'server-a', tools: ['ping'] }],
      },
    ],
    bearerKeys: [
      {
        id: 'sys-all-key',
        name: 'system-all',
        token: 'sys-all-token',
        kind: 'system',
        accessType: 'all',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'alice-key',
        name: 'alice-personal',
        token: 'alice-token',
        kind: 'user',
        owner: alice,
        accessType: 'all',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'bob-key',
        name: 'bob-personal',
        token: 'bob-token',
        kind: 'user',
        owner: bob,
        accessType: 'all',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ],
    systemConfig: {
      network: { allowedCidrs: ['127.0.0.1/32'] },
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        skipAuth: false,
      },
      smartRouting: {
        enabled: true,
      },
      toolPolicies,
      oauthServer: { enabled: false },
    },
  };
};

describe('authorization route parity and fail-closed hardening (PR-1)', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-authz-parity-'));
    process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
    process.env.USE_DB = 'false';
    delete process.env.MCPHUB_REPLICA_MODE;

    app = express();
    // Apply JSON body parser everywhere except /sse and /messages (mirrors initMiddlewares).
    app.use((req, res, next) => {
      if (
        req.path === '/sse' ||
        req.path.startsWith('/sse/') ||
        req.path === '/messages' ||
        /^\/[^/]+\/messages$/.test(req.path) ||
        /^\/[^/]+\/sse(\/.*)?$/.test(req.path)
      ) {
        next();
        return;
      }
      express.json()(req, res, next);
    });

    // Upstream fixtures
    app.post(
      '/upstream/server-a',
      buildUpstreamServer(
        'server-a',
        [
          { name: 'ping', description: 'Alpha ping tool' },
          { name: 'secret_tool', description: 'Alpha secret tool' },
          { name: 'extra_tool', description: 'Alpha extra tool excluded from team-a' },
        ],
        'alpha_prompt',
        'memo://alpha',
      ),
    );
    app.post(
      '/upstream/server-b',
      buildUpstreamServer(
        'server-b',
        [
          { name: 'beta_secret', description: 'Beta secret tool outside team-a' },
          { name: 'ping', description: 'Beta ping tool' },
        ],
        'beta_prompt',
        'memo://beta',
      ),
    );

    // Dashboard & legacy OpenAPI routes behind rate limiter + auth + userContextMiddleware
    app.use('/api', apiAuthGateRateLimiter, auth, userContextMiddleware);
    app.post('/api/tools/call/:server', callTool);
    app.get('/api/openapi.json', getOpenAPISpec);
    app.get('/api/:name/openapi.json', getGroupOpenAPISpec);
    app.post('/api/tools/:serverName/:toolName', executeToolViaOpenAPI);
    app.post('/api/:name/tools/:serverName/:toolName', executeToolViaOpenAPI);

    // MCP & SSE routes (rate-limited as required)
    app.get(
      '/sse/:group(.*)?',
      mcpConnectionRateLimiter,
      smartRoutingPathMiddleware,
      sseUserContextMiddleware,
      (req, res) => handleSseConnection(req, res),
    );
    app.post('/messages', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseMessage);
    app.post(
      '/mcp/:group(.*)?',
      mcpConnectionRateLimiter,
      smartRoutingPathMiddleware,
      sseUserContextMiddleware,
      (req, _res, next) => {
        if (req.body?.method === 'resources/read') {
          downstreamResourceReads.push(req.body.params.uri);
        }
        next();
      },
      handleMcpPostRequest,
    );
    app.get(
      '/mcp/:group(.*)?',
      mcpConnectionRateLimiter,
      smartRoutingPathMiddleware,
      sseUserContextMiddleware,
      handleMcpOtherRequest,
    );
    app.delete(
      '/mcp/:group(.*)?',
      mcpConnectionRateLimiter,
      smartRoutingPathMiddleware,
      sseUserContextMiddleware,
      handleMcpOtherRequest,
    );

    httpServer = await new Promise<HttpServer>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

    fs.writeFileSync(
      process.env.MCPHUB_SETTING_PATH,
      JSON.stringify(buildInitialSettings(baseUrl), null, 2),
    );
    clearSettingsCache();
    setCachedSystemConfig(null);
    JsonFileDaoFactory.getInstance().resetInstances();
    setDaoFactory(JsonFileDaoFactory.getInstance());

    await initUpstreamServers();

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (
        getServerByName('server-a')?.status === 'connected' &&
        getServerByName('server-b')?.status === 'connected'
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(getServerByName('server-a')?.status).toBe('connected');
    expect(getServerByName('server-b')?.status).toBe('connected');
  });

  beforeEach(() => {
    upstreamToolCalls.length = 0;
    upstreamContentCalls.length = 0;
    downstreamResourceReads.length = 0;
    mockLogToolCall.mockClear();
    mockSearchToolsByVector.mockReset();
    mockSearchToolsByVector.mockImplementation(
      async (_query: string, _limit: number, _threshold: number, servers?: string[]) => {
        const catalog = [
          {
            serverName: 'server-a',
            toolName: `server-a${sep()}ping`,
            description: 'Alpha ping tool',
            inputSchema: { type: 'object' },
            similarity: 0.95,
          },
          {
            serverName: 'server-b',
            toolName: `server-b${sep()}beta_secret`,
            description: 'Beta secret tool outside team-a',
            inputSchema: { type: 'object' },
            similarity: 0.95,
          },
        ];
        if (!servers) return catalog;
        return catalog.filter((entry) => servers.includes(entry.serverName));
      },
    );
  });

  afterAll(async () => {
    for (const res of activeSseResponses) {
      res.destroy();
    }
    await Promise.allSettled(clients.map((client) => client.close()));
    for (const [id, entry] of Object.entries(transports)) {
      try {
        await entry.transport.close();
      } catch {
        // ignore close errors during teardown
      }
      delete transports[id];
    }
    await closeModernMcpHandler();
    await cleanupAllServers();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));

    if (originalEnv.MCPHUB_SETTING_PATH === undefined) {
      delete process.env.MCPHUB_SETTING_PATH;
    } else {
      process.env.MCPHUB_SETTING_PATH = originalEnv.MCPHUB_SETTING_PATH;
    }
    if (originalEnv.USE_DB === undefined) {
      delete process.env.USE_DB;
    } else {
      process.env.USE_DB = originalEnv.USE_DB;
    }
    if (originalEnv.MCPHUB_REPLICA_MODE === undefined) {
      delete process.env.MCPHUB_REPLICA_MODE;
    } else {
      process.env.MCPHUB_REPLICA_MODE = originalEnv.MCPHUB_REPLICA_MODE;
    }
    clearSettingsCache();
    setCachedSystemConfig(null);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('prompt/resource action authorization', () => {
    const actions = new Set<AuthorizationAction>([
      'prompt.discover',
      'prompt.get',
      'resource.discover',
      'resource.read',
    ]);
    let unregister: (() => void) | undefined;
    const requests: AuthorizationRequest[] = [];

    const grant = (
      allowedActions: AuthorizationAction[],
      decide?: (input: AuthorizationRequest) => boolean,
    ) => {
      const applies = (input: AuthorizationRequest) => actions.has(input.action);
      const evaluate = (input: AuthorizationRequest) => {
        requests.push(input);
        const allowed = decide ? decide(input) : allowedActions.includes(input.action);
        return {
          allowed,
          effect: allowed ? ('allow' as const) : ('deny' as const),
          reason: 'fixture-action-policy',
          mode: 'managed' as const,
        };
      };
      unregister = registerAuthorizationEvaluator({
        id: 'content-action-fixture',
        applies,
        appliesSync: applies,
        evaluate,
        evaluateSync: evaluate,
      });
    };

    afterEach(() => {
      unregister?.();
      unregister = undefined;
      requests.length = 0;
    });

    const routes = ['/mcp', '/mcp/team-a', '/mcp/server-a'];
    const protocols = ['2026-07-28', 'legacy'];
    describe.each(protocols)('protocol %s', (protocol) => {
      it.each(routes)('hides denied prompts, resources and templates on %s', async (route) => {
        grant([]);
        const client = await connectMcpClient(route, 'alice-token', protocol);
        expect((await client.listTools()).tools.length).toBeGreaterThan(0);
        expect((await client.listPrompts()).prompts).toEqual([]);
        expect((await client.listResources()).resources).toEqual([]);
        expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
      });

      it.each(routes)(
        'does not dispatch denied reads even when discovery is granted on %s',
        async (route) => {
          grant(['prompt.discover', 'resource.discover']);
          const client = await connectMcpClient(route, 'alice-token', protocol);
          const prompts = (await client.listPrompts()).prompts;
          expect(prompts.length).toBeGreaterThan(0);
          expect((await client.listResources()).resources.length).toBeGreaterThan(0);
          const name = prompts.find((prompt) => prompt.name.includes('alpha_prompt'))!.name;
          const prompt = await client
            .getPrompt({ name })
            .catch((error: Error) => ({ error: error.message }));
          const resource = await client.readResource({ uri: 'memo://alpha' });
          expect(JSON.stringify(prompt)).not.toContain('prompt:server-a:');
          expect(JSON.stringify(resource)).not.toContain('resource:server-a:');
          expect(upstreamContentCalls).toEqual([]);
        },
      );

      it.each(routes)(
        'allows explicitly granted reads without discovery permission on %s',
        async (route) => {
          grant(['prompt.get', 'resource.read']);
          const client = await connectMcpClient(route, 'alice-token', protocol);
          const name = `server-a${sep()}alpha_prompt`;
          expect(JSON.stringify(await client.getPrompt({ name }))).toContain(
            'prompt:server-a:alpha_prompt',
          );
          expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha' }))).toContain(
            'resource:server-a:memo://alpha',
          );
          expect(requests).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                action: 'prompt.get',
                resource: expect.objectContaining({
                  type: 'prompt',
                  name: 'alpha_prompt',
                  serverId: 'srv-a-id',
                  serverName: 'server-a',
                }),
              }),
              expect.objectContaining({
                action: 'resource.read',
                resource: expect.objectContaining({
                  type: 'resource',
                  name: 'memo://alpha',
                  serverId: 'srv-a-id',
                }),
              }),
            ]),
          );
        },
      );
    });

    it('filters individual canonical targets and resolves group aliases and IDs', async () => {
      const group = (await getGroupDao().findByName('team-a'))!;
      await getGroupDao().update(group.id, {
        servers: [{ name: 'server-a', alias: 'alias-a', tools: 'all' }],
      });
      grant(
        [],
        (input) =>
          input.context.potential === true ||
          (input.resource.serverId === 'srv-a-id' &&
            ['alpha_prompt', 'memo://alpha', 'memo://alpha/{id}', 'memo://alpha/42'].includes(
              input.resource.name ?? '',
            )),
      );
      try {
        const global = await connectMcpClient('/mcp', 'alice-token', '2026-07-28');
        expect((await global.listPrompts()).prompts.map((item) => item.name)).toEqual([
          `server-a${sep()}alpha_prompt`,
        ]);
        expect((await global.listResources()).resources.map((item) => item.uri)).toEqual([
          'memo://alpha',
        ]);
        expect(
          (await global.listResourceTemplates()).resourceTemplates.map((item) => item.uriTemplate),
        ).toEqual(['memo://alpha/{id}']);
        const client = await connectMcpClient(`/mcp/${TEAM_A_ID}`, 'alice-token', '2026-07-28');
        expect((await client.listPrompts()).prompts[0].name).toBe(`alias-a${sep()}alpha_prompt`);
        expect(
          JSON.stringify(await client.getPrompt({ name: `alias-a${sep()}alpha_prompt` })),
        ).toContain('prompt:server-a:alpha_prompt');
        expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha/42' }))).toContain(
          'resource:server-a:memo://alpha/42',
        );
        expect(requests).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: 'prompt.get',
              resource: expect.objectContaining({
                name: 'alpha_prompt',
                serverId: 'srv-a-id',
                groupId: TEAM_A_ID,
              }),
              context: expect.objectContaining({ routeGroupId: TEAM_A_ID }),
              subject: expect.objectContaining({
                credential: expect.objectContaining({ keyId: 'alice-key', keyKind: 'user' }),
              }),
            }),
          ]),
        );
      } finally {
        await getGroupDao().update(group.id, { servers: group.servers });
      }
    });

    it.each([false, true])(
      'applies builtin action grants without widening publication (allowed=%s)',
      async (allowed) => {
        const prompt = await getBuiltinPromptDao().create({
          name: 'builtin-guarded',
          template: 'builtin-prompt-secret',
          groupIds: [TEAM_A_ID],
          enabled: true,
        });
        const resource = await getBuiltinResourceDao().create({
          uri: 'builtin://guarded',
          content: 'builtin-resource-secret',
          groupIds: [TEAM_A_ID],
          enabled: true,
        });
        grant(allowed ? [...actions] : []);
        try {
          const client = await connectMcpClient('/mcp/team-a', 'alice-token', '2026-07-28');
          expect(
            (await client.listPrompts()).prompts.some((item) => item.name === prompt.name),
          ).toBe(allowed);
          expect(
            (await client.listResources()).resources.some((item) => item.uri === resource.uri),
          ).toBe(allowed);
          const promptResult = await client
            .getPrompt({ name: prompt.name })
            .catch((error: Error) => ({ error: error.message }));
          expect(JSON.stringify(promptResult).includes('builtin-prompt-secret')).toBe(allowed);
          expect(
            JSON.stringify(await client.readResource({ uri: resource.uri })).includes(
              'builtin-resource-secret',
            ),
          ).toBe(allowed);
          expect(requests).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                action: 'prompt.get',
                resource: expect.objectContaining({
                  id: prompt.id,
                  name: prompt.name,
                  groupId: TEAM_A_ID,
                }),
              }),
              expect.objectContaining({
                action: 'resource.read',
                resource: expect.objectContaining({
                  id: resource.id,
                  name: resource.uri,
                  groupId: TEAM_A_ID,
                }),
              }),
            ]),
          );
          const global = await connectMcpClient('/mcp', 'alice-token', '2026-07-28');
          expect(
            (await global.listPrompts()).prompts.some((item) => item.name === prompt.name),
          ).toBe(false);
          expect(JSON.stringify(await global.readResource({ uri: resource.uri }))).not.toContain(
            'builtin-resource-secret',
          );
          const direct = await connectMcpClient('/mcp/server-a', 'alice-token', '2026-07-28');
          expect(
            (await direct.listResources()).resources.some((item) => item.uri === resource.uri),
          ).toBe(false);
        } finally {
          await getBuiltinPromptDao().delete(prompt.id);
          await getBuiltinResourceDao().delete(resource.id);
        }
      },
    );

    it.each(['throw', 'ambiguous'])('fails closed when evaluators %s', async (failure) => {
      grant(
        [...actions],
        failure === 'throw'
          ? () => {
              throw new Error('fixture-policy-error');
            }
          : undefined,
      );
      const second =
        failure === 'ambiguous'
          ? registerAuthorizationEvaluator({
              id: 'overlapping-content-fixture',
              applies: (input) => actions.has(input.action),
              appliesSync: (input) => actions.has(input.action),
              evaluate: () => ({
                allowed: true,
                effect: 'allow',
                reason: 'fixture',
                mode: 'managed',
              }),
              evaluateSync: () => ({
                allowed: true,
                effect: 'allow',
                reason: 'fixture',
                mode: 'managed',
              }),
            })
          : undefined;
      try {
        const client = await connectMcpClient('/mcp', 'alice-token', '2026-07-28');
        expect((await client.listPrompts()).prompts).toEqual([]);
        expect((await client.listResources()).resources).toEqual([]);
        const prompt = await client
          .getPrompt({ name: `server-a${sep()}alpha_prompt` })
          .catch((error: Error) => ({ error: error.message }));
        expect(JSON.stringify(prompt)).not.toContain('prompt:server-a:');
        expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha/42' }))).not.toContain(
          'resource:server-a:',
        );
        expect(upstreamContentCalls).toEqual([]);
      } finally {
        second?.();
      }
    });

    it('preserves legacy content access when no custom evaluator applies', async () => {
      unregister = registerAuthorizationEvaluator({
        id: 'unmatched-content-fixture',
        applies: () => false,
        appliesSync: () => false,
        evaluate: () => {
          throw new Error('must not evaluate');
        },
        evaluateSync: () => {
          throw new Error('must not evaluate');
        },
      });
      const client = await connectMcpClient('/mcp', 'alice-token', '2026-07-28');
      expect((await client.listPrompts()).prompts).toHaveLength(2);
      expect((await client.listResources()).resources).toHaveLength(2);
      expect(
        JSON.stringify(await client.getPrompt({ name: `server-a${sep()}alpha_prompt` })),
      ).toContain('prompt:server-a:alpha_prompt');
      expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha' }))).toContain(
        'resource:server-a:memo://alpha',
      );
    });

    it('does not let upstream TTL cache content across a permission revocation', async () => {
      const permissions = [...actions];
      grant(permissions);
      const client = await connectMcpClient('/mcp', 'alice-token', '2026-07-28');
      expect((await client.listPrompts()).prompts).toHaveLength(2);
      expect((await client.listResources()).resources).toHaveLength(2);
      expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(2);
      expect(
        JSON.stringify(await client.getPrompt({ name: `server-a${sep()}alpha_prompt` })),
      ).toContain('prompt:server-a:alpha_prompt');
      expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha' }))).toContain(
        'resource:server-a:memo://alpha',
      );
      permissions.length = 0;
      upstreamContentCalls.length = 0;
      expect((await client.listPrompts()).prompts).toEqual([]);
      expect((await client.listResources()).resources).toEqual([]);
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
      const prompt = await client
        .getPrompt({ name: `server-a${sep()}alpha_prompt` })
        .catch((error: Error) => ({ error: error.message }));
      expect(JSON.stringify(prompt)).not.toContain('prompt:server-a:');
      expect(JSON.stringify(await client.readResource({ uri: 'memo://alpha' }))).not.toContain(
        'resource:server-a:',
      );
      expect(upstreamContentCalls).toEqual([]);
    });

    describe.each(protocols)('%s resource cache revocation', (protocol) => {
      let clock: jest.SpyInstance;
      let now: number;
      let initialTime: number;
      let firstClient: number;

      beforeEach(() => {
        initialTime = now = Date.now();
        firstClient = clients.length;
        clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      });

      afterEach(async () => {
        try {
          await Promise.all(clients.splice(firstClient).map((client) => client.close()));
        } finally {
          clock.mockRestore();
        }
      });

      describe.each(['memo://alpha', 'memo://alpha/42', 'ui://alpha/dynamic'])('%s', (uri) => {
        it.each(['/mcp', `/mcp/${TEAM_A_ID}`, '/mcp/server-a'])(
          'rechecks a warmed client and a fresh client on %s',
          async (route) => {
            const permissions: AuthorizationAction[] = ['resource.read'];
            grant(permissions);
            const client = await connectMcpClient(route, 'alice-token', protocol, {
              capabilities: MCP_APPS_CAPABILITIES,
              defaultCacheTtlMs: 60_000,
            });
            const warm = await client.readResource({ uri });
            expect(warm).toMatchObject({
              contents: [{ uri, text: `resource:server-a:${uri}` }],
              _meta: { fixture: 'server-a' },
            });
            permissions.length = 0;
            upstreamContentCalls.length = 0;
            downstreamResourceReads.length = 0;
            requests.length = 0;

            const fresh = await connectMcpClient(route, 'alice-token', protocol, {
              capabilities: MCP_APPS_CAPABILITIES,
              defaultCacheTtlMs: 60_000,
            });
            for (const caller of [fresh, client]) {
              const evaluations = requests.length;
              const denied = await caller.readResource({ uri });
              expect(denied).toMatchObject({
                contents: [{ uri, text: `Error: Error | Resource not found: ${uri}` }],
              });
              expect(requests.length).toBeGreaterThan(evaluations);
            }
            expect(downstreamResourceReads).toEqual([uri, uri]);
            expect(upstreamContentCalls).toEqual([]);
            expect(warm).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
            for (const elapsed of [59_999, 60_000, 60_001]) {
              now = initialTime + elapsed;
              expect(await client.readResource({ uri })).toMatchObject({
                contents: [{ uri, text: `Error: Error | Resource not found: ${uri}` }],
                ttlMs: 0,
                cacheScope: 'private',
              });
            }
            expect(downstreamResourceReads).toHaveLength(5);
            expect(upstreamContentCalls).toEqual([]);

            permissions.push('resource.read');
            expect(await client.readResource({ uri })).toMatchObject({
              contents: [{ uri, text: `resource:server-a:${uri}` }],
              ttlMs: 0,
              cacheScope: 'private',
            });
            expect(downstreamResourceReads).toEqual(Array(6).fill(uri));
          },
        );
      });

      it('rechecks builtin reads without widening publication', async () => {
        const permissions: AuthorizationAction[] = ['resource.read'];
        const resource = await getBuiltinResourceDao().create({
          uri: 'builtin://revocable',
          content: 'builtin-revocable-content',
          groupIds: [TEAM_A_ID],
          enabled: true,
        });
        grant(permissions);
        try {
          const client = await connectMcpClient(`/mcp/${TEAM_A_ID}`, 'alice-token', protocol, {
            defaultCacheTtlMs: 60_000,
          });
          expect(await client.readResource({ uri: resource.uri })).toMatchObject({
            contents: [{ text: resource.content }],
            ttlMs: 0,
            cacheScope: 'private',
          });
          for (const route of ['/mcp', '/mcp/server-a']) {
            const outside = await connectMcpClient(route, 'alice-token', protocol);
            expect(await outside.readResource({ uri: resource.uri })).toMatchObject({
              contents: [{ text: `Error: Error | Resource not found: ${resource.uri}` }],
            });
          }
          permissions.length = 0;
          expect(await client.readResource({ uri: resource.uri })).toMatchObject({
            contents: [{ text: `Error: Error | Resource not found: ${resource.uri}` }],
            ttlMs: 0,
            cacheScope: 'private',
          });
          expect(upstreamContentCalls).toEqual([]);
        } finally {
          await getBuiltinResourceDao().delete(resource.id);
        }
      });
    });

    it('preserves unmanaged Legacy resource caching until the exact TTL boundary', async () => {
      let now = Date.now();
      const startedAt = now;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let client: Client | undefined;
      const uri = 'memo://alpha/unmanaged-cache';
      try {
        client = await connectMcpClient('/mcp/server-a', 'alice-token', 'legacy');
        const warm = await client.readResource({ uri });
        expect(warm).toMatchObject({
          contents: [{ uri, text: `resource:server-a:${uri}` }],
          ttlMs: 60_000,
          cacheScope: 'public',
        });
        now = startedAt + 59_999;
        expect(await client.readResource({ uri })).toEqual(warm);
        expect(downstreamResourceReads).toEqual([uri]);
        now = startedAt + 60_000;
        expect(await client.readResource({ uri })).toEqual(warm);
        expect(downstreamResourceReads).toEqual([uri, uri]);
      } finally {
        await client?.close();
        clock.mockRestore();
      }
    });

    it('does not acquire personal runtimes for action-denied targets', async () => {
      const server = getServerByName('server-a')!;
      const config = server.config;
      server.config = { ...config!, credentialTemplate: [{ target: 'env', name: 'CONTENT_KEY' }] };
      const acquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
      const acquireRequestScoped = jest.spyOn(
        PrincipalRuntimeService.prototype,
        'acquireRequestScoped',
      );
      grant([]);
      try {
        const client = await connectMcpClient('/mcp/server-a', 'alice-token', '2026-07-28');
        await client.listPrompts();
        await client.listResources();
        await client.listResourceTemplates();
        await client.getPrompt({ name: `server-a${sep()}alpha_prompt` }).catch(() => undefined);
        await client.readResource({ uri: 'memo://alpha' });
        expect(acquire).not.toHaveBeenCalled();
        expect(acquireRequestScoped).not.toHaveBeenCalled();
        expect(upstreamContentCalls).toEqual([]);
      } finally {
        server.config = config;
        acquire.mockRestore();
        acquireRequestScoped.mockRestore();
      }
    });
  });

  describe('V-1: non-$smart routes reject search_tools/describe_tool and never fall back globally', () => {
    it('blocks search_tools and describe_tool over /mcp/team-a and /mcp/server-a', async () => {
      const teamClient = await connectMcpClient('/mcp/team-a', 'alice-token', '2026-07-28');
      const searchResult = await teamClient.callTool({
        name: 'search_tools',
        arguments: { query: 'beta_secret' },
      });
      expect(searchResult.isError).toBe(true);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();

      const describeResult = await teamClient.callTool({
        name: 'describe_tool',
        arguments: { toolName: `server-b${sep()}beta_secret` },
      });
      expect(describeResult.isError).toBe(true);

      const serverClient = await connectMcpClient('/mcp/server-a', 'alice-token', '2026-07-28');
      const directSearch = await serverClient.callTool({
        name: 'search_tools',
        arguments: { query: 'beta_secret' },
      });
      expect(directSearch.isError).toBe(true);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
    });

    it('keeps direct handleSearchToolsRequest/handleDescribeToolRequest strictly scoped for non-$smart groups', async () => {
      const groupSearch = await handleSearchToolsRequest('secret', 10, 'direct-session', 'team-a');
      const groupPayload = JSON.parse(groupSearch.content[0].text);
      expect(groupPayload.tools.map((tool: { serverName: string }) => tool.serverName)).toEqual([
        'server-a',
      ]);

      const directServerSearch = await handleSearchToolsRequest(
        'secret',
        10,
        'direct-session',
        'server-a',
      );
      const serverPayload = JSON.parse(directServerSearch.content[0].text);
      expect(serverPayload.tools.map((tool: { serverName: string }) => tool.serverName)).toEqual([
        'server-a',
      ]);

      const groupDescribe = await handleDescribeToolRequest(
        `server-b${sep()}beta_secret`,
        'direct-session',
        'team-a',
      );
      expect(groupDescribe.isError).toBe(true);
      expect(groupDescribe.content[0].text).toContain('not found');
    });

    it('still allows search_tools on $smart/team-a scoped strictly to team-a', async () => {
      const smartClient = await connectMcpClient('/mcp/$smart/team-a', 'alice-token', '2026-07-28');
      const result = await smartClient.callTool({
        name: 'search_tools',
        arguments: { query: 'ping' },
      });
      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('server-a');
      expect(text).not.toContain('server-b');
    });
  });

  describe('V-2: keyId-scoped toolPolicies and RequestContext on dashboard and legacy OpenAPI routes', () => {
    it('enforces keyId toolPolicies and logs keyId on POST /api/tools/call/:server', async () => {
      // Positive control: admin JWT (no keyId) can call secret_tool
      const adminAllowed = await request(app)
        .post('/api/tools/call/server-a')
        .set('x-auth-token', createUserToken('admin', true))
        .send({ toolName: `server-a${sep()}secret_tool`, arguments: {} });
      expect(adminAllowed.status).toBe(200);
      expect(adminAllowed.body.success).toBe(true);
      expect(adminAllowed.body.data?.content?.[0]?.text).toBe('server-a:secret_tool:ok');
      upstreamToolCalls.length = 0;
      mockLogToolCall.mockClear();

      // Negative check: system all-access bearer key with keyId deny policy is blocked
      const denied = await request(app)
        .post('/api/tools/call/server-a')
        .set('Authorization', 'Bearer sys-all-token')
        .send({ toolName: `server-a${sep()}secret_tool`, arguments: {} });

      expect(denied.status).toBe(200);
      expect(denied.body.data?.isError).toBe(true);
      expect(denied.body.data?.content?.[0]?.text).toContain('Tool not available');
      expect(upstreamToolCalls).toHaveLength(0);

      const allowed = await request(app)
        .post('/api/tools/call/server-a')
        .set('Authorization', 'Bearer sys-all-token')
        .send({ toolName: `server-a${sep()}ping`, arguments: {} });

      expect(allowed.status).toBe(200);
      expect(allowed.body.success).toBe(true);
      expect(allowed.body.data?.content?.[0]?.text).toBe('server-a:ping:ok');
      expect(upstreamToolCalls).toEqual([{ server: 'server-a', name: 'ping' }]);
      expect(mockLogToolCall).toHaveBeenCalledWith(
        expect.objectContaining({
          keyId: 'sys-all-key',
          keyName: 'system-all',
        }),
      );
    });

    it('enforces keyId toolPolicies and logs keyId on POST /api/tools/:serverName/:toolName', async () => {
      const denied = await request(app)
        .post('/api/tools/server-a/secret_tool')
        .set('Authorization', 'Bearer sys-all-token')
        .send({});

      expect(denied.status).toBe(200);
      expect(denied.body.isError).toBe(true);
      expect(denied.body.content?.[0]?.text).toContain('Tool not available');
      expect(upstreamToolCalls).toHaveLength(0);

      const allowed = await request(app)
        .post('/api/tools/server-a/ping')
        .set('Authorization', 'Bearer sys-all-token')
        .send({});

      expect(allowed.status).toBe(200);
      expect(allowed.body.content?.[0]?.text).toBe('server-a:ping:ok');
      expect(upstreamToolCalls).toEqual([{ server: 'server-a', name: 'ping' }]);
      expect(mockLogToolCall).toHaveBeenCalledWith(
        expect.objectContaining({
          keyId: 'sys-all-key',
          keyName: 'system-all',
        }),
      );
    });
  });

  describe('V-3: legacy OpenAPI route scope, group policy, and spec filtering parity', () => {
    it('enforces group visibility, server membership, tool subset, groupId policy, and reserved skill blocking', async () => {
      const bobJwt = createUserToken(bob, false);
      const adminJwt = createUserToken('admin', true);

      // Private group owned by alice is forbidden for bob
      const privateGroupRes = await request(app)
        .post('/api/alice-priv/tools/server-a/ping')
        .set('x-auth-token', bobJwt)
        .send({});
      expect(privateGroupRes.status).toBe(403);
      expect(upstreamToolCalls).toHaveLength(0);

      // server-b is not a member of team-a
      const outsideServerRes = await request(app)
        .post('/api/team-a/tools/server-b/beta_secret')
        .set('x-auth-token', adminJwt)
        .send({});
      expect(outsideServerRes.status).toBe(404);
      expect(upstreamToolCalls).toHaveLength(0);

      // extra_tool is excluded from team-a's member.tools subset
      const excludedToolRes = await request(app)
        .post('/api/team-a/tools/server-a/extra_tool')
        .set('x-auth-token', adminJwt)
        .send({});
      expect(excludedToolRes.status).toBe(404);
      expect(upstreamToolCalls).toHaveLength(0);

      // Direct-server scope mismatch (/api/server-a/tools/server-b/ping)
      const directMismatchRes = await request(app)
        .post('/api/server-a/tools/server-b/ping')
        .set('x-auth-token', adminJwt)
        .send({});
      expect(directMismatchRes.status).toBe(404);
      expect(upstreamToolCalls).toHaveLength(0);

      // groupId-scoped toolPolicy denies secret_tool under team-a even for admin JWT
      const groupPolicyDenied = await request(app)
        .post('/api/team-a/tools/server-a/secret_tool')
        .set('x-auth-token', adminJwt)
        .send({});
      expect(groupPolicyDenied.status).toBe(200);
      expect(groupPolicyDenied.body.isError).toBe(true);
      expect(groupPolicyDenied.body.content?.[0]?.text).toContain('Tool not available');
      expect(upstreamToolCalls).toHaveLength(0);

      // Reserved skill tool name rejected on legacy OpenAPI endpoint
      const skillBlocked = await request(app)
        .post('/api/tools/server-a/mcphub_list_skills')
        .set('x-auth-token', adminJwt)
        .send({});
      expect(skillBlocked.status).toBe(400);
      expect(upstreamToolCalls).toHaveLength(0);

      // Allowed tool inside team-a succeeds
      const allowedGroupCall = await request(app)
        .post('/api/team-a/tools/server-a/ping')
        .set('x-auth-token', bobJwt)
        .send({});
      expect(allowedGroupCall.status).toBe(200);
      expect(allowedGroupCall.body.content?.[0]?.text).toBe('server-a:ping:ok');
      expect(upstreamToolCalls).toEqual([{ server: 'server-a', name: 'ping' }]);
    });

    it('hides policy-denied tools from legacy specs and advertises the group-scoped execution URL', async () => {
      const globalSpec = await request(app)
        .get('/api/openapi.json')
        .set('Authorization', 'Bearer sys-all-token');
      expect(globalSpec.status).toBe(200);
      const globalPaths = Object.keys(globalSpec.body.paths || {});
      expect(globalPaths).toContain('/tools/server-a/ping');
      expect(globalPaths).not.toContain('/tools/server-a/secret_tool');
      expect(new URL(globalSpec.body.servers[0].url).pathname).toBe('/api');

      const adminJwt = createUserToken('admin', true);
      const groupSpec = await request(app)
        .get('/api/team-a/openapi.json')
        .query({ serverUrl: baseUrl })
        .set('x-auth-token', adminJwt);
      expect(groupSpec.status).toBe(200);
      const groupPaths = Object.keys(groupSpec.body.paths || {});
      expect(groupPaths).toContain('/tools/server-a/ping');
      expect(groupPaths).not.toContain('/tools/server-a/secret_tool');

      // Group spec must advertise the group-scoped execution base URL so imported clients
      // stay inside the group's membership and toolPolicies boundary.
      const advertisedServerUrl = groupSpec.body.servers[0].url as string;
      expect(advertisedServerUrl).toBe(`${baseUrl}/api/team-a`);

      const advertisedAllowed = await fetch(`${advertisedServerUrl}/tools/server-a/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-auth-token': adminJwt },
        body: JSON.stringify({}),
      });
      expect(advertisedAllowed.status).toBe(200);
      expect((await advertisedAllowed.json()).content?.[0]?.text).toBe('server-a:ping:ok');
      expect(upstreamToolCalls).toEqual([{ server: 'server-a', name: 'ping' }]);
      upstreamToolCalls.length = 0;

      // Executing a group-denied tool through the advertised URL is still blocked by team-a policy.
      const advertisedDenied = await fetch(`${advertisedServerUrl}/tools/server-a/secret_tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-auth-token': adminJwt },
        body: JSON.stringify({}),
      });
      expect(advertisedDenied.status).toBe(200);
      const deniedBody = await advertisedDenied.json();
      expect(deniedBody.isError).toBe(true);
      expect(deniedBody.content?.[0]?.text).toContain('Tool not available');
      expect(upstreamToolCalls).toHaveLength(0);

      // Out-of-group server through the advertised URL returns 404.
      const advertisedOutside = await fetch(`${advertisedServerUrl}/tools/server-b/beta_secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-auth-token': adminJwt },
        body: JSON.stringify({}),
      });
      expect(advertisedOutside.status).toBe(404);
      expect(upstreamToolCalls).toHaveLength(0);
    });

    it('advertises and executes through the resolved group ID when enableGroupNameRoute is false', async () => {
      const sysDao = getSystemConfigDao();
      const existingConfig = await sysDao.get();
      await sysDao.update({
        routing: {
          ...(existingConfig.routing || {}),
          enableGroupNameRoute: false,
        },
      });
      setCachedSystemConfig(null);

      try {
        const adminJwt = createUserToken('admin', true);

        // Name-based group spec and execution are disabled when enableGroupNameRoute is false.
        const byNameSpec = await request(app)
          .get('/api/team-a/openapi.json')
          .query({ serverUrl: baseUrl })
          .set('x-auth-token', adminJwt);
        expect(byNameSpec.status).toBe(404);

        const byNameExec = await request(app)
          .post('/api/team-a/tools/server-a/ping')
          .set('x-auth-token', adminJwt)
          .send({});
        expect(byNameExec.status).toBe(403);
        expect(upstreamToolCalls).toHaveLength(0);

        // ID-based group spec advertises /api/<group-id> and executes cleanly with groupId policy.
        const byIdSpec = await request(app)
          .get(`/api/${TEAM_A_ID}/openapi.json`)
          .query({ serverUrl: baseUrl })
          .set('x-auth-token', adminJwt);
        expect(byIdSpec.status).toBe(200);
        const advertisedUrl = byIdSpec.body.servers[0].url as string;
        expect(advertisedUrl).toBe(`${baseUrl}/api/${TEAM_A_ID}`);

        const byQuerySpec = await request(app)
          .get('/api/openapi.json')
          .query({ group: TEAM_A_ID, serverUrl: baseUrl })
          .set('x-auth-token', adminJwt);
        expect(byQuerySpec.status).toBe(200);
        expect(byQuerySpec.body.servers[0].url).toBe(`${baseUrl}/api/${TEAM_A_ID}`);

        const allowed = await fetch(`${advertisedUrl}/tools/server-a/ping`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-auth-token': adminJwt },
          body: JSON.stringify({}),
        });
        expect(allowed.status).toBe(200);
        expect((await allowed.json()).content?.[0]?.text).toBe('server-a:ping:ok');
        expect(upstreamToolCalls).toEqual([{ server: 'server-a', name: 'ping' }]);
        upstreamToolCalls.length = 0;

        const denied = await fetch(`${advertisedUrl}/tools/server-a/secret_tool`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-auth-token': adminJwt },
          body: JSON.stringify({}),
        });
        expect(denied.status).toBe(200);
        const deniedBody = await denied.json();
        expect(deniedBody.isError).toBe(true);
        expect(deniedBody.content?.[0]?.text).toContain('Tool not available');
        expect(upstreamToolCalls).toHaveLength(0);
      } finally {
        await sysDao.update({
          routing: {
            ...(existingConfig.routing || {}),
            enableGroupNameRoute: true,
          },
        });
        setCachedSystemConfig(null);
      }
    });
  });

  describe('V-7: legacy MCP/SSE session ownership binding and no credential inheritance', () => {
    it('rejects cross-principal POST/GET/DELETE on a legacy Streamable HTTP session while preserving the owner session', async () => {
      const sessionId = await initLegacyStreamableSession('/mcp/team-a', 'alice-token');

      const crossPost = await fetch(`${baseUrl}/mcp/team-a`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer bob-token',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(crossPost.status).toBe(403);
      expect(await crossPost.json()).toMatchObject({
        error: 'forbidden',
        error_description: 'Session owner mismatch',
      });

      const crossGet = await fetch(`${baseUrl}/mcp/team-a`, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          authorization: 'Bearer bob-token',
          'mcp-session-id': sessionId,
        },
      });
      expect(crossGet.status).toBe(403);
      expect(await crossGet.json()).toMatchObject({
        error: 'forbidden',
        error_description: 'Session owner mismatch',
      });

      const crossDelete = await fetch(`${baseUrl}/mcp/team-a`, {
        method: 'DELETE',
        headers: {
          authorization: 'Bearer bob-token',
          'mcp-session-id': sessionId,
        },
      });
      expect(crossDelete.status).toBe(403);
      expect(await crossDelete.json()).toMatchObject({
        error: 'forbidden',
        error_description: 'Session owner mismatch',
      });

      // Alice's session must still be intact and usable
      expect(transports[sessionId]).toBeDefined();
      const ownerPost = await fetch(`${baseUrl}/mcp/team-a`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer alice-token',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      expect(ownerPost.status).toBe(200);
      await ownerPost.text();

      // When enableBearerAuth is disabled, an unauthenticated caller still cannot hijack Alice's session
      const sysDao = getSystemConfigDao();
      const existingConfig = await sysDao.get();
      await sysDao.update({
        routing: {
          ...(existingConfig.routing || {}),
          enableBearerAuth: false,
        },
      });
      setCachedSystemConfig(null);

      try {
        const unauthHijack = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
        });
        expect(unauthHijack.status).toBe(403);
        expect(await unauthHijack.json()).toMatchObject({
          error: 'forbidden',
          error_description: 'Session owner mismatch',
        });
      } finally {
        await sysDao.update({
          routing: {
            ...(existingConfig.routing || {}),
            enableBearerAuth: true,
          },
        });
        setCachedSystemConfig(null);
      }
    });

    it('rejects cross-principal and unauthenticated POST /messages on legacy SSE sessions', async () => {
      const sseSession = await openLegacySseSession('/sse/team-a', 'alice-token');
      try {
        const crossMsg = await fetch(`${baseUrl}/messages?sessionId=${sseSession.sessionId}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer bob-token',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(crossMsg.status).toBe(403);
        expect(await crossMsg.json()).toMatchObject({
          error: 'forbidden',
          error_description: 'Session owner mismatch',
        });

        const sysDao = getSystemConfigDao();
        const existingConfig = await sysDao.get();
        await sysDao.update({
          routing: {
            ...(existingConfig.routing || {}),
            enableBearerAuth: false,
          },
        });
        setCachedSystemConfig(null);

        try {
          const unauthMsg = await fetch(`${baseUrl}/messages?sessionId=${sseSession.sessionId}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          });
          expect(unauthMsg.status).toBe(403);
          expect(await unauthMsg.json()).toMatchObject({
            error: 'forbidden',
            error_description: 'Session owner mismatch',
          });
        } finally {
          await sysDao.update({
            routing: {
              ...(existingConfig.routing || {}),
              enableBearerAuth: true,
            },
          });
          setCachedSystemConfig(null);
        }
      } finally {
        sseSession.close();
      }
    });

    it('enforces original owner binding across session recovery on POST and auxiliary requests', async () => {
      const sysDao = getSystemConfigDao();
      const existingConfig = await sysDao.get();
      await sysDao.update({ enableSessionRebuild: true });
      setCachedSystemConfig(null);

      try {
        const aliceSessionId = await initLegacyStreamableSession('/mcp/team-a', 'alice-token');
        // Simulate transport eviction / process restart while retaining the same JWT_SECRET
        delete transports[aliceSessionId];
        deleteMcpServer(aliceSessionId);

        // Bob cannot recover Alice's evicted session via POST, GET, or DELETE
        const bobPost = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer bob-token',
            'mcp-session-id': aliceSessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(bobPost.status).toBe(404);
        expect(transports[aliceSessionId]).toBeUndefined();

        const bobGet = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            authorization: 'Bearer bob-token',
            'mcp-session-id': aliceSessionId,
          },
        });
        expect(bobGet.status).toBe(404);
        expect(transports[aliceSessionId]).toBeUndefined();

        const bobDelete = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer bob-token',
            'mcp-session-id': aliceSessionId,
          },
        });
        expect(bobDelete.status).toBe(404);
        expect(transports[aliceSessionId]).toBeUndefined();

        // Unbound / fabricated session IDs require a fresh handshake
        const unboundPost = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer alice-token',
            'mcp-session-id': 'unbound-fabricated-session-id',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        });
        expect(unboundPost.status).toBe(404);
        expect(transports['unbound-fabricated-session-id']).toBeUndefined();

        // Original owner Alice recovers transparently and retains her owner binding
        const aliceRecover = await fetch(`${baseUrl}/mcp/team-a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer alice-token',
            'mcp-session-id': aliceSessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
        });
        expect(aliceRecover.status).toBe(200);
        await aliceRecover.text();
        expect(transports[aliceSessionId]?.owner).toMatchObject({
          username: alice,
          keyId: 'alice-key',
        });
      } finally {
        await sysDao.update({
          enableSessionRebuild: existingConfig.enableSessionRebuild ?? false,
        });
        setCachedSystemConfig(null);
      }
    });
  });

  describe('V-8: replica-mode authoritative ServerDao & UserDao checks across MCP operations', () => {
    it('hides stale-public server-a across tools/prompts/resources and rejects disabled users immediately', async () => {
      process.env.MCPHUB_REPLICA_MODE = 'true';
      const serverDao = getServerDao();
      const userDao = getUserDao();
      const userContext = UserContextService.getInstance();
      const bobUser = { id: 'uid-bob', username: bob, password: '', isAdmin: false };

      try {
        // Flip server-a to private in persistent storage WITHOUT updating in-memory serverInfos
        await serverDao.update('server-a', { visibility: 'private', owner: 'admin' });
        expect(getServerByName('server-a')?.visibility).toBe('public');

        userContext.setCurrentUser(bobUser);
        try {
          const toolsResult = await handleListToolsRequest({}, { sessionId: 'replica-s1' });
          const toolNames = toolsResult.tools.map((tool: { name: string }) => tool.name);
          expect(toolNames.some((name: string) => name.startsWith(`server-a${sep()}`))).toBe(false);
          expect(toolNames.some((name: string) => name.startsWith(`server-b${sep()}`))).toBe(true);

          const promptsResult = await handleListPromptsRequest({}, { sessionId: 'replica-s1' });
          const promptNames = promptsResult.prompts.map((prompt: { name: string }) => prompt.name);
          expect(promptNames).not.toContain(`server-a${sep()}alpha_prompt`);
          expect(promptNames).toContain(`server-b${sep()}beta_prompt`);

          const promptResult = await handleGetPromptRequest(
            { params: { name: `server-a${sep()}alpha_prompt`, arguments: {} } },
            { sessionId: 'replica-s1' },
          );
          expect(promptResult.isError).toBe(true);
          expect(promptResult.content?.[0]?.text).toContain('Prompt not available');

          const resourcesResult = await handleListResourcesRequest({}, { sessionId: 'replica-s1' });
          const resourceUris = resourcesResult.resources.map((res: { uri: string }) => res.uri);
          expect(resourceUris).not.toContain('memo://alpha');
          expect(resourceUris).toContain('memo://beta');

          const readResult = await handleReadResourceRequest(
            { params: { uri: 'memo://alpha' } },
            { sessionId: 'replica-s1' },
          );
          expect(readResult.contents?.[0]?.text).toContain('Resource not found');
        } finally {
          userContext.clearCurrentUser();
        }

        // Disable bob in persistent storage: even tools on server-b must immediately fail closed
        await userDao.update(bob, { disabled: true });

        userContext.setCurrentUser(bobUser);
        try {
          await expect(
            handleListToolsRequest({}, { sessionId: 'replica-s2' }),
          ).rejects.toThrow('User no longer exists');

          await expect(
            handleCallToolRequest(
              { params: { name: `server-b${sep()}ping`, arguments: {} } },
              { sessionId: 'replica-s2', server: 'server-b' },
            ),
          ).rejects.toThrow('User no longer exists');
        } finally {
          userContext.clearCurrentUser();
        }
      } finally {
        await serverDao.update('server-a', { visibility: 'public', owner: 'admin' });
        await userDao.update(bob, { disabled: false });
        delete process.env.MCPHUB_REPLICA_MODE;
      }
    });
  });
});
