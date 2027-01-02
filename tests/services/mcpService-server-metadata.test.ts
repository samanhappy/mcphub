const mockClient = {
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
  connect: jest.fn().mockResolvedValue(undefined),
  close: jest.fn(),
  getServerCapabilities: jest.fn(() => ({ tools: {}, prompts: {}, resources: {} })),
  getNegotiatedProtocolVersion: jest.fn(() => '2025-03-26'),
  getServerVersion: jest.fn(() => ({ name: 'upstream-weather', version: '1.2.3' })),
  getInstructions: jest.fn(() => 'Use the weather tools for forecast lookups.'),
  listTools: jest.fn().mockResolvedValue({ tools: [] }),
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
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
const mockGetSystemConfig = jest.fn(async (): Promise<any> => ({}));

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
    get: mockGetSystemConfig,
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
  getSettingsPath: jest.fn(() => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-test-${process.pid}.json`),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import {
  cleanupAllServers,
  getMcpServer,
  getServerByName,
  getServersInfo,
  handleListToolsRequest,
  initializeClientsFromSettings,
  initUpstreamServers,
  reconcileReplicaServers,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';

describe('mcpService initialize metadata', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindGroupByName.mockResolvedValue(null);
    mockFilterData.mockImplementation((data: any) => data);
    mockIsSmartRoutingGroup.mockImplementation(() => false);
    mockGetSmartRoutingConfig.mockResolvedValue({ enabled: false });
    mockGetSystemConfig.mockResolvedValue({});
    cleanupAllServers();
  });

  afterEach(() => {
    cleanupAllServers();
  });

  it('uses upstream server metadata for a single server route', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'weather-server',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        enabled: true,
      },
    ]);
    mockGetServerConfigsInGroup.mockResolvedValue([]);

    await initUpstreamServers();

    const server = await getMcpServer('session-1', 'weather-server');

    expect((server as any)._serverInfo).toEqual({
      name: 'weather-server',
      version: '1.2.3',
    });
    expect((server as any)._instructions).toBe('Use the weather tools for forecast lookups.');
  });

  it('exposes the negotiated protocol separately from the server software version', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'weather-server', type: 'stdio', command: 'node', args: ['server.js'] },
    ]);
    await initUpstreamServers();
    const [server] = await getServersInfo();
    expect(server.version).toBe('1.2.3');
    expect(server.protocolVersion).toBe('2025-03-26');
  });

  it('exposes stable server IDs for policy selection, including disabled servers', async () => {
    mockFindAll.mockResolvedValue([
      { id: 'persistent-id', name: 'waiting', type: 'stdio', command: 'node', enabled: false },
    ]);
    const [server] = await getServersInfo();
    expect(server.config?.id).toBe('persistent-id');
  });

  it('exposes server tags on list entries and omits an empty tag list (#1506)', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'tagged', type: 'stdio', command: 'node', enabled: false, tags: ['db', 'prod'] },
      { name: 'untagged', type: 'stdio', command: 'node', enabled: false, tags: [] },
    ]);
    const servers = await getServersInfo();
    const byName = Object.fromEntries(servers.map((server) => [server.name, server]));
    expect(byName.tagged.config?.tags).toEqual(['db', 'prod']);
    expect(byName.untagged.config).not.toHaveProperty('tags');
  });

  it('exposes repository and documentation links on list entries (#1495)', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'linked',
        type: 'stdio',
        command: 'node',
        enabled: false,
        repositoryUrl: 'https://github.com/owner/repo',
        documentationUrl: 'https://docs.example.com',
      },
      { name: 'plain', type: 'stdio', command: 'node', enabled: false },
    ]);
    const servers = await getServersInfo();
    const byName = Object.fromEntries(servers.map((server) => [server.name, server]));
    expect(byName.linked.config?.repositoryUrl).toBe('https://github.com/owner/repo');
    expect(byName.linked.config?.documentationUrl).toBe('https://docs.example.com');
    expect(byName.plain.config).not.toHaveProperty('repositoryUrl');
    expect(byName.plain.config).not.toHaveProperty('documentationUrl');
  });

  it('does not invent a protocol version before initialization', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'waiting', type: 'stdio', command: 'node', enabled: false },
    ]);
    const [server] = await getServersInfo();
    expect(server.protocolVersion).toBeUndefined();
  });

  it.each([
    { type: 'stdio', status: 'disconnected', enabled: true },
    { type: 'stdio', status: 'connected', enabled: false },
    { type: 'openapi', status: 'connected', enabled: true },
  ] as const)('omits the protocol for $type/$status/enabled=$enabled', async (state) => {
    mockFindAll.mockResolvedValue([{ name: 'metadata', ...state }]);
    setServerInfosForTest([
      {
        name: 'metadata',
        status: state.status,
        client: mockClient as unknown as import('../../src/clients/mcpSdkClient.js').Client,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
      },
    ]);
    const [server] = await getServersInfo();
    expect(server.protocolVersion).toBeUndefined();
  });

  it('exposes retry metadata without serializing runtime timers', async () => {
    mockFindAll.mockResolvedValue([
      { name: 'remote', type: 'sse', url: 'https://example.com/sse' },
    ]);
    const recovery = { attempts: 3, lastAttemptAt: 1000, nextAttemptAt: 2000 };
    setServerInfosForTest([
      {
        name: 'remote',
        status: 'disconnected',
        error: 'offline',
        recovery,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
      },
    ]);
    const [server] = await getServersInfo();
    expect(server.recovery).toEqual(recovery);
    expect(JSON.stringify(server)).not.toContain('keepAliveIntervalId');
    mockFindAll.mockResolvedValue([{ name: 'remote', type: 'sse', enabled: false }]);
    expect((await getServersInfo())[0].recovery).toBeUndefined();
  });

  it('keeps hub metadata for multi-server groups', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'weather-server',
        type: 'stdio',
        command: 'node',
        args: ['weather.js'],
        enabled: true,
      },
      {
        name: 'calendar-server',
        type: 'stdio',
        command: 'node',
        args: ['calendar.js'],
        enabled: true,
      },
    ]);
    mockGetServerConfigsInGroup.mockResolvedValue([
      { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'calendar-server', tools: 'all', prompts: 'all', resources: 'all' },
    ]);
    mockFindGroupByName.mockResolvedValue({
      id: 'group-a',
      name: 'team-a',
      owner: 'admin',
      servers: ['weather-server', 'calendar-server'],
    });

    await initUpstreamServers();

    const server = await getMcpServer('session-1', 'team-a');

    expect((server as any)._serverInfo).toEqual({
      name: 'test-hub_team-a_group',
      version: '1.0.0',
    });
    expect((server as any)._instructions).toBeUndefined();
  });

  describe('group instructions', () => {
    const twoServers = [
      { name: 'weather-server', type: 'stdio', command: 'node', args: ['w.js'], enabled: true },
      { name: 'calendar-server', type: 'stdio', command: 'node', args: ['c.js'], enabled: true },
    ];
    const groupWith = (instructions: string, servers = ['weather-server', 'calendar-server']) => ({
      id: 'group-a',
      name: 'team-a',
      owner: 'admin',
      instructions,
      servers,
    });

    it('sends the group instructions for a multi-server group', async () => {
      mockFindAll.mockResolvedValue(twoServers);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
        { name: 'calendar-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue(groupWith('Prefer the calendar for dates.'));
      await initUpstreamServers();

      const server = await getMcpServer('session-1', 'team-a');

      expect(mockFindGroupByName).toHaveBeenCalledWith('team-a');
      expect((server as any)._instructions).toBe('Prefer the calendar for dates.');
    });

    it('puts the group instructions before the upstream ones for a single-server group', async () => {
      mockFindAll.mockResolvedValue([twoServers[0]]);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue(
        groupWith('  Ask before calling paid APIs.\n', ['weather-server']),
      );
      await initUpstreamServers();

      const server = await getMcpServer('session-1', 'team-a');

      expect((server as any)._serverInfo).toEqual({ name: 'weather-server', version: '1.2.3' });
      expect((server as any)._instructions).toBe(
        'Ask before calling paid APIs.\n\nUse the weather tools for forecast lookups.',
      );
    });

    it('sends the group instructions on $smart/<group>', async () => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));
      mockFindGroupByName.mockResolvedValue(groupWith('Search before you call.'));

      const server = await getMcpServer('session-1', '$smart/team-a');

      expect(mockFindGroupByName).toHaveBeenCalledWith('team-a');
      expect((server as any)._serverInfo).toEqual({
        name: 'test-hub_$smart/team-a_group',
        version: '1.0.0',
      });
      expect((server as any)._instructions).toBe('Search before you call.');
    });

    it('sends no instructions on bare $smart', async () => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));

      const server = await getMcpServer('session-1', '$smart');

      expect(mockFindGroupByName).not.toHaveBeenCalled();
      expect((server as any)._instructions).toBeUndefined();
    });

    it('advertises resources.subscribe on bare $smart and $smart/<group> when a visible upstream supports it', async () => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));
      mockClient.getServerCapabilities.mockReturnValue({
        tools: {},
        prompts: {},
        resources: { subscribe: true },
      });
      mockFindAll.mockResolvedValue(twoServers);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue(groupWith('Search first.', ['weather-server']));
      await initUpstreamServers();

      const bareSmart = await getMcpServer('smart-sub-bare', '$smart');
      expect(mockFindGroupByName).not.toHaveBeenCalled();
      expect(bareSmart.getCapabilities().resources).toEqual({
        listChanged: true,
        subscribe: true,
      });

      const groupSmart = await getMcpServer('smart-sub-group', '$smart/team-a');
      expect(mockFindGroupByName).toHaveBeenCalledWith('team-a');
      expect(groupSmart.getCapabilities().resources).toEqual({
        listChanged: true,
        subscribe: true,
      });
    });

    it('sends no group instructions to a caller who cannot access the group', async () => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));
      mockFindGroupByName.mockResolvedValue({
        ...groupWith('Internal notes.'),
        visibility: 'private',
      });
      mockFilterData.mockImplementation(() => []);

      const server = await getMcpServer('session-1', '$smart/team-a');

      expect((server as any)._instructions).toBeUndefined();
    });

    it('treats blank group instructions as none', async () => {
      mockFindAll.mockResolvedValue(twoServers);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
        { name: 'calendar-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue(groupWith('   '));
      await initUpstreamServers();

      const server = await getMcpServer('session-1', 'team-a');

      expect((server as any)._instructions).toBeUndefined();
    });
  });

  describe('smart routing instructions', () => {
    const SMART_HINT = 'call search_tools with a short description of the task';
    const CODE_MODE_HINT = 'Prefer execute_code over chaining search_tools and call_tool';
    const READ_ONLY_HINT = 'Use execute_code_read instead when the task only reads data.';
    // The effective config as getSmartRoutingConfig() resolves it; the hints
    // normalize codeMode themselves, so unset limits fall back to the defaults.
    const withSmartRouting = (smartRouting: Record<string, unknown>) =>
      mockGetSmartRoutingConfig.mockResolvedValue(smartRouting);
    // getMcpServer caches one server per session, so each read opens a fresh
    // session; otherwise a second read in a test returns the first config's server.
    let sessionCounter = 0;
    const instructionsFor = async (group: string): Promise<string | undefined> =>
      ((await getMcpServer(`smart-hints-${++sessionCounter}`, group)) as any)._instructions;

    beforeEach(() => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));
    });

    it('sends nothing on bare $smart when smart routing is disabled', async () => {
      withSmartRouting({ enabled: false, codeMode: { enabled: true } });

      expect(await instructionsFor('$smart')).toBeUndefined();
    });

    it('sends only the search hint on bare $smart when Code Mode is off', async () => {
      withSmartRouting({ enabled: true });

      const instructions = await instructionsFor('$smart');

      expect(instructions).toContain(SMART_HINT);
      expect(instructions).not.toContain('execute_code');
    });

    it('adds the Code Mode hint and execute_code_read when both are enabled', async () => {
      withSmartRouting({ enabled: true, codeMode: { enabled: true } });

      const instructions = await instructionsFor('$smart');

      expect(instructions).toContain(SMART_HINT);
      expect(instructions).toContain(CODE_MODE_HINT);
      expect(instructions).toContain(READ_ONLY_HINT);
      expect(instructions!.indexOf(SMART_HINT)).toBeLessThan(instructions!.indexOf(CODE_MODE_HINT));
    });

    it('tells clients to fetch the schema with describe_tool under progressive disclosure', async () => {
      withSmartRouting({ enabled: true, progressiveDisclosure: true });

      const instructions = await instructionsFor('$smart');

      expect(instructions).toContain('call search_tools');
      expect(instructions).toContain('Results carry no parameter schema: call describe_tool');
      expect(instructions!.indexOf('describe_tool')).toBeLessThan(
        instructions!.indexOf('call_tool'),
      );
    });

    it('tells clients to use describe_tool for hits past fullSchemaTopN, without the number', async () => {
      withSmartRouting({ enabled: true, fullSchemaTopN: 3 });
      const withTopN3 = await instructionsFor('$smart');
      withSmartRouting({ enabled: true, fullSchemaTopN: 0 });
      const withTopN0 = await instructionsFor('$smart');

      expect(withTopN3).toContain(SMART_HINT);
      expect(withTopN3).toContain('If the result you pick has no inputSchema, call describe_tool');
      expect(withTopN3).not.toMatch(/\d/);
      expect(withTopN0).toBe(withTopN3);
    });

    it('does not mention describe_tool when every hit carries its schema', async () => {
      withSmartRouting({ enabled: true, codeMode: { enabled: true } });

      expect(await instructionsFor('$smart')).not.toContain('describe_tool');
    });

    it('leaves limits to the tool description: the text has no numbers and ignores them', async () => {
      withSmartRouting({ enabled: true, codeMode: { enabled: true } });
      const withDefaults = await instructionsFor('$smart');
      withSmartRouting({
        enabled: true,
        codeMode: { enabled: true, maxToolCalls: 7, timeoutMs: 12000, memoryLimitMb: 64 },
      });

      const withCustomLimits = await instructionsFor('$smart');

      expect(withCustomLimits).toBe(withDefaults);
      expect(withCustomLimits).not.toMatch(/\d/);
    });

    it('leaves out execute_code_read when the read-only variant is disabled', async () => {
      withSmartRouting({
        enabled: true,
        codeMode: { enabled: true, readOnlyVariantEnabled: false },
      });

      const instructions = await instructionsFor('$smart');

      expect(instructions).toContain(CODE_MODE_HINT);
      expect(instructions).not.toContain('execute_code_read');
    });

    it('puts the built-in hints before the group instructions on $smart/<group>', async () => {
      withSmartRouting({ enabled: true, codeMode: { enabled: true } });
      mockFindGroupByName.mockResolvedValue({
        id: 'group-a',
        name: 'team-a',
        owner: 'admin',
        instructions: 'Search before you call.',
        servers: ['weather-server'],
      });

      const instructions = await instructionsFor('$smart/team-a');

      expect(instructions).toMatch(/^This server exposes tools/);
      expect(instructions).toContain(CODE_MODE_HINT);
      expect(instructions).toMatch(/only reads data\.\n\nSearch before you call\.$/);
    });

    it('sends only the group instructions on $smart/<group> when smart routing is disabled', async () => {
      withSmartRouting({ enabled: false });
      mockFindGroupByName.mockResolvedValue({
        id: 'group-a',
        name: 'team-a',
        owner: 'admin',
        instructions: 'Search before you call.',
        servers: ['weather-server'],
      });

      expect(await instructionsFor('$smart/team-a')).toBe('Search before you call.');
    });

    it('leaves non-smart routes unchanged', async () => {
      withSmartRouting({ enabled: true, codeMode: { enabled: true } });
      mockFindAll.mockResolvedValue([
        { name: 'weather-server', type: 'stdio', command: 'node', args: ['w.js'], enabled: true },
        { name: 'calendar-server', type: 'stdio', command: 'node', args: ['c.js'], enabled: true },
      ]);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
        { name: 'calendar-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue({
        id: 'group-a',
        name: 'team-a',
        owner: 'admin',
        instructions: 'Prefer the calendar for dates.',
        servers: ['weather-server', 'calendar-server'],
      });
      await initUpstreamServers();

      expect(await instructionsFor('team-a')).toBe('Prefer the calendar for dates.');

      mockFindGroupByName.mockResolvedValue(null);
      mockGetServerConfigsInGroup.mockResolvedValue([]);
      cleanupAllServers();
      mockFindAll.mockResolvedValue([
        { name: 'weather-server', type: 'stdio', command: 'node', args: ['w.js'], enabled: true },
      ]);
      await initUpstreamServers();
      expect(await instructionsFor('weather-server')).toBe(
        'Use the weather tools for forecast lookups.',
      );
    });
  });

  describe('unified endpoint instructions', () => {
    let sessionCounter = 0;
    const instructionsFor = async (group?: string): Promise<string | undefined> =>
      ((await getMcpServer(`global-instructions-${++sessionCounter}`, group)) as any)._instructions;

    beforeEach(() => {
      mockIsSmartRoutingGroup.mockImplementation((group?: string) => !!group?.startsWith('$smart'));
    });

    it('sends routing.globalRouteInstructions on the unified endpoint', async () => {
      mockGetSystemConfig.mockResolvedValue({
        routing: {
          globalRouteInstructions: 'Try MarkItDown first for PDFs; fall back to OCR for scans.',
        },
      });

      expect(await instructionsFor(undefined)).toBe(
        'Try MarkItDown first for PDFs; fall back to OCR for scans.',
      );
    });

    it('omits instructions on the unified endpoint when globalRouteInstructions is unset or blank', async () => {
      mockGetSystemConfig.mockResolvedValue({ routing: { globalRouteInstructions: '   \n\t  ' } });

      expect(await instructionsFor(undefined)).toBeUndefined();
    });

    it('puts built-in smart routing hints before globalRouteInstructions on bare $smart', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({ enabled: true, codeMode: { enabled: true } });
      mockGetSystemConfig.mockResolvedValue({
        routing: {
          globalRouteInstructions: 'Try MarkItDown first for PDFs.',
        },
      });

      const instructions = await instructionsFor('$smart');

      expect(instructions).toMatch(/^This server exposes tools/);
      expect(instructions).toMatch(/only reads data\.\n\nTry MarkItDown first for PDFs\.$/);
    });

    it('sends only globalRouteInstructions on bare $smart when smart routing is disabled', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({ enabled: false });
      mockGetSystemConfig.mockResolvedValue({
        routing: {
          globalRouteInstructions: 'Try MarkItDown first for PDFs.',
        },
      });

      expect(await instructionsFor('$smart')).toBe('Try MarkItDown first for PDFs.');
    });

    it('does not override named group, $smart/<group>, or single-server instructions', async () => {
      mockGetSystemConfig.mockResolvedValue({
        routing: {
          globalRouteInstructions: 'Unified guidance.',
        },
      });
      mockFindAll.mockResolvedValue([
        { name: 'weather-server', type: 'stdio', command: 'node', args: ['w.js'], enabled: true },
        { name: 'calendar-server', type: 'stdio', command: 'node', args: ['c.js'], enabled: true },
      ]);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'weather-server', tools: 'all', prompts: 'all', resources: 'all' },
        { name: 'calendar-server', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
      mockFindGroupByName.mockResolvedValue({
        id: 'group-a',
        name: 'team-a',
        owner: 'admin',
        instructions: 'Group-only guidance.',
        servers: ['weather-server', 'calendar-server'],
      });
      await initUpstreamServers();

      expect(await instructionsFor('team-a')).toBe('Group-only guidance.');
      expect(await instructionsFor('$smart/team-a')).toBe('Group-only guidance.');

      mockFindGroupByName.mockResolvedValue(null);
      mockGetServerConfigsInGroup.mockResolvedValue([]);
      cleanupAllServers();
      mockFindAll.mockResolvedValue([
        { name: 'weather-server', type: 'stdio', command: 'node', args: ['w.js'], enabled: true },
      ]);
      await initUpstreamServers();

      expect(await instructionsFor('weather-server')).toBe(
        'Use the weather tools for forecast lookups.',
      );
    });
  });

  it('uses visibility-aware pagination and returns owner metadata for non-admin server lists', async () => {
    mockFindVisibleToUserPaginated.mockResolvedValue({
      data: [
        {
          name: 'alice-private',
          owner: 'alice',
          visibility: 'private',
          enabled: true,
        },
        {
          name: 'shared-public',
          owner: 'bob',
          visibility: 'public',
          enabled: true,
        },
      ],
      total: 2,
      page: 1,
      limit: 5,
      totalPages: 1,
    });

    const result = await getServersInfo(1, 5, {
      username: 'alice',
      isAdmin: false,
    });

    expect(mockFindVisibleToUserPaginated).toHaveBeenCalledWith('alice', 1, 5);
    expect(mockFindAllPaginated).not.toHaveBeenCalled();
    expect(result).toEqual([
      expect.objectContaining({
        name: 'alice-private',
        owner: 'alice',
        visibility: 'private',
      }),
      expect.objectContaining({
        name: 'shared-public',
        owner: 'bob',
        visibility: 'public',
      }),
    ]);
  });

  it('exposes whether a server has stored upstream OAuth credentials', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'notion',
        type: 'streamable-http',
        url: 'https://mcp.notion.com/mcp',
        enabled: true,
        oauth: {
          accessToken: 'access-token',
          refreshToken: 'refresh-token',
        },
      },
    ]);

    const result = await getServersInfo();

    expect(result).toEqual([
      expect.objectContaining({
        name: 'notion',
        oauth: {
          connected: true,
          // Connected with stored credentials but no tool call has verified
          // them yet (#1801): the state starts as unknown, never a re-auth prompt.
          authorizationState: 'unknown',
        },
      }),
    ]);
  });

  it('hides the authorization badge when shared OAuth is disabled for the server (#1801)', async () => {
    // With oauth.enabled: false the authorization endpoint answers 409, so a
    // badge inviting a click would desync the card from the endpoint: no
    // authorizationState is exposed even with stored credentials.
    mockFindAll.mockResolvedValue([
      {
        name: 'local-oauth-off',
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        oauth: {
          enabled: false,
          accessToken: 'access-token',
        },
      },
    ]);

    const result = await getServersInfo();

    expect(result).toEqual([
      expect.objectContaining({
        name: 'local-oauth-off',
        oauth: { connected: true },
      }),
    ]);
  });

  it('exposes resource description and enabled overrides for dashboard consumers', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'zabbix',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        enabled: true,
        resources: {
          'resource://hosts': {
            enabled: true,
            description: 'Custom hosts description',
          },
          'resource://disabled': {
            enabled: false,
            description: 'Disabled resource',
          },
          'resource://no-override': {
            enabled: true,
            description: undefined,
          },
        },
      },
    ]);
    mockClient.listResources.mockResolvedValueOnce({
      resources: [
        {
          uri: 'resource://hosts',
          name: 'resource_hosts',
          description: 'Upstream hosts description',
          mimeType: 'text/plain',
        },
        {
          uri: 'resource://disabled',
          name: 'resource_disabled',
          description: 'Upstream disabled description',
          mimeType: 'text/plain',
        },
        {
          uri: 'resource://no-override',
          name: 'resource_no_override',
          description: 'Upstream no-override description',
          mimeType: 'text/plain',
        },
      ],
    });

    await initUpstreamServers();
    await Promise.resolve();
    await Promise.resolve();

    const result = await getServersInfo();

    expect(result).toEqual([
      expect.objectContaining({
        name: 'zabbix',
        resources: expect.arrayContaining([
          expect.objectContaining({
            uri: 'resource://hosts',
            description: 'Custom hosts description',
            enabled: true,
          }),
          expect.objectContaining({
            uri: 'resource://disabled',
            description: 'Disabled resource',
            enabled: false,
          }),
          expect.objectContaining({
            uri: 'resource://no-override',
            description: 'Upstream no-override description',
            enabled: true,
          }),
        ]),
      }),
    ]);
  });

  it('exposes tool description override metadata for dashboard consumers', async () => {
    mockFindAll.mockResolvedValue([
      {
        name: 'weather-server',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        enabled: true,
        tools: {
          'weather-server::current': {
            enabled: true,
            description: 'Custom current conditions lookup',
          },
          'weather-server::blank': {
            enabled: true,
            description: '',
          },
          'weather-server::undefined': {
            enabled: true,
            description: undefined,
          },
        },
      },
    ]);
    mockClient.listTools.mockResolvedValueOnce({
      tools: [
        {
          name: 'current',
          description: 'Fetch current conditions',
          inputSchema: { type: 'object' },
        },
        {
          name: 'blank',
          description: 'Fetch fallback conditions',
          inputSchema: { type: 'object' },
        },
        {
          name: 'undefined',
          description: 'Fetch undefined fallback conditions',
          inputSchema: { type: 'object' },
        },
      ],
    });

    await initUpstreamServers();
    await Promise.resolve();
    await Promise.resolve();

    const result = await getServersInfo();

    expect(result).toEqual([
      expect.objectContaining({
        name: 'weather-server',
        tools: expect.arrayContaining([
          expect.objectContaining({
            name: 'weather-server::current',
            description: 'Custom current conditions lookup',
            defaultDescription: 'Fetch current conditions',
            hasDescriptionOverride: true,
            enabled: true,
          }),
          expect.objectContaining({
            name: 'weather-server::blank',
            description: '',
            defaultDescription: 'Fetch fallback conditions',
            hasDescriptionOverride: true,
            enabled: true,
          }),
          expect.objectContaining({
            name: 'weather-server::undefined',
            description: 'Fetch undefined fallback conditions',
            defaultDescription: 'Fetch undefined fallback conditions',
            hasDescriptionOverride: false,
            enabled: true,
          }),
        ]),
      }),
    ]);
  });

  it('preserves cached startOnDemand tools when only tags or metadata links change on reload', async () => {
    const cachedTool = {
      name: 'lazy-weather::forecast',
      description: 'Cached forecast',
      inputSchema: { type: 'object', properties: {} },
    };
    const baseConfig = {
      name: 'lazy-weather',
      type: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      enabled: true,
      startOnDemand: true,
      tags: ['old-tag'],
    };
    setServerInfosForTest([
      {
        name: 'lazy-weather',
        status: 'disconnected',
        enabled: true,
        error: null,
        tools: [cachedTool],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        config: { ...baseConfig },
      },
    ]);
    mockFindAll.mockResolvedValue([
      {
        ...baseConfig,
        tags: ['new-tag'],
        repositoryUrl: 'https://github.com/example/weather',
      },
    ]);

    await initializeClientsFromSettings(false);

    const updated = getServerByName('lazy-weather');
    expect(mockClient.connect).not.toHaveBeenCalled();
    expect(updated?.tools.map((t) => t.name)).toEqual(['lazy-weather::forecast']);
    expect(updated?.config?.tags).toEqual(['new-tag']);
    expect(updated?.config?.repositoryUrl).toBe('https://github.com/example/weather');
  });

  it('applies replica scope visibility and metadata on handleListToolsRequest', async () => {
    const previousReplicaMode = process.env.MCPHUB_REPLICA_MODE;
    process.env.MCPHUB_REPLICA_MODE = 'true';
    try {
      const liveTool = {
        name: 'weather-server::forecast',
        description: 'Forecast',
        inputSchema: { type: 'object', properties: {} },
      };
      setServerInfosForTest([
        {
          name: 'weather-server',
          status: 'connected',
          enabled: true,
          error: null,
          visibility: 'public',
          tools: [liveTool],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          config: {
            type: 'stdio',
            command: 'node',
            args: ['server.js'],
            tags: ['stale'],
            tools: {},
          },
        },
      ]);

      mockFilterData.mockImplementation((items: any[]) =>
        items.filter((item) => item.visibility === 'public'),
      );
      mockFindAll.mockResolvedValue([
        {
          name: 'weather-server',
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
          enabled: true,
          visibility: 'public',
          tags: ['live'],
          tools: { 'weather-server::forecast': { enabled: true } },
        },
      ]);

      const firstList = await handleListToolsRequest({}, { sessionId: 's1' });
      expect(firstList.tools.map((t: any) => t.name)).toEqual(['weather-server::forecast']);

      // When another replica hides the server, handleListToolsRequest observes live DAO visibility immediately.
      mockFindAll.mockResolvedValue([
        {
          name: 'weather-server',
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
          enabled: true,
          visibility: 'private',
          tags: ['live'],
          tools: { 'weather-server::forecast': { enabled: true } },
        },
      ]);

      const secondList = await handleListToolsRequest({}, { sessionId: 's1' });
      expect(secondList.tools).toEqual([]);
    } finally {
      if (previousReplicaMode === undefined) {
        delete process.env.MCPHUB_REPLICA_MODE;
      } else {
        process.env.MCPHUB_REPLICA_MODE = previousReplicaMode;
      }
    }
  });

  it('exposes tool-own tags on getServersInfo without leaking tags on MCP tools/list', async () => {
    setServerInfosForTest([
      {
        name: 'weather-server',
        status: 'connected',
        enabled: true,
        error: null,
        visibility: 'public',
        tools: [
          {
            name: 'weather-server::forecast',
            description: 'Forecast',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'weather-server::alerts',
            description: 'Alerts',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        config: {
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
          tags: ['weather'],
        },
      },
    ]);
    mockFindAll.mockResolvedValue([
      {
        name: 'weather-server',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        enabled: true,
        visibility: 'public',
        tags: ['weather'],
        tools: {
          'weather-server::forecast': { enabled: true, tags: ['readonly', ' forecast '] },
        },
      },
    ]);

    const dashboardServers = await getServersInfo();
    const forecastTool = dashboardServers[0].tools.find(
      (t) => t.name === 'weather-server::forecast',
    );
    const alertsTool = dashboardServers[0].tools.find((t) => t.name === 'weather-server::alerts');
    expect(forecastTool?.tags).toEqual(['readonly', 'forecast']);
    expect(alertsTool).not.toHaveProperty('tags');

    const mcpList = await handleListToolsRequest({}, { sessionId: 's1' });
    for (const tool of mcpList.tools) {
      expect(tool).not.toHaveProperty('tags');
    }
  });

  it('preserves startOnDemand tools and avoids replica reconnects when only tool tags change', async () => {
    const forecastTool = {
      name: 'lazy-weather::forecast',
      description: 'Cached forecast',
      inputSchema: { type: 'object', properties: {} },
    };
    const alertsTool = {
      name: 'lazy-weather::alerts',
      description: 'Cached alerts',
      inputSchema: { type: 'object', properties: {} },
    };
    const baseConfig = {
      name: 'lazy-weather',
      type: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      enabled: true,
      startOnDemand: true,
      tags: ['weather'],
      tools: {
        'lazy-weather::forecast': { enabled: true, tags: ['readonly'] },
      },
    };
    setServerInfosForTest([
      {
        name: 'lazy-weather',
        status: 'connected',
        enabled: true,
        error: null,
        client: mockClient as any,
        tools: [forecastTool, alertsTool],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        config: { ...baseConfig },
      },
    ]);

    // Clearing the last tool tag (removing the tools entry) must not trigger reconnect.
    mockFindAll.mockResolvedValue([{ ...baseConfig, tools: undefined }]);
    await initializeClientsFromSettings(false);
    expect(mockClient.connect).not.toHaveBeenCalled();
    expect(mockClient.close).not.toHaveBeenCalled();
    expect(getServerByName('lazy-weather')?.tools).toHaveLength(2);

    // Replica reconciliation adopting a tool tag edit keeps the live connection intact.
    await reconcileReplicaServers([
      {
        ...baseConfig,
        tools: {
          'lazy-weather::forecast': { enabled: true, tags: ['forecast-v2'] },
        },
      },
    ]);
    expect(mockClient.close).not.toHaveBeenCalled();
    expect(getServerByName('lazy-weather')?.config?.tools).toEqual({
      'lazy-weather::forecast': { enabled: true, tags: ['forecast-v2'] },
    });
  });
});
