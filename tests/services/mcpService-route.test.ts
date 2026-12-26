// Route servers through the public MCP handlers: request scoping, tool policies,
// per-user primaries and on-demand members (#1961).
const mockCallTool = jest.fn();
const mockListTools = jest.fn();
const mockConnect = jest.fn().mockResolvedValue(undefined);

const mockClient = {
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
  connect: mockConnect,
  close: jest.fn(),
  getServerVersion: jest.fn(() => ({ name: 'onec', version: '1.0.0' })),
  getInstructions: jest.fn(() => undefined),
  getServerCapabilities: jest.fn(() => ({ tools: {} })),
  listTools: mockListTools,
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  getPrompt: jest.fn(),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
  callTool: mockCallTool,
};

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => mockClient),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn(),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  registerOAuthClient: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/groupService.js', () => ({
  normalizeGroupServers: jest.requireActual('../../src/services/groupService.js')
    .normalizeGroupServers,
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any) => data,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

const mockLogToolCall = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: mockLogToolCall,
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const mockFindAll = jest.fn(async () => []);
const mockFindById = jest.fn();
const mockFindUser = jest.fn().mockResolvedValue(undefined);
const mockExists = jest.fn().mockResolvedValue(true);
const mockUpdate = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: mockFindAll,
    findById: mockFindById,
    exists: mockExists,
    update: mockUpdate,
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn(async () => undefined),
    findById: jest.fn(async () => undefined),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: mockFindUser,
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(() => {
    throw new Error('No snapshot store in legacy lifecycle tests');
  }),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));


const mockGetToolPolicy = jest.fn();
jest.mock('../../src/services/toolPolicyService.js', () => ({
  getToolPolicy: (...args: unknown[]) => mockGetToolPolicy(...args),
}));

import express from 'express';
import request from 'supertest';
import { executeToolViaOpenAPI } from '../../src/controllers/openApiController.js';
import * as mcpService from '../../src/services/mcpService.js';
import { personalAuthorizationRequired } from '../../src/services/personalOAuthService.js';
import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';
import { evaluateRouteServer } from '../../src/services/routeServerService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { upstreamListOwner } from '../../src/services/upstreamListRefresh.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { waitForIdle } from '../../src/services/embeddingSyncScheduler.js';
import { initSmartRoutingService } from '../../src/services/smartRoutingService.js';
import {
  removeServerToolEmbeddings,
  saveToolsAsVectorEmbeddings,
} from '../../src/services/vectorSearchService.js';

const upstream = (name: string, overrides: Record<string, any> = {}): any => ({
  name,
  serverInfoName: 'onec',
  version: '1.0.0',
  status: 'connected',
  enabled: true,
  error: null,
  client: mockClient,
  tools: [{ name: `${name}::query`, description: 'query', inputSchema: { type: 'object' } }],
  prompts: [],
  resources: [],
  options: {},
  config: { type: 'streamable-http', url: `http://127.0.0.1:9/${name}` },
  ...overrides,
});
const makeRoute = (): any =>
  upstream('onec', {
    status: 'disconnected',
    client: undefined,
    tools: [],
    config: { type: 'route', route: { primary: 'rt', members: { rt: 'rt', ut: 'ut' } } },
  });
const policy = (active: boolean, denied: string[] = []) => {
  const decide = (name: string) => ({
    decision: denied.includes(name) ? 'deny' : 'allow',
    reason: 'test',
  });
  return {
    active,
    authorize: decide,
    authorizeAsync: async (name: string) => decide(name),
    filterTools: (_name: string, tools: any[]) => tools,
    filterToolsAsync: async (_name: string, tools: any[]) => tools,
    serverId: (name: string) => name,
    groupId: undefined,
  };
};
const call = (group: string | undefined, name: string) =>
  RequestContextService.getInstance().runWithCustomRequestContext(
    { headers: { 'x-mcp-route': 'ut' } },
    () =>
      mcpService.handleCallToolRequest(
        { params: { name, arguments: {} } },
        { sessionId: 's', group },
      ),
  );

const personal = (name: string): any =>
  upstream(name, {
    status: 'disconnected',
    client: undefined,
    tools: [],
    config: {
      type: 'streamable-http',
      url: 'http://127.0.0.1:9',
      credentialTemplate: [{ target: 'headers', name: 'X-Key' }],
    },
  });
const alice = { username: 'alice', password: '', isAdmin: false } as any;
const settle = () => new Promise((resolve) => setImmediate(resolve));
const indexed = () =>
  (saveToolsAsVectorEmbeddings as jest.Mock).mock.calls.map(([name, tools]) => [
    name,
    tools.map((tool: any) => tool.name),
  ]);
const asAlice = <T>(action: () => Promise<T>): Promise<T> =>
  UserContextService.getInstance().runWithContext(action, alice);

describe('route servers through mcpService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockGetToolPolicy.mockResolvedValue(policy(false));
    mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });
    mockListTools.mockResolvedValue({
      tools: [{ name: 'query', description: 'query', inputSchema: { type: 'object' } }],
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('dispatches a route call on the global endpoint while a tool policy is active', async () => {
    const route = makeRoute();
    const servers = [upstream('rt'), upstream('ut'), route];
    evaluateRouteServer(route, servers);
    mcpService.setServerInfosForTest(servers);
    mockGetToolPolicy.mockResolvedValue(policy(true));

    const result = await call(undefined, 'onec::query');
    expect(result.content[0].text).toBe('pong');
  });

  it("does not let one caller's restrictions change the shared route", async () => {
    const route = makeRoute();
    const servers = [upstream('rt'), upstream('ut'), route];
    evaluateRouteServer(route, servers);
    mcpService.setServerInfosForTest(servers);
    mockGetToolPolicy.mockResolvedValue(policy(true, ['rt']));

    await expect(mcpService.handleListToolsRequest({}, { group: 'onec' })).rejects.toThrow(
      /onec.*unavailable/,
    );
    expect(route.status).toBe('connected');
    expect(route.tools).toHaveLength(1);
  });

  it('calls through a route whose primary only connects per user', async () => {
    const template = { credentialTemplate: [{ id: 'c' }] };
    const primary = upstream('rt', { status: 'disconnected', client: undefined, tools: [] });
    primary.config = { ...primary.config, ...template };
    const route = makeRoute();
    mcpService.setServerInfosForTest([primary, upstream('ut'), route]);
    jest.spyOn(PrincipalRuntimeService.prototype, 'acquire').mockResolvedValue({
      info: upstream('rt', { config: primary.config }),
      release: jest.fn(),
    } as any);

    const result = await UserContextService.getInstance().runWithContext(() => call('onec', 'query'), {
      username: 'alice',
      password: '',
      isAdmin: false,
    } as any);
    expect(result.content[0].text).toBe('pong');
    expect(route.tools).toEqual([]);
  });

  it.each([
    ['1.0.0', false],
    ['2.0.0', true],
  ])('wakes a sleeping member and checks its identity again (%s)', async (version, rejected) => {
    const config = { type: 'stdio', command: 'node', startOnDemand: true };
    // Restored from a snapshot: tools are cached, identity is not known yet.
    const member = upstream('ut', {
      status: 'disconnected',
      client: undefined,
      serverInfoName: undefined,
      version: undefined,
      config,
    });
    const route = makeRoute();
    const servers = [upstream('rt'), member, route];
    evaluateRouteServer(route, servers);
    mcpService.setServerInfosForTest(servers);
    mockFindById.mockImplementation(async (name: string) =>
      name === 'ut' ? { name, enabled: true, ...config } : undefined,
    );
    jest.spyOn(mcpService, 'createTransportFromConfig').mockResolvedValue({} as any);
    mockClient.getServerVersion.mockReturnValue({ name: 'onec', version });

    const result = await call('onec', 'query');
    expect(member.status).toBe('connected');
    if (rejected) {
      expect(result.content[0].text).toContain('Version mismatch');
      expect(mockCallTool).not.toHaveBeenCalled();
    } else {
      expect(result.content[0].text).toBe('pong');
    }
    mcpService.cleanupAllServers();
  });

  it.each([
    ['ut', 'pong'],
    [undefined, 'Missing required X-MCP-Route'],
  ])('runs a dashboard test call on the member in X-MCP-Route (%s)', async (key, expected) => {
    const route = makeRoute();
    const member = upstream('ut', { client: { ...mockClient, callTool: jest.fn(mockCallTool) } });
    const servers = [upstream('rt'), member, route];
    evaluateRouteServer(route, servers);
    mcpService.setServerInfosForTest(servers);
    const app = express();
    app.use(express.json());
    app.post('/api/tools/:serverName/:toolName', executeToolViaOpenAPI);

    const call = request(app).post('/api/tools/onec/onec::query');
    if (key) call.set('X-MCP-Route', key);
    const response = await call.send({});

    expect(response.body.content[0].text).toContain(expected);
    expect(member.client.callTool).toHaveBeenCalledTimes(key ? 1 : 0);
  });

  describe('when the caller has not authorized a route member', () => {
    beforeEach(() => {
      jest
        .spyOn(PrincipalRuntimeService.prototype, 'acquire')
        .mockImplementation(async (name: string) => {
          throw personalAuthorizationRequired(name);
        });
    });

    it.each([
      ['primary, direct route', 'rt', 'onec', 'query'],
      ['primary, global endpoint', 'rt', undefined, 'onec::query'],
      ['selected member', 'ut', 'onec', 'query'],
    ])('asks for authorization on a call (%s)', async (_label, name, group, tool) => {
      const other = name === 'rt' ? 'ut' : 'rt';
      const route = makeRoute();
      const servers = [personal(name), upstream(other), route];
      evaluateRouteServer(route, servers);
      mcpService.setServerInfosForTest(servers);

      const result = await asAlice(() => call(group, tool));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`Personal authorization required for '${name}'`);
    });

    it('asks for authorization when listing the route', async () => {
      mcpService.setServerInfosForTest([personal('rt'), upstream('ut'), makeRoute()]);
      await expect(
        asAlice(() => mcpService.handleListToolsRequest({}, { group: 'onec' })),
      ).rejects.toMatchObject({
        data: { code: 'PERSONAL_AUTHORIZATION_REQUIRED', servers: ['rt'] },
      });
    });

    it('lists the route when only another member needs authorization', async () => {
      mcpService.setServerInfosForTest([upstream('rt'), personal('ut'), makeRoute()]);
      const listed = await asAlice(() =>
        mcpService.handleListToolsRequest({}, { group: 'onec' }),
      );
      expect(listed.tools).toHaveLength(1);
    });
  });

  describe('over a primary that connects per user', () => {
    // What a user gets back: a live connection, or cached tools while it is idle.
    const own = (status: string): any => ({ ...personal('rt'), ...upstream('rt', { status }) });
    const acquireAs = (info: any) =>
      jest
        .spyOn(PrincipalRuntimeService.prototype, 'acquire')
        .mockImplementation(async (_name: string, principal: any) => {
          if (principal.username !== 'alice') throw personalAuthorizationRequired('rt');
          return { info, release: jest.fn() };
        });
    const withConfig = (status: string) => ({ ...own(status), config: personal('rt').config });
    const visibility = 'public';
    afterEach(() => mockFindAll.mockResolvedValue([]));

    it.each(['connected', 'disconnected'])(
      'shows each viewer the route through their own %s primary',
      async (status) => {
        const route = makeRoute();
        const servers = [{ ...personal('rt'), visibility }, upstream('ut'), route];
        mcpService.setServerInfosForTest(servers);
        mockFindAll.mockResolvedValue(servers.map(({ name, config }) => ({ name, ...config })));
        acquireAs(withConfig(status));

        const listFor = async (viewer: any) =>
          (await mcpService.getServersInfo(undefined, undefined, viewer)).find(
            (info) => info.name === 'onec',
          )!;
        const mine = await listFor(alice);
        const other = await listFor({ username: 'bob', isAdmin: false });

        expect(mine.routeStatus?.members.map((member) => member.status)).toEqual(['ok', 'ok']);
        expect(mine.status).toBe('connected');
        expect(mine.tools.map((tool) => tool.name)).toEqual(['onec::query']);
        expect(other.routeStatus?.status).toBe('error');
        expect(route.status).toBe('disconnected');
        expect(route.tools).toEqual([]);
      },
    );

    it('re-checks the route with the connection of the user who asked', async () => {
      const route = makeRoute();
      mcpService.setServerInfosForTest([
        { ...personal('rt'), visibility },
        upstream('ut', { visibility }),
        route,
      ]);
      acquireAs({ ...withConfig('connected'), visibility });

      const mine = await mcpService.recheckRouteServer('onec', alice);
      expect(mine?.members.map((member) => member.status)).toEqual(['ok', 'ok']);
      expect(route.tools).toEqual([]);
    });

    it('lists the route from cached tools while the primary is idle', async () => {
      mcpService.setServerInfosForTest([personal('rt'), upstream('ut'), makeRoute()]);
      acquireAs(withConfig('disconnected'));
      const listed = await asAlice(() => mcpService.handleListToolsRequest({}, { group: 'onec' }));
      expect(listed.tools.map((tool: any) => tool.name)).toEqual(['query']);
    });

    it('indexes the route together with the primary', async () => {
      mcpService.setServerInfosForTest([personal('rt'), upstream('ut'), makeRoute()]);
      await mcpService.syncCredentialServerToolEmbeddings('rt', own('connected').tools, {
        partial: true,
      });
      expect(indexed()).toEqual([
        ['rt', ['rt::query']],
        ['onec', ['onec::query']],
      ]);
    });
  });

  describe('search index', () => {
    const revalidate = async () => {
      mcpService.broadcastToolListChanged();
      await settle();
      await waitForIdle();
    };

    it('indexes a route once and again when its tools change', async () => {
      const primary = upstream('rt');
      mcpService.setServerInfosForTest([primary, upstream('ut'), makeRoute()]);
      await revalidate();
      await revalidate();
      expect(indexed()).toEqual([['onec', ['onec::query']]]);

      primary.tools = [...primary.tools, { ...primary.tools[0], name: 'rt::added' }];
      await revalidate();
      expect(indexed().slice(1)).toEqual([['onec', ['onec::added', 'onec::query']]]);
    });

    it('retries a failed sync after a pause, without a tool change', async () => {
      (saveToolsAsVectorEmbeddings as jest.Mock).mockRejectedValueOnce(new Error('provider down'));
      const now = jest.spyOn(Date, 'now');
      const start = Date.now();
      mcpService.setServerInfosForTest([upstream('rt'), upstream('ut'), makeRoute()]);
      await revalidate();
      await revalidate();
      expect(indexed()).toHaveLength(1);

      now.mockReturnValue(start + 120_000);
      await revalidate();
      await revalidate();
      expect(indexed()).toEqual([
        ['onec', ['onec::query']],
        ['onec', ['onec::query']],
      ]);
    });

    it('keeps the rows while the primary is away or has not listed its tools', async () => {
      const primary = upstream('rt');
      mcpService.setServerInfosForTest([primary, upstream('ut'), makeRoute()]);
      await revalidate();
      primary.status = 'disconnected';
      await revalidate();
      Object.assign(primary, { status: 'connected', tools: [] });
      await revalidate();
      expect(indexed()).toEqual([['onec', ['onec::query']]]);
      expect(removeServerToolEmbeddings).not.toHaveBeenCalled();
    });

    it('clears the rows once the primary reports no tools', async () => {
      const primary = upstream('rt');
      mcpService.setServerInfosForTest([primary, upstream('ut'), makeRoute()]);
      await revalidate();
      mcpService.updateServerToolsCache(primary, []);
      await revalidate();
      expect(removeServerToolEmbeddings).toHaveBeenCalledWith('onec');
    });

    it('offers a route to Smart Routing only to callers who can see its primary', async () => {
      await mcpService.initUpstreamServers();
      const resolveRoutes = (initSmartRoutingService as jest.Mock).mock.calls[0][3];
      const route = makeRoute();
      const servers = [upstream('rt'), upstream('ut'), route];
      mcpService.setServerInfosForTest(servers);
      const visible = await resolveRoutes(servers);
      expect(visible.map((info: any) => [info.name, info.status])).toContainEqual([
        'onec',
        'connected',
      ]);
      expect(route.status).toBe('disconnected');

      mcpService.setServerInfosForTest([servers[1], route]);
      const hidden = await resolveRoutes([servers[1], route]);
      expect(hidden.map((info: any) => info.name)).toEqual(['ut']);
    });
  });

  it('refreshes a modern primary and the called member before using the route', async () => {
    const tools = (...names: string[]) => ({
      tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
    });
    const modern = (name: string, list: jest.Mock) =>
      upstream(name, {
        client: {
          ...mockClient,
          [upstreamListOwner]: {},
          listTools: list,
          getProtocolEra: () => 'modern',
        },
      });
    const primaryList = jest.fn(async () => tools('query', 'added'));
    const memberList = jest.fn(async () => tools('query', 'added'));
    const idleList = jest.fn(async () => tools('query'));
    const route = makeRoute();
    route.config.route.members.other = 'other';
    mcpService.setServerInfosForTest([
      modern('rt', primaryList),
      modern('ut', memberList),
      modern('other', idleList),
      route,
    ]);

    const listed = await mcpService.handleListToolsRequest({}, { group: 'onec' });
    expect(listed.tools.map((tool: any) => tool.name)).toEqual(['added', 'query']);
    expect(memberList).not.toHaveBeenCalled();

    const result = await call('onec', 'added');
    expect(result.content[0].text).toBe('pong');
    expect(idleList).not.toHaveBeenCalled();
  });

  it('re-indexes a member whose tools changed during a re-check', async () => {
    const route = makeRoute();
    mcpService.setServerInfosForTest([upstream('rt'), upstream('ut'), route]);
    const query = { name: 'query', description: 'query', inputSchema: { type: 'object' } };
    mockListTools
      .mockResolvedValueOnce({ tools: [query] })
      .mockResolvedValueOnce({ tools: [query, { ...query, name: 'added' }] });

    const status = await mcpService.recheckRouteServer('onec');
    await new Promise((resolve) => setImmediate(resolve));

    expect(status?.members.find((member) => member.synonym === 'ut')?.status).toBe('error');
    expect(indexed().map(([name]) => name)).toEqual(['ut', 'onec']);
  });
});
