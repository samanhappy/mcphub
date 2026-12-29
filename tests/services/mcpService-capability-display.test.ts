const mockClient = {
  connect: jest.fn().mockResolvedValue(undefined),
  close: jest.fn(),
  getServerCapabilities: jest.fn(() => ({ tools: {}, prompts: {}, resources: {} })),
  getNegotiatedProtocolVersion: jest.fn(() => '2026-07-28'),
  getServerVersion: jest.fn(() => ({ name: 'upstream-demo', version: '1.0.0' })),
  getInstructions: jest.fn(() => undefined),
  listTools: jest.fn().mockResolvedValue({ tools: [] }),
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
};

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => mockClient),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation(() => ({
    close: jest.fn(),
  })),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

const mockGetServerConfigsInGroup = jest.fn();
const mockFindGroupByName = jest.fn();
const mockIsSmartRoutingGroup = jest.fn((_group?: string) => false);

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
  getServerConfigsInGroup: mockGetServerConfigsInGroup,
  normalizeGroupServers: jest.fn((servers: any[]) =>
    servers.map((server) => (typeof server === 'string' ? { name: server } : server)),
  ),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

const mockFilterData = jest.fn((data: any) => data);

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: mockFilterData,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: mockIsSmartRoutingGroup,
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn(),
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const mockFindAll = jest.fn();
const mockGetSmartRoutingConfig = jest.fn(async (): Promise<any> => ({ enabled: false }));

jest.mock('../../src/utils/smartRouting.js', () => ({
  ...jest.requireActual('../../src/utils/smartRouting.js'),
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));
const mockFindAllPaginated = jest.fn();
const mockFindVisibleToUserPaginated = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: mockFindAll,
    findAllPaginated: mockFindAllPaginated,
    findVisibleToUserPaginated: mockFindVisibleToUserPaginated,
    findById: jest.fn(),
  })),
  getGroupDao: jest.fn(() => ({
    findByName: mockFindGroupByName,
    findById: jest.fn(async () => null),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(
    () => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-test-${process.pid}.json`,
  ),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import {
  cleanupAllServers,
  getServersInfo,
  initUpstreamServers,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';

const capabilitySummary = { skills: true, events: true, apps: true };
const upstreamSkills = [{ uri: 'skill://review/SKILL.md', name: 'review' }];
const upstreamEvents = [{ name: 'pr.opened', delivery: ['push'] }];

describe('mcpService capability display projection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindGroupByName.mockResolvedValue(null);
    mockFilterData.mockImplementation((data: any) => data);
    mockIsSmartRoutingGroup.mockImplementation(() => false);
    mockGetSmartRoutingConfig.mockResolvedValue({ enabled: false });
    mockClient.getServerCapabilities.mockReturnValue({ tools: {}, prompts: {}, resources: {} });
    cleanupAllServers();
  });

  afterEach(() => {
    cleanupAllServers();
  });

  it('projects the capability summary and upstream catalogs for a connected server', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'demo', type: 'streamable-http', url: 'https://example.com/mcp', enabled: true },
    ]);
    setServerInfosForTest([
      {
        name: 'demo',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        capabilitySummary,
        upstreamSkills,
        upstreamEvents,
      },
    ]);
    const [server] = await getServersInfo();
    expect(server.capabilitySummary).toEqual(capabilitySummary);
    expect(server.upstreamSkills).toEqual(upstreamSkills);
    expect(server.upstreamEvents).toEqual(upstreamEvents);
  });

  it('applies current resource settings to the skill preview without a reconnect', async () => {
    const catalog = [
      { uri: 'skill://review/SKILL.md', name: 'review' },
      { uri: 'skill://release/SKILL.md', name: 'release' },
    ];
    const configWith = (enabled: boolean) => [
      {
        name: 'demo',
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        enabled: true,
        resources: { 'skill://review/SKILL.md': { enabled } },
      },
    ];
    setServerInfosForTest([
      {
        name: 'demo',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        capabilitySummary,
        upstreamSkills: catalog,
        upstreamEvents,
      },
    ]);

    mockFindAll.mockResolvedValue(configWith(false));
    const [disabled] = await getServersInfo();
    expect(disabled.upstreamSkills).toEqual([catalog[1]]);

    mockFindAll.mockResolvedValue(configWith(true));
    const [enabled] = await getServersInfo();
    expect(enabled.upstreamSkills).toEqual(catalog);
  });

  it.each([
    { label: 'disconnected', status: 'disconnected' as const, enabled: true },
    { label: 'disabled', status: 'connected' as const, enabled: false },
  ])('omits capability display fields when $label', async ({ status, enabled }) => {
    mockFindAll.mockResolvedValue([
      { name: 'demo', type: 'streamable-http', url: 'https://example.com/mcp', enabled },
    ]);
    setServerInfosForTest([
      {
        name: 'demo',
        status,
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        capabilitySummary,
        upstreamSkills,
        upstreamEvents,
      },
    ]);
    const [server] = await getServersInfo();
    expect(server).not.toHaveProperty('capabilitySummary');
    expect(server).not.toHaveProperty('upstreamSkills');
    expect(server).not.toHaveProperty('upstreamEvents');
  });

  it('omits empty upstream catalogs', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'demo', type: 'streamable-http', url: 'https://example.com/mcp', enabled: true },
    ]);
    setServerInfosForTest([
      {
        name: 'demo',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        capabilitySummary: { events: true },
        upstreamSkills: [],
        upstreamEvents: [],
      },
    ]);
    const [server] = await getServersInfo();
    expect(server.capabilitySummary).toEqual({ events: true });
    expect(server).not.toHaveProperty('upstreamSkills');
    expect(server).not.toHaveProperty('upstreamEvents');
  });

  it('records the upstream extension summary during initialization', async () => {
    mockClient.getServerCapabilities.mockReturnValue({
      tools: {},
      resources: {},
      extensions: {
        'io.modelcontextprotocol/skills': {},
        'io.modelcontextprotocol/events': {},
        'io.modelcontextprotocol/tasks': {},
        'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
      },
    });
    mockFindAll.mockResolvedValue([
      { name: 'demo', type: 'streamable-http', url: 'https://example.com/mcp', enabled: true },
    ]);
    await initUpstreamServers();
    const [server] = await getServersInfo();
    expect(server.capabilitySummary).toEqual({ skills: true, events: true, tasks: true, apps: true });
  });
});
