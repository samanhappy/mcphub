// Mock dependencies before importing mcpService
const mockRemoveServerToolEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockSaveToolsAsVectorEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockClientConnect = jest.fn().mockResolvedValue(undefined);
const mockClientClose = jest.fn();
const mockListTools = jest.fn().mockResolvedValue({ tools: [] });
const mockStderrListeners = new Map<string, (data?: Buffer) => void>();

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    registerCapabilities: jest.fn(),
    setRequestHandler: jest.fn(),
    connect: mockClientConnect,
    close: mockClientClose,
    registerCapabilities: jest.fn(),
    setRequestHandler: jest.fn(),
    getServerCapabilities: jest.fn(() => ({ tools: {} })),
    listTools: mockListTools,
  })),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation(() => ({
    close: jest.fn(),
    stderr: {
      on: jest.fn((event: string, listener: (data?: Buffer) => void) => {
        mockStderrListeners.set(event, listener);
      }),
    },
  })),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  registerOAuthClient: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(),
}));

const mockServerDao = {
  findById: jest.fn(),
  findAll: jest.fn(() => Promise.resolve([] as any[])),
  setEnabled: jest.fn().mockResolvedValue(true),
};

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(),
  })),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any) => data,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(),
  getSmartRoutingTools: jest.fn(),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: jest.fn(),
  saveToolsAsVectorEmbeddings: mockSaveToolsAsVectorEmbeddings,
  removeServerToolEmbeddings: mockRemoveServerToolEmbeddings,
}));

jest.mock('../../src/config/index.js', () => ({
  loadSettings: jest.fn(),
  expandEnvVars: jest.fn((val: string) => val),
  replaceEnvVars: jest.fn((val: any) => val),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
  },
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logActivity: jest.fn(),
  })),
}));

import {
  getServerByName,
  initializeClientsFromSettings,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';

const flush = async () => {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
};

describe('initializeClientsFromSettings re-entrancy', () => {
  const serverConfig = { name: 'alpha', enabled: true, command: 'node', args: ['server.js'] };

  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue([serverConfig]);
    mockListTools.mockResolvedValue({ tools: [{ name: 'tool-a' }] });
  });

  it('discards a superseded connect and lets the newer one own the state', async () => {
    // Every connect() stays pending until we release it explicitly.
    const releases: Array<() => void> = [];
    mockClientConnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releases.push(() => resolve());
        }),
    );

    // Run 1: returns as soon as the loop finishes; the connect is still in flight.
    await initializeClientsFromSettings(true);
    expect(getServerByName('alpha')?.status).toBe('connecting');
    expect(releases).toHaveLength(1);

    // Run 2: a second full init (no serverName) while run 1's connect is pending.
    // The reuse guard only preserves servers already in 'connected', so 'alpha'
    // is rebuilt with a new client and a second connect is started.
    await initializeClientsFromSettings(false);
    expect(releases).toHaveLength(2);

    // Run 1's connect now succeeds, after it has been superseded.
    releases[0]();
    await flush();

    // Its result must not be applied to the live entry, and its client must be
    // shut down rather than leaking a stdio child process.
    expect(mockClientClose).toHaveBeenCalled();
    expect(getServerByName('alpha')?.status).toBe('connecting');

    // The newer connection owns the state.
    releases[1]();
    await flush();

    const live = getServerByName('alpha');
    expect(live?.status).toBe('connected');
    expect(live?.tools).toHaveLength(1);
  });
});

describe('initializeClientsFromSettings scoped reload', () => {
  const servers = [
    { name: 'alpha', enabled: true, command: 'node', args: ['server.js'] },
    { name: 'beta', enabled: true, command: 'node', args: ['server.js'] },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue(servers);
    mockListTools.mockResolvedValue({ tools: [{ name: 'tool-a' }] });
  });

  it('does not orphan an unrelated server that is still connecting', async () => {
    const releases: Array<() => void> = [];
    mockClientConnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releases.push(() => resolve());
        }),
    );

    // Startup: both servers begin connecting.
    await initializeClientsFromSettings(true);
    expect(releases).toHaveLength(2);
    expect(getServerByName('alpha')?.status).toBe('connecting');

    // A scoped reload of 'beta' only - e.g. enabling it from the dashboard.
    // The reuse guard keeps alpha's runtime and its in-flight connection.
    await initializeClientsFromSettings(false, 'beta');

    // alpha's original connect completes successfully.
    releases[0]();
    await flush();

    const alpha = getServerByName('alpha');
    expect(alpha?.status).toBe('connected');
    expect(alpha?.tools).toHaveLength(1);
  });
});

describe('initializeClientsFromSettings overlapping reconnects', () => {
  // Each pass walks the whole fleet before it publishes, so with enough servers
  // a connect settles while its own pass is still walking.
  const servers = Array.from({ length: 40 }, (_, i) => ({
    name: `server-${i}`,
    enabled: true,
    command: 'node',
    args: ['server.js'],
  }));

  beforeEach(async () => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue(servers);
    mockListTools.mockResolvedValue({ tools: [{ name: 'tool-a' }] });
    mockClientConnect.mockRejectedValue(new Error('upstream unavailable'));
    await initializeClientsFromSettings(true);
    await flush();
    expect(getServerByName('server-0')?.status).toBe('disconnected');
  });

  const reconnectTogether = async () => {
    await Promise.all([
      initializeClientsFromSettings(false, 'server-0'),
      initializeClientsFromSettings(false, 'server-1'),
    ]);
    await flush();
  };

  it('records a failure that settles before its pass publishes', async () => {
    await reconnectTogether();

    expect(getServerByName('server-0')?.status).toBe('disconnected');
    expect(getServerByName('server-1')?.status).toBe('disconnected');
  });

  it('records a success that settles before its pass publishes', async () => {
    mockClientConnect.mockResolvedValue(undefined);
    await reconnectTogether();

    for (const name of ['server-0', 'server-1']) {
      expect(getServerByName(name)?.status).toBe('connected');
      expect(getServerByName(name)?.tools).toHaveLength(1);
    }
  });

  it('closes the runtime it displaces when two passes rebuild the same HTTP server', async () => {
    mockServerDao.findAll.mockResolvedValue([
      { name: 'server-0', enabled: true, type: 'streamable-http', url: 'https://93.184.216.34/mcp' },
      ...servers.slice(1),
    ]);
    mockClientConnect.mockResolvedValue(undefined);
    mockClientClose.mockClear();

    await Promise.all([
      initializeClientsFromSettings(false, 'server-0'),
      initializeClientsFromSettings(false, 'server-0'),
    ]);
    await flush();

    expect(getServerByName('server-0')?.status).toBe('connected');
    expect(mockClientClose).toHaveBeenCalledTimes(1);
  });
});
