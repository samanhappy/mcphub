// Servers created by a template import connect without a restart, unless they
// still need values.

const mockClientConnect = jest.fn().mockResolvedValue(undefined);
const mockClientClose = jest.fn();
const mockListTools = jest.fn().mockResolvedValue({ tools: [] });
const mockGetServerCapabilities = jest.fn(() => ({ tools: {} }));

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    connect: mockClientConnect,
    close: mockClientClose,
    registerCapabilities: jest.fn(),
    setRequestHandler: jest.fn(),
    getServerCapabilities: mockGetServerCapabilities,
    getServerVersion: jest.fn(() => ({ version: '1.0.0' })),
    getInstructions: jest.fn(),
    listTools: mockListTools,
    listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
    listResources: jest.fn().mockResolvedValue({ resources: [] }),
  })),
  StreamableHTTPClientTransport: MockStreamableHTTPClientTransport,
  SSEClientTransport: jest.fn(),
}));

class MockStreamableHTTPClientTransport {
  url: URL;
  close = jest.fn();
  constructor(url: URL) {
    this.url = url;
  }
}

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
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn().mockResolvedValue(undefined),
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

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const remote = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: 'streamable-http',
  // An address, so that the URL check needs no DNS.
  url: `https://93.184.216.34/${name}/mcp`,
  enabled: true,
  owner: 'admin',
  visibility: 'public',
  ...extra,
});
let allServers: any[] = [];

const mockServerDao = {
  findAll: jest.fn(async () => allServers),
  findById: jest.fn(async (name: string) => allServers.find((s) => s.name === name)),
};

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn(async () => ({ isAdmin: false })),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import {
  getServerByName,
  getServersInfo,
  reconnectServer,
  setServerInfosForTest,
  startImportedServers,
} from '../../src/services/mcpService.js';

const connected = (name: string) => getServerByName(name)?.status === 'connected';
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('startImportedServers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
  });

  it('connects complete servers and leaves the ones that need values alone', async () => {
    allServers = [
      remote('one'),
      remote('two'),
      remote('waiting', { headers: { Authorization: 'Bearer ${API_KEY}' } }),
    ];

    await startImportedServers([
      { name: 'one' },
      { name: 'two' },
      { name: 'waiting', missingEnvVars: ['API_KEY'] },
    ]);
    await settle();

    expect(connected('one')).toBe(true);
    expect(connected('two')).toBe(true);
    expect(mockClientConnect).toHaveBeenCalledTimes(2);
    expect(getServerByName('waiting')).toMatchObject({
      status: 'disconnected',
      error: 'Not connected: no value for API_KEY',
    });
    // The header value is hidden, but the reason is still shown.
    const listed = (await getServersInfo()).find((info) => info.name === 'waiting');
    expect(listed?.error).toBe('Not connected: no value for API_KEY');
  });

  it('starts nothing when every server needs values, and connects one on request', async () => {
    allServers = [remote('waiting')];
    await startImportedServers([{ name: 'waiting', missingEnvVars: ['API_KEY'] }]);
    await settle();
    expect(mockClientConnect).not.toHaveBeenCalled();

    await reconnectServer('waiting');
    await settle();
    expect(connected('waiting')).toBe(true);
    expect(getServerByName('waiting')?.awaitingValues).toBeUndefined();
  });

  it('does not start a waiting on-demand server while another one connects', async () => {
    allServers = [
      remote('one'),
      {
        name: 'lazy',
        command: 'node',
        args: ['server.js'],
        startOnDemand: true,
        enabled: true,
        owner: 'admin',
      },
    ];
    await startImportedServers([
      { name: 'one' },
      { name: 'lazy', missingEnvVars: ['API_KEY'] },
    ]);
    await settle();

    expect(connected('one')).toBe(true);
    expect(mockClientConnect).toHaveBeenCalledTimes(1);
    expect(getServerByName('lazy')?.awaitingValues).toBe(true);
  });

  it('clears the waiting flag when the on-demand server itself is edited', async () => {
    allServers = [
      {
        name: 'lazy',
        command: 'node',
        args: ['server.js'],
        startOnDemand: true,
        enabled: true,
        owner: 'admin',
        env: { API_KEY: 'filled-in' },
      },
    ];
    await startImportedServers([{ name: 'lazy', missingEnvVars: ['API_KEY'] }]);
    await settle();
    expect(getServerByName('lazy')?.awaitingValues).toBe(true);

    await reconnectServer('lazy');
    await settle();
    const info = getServerByName('lazy');
    expect(info?.awaitingValues).toBeUndefined();
    expect(info?.error).toBeNull();
  });

  it('does not connect servers that use personal credentials', async () => {
    allServers = [
      remote('personal', { credentialTemplate: [{ target: 'headers', name: 'Authorization' }] }),
    ];
    await startImportedServers([{ name: 'personal', missingEnvVars: ['API_KEY'] }]);
    await settle();

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(getServerByName('personal')?.awaitingValues).toBeUndefined();
  });
});
