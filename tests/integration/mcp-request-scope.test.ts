import type { ServerConfig, ServerInfo } from '../../src/types/index.js';

const mockFindAll = jest.fn();
const mockFindById = jest.fn();
const mockGroupFindByName = jest.fn<any>(async () => null);
const mockGroupFindAll = jest.fn<any>(async () => []);
const mockFilterHostedTools = jest.fn((_auth: unknown, _server: string, tools: unknown[]) => tools);
const mockFilterData = jest.fn((data: any[]) => data);
const mockGetGroup = jest.fn(() => '');
let mockServerDescriptionMode: 'names' | 'full' | undefined;

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: async () => undefined,
}));
jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findByUsername: async () => null }),
  getServerDao: () => ({ findAll: mockFindAll, findById: mockFindById }),
  getGroupDao: () => ({
    findAll: mockGroupFindAll,
    findByName: mockGroupFindByName,
    findById: async () => null,
  }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
}));
jest.mock('../../src/utils/smartRouting.js', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/smartRouting.js')>(
    '../../src/utils/smartRouting.js',
  );
  return {
    ...actual,
    getSmartRoutingConfig: async () => {
      const base = await actual.getSmartRoutingConfig();
      return mockServerDescriptionMode
        ? { ...base, serverDescriptionMode: mockServerDescriptionMode }
        : base;
    },
  };
});
jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({ filterData: <T>(data: T[]) => mockFilterData(data) as T[] }),
}));
jest.mock('../../src/services/sseService.js', () => ({ getGroup: () => mockGetGroup() }));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: async () => undefined }),
}));
jest.mock('../../src/services/hostedAuthService.js', () => ({
  assertHostedToolAllowed: jest.fn(),
  filterHostedTools: (auth: unknown, server: string, tools: unknown[]) =>
    mockFilterHostedTools(auth, server, tools),
  reserveHostedToolCall: async () => null,
  settleHostedToolCall: async () => undefined,
}));
jest.mock('../../src/config/index.js', () => ({
  getNameSeparator: () => '::',
  getSettingsPath: jest.fn(() => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-test-${process.pid}.json`),
  default: { mcpHubName: 'test-hub', mcpHubVersion: '1.0.0' },
}));

import {
  cleanupAllServers,
  handleCallToolRequest,
  handleListToolsRequest,
  initUpstreamServers,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';
import { withRequestServers } from '../../src/services/mcpRequestScope.js';

describe('MCP request scope across replica and personal runtime wrappers', () => {
  const oldMode = process.env.MCPHUB_REPLICA_MODE;

  afterEach(() => {
    cleanupAllServers();
    mockGroupFindAll.mockImplementation(async () => []);
    mockGroupFindByName.mockImplementation(async () => null);
    mockServerDescriptionMode = undefined;
    mockFilterHostedTools.mockImplementation(
      (_auth: unknown, _server: string, tools: unknown[]) => tools,
    );
    mockFilterData.mockImplementation((data: any[]) => data);
    mockGetGroup.mockReturnValue('');
    if (oldMode === undefined) delete process.env.MCPHUB_REPLICA_MODE;
    else process.env.MCPHUB_REPLICA_MODE = oldMode;
  });

  it.each(['disabled', 'deleted', 'tool disabled'])(
    'does not restore a %s upstream while preparing an unrelated personal runtime',
    async (change) => {
      const callTool = jest.fn(async () => ({ content: [{ type: 'text', text: 'executed' }] }));
      const definitions = [
        { name: 'personal', oauth: { identityMode: 'personal' as const } },
        { name: 'neutral' },
        { name: 'target' },
      ].map((config) => ({ ...config, enabled: true }));
      const infos: ServerInfo[] = definitions.map((config) => ({
        name: config.name,
        config,
        enabled: true,
        status: 'connected',
        tools:
          config.name === 'target'
            ? [{ name: 'target::run', inputSchema: { type: 'object' } }]
            : [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        error: null,
      }));
      infos[2].client = { callTool, close: jest.fn() } as unknown as ServerInfo['client'];
      setServerInfosForTest(infos);
      const live = definitions.flatMap((config) => {
        if (config.name !== 'target') return [config];
        if (change === 'deleted') return [];
        return [
          {
            ...config,
            ...(change === 'disabled'
              ? { enabled: false }
              : { tools: { 'target::run': { enabled: false } } }),
          },
        ];
      });
      mockFindAll.mockResolvedValue(live);
      mockFindById.mockImplementation(
        async (name: string): Promise<ServerConfig | undefined> =>
          live.find((config) => config.name === name),
      );
      process.env.MCPHUB_REPLICA_MODE = 'true';

      const result = await handleCallToolRequest(
        { params: { name: 'target::run', arguments: {} } },
        { sessionId: 'aggregate' },
      );

      expect(result.isError).toBe(true);
      expect(callTool).not.toHaveBeenCalled();
    },
  );

  it('projects live replica metadata tags and visibility into $smart handleListToolsRequest', async () => {
    mockFindAll.mockResolvedValue([]);
    await initUpstreamServers();

    process.env.MCPHUB_REPLICA_MODE = 'true';
    mockGetGroup.mockReturnValue('$smart');
    mockFilterData.mockImplementation((data: any[]) =>
      data.filter((item) => item.visibility === 'public'),
    );
    setServerInfosForTest([
      {
        name: 'target',
        enabled: true,
        status: 'connected',
        visibility: 'public',
        tools: [{ name: 'target::run', inputSchema: { type: 'object' } }],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        error: null,
        config: { type: 'stdio', command: 'node', tags: ['stale'], tools: {} },
      } as ServerInfo,
    ]);

    // When findById yields null, Smart Routing must read projected live.tags from withReplicaServerScope's Proxy.
    mockFindById.mockResolvedValue(null);
    mockFindAll.mockResolvedValue([
      {
        name: 'target',
        enabled: true,
        visibility: 'public',
        tags: ['replica-live'],
        tools: {},
      },
    ]);

    const firstList = await handleListToolsRequest({}, { sessionId: 'smart-sess' });
    const firstDesc =
      firstList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(firstDesc).toContain('Available tags: replica-live');
    expect(firstDesc).not.toContain('stale');

    // Removing tags clears them immediately on the Proxy config without reconnecting.
    mockFindAll.mockResolvedValue([
      {
        name: 'target',
        enabled: true,
        visibility: 'public',
        tools: {},
      },
    ]);
    const clearedList = await handleListToolsRequest({}, { sessionId: 'smart-sess' });
    const clearedDesc =
      clearedList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(clearedDesc).not.toContain('Available tags:');
    expect(clearedDesc).not.toContain('stale');
    expect(clearedDesc).toContain('Available servers: target');

    // Switching visibility to private hides both the server and its tags on handleListToolsRequest.
    mockFindAll.mockResolvedValue([
      {
        name: 'target',
        enabled: true,
        visibility: 'private',
        tags: ['replica-live'],
        tools: {},
      },
    ]);
    const hiddenList = await handleListToolsRequest({}, { sessionId: 'smart-sess' });
    const hiddenDesc =
      hiddenList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(hiddenDesc).not.toContain('replica-live');
    expect(hiddenDesc).not.toContain('target');
  });

  it('preserves env-expanded description on replica Proxy and filters empty-inventory hosted groups', async () => {
    mockFindAll.mockResolvedValue([]);
    await initUpstreamServers();

    process.env.MCPHUB_REPLICA_MODE = 'true';
    mockServerDescriptionMode = 'full';
    mockGetGroup.mockReturnValue('$smart');
    setServerInfosForTest([
      {
        name: 'target',
        enabled: true,
        status: 'connected',
        visibility: 'public',
        tools: [{ name: 'target::run', inputSchema: { type: 'object' } }],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        error: null,
        config: {
          type: 'stdio',
          command: 'node',
          description: 'Endpoint production',
          tags: ['stale'],
          tools: {},
        },
      } as ServerInfo,
    ]);
    mockFindById.mockResolvedValue(null);
    mockFindAll.mockResolvedValue([
      {
        name: 'target',
        enabled: true,
        visibility: 'public',
        description: 'Endpoint ${ENV_NAME}',
        tags: ['replica-live'],
        tools: {},
      },
    ]);

    const expandedList = await handleListToolsRequest({}, { sessionId: 'smart-full' });
    const expandedDesc =
      expandedList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(expandedDesc).toContain('- target [tags: replica-live]: Endpoint production');
    expect(expandedDesc).not.toContain('${ENV_NAME}');

    // Clearing live description stops showing the removed runtime description.
    mockFindAll.mockResolvedValue([
      {
        name: 'target',
        enabled: true,
        visibility: 'public',
        tags: ['replica-live'],
        tools: {},
      },
    ]);
    const clearedDescList = await handleListToolsRequest({}, { sessionId: 'smart-full' });
    const clearedDescText =
      clearedDescList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(clearedDescText).toContain('- target [tags: replica-live]');
    expect(clearedDescText).not.toContain('Endpoint production');

    // Hosted filtering excluding all group-listed tools on an empty-inventory startOnDemand server hides its tags.
    mockGetGroup.mockReturnValue('$smart/hosted-group');
    const hostedGroup = {
      id: 'g1',
      name: 'hosted-group',
      visibility: 'public',
      servers: [{ name: 'lazy-hosted', tools: ['secret_tool'] }],
    };
    mockGroupFindAll.mockResolvedValue([hostedGroup]);
    mockGroupFindByName.mockResolvedValue(hostedGroup);
    mockFilterHostedTools.mockImplementation(() => []);
    setServerInfosForTest([
      {
        name: 'lazy-hosted',
        enabled: true,
        status: 'disconnected',
        visibility: 'public',
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        error: null,
        config: {
          type: 'stdio',
          command: 'node',
          startOnDemand: true,
          tags: ['hosted-secret-tag'],
          tools: {},
        },
      } as ServerInfo,
    ]);
    mockFindAll.mockResolvedValue([
      {
        name: 'lazy-hosted',
        enabled: true,
        visibility: 'public',
        startOnDemand: true,
        tags: ['hosted-secret-tag'],
        tools: {},
      },
    ]);

    const hostedList = await handleListToolsRequest({}, { sessionId: 'smart-hosted' });
    const hostedDesc =
      hostedList.tools.find((t: any) => t.name === 'search_tools')?.description ?? '';
    expect(hostedDesc).not.toContain('Available tags:');
    expect(hostedDesc).not.toContain('hosted-secret-tag');
    expect(hostedDesc).not.toContain('lazy-hosted');
  });

  it('uses the request-scoped catalog in filterToolsByConfig so bare-disabled personal tools stay hidden on tools/list', async () => {
    mockFindAll.mockResolvedValue([]);
    await initUpstreamServers();

    const baseServer: ServerInfo = {
      name: 'fc',
      enabled: true,
      status: 'disconnected',
      visibility: 'public',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      error: null,
      config: {
        type: 'stdio',
        command: 'node',
        tools: { 'fc::sync': { enabled: false } },
      },
    } as ServerInfo;

    setServerInfosForTest([baseServer]);
    mockFindById.mockImplementation(async (name: string) =>
      name === 'fc'
        ? ({
            name: 'fc',
            enabled: true,
            tools: { 'fc::sync': { enabled: false } },
          } as ServerConfig)
        : null,
    );

    const requestServer: ServerInfo = {
      ...baseServer,
      status: 'connected',
      tools: [
        {
          name: 'fc::fc::sync',
          description: 'Sync items',
          inputSchema: { type: 'object' },
        },
      ],
    };

    const result = await withRequestServers([requestServer], () =>
      handleListToolsRequest({}, { sessionId: 'sess-personal' }),
    );
    expect(result.tools).toEqual([]);
  });
});
