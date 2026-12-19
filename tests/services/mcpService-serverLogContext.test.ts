// Log entries written for an upstream server carry its name, whichever
// callback or queue ends up running the work.
// Mock dependencies before importing mcpService
const mockRemoveServerToolEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockSaveToolsAsVectorEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockClientConnect = jest.fn().mockResolvedValue(undefined);
const mockClientClose = jest.fn();
const mockListTools = jest.fn().mockResolvedValue({ tools: [] });
// Keyed by the server's first arg, so a test can feed stderr to one server.
const mockStderrListeners = new Map<string, (data?: Buffer | string) => void>();

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    connect: mockClientConnect,
    close: mockClientClose,
    getServerCapabilities: jest.fn(() => ({ tools: {} })),
    listTools: mockListTools,
  })),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation((params: { args?: string[] }) => ({
    params,
    close: jest.fn(),
    stderr: {
      on: jest.fn((event: string, listener: (data?: Buffer | string) => void) => {
        if (event === 'data') mockStderrListeners.set(params.args?.[0] ?? '', listener);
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
  delete: jest.fn().mockResolvedValue(true),
};

jest.mock('../../src/dao/DaoFactory.js', () => ({
  ...jest.requireActual('../../src/dao/DaoFactory.js'),
  getCredentialBindingDao: jest.fn(() => ({
    delete: jest.fn().mockResolvedValue(undefined),
  })),
}));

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

import logService from '../../src/services/logService.js';
import {
  initializeClientsFromSettings,
  removeServer,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';
import { logger } from '../../src/utils/logger.js';
import { getServerLogContext, withServerLogContext } from '../../src/utils/serverLogContext.js';

const flush = async () => {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
};

// A failed connect goes through the diagnostics and fallback path, which takes
// more than a few microtasks to settle.
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

// The first arg names the server, so a transport can be traced back to it.
const servers = ['a', 'b'].map((name) => ({
  name,
  enabled: true,
  command: 'node',
  args: [name],
}));

const messagesFor = (serverName: string): string[] =>
  logService.getLogs(serverName).map((log) => log.message);

describe('server log context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    logService.clearLogs();
    mockStderrListeners.clear();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue(servers);
    mockListTools.mockResolvedValue({ tools: [] });
  });

  afterEach(() => {
    delete process.env.STARTUP_CONNECT_CONCURRENCY;
  });

  it('attributes a queued connect to its own server, not the one that freed the slot', async () => {
    process.env.STARTUP_CONNECT_CONCURRENCY = '1';
    const connects: Array<{ server: string | undefined; release: () => void }> = [];
    mockClientConnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          connects.push({ server: getServerLogContext(), release: resolve });
        }),
    );

    await initializeClientsFromSettings(true);
    expect(connects.map((connect) => connect.server)).toEqual(['a']);

    // b's connect is started from inside a's settle callbacks.
    connects[0].release();
    await flush();
    connects[1].release();
    await flush();

    expect(connects.map((connect) => connect.server)).toEqual(['a', 'b']);
    expect(messagesFor('a')).toContain('Successfully connected client for server: a');
    expect(messagesFor('b')).toContain('Successfully connected client for server: b');
    expect(messagesFor('b')).not.toContain('Successfully connected client for server: a');
  });

  it('attributes a failed connect to its server', async () => {
    // tests/setup.ts stubs console.error, so read the context at the logger.
    const failures: Array<string | undefined> = [];
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation((message: unknown) => {
      if (message === 'Failed to connect client for server') failures.push(getServerLogContext());
    });
    mockClientConnect.mockRejectedValue(new Error('boom'));

    await initializeClientsFromSettings(true);
    await settle();
    errorSpy.mockRestore();

    expect(failures.sort()).toEqual(['a', 'b']);
  });

  it.each([
    [
      'an invalid transport URL',
      { type: 'sse', url: 'not a url' },
      'Failed to create transport for server',
    ],
    ['a GraphQL client', { type: 'graphql', graphql: {} }, 'Failed to initialize GraphQL server'],
    [
      'an OpenAPI client',
      { type: 'openapi', openapi: { schema: { openapi: '3.0.0' } } },
      'Failed to initialize OpenAPI server',
    ],
    [
      'a missing OpenAPI specification',
      { type: 'openapi', openapi: {} },
      "Skipping OpenAPI server 'broken': missing OpenAPI specification URL or schema",
    ],
  ])('attributes a startup failure before connect(): %s', async (_label, conf, expected) => {
    mockServerDao.findAll.mockResolvedValue([{ name: 'broken', enabled: true, ...conf }]);
    // tests/setup.ts stubs console.error and console.warn, so read the context
    // at the logger.
    const failures: Array<[unknown, string | undefined]> = [];
    const record = (message: unknown) => {
      failures.push([message, getServerLogContext()]);
    };
    const spies = [
      jest.spyOn(logger, 'error').mockImplementation(record),
      jest.spyOn(logger, 'warn').mockImplementation(record),
    ];

    await initializeClientsFromSettings(true);
    spies.forEach((spy) => spy.mockRestore());

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(failures).toEqual([[expected, 'broken']]);
  });

  it('attributes upstream stderr to its server whatever context delivers the chunk', async () => {
    mockClientConnect.mockResolvedValue(undefined);

    await initializeClientsFromSettings(true);
    withServerLogContext('a', () => mockStderrListeners.get('b')?.('from b\n'));

    expect(messagesFor('b').some((message) => message.includes('from b'))).toBe(true);
    expect(messagesFor('a').some((message) => message.includes('from b'))).toBe(false);
  });

  it('leaves hub-wide entries unattributed', async () => {
    process.env.STARTUP_CONNECT_CONCURRENCY = '1';
    mockClientConnect.mockResolvedValue(undefined);

    await initializeClientsFromSettings(true);
    await flush();

    const concurrencyLog = logService
      .getLogs()
      .find((log) => log.message.startsWith('Connecting upstream servers'));
    expect(concurrencyLog).toBeDefined();
    expect(concurrencyLog).not.toHaveProperty('serverName');
  });
  it('does not attribute other servers to the one whose reconnect started a scoped pass', async () => {
    mockClientConnect.mockResolvedValue(undefined);
    await initializeClientsFromSettings(true);
    await settle();
    logService.clearLogs();

    // reconnectServer('a') runs a pass scoped to a, which still walks b.
    await withServerLogContext('a', () => initializeClientsFromSettings(false, 'a'));
    await settle();

    expect(messagesFor('a')).toContain('Successfully connected client for server: a');
    expect(messagesFor('a').filter((message) => message.includes("'b'"))).toEqual([]);
  });

  it('keeps retained logs bounded while servers are added and removed', async () => {
    mockClientConnect.mockResolvedValue(undefined);
    const [kept] = servers;
    const names = Array.from({ length: 20 }, (_, index) => `temp-${index}`);
    const retained = () => names.reduce((sum, name) => sum + logService.getLogs(name).length, 0);

    for (const name of names) {
      mockServerDao.findAll.mockResolvedValue([kept, { ...kept, name, args: [name] }]);
      await initializeClientsFromSettings(false, name);
      await settle();
      expect(messagesFor(name)).toContain(`Successfully connected client for server: ${name}`);

      await removeServer(name);
      expect(retained()).toBe(0);
    }

    expect(messagesFor('a')).toContain('Successfully connected client for server: a');
  });

  it('drops the logs of a server that a pass no longer finds, and its late lines', async () => {
    mockClientConnect.mockResolvedValue(undefined);
    await initializeClientsFromSettings(true);
    await settle();
    expect(messagesFor('b')).not.toEqual([]);

    // Removed outside removeServer, for example by another replica.
    mockServerDao.findAll.mockResolvedValue([servers[0]]);
    await initializeClientsFromSettings(false);
    expect(messagesFor('b')).toEqual([]);
    expect(messagesFor('a')).not.toEqual([]);

    // A child that outlives the removal can still write; the next pass clears it.
    mockStderrListeners.get('b')?.('exiting\n');
    await initializeClientsFromSettings(false);
    expect(messagesFor('b')).toEqual([]);
  });
});
