import { describe, expect, it, jest } from '@jest/globals';

const mockGetToolPolicy = jest.fn<any>(async () => ({
  authorize: () => ({ decision: 'allow', reason: 'default' }),
  authorizeAsync: async () => ({ decision: 'allow', reason: 'default' }),
  serverId: (name: string) => name,
  groupId: undefined,
}));

jest.mock('../../src/services/toolPolicyService.js', () => ({
  getToolPolicy: (...args: any[]) => mockGetToolPolicy(...args),
}));

jest.mock('../../src/utils/mcpRequestGroup.js', () => ({
  getMcpRequestGroup: (extra?: { group?: string }) => extra?.group,
}));

jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: async (result: any) => result,
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({
    logToolCall: jest.fn(async () => undefined),
  }),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => ({
    findById: async () => null,
  }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
}));

jest.mock('../../src/services/mcpConnectionLifecycle.js', () => ({
  isStdioServer: () => false,
}));

jest.mock('../../src/services/groupService.js', () => ({
  getGroupServerExposedName: (cfg: any) => cfg?.alias || cfg?.name,
  getServerConfigsInGroup: async () => [],
  getServersInGroup: async () => [],
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: jest.fn(),
}));

import type { IGroup, ServerInfo, Tool } from '../../src/types/index.js';
import { createToolHandlers } from '../../src/services/mcpTools.js';
import { evaluateRouteServer } from '../../src/services/routeServerService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

const makeTool = (serverName: string, rawName: string): Tool => ({
  name: `${serverName}-${rawName}`,
  description: `Run ${rawName}`,
  inputSchema: {
    type: 'object',
    properties: { sql: { type: 'string' } },
    required: ['sql'],
  },
});

const makeUpstream = (name: string, overrides: Partial<ServerInfo> = {}): ServerInfo => ({
  name,
  serverInfoName: 'onec-data-mcp',
  version: '1.0.0',
  status: 'connected',
  error: null,
  client: {} as any,
  tools: [makeTool(name, 'execute_query'), makeTool(name, 'validate_query')],
  prompts: [],
  resources: [],
  createTime: Date.now(),
  enabled: true,
  config: { type: 'streamable-http', url: `http://127.0.0.1:9000/${name}` },
  ...overrides,
});

const makeRoute = (): ServerInfo => ({
  name: 'data_onec',
  status: 'disconnected',
  error: null,
  tools: [],
  prompts: [],
  resources: [],
  createTime: Date.now(),
  enabled: true,
  config: {
    type: 'route',
    route: {
      primary: 'data_rt_test',
      requireIdentical: true,
      members: {
        rt_test: 'data_rt_test',
        ut: 'data_ut',
        ut_bad: 'data_ut_bad',
      },
    },
  },
});

const buildHarness = (servers: ServerInfo[], groups: IGroup[] = []) => {
  const callToolWithReconnect = jest.fn(async (info: ServerInfo, params: any) => ({
    content: [{ type: 'text', text: JSON.stringify({ server: info.name, tool: params.name, args: params.arguments }) }],
  }));

  const handlers = createToolHandlers({
    getVisibleServerInfos: () => servers,
    getVisibleServerByName: (name) => servers.find((s) => s.name === name),
    getServerByName: (name) => servers.find((s) => s.name === name),
    getDownstreamServer: () => undefined,
    getMcpAppsRouteContext: async () => ({ enabled: false }),
    getFilteredServerInfosForGroup: async (group) => {
      if (!group) {
        return { filteredServerInfos: servers, serverConfigsByName: new Map() };
      }
      const foundGroup = groups.find((g) => g.name === group || g.id === group);
      if (foundGroup) {
        const configs = new Map(
          (foundGroup.servers as any[]).map((entry) =>
            typeof entry === 'string' ? [entry, { name: entry }] : [entry.name, entry],
          ),
        );
        return {
          filteredServerInfos: servers.filter((s) => configs.has(s.name)),
          serverConfigsByName: configs,
        };
      }
      return {
        filteredServerInfos: servers.filter((s) => s.name === group),
        serverConfigsByName: new Map(),
      };
    },
    findRouteGroup: async (group) => groups.find((g) => g.name === group || g.id === group) ?? null,
    filterToolsByConfig: async (_serverName, tools) => tools,
    filterToolsByGroup: async (_group, serverName, tools, config) => {
      if (config?.tools && Array.isArray(config.tools)) {
        const allowed = new Set(config.tools.map((t) => `${serverName}-${t}`));
        return tools.filter((t) => allowed.has(t.name));
      }
      return tools;
    },
    resolveDescriptionOverride: (description) => description ?? '',
    classifyUnavailableReason: () => 'tool-not-found',
    beginOnDemandToolCall: () => undefined,
    ensureServerReady: async () => {},
    acquireClientState: () => ({ id: 'state-1', release: () => {} }),
    getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
    callToolWithReconnect: callToolWithReconnect as any,
    withoutHiddenArguments: (info, toolName, args) => {
      const hidden = info.config?.tools?.[toolName]?.hiddenParams ?? [];
      if (!args || typeof args !== 'object') return args;
      return Object.fromEntries(Object.entries(args).filter(([key]) => !hidden.includes(key))) as any;
    },
    withStagingTools: async (_group, listed) => ({ tools: listed.map((item) => item.tool) }),
    dispatchCodeModeToolCall: async () => ({ content: [] }),
    refreshRouteServer: (routeInfo) => evaluateRouteServer(routeInfo, servers),
  });

  return { handlers, callToolWithReconnect };
};

describe('mcpTools route server handling (#1961)', () => {
  it('lists primary tools with raw names on direct /mcp/{route} and dispatches by X-MCP-Route header', async () => {
    const primary = makeUpstream('data_rt_test');
    const ut = makeUpstream('data_ut');
    const utBad = makeUpstream('data_ut_bad', { version: '2.0.0' });
    const route = makeRoute();
    const servers = [primary, ut, utBad, route];
    evaluateRouteServer(route, servers);

    const { handlers, callToolWithReconnect } = buildHarness(servers);

    const listed = await handlers.handleListToolsRequestImpl({}, { group: 'data_onec' });
    expect(listed.tools.map((t: Tool) => t.name)).toEqual(['execute_query', 'validate_query']);

    const requestContext = RequestContextService.getInstance();
    const result = await requestContext.runWithCustomRequestContext(
      { headers: { 'x-mcp-route': 'ut' }, group: 'data_onec' },
      () =>
        handlers.handleCallToolRequestImpl(
          { params: { name: 'execute_query', arguments: { sql: 'SELECT 1' } } },
          { group: 'data_onec' },
        ),
    );

    expect(callToolWithReconnect).toHaveBeenCalledTimes(1);
    expect(callToolWithReconnect).toHaveBeenCalledWith(
      ut,
      { name: 'execute_query', arguments: { sql: 'SELECT 1' } },
      expect.anything(),
      1,
      undefined,
      expect.anything(),
      undefined,
    );
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      server: 'data_ut',
      tool: 'execute_query',
      args: { sql: 'SELECT 1' },
    });
  });

  it('returns CallToolResult with isError: true on missing/unknown X-MCP-Route or failed member', async () => {
    const primary = makeUpstream('data_rt_test');
    const ut = makeUpstream('data_ut');
    const utBad = makeUpstream('data_ut_bad', { version: '2.0.0' });
    const route = makeRoute();
    const servers = [primary, ut, utBad, route];
    evaluateRouteServer(route, servers);

    const { handlers, callToolWithReconnect } = buildHarness(servers);
    const requestContext = RequestContextService.getInstance();

    const missingResult = await requestContext.runWithCustomRequestContext(
      { headers: {}, group: 'data_onec' },
      () =>
        handlers.handleCallToolRequestImpl(
          { params: { name: 'execute_query', arguments: { sql: 'SELECT 1' } } },
          { group: 'data_onec' },
        ),
    );
    expect(missingResult.isError).toBe(true);
    expect(missingResult.content[0].text).toContain('Missing required X-MCP-Route');
    expect(missingResult.content[0].text).toContain('rt_test');
    expect(missingResult.content[0].text).toContain('ut');
    expect(callToolWithReconnect).not.toHaveBeenCalled();

    const badMemberResult = await requestContext.runWithCustomRequestContext(
      { headers: { 'x-mcp-route': 'ut_bad' }, group: 'data_onec' },
      () =>
        handlers.handleCallToolRequestImpl(
          { params: { name: 'execute_query', arguments: { sql: 'SELECT 1' } } },
          { group: 'data_onec' },
        ),
    );
    expect(badMemberResult.isError).toBe(true);
    expect(badMemberResult.content[0].text).toContain('Version mismatch');
    expect(callToolWithReconnect).not.toHaveBeenCalled();
  });

  it('supports reusing one route across multiple groups and fails the whole mixed Group tools/list when primary is down', async () => {
    const primary = makeUpstream('data_rt_test');
    const ut = makeUpstream('data_ut');
    const other = makeUpstream('other_srv', {
      serverInfoName: 'other-mcp',
      tools: [makeTool('other_srv', 'ping')],
    });
    const route = makeRoute();
    route.config!.route!.members = { rt_test: 'data_rt_test', ut: 'data_ut' };
    const servers = [primary, ut, other, route];
    evaluateRouteServer(route, servers);

    const groups: IGroup[] = [
      {
        id: 'g-analysts',
        name: 'analysts',
        servers: [
          { name: 'other_srv', tools: 'all' },
          { name: 'data_onec', tools: ['validate_query'], preserveToolNames: true },
        ],
      },
      {
        id: 'g-devs',
        name: 'developers',
        servers: [{ name: 'data_onec', tools: 'all', preserveToolNames: true }],
      },
    ];

    const { handlers } = buildHarness(servers, groups);

    // Analysts only see validate_query from data_onec + other_srv-ping
    const analystTools = await handlers.handleListToolsRequestImpl({}, { group: 'analysts' });
    expect(analystTools.tools.map((t: Tool) => t.name)).toEqual(['other_srv-ping', 'validate_query']);

    // Developers see both tools from data_onec
    const devTools = await handlers.handleListToolsRequestImpl({}, { group: 'developers' });
    expect(devTools.tools.map((t: Tool) => t.name)).toEqual(['execute_query', 'validate_query']);

    // Primary goes down -> whole mixed Group tools/list fails closed (JSON-RPC error)
    primary.status = 'disconnected';
    primary.error = 'connection reset';

    await expect(
      handlers.handleListToolsRequestImpl({}, { group: 'analysts' }),
    ).rejects.toThrow(/data_onec.*data_rt_test/);

    // tools/call on the group also returns isError: true naming primary
    const callRes = await RequestContextService.getInstance().runWithCustomRequestContext(
      { headers: { 'x-mcp-route': 'ut' }, group: 'developers' },
      () =>
        handlers.handleCallToolRequestImpl(
          { params: { name: 'execute_query', arguments: { sql: 'SELECT 1' } } },
          { group: 'developers' },
        ),
    );
    expect(callRes.isError).toBe(true);
    expect(callRes.content[0].text).toContain('data_rt_test');
  });

  it('enforces deny tool policies targeting the route server before dispatching to a concrete member', async () => {
    const primary = makeUpstream('data_rt_test');
    const ut = makeUpstream('data_ut');
    const route = makeRoute();
    route.config!.route!.members = { rt_test: 'data_rt_test', ut: 'data_ut' };
    const servers = [primary, ut, route];
    evaluateRouteServer(route, servers);

    mockGetToolPolicy.mockResolvedValueOnce({
      authorize: () => ({ decision: 'allow', reason: 'default' }),
      authorizeAsync: async (serverName: string, toolName: string) =>
        serverName === 'data_onec' && toolName === 'execute_query'
          ? { decision: 'deny', reason: 'policy-denied-on-route' }
          : { decision: 'allow', reason: 'allowed' },
      serverId: (name: string) => name,
      groupId: undefined,
    });

    const { handlers, callToolWithReconnect } = buildHarness(servers);
    const deniedRes = await RequestContextService.getInstance().runWithCustomRequestContext(
      { headers: { 'x-mcp-route': 'ut' }, group: 'data_onec' },
      () =>
        handlers.handleCallToolRequestImpl(
          { params: { name: 'execute_query', arguments: { sql: 'SELECT 1' } } },
          { group: 'data_onec' },
        ),
    );
    expect(deniedRes.isError).toBe(true);
    expect(deniedRes.content[0].text).toContain('Tool not available: execute_query');
    expect(callToolWithReconnect).not.toHaveBeenCalled();
  });

  const callVia = (handlers: any, group: string | undefined, params: any, route = 'ut') =>
    RequestContextService.getInstance().runWithCustomRequestContext(
      { headers: { 'x-mcp-route': route }, group },
      () => handlers.handleCallToolRequestImpl({ params }, { group }),
    );

  it.each([
    ['direct route', 'data_onec', 'execute_query'],
    ['global endpoint', undefined, 'data_onec-execute_query'],
  ])('serves the first call after the primary recovers (%s)', async (_label, group, name) => {
    const primary = makeUpstream('data_rt_test', { status: 'disconnected' });
    const route = makeRoute();
    const servers = [primary, makeUpstream('data_ut'), route];
    evaluateRouteServer(route, servers);
    expect(route.tools).toEqual([]);
    primary.status = 'connected';

    const { handlers, callToolWithReconnect } = buildHarness(servers);
    const result = await callVia(handlers, group, { name, arguments: { sql: 'SELECT 1' } });

    expect(result.isError).toBeUndefined();
    expect((callToolWithReconnect.mock.calls[0][0] as ServerInfo).name).toBe('data_ut');
  });

  it('keeps other servers listed on the global endpoint when a route is unavailable', async () => {
    const primary = makeUpstream('data_rt_test', { status: 'disconnected', tools: [] });
    const other = makeUpstream('other_srv', { tools: [makeTool('other_srv', 'ping')] });
    const { handlers } = buildHarness([primary, other, makeRoute()]);

    const listed = await handlers.handleListToolsRequestImpl({}, {});
    expect(listed.tools.map((t: Tool) => t.name)).toEqual(['other_srv-ping']);
  });

  it('still calls healthy servers in a preserveToolNames group with an unavailable route', async () => {
    const primary = makeUpstream('data_rt_test', { status: 'disconnected' });
    const other = makeUpstream('other_srv', { tools: [makeTool('other_srv', 'ping')] });
    const groups: IGroup[] = [
      {
        id: 'g-mixed',
        name: 'mixed',
        servers: [
          { name: 'other_srv', tools: 'all', preserveToolNames: true },
          { name: 'data_onec', tools: 'all', preserveToolNames: true },
        ],
      },
    ];
    const { handlers, callToolWithReconnect } = buildHarness([primary, other, makeRoute()], groups);

    const result = await callVia(handlers, 'mixed', { name: 'ping', arguments: { sql: 'x' } });
    expect(result.isError).toBeUndefined();
    expect((callToolWithReconnect.mock.calls[0][0] as ServerInfo).name).toBe('other_srv');
    // Listing that group keeps failing closed, as agreed in #1961.
    await expect(handlers.handleListToolsRequestImpl({}, { group: 'mixed' })).rejects.toThrow(
      /data_onec/,
    );
  });

  it("drops parameters hidden on the route before calling the member", async () => {
    const route = makeRoute();
    route.config!.tools = { execute_query: { enabled: true, hiddenParams: ['limit'] } } as any;
    const servers = [makeUpstream('data_rt_test'), makeUpstream('data_ut'), route];
    evaluateRouteServer(route, servers);
    const { handlers, callToolWithReconnect } = buildHarness(servers);

    await callVia(handlers, 'data_onec', {
      name: 'execute_query',
      arguments: { sql: 'SELECT 1', limit: 1000000 },
    });
    await callVia(handlers, '$smart', {
      name: 'call_tool',
      arguments: {
        toolName: 'data_onec-execute_query',
        arguments: { sql: 'SELECT 1', limit: 1000000 },
      },
    });

    expect(callToolWithReconnect).toHaveBeenCalledTimes(2);
    for (const [, params] of callToolWithReconnect.mock.calls) {
      expect(params.arguments).toEqual({ sql: 'SELECT 1' });
    }
  });
});
