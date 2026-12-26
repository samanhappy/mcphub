const mockGetSmartRoutingConfig = jest.fn(() => Promise.resolve({ progressiveDisclosure: false }));

// Mock all transitive dependencies before importing smartRoutingService
jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
  getGroupServerExposedName: jest.fn(
    (serverConfig: any) => serverConfig.alias || serverConfig.name,
  ),
  getServerConfigsInGroup: jest.fn(async () => []),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

jest.mock('../../src/utils/smartRouting.js', () => ({
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: jest.fn(() => ({ get: async () => ({}) })),
  getServerDao: jest.fn(() => ({
    findById: jest.fn(),
    findAll: jest.fn(() => Promise.resolve([])),
  })),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(),
}));

jest.mock('../../src/config/index.js', () => ({
  getNameSeparator: jest.fn(() => '::'),
}));

import { getServersInGroup } from '../../src/services/groupService.js';
import {
  buildSmartRoutingMetaTools,
  getSmartRoutingMetaToolDefinitions,
  getSmartRoutingTools,
  initSmartRoutingService,
} from '../../src/services/smartRoutingService.js';

describe('buildSmartRoutingMetaTools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSmartRoutingConfig.mockResolvedValue({ progressiveDisclosure: false });
    initSmartRoutingService(
      () =>
        [
          {
            name: 'weather',
            status: 'connected',
            enabled: true,
            error: null,
            instructions: 'Weather forecasts and air quality',
            config: { description: 'Custom weather inventory description' },
            tools: [],
            prompts: [],
            resources: [],
            createTime: 0,
          },
          {
            name: 'stocks',
            status: 'connected',
            enabled: true,
            error: null,
            instructions: 'Stock market data and quotes',
            tools: [],
            prompts: [],
            resources: [],
            createTime: 0,
          },
          {
            name: 'offline',
            status: 'disconnected',
            enabled: true,
            error: null,
            instructions: 'Should not appear',
            tools: [],
            prompts: [],
            resources: [],
            createTime: 0,
          },
          {
            name: 'plain',
            status: 'connected',
            enabled: true,
            error: null,
            instructions: '',
            tools: [],
            prompts: [],
            resources: [],
            createTime: 0,
          },
        ] as any,
      jest.fn(async (_serverName, tools) => tools),
      jest.fn(async (_group, _serverName, tools) => tools),
    );
  });

  it('returns 2 tools (search_tools, call_tool) in standard mode', () => {
    const tools = buildSmartRoutingMetaTools('all available servers', 'srv-a, srv-b', false);
    expect(tools.map((t) => t.name)).toEqual(['search_tools', 'call_tool']);
  });

  it('returns 3 tools (adds describe_tool) under progressive disclosure', () => {
    const tools = buildSmartRoutingMetaTools('all available servers', 'srv-a, srv-b', true);
    expect(tools.map((t) => t.name)).toEqual(['search_tools', 'describe_tool', 'call_tool']);
  });

  it('embeds the scope description and server list into search_tools', () => {
    const tools = buildSmartRoutingMetaTools('servers in the "x" group', 'srv-a', false);
    const search = tools.find((t) => t.name === 'search_tools')!;
    expect(search.description).toContain('servers in the "x" group');
    expect(search.description).toContain('srv-a');
  });

  it('uses server names only by default in computed smart routing scope', async () => {
    const tools = await getSmartRoutingMetaToolDefinitions(undefined, false);
    const search = tools.find((t) => t.name === 'search_tools')!;

    expect(search.description).toContain('Available servers: weather, stocks, plain');
    expect(search.description).not.toContain('Custom weather inventory description');
    expect(search.description).not.toContain('Stock market data and quotes');
    expect(search.description).not.toContain('offline');
  });

  it('can include server descriptions in computed smart routing scope', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      progressiveDisclosure: false,
      serverDescriptionMode: 'full',
    });

    const tools = await getSmartRoutingMetaToolDefinitions(undefined, false);
    const search = tools.find((t) => t.name === 'search_tools')!;

    expect(search.description).toContain('Available servers:');
    expect(search.description).toContain('\n- weather: Custom weather inventory description');
    expect(search.description).toContain('\n- stocks: Stock market data and quotes');
    expect(search.description).toContain('\n- plain');
    expect(search.description).not.toContain('Available servers: - weather');
    expect(search.description).not.toContain('offline');
  });

  it('reads smart routing config once when building smart routing tools', async () => {
    await getSmartRoutingTools(undefined);

    expect(mockGetSmartRoutingConfig).toHaveBeenCalledTimes(1);
  });
});

describe('search_tools server list', () => {
  const server = (name: string, fields: Record<string, unknown>) => ({
    name,
    error: null,
    instructions: '',
    tools: [],
    prompts: [],
    resources: [],
    createTime: 0,
    ...fields,
  });

  const serverList = async (group?: string) => {
    const tools = await getSmartRoutingMetaToolDefinitions(group, false);
    const search = tools.find((t) => t.name === 'search_tools')!;
    return search.description.slice(search.description.indexOf('Available servers:'));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSmartRoutingConfig.mockResolvedValue({ progressiveDisclosure: false });
    initSmartRoutingService(
      () =>
        [
          server('live', { status: 'connected', enabled: true }),
          server('idle', {
            status: 'disconnected',
            enabled: true,
            config: { startOnDemand: true, description: 'Wakes on the first call' },
          }),
          server('failed', { status: 'disconnected', enabled: true, config: {} }),
          server('off', {
            status: 'disconnected',
            enabled: false,
            config: { startOnDemand: true },
          }),
        ] as any,
      jest.fn(async (_serverName, tools) => tools),
      jest.fn(async (_group, _serverName, tools) => tools),
    );
  });

  it('lists an idle on-demand server, since call_tool wakes it', async () => {
    expect(await serverList()).toBe('Available servers: live, idle');
  });

  it('includes the idle server description in full mode', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      progressiveDisclosure: false,
      serverDescriptionMode: 'full',
    });

    expect(await serverList()).toContain('\n- idle: Wakes on the first call');
  });

  it('lists only the available servers of the group', async () => {
    (getServersInGroup as jest.Mock).mockResolvedValue(['idle', 'failed', 'off']);

    expect(await serverList('$smart/team')).toBe('Available servers: idle');
  });

  it('lists no server for a group without servers, as search covers none', async () => {
    (getServersInGroup as jest.Mock).mockResolvedValue([]);

    expect(await serverList('$smart/empty')).toBe('Available servers: ');
  });
});

describe('healthy server roster in meta-tool descriptions', () => {
  const server = (name: string, fields: Record<string, unknown>) => ({
    name,
    enabled: true,
    error: null,
    instructions: '',
    tools: [],
    prompts: [],
    resources: [],
    createTime: 0,
    ...fields,
  });

  const rosterServers = [
    server('live', { status: 'connected', config: { tags: ['live-tag'] } }),
    server('idle', { status: 'disconnected', config: { startOnDemand: true } }),
    server('broken', {
      status: 'disconnected',
      error: 'Failed to start on-demand server: spawn ENOENT',
      config: { startOnDemand: true, tags: ['broken-tag'] },
    }),
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSmartRoutingConfig.mockResolvedValue({
      progressiveDisclosure: false,
      codeMode: { enabled: true, readOnlyVariantEnabled: true },
    });
    initSmartRoutingService(
      () => rosterServers as any,
      jest.fn(async (_serverName, tools) => tools),
      jest.fn(async (_group, _serverName, tools) => tools),
    );
  });

  it('omits an on-demand server whose last start failed from every roster', async () => {
    const tools = await getSmartRoutingMetaToolDefinitions(undefined, false);
    const withRoster = tools.filter((tool) => tool.description.includes('Available servers:'));

    expect(withRoster.map((tool) => tool.name)).toEqual([
      'search_tools',
      'execute_code',
      'execute_code_read',
    ]);
    for (const tool of withRoster) {
      expect(tool.description).toContain('Available servers: live, idle');
      expect(tool.description).toContain('Available tags: live-tag');
      expect(tool.description).not.toContain('broken');
    }
  });

  it('applies the same filter to a group-scoped route', async () => {
    (getServersInGroup as jest.Mock).mockResolvedValue(['idle', 'broken']);

    const tools = await getSmartRoutingMetaToolDefinitions('$smart/team', false);
    const executeCode = tools.find((tool) => tool.name === 'execute_code')!;

    expect(executeCode.description).toContain('Available servers: idle');
    expect(executeCode.description).not.toContain('broken');
  });
});
