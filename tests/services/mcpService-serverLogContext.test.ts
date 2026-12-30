// Log entries written for an upstream server carry its name, whichever
// callback or queue ends up running the work.
// Mock dependencies before importing mcpService
const mockRemoveServerToolEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockSaveToolsAsVectorEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockClientConnect = jest.fn().mockResolvedValue(undefined);
const mockClientClose = jest.fn();
const mockListTools = jest.fn().mockResolvedValue({ tools: [] });
const mockCallTool = jest.fn();
// Keyed by the server's first arg, so a test can feed stderr to one server.
const mockStderrListeners = new Map<string, (data?: Buffer | string) => void>();

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    registerCapabilities: jest.fn(),
    setRequestHandler: jest.fn(),
    connect: mockClientConnect,
    close: mockClientClose,
    getServerCapabilities: jest.fn(() => ({ tools: {} })),
    listTools: mockListTools,
    callTool: mockCallTool,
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
    logToolCall: jest.fn().mockResolvedValue(undefined),
  })),
}));

import { AsyncResource } from 'node:async_hooks';
import logService from '../../src/services/logService.js';
import {
  handleCallToolRequest,
  initializeClientsFromSettings,
  removeServer,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { logger } from '../../src/utils/logger.js';
import {
  getServerLogContext,
  getToolLogContext,
  withServerLogContext,
} from '../../src/utils/serverLogContext.js';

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

describe('tool log context', () => {
  const ok = { content: [{ type: 'text', text: 'ok' }] };
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
  const call = (name: string) =>
    handleCallToolRequest({ params: { name, arguments: {} } }, { sessionId: 'session-1' });
  const context = () => [getServerLogContext(), getToolLogContext()];
  const stderrTools = () =>
    logService
      .getLogs('a')
      .filter((log) => log.message.startsWith('Upstream server stderr'))
      .map((log) => log.toolName);

  const connect = async (conf: Record<string, unknown> = servers[0]) => {
    mockServerDao.findAll.mockResolvedValue([{ name: 'a', enabled: true, ...conf }]);
    mockServerDao.findById.mockResolvedValue({ name: 'a', enabled: true, ...conf });
    await initializeClientsFromSettings(true);
    await settle();
    logService.clearLogs();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockStderrListeners.clear();
    setServerInfosForTest([]);
    mockClientConnect.mockReset().mockResolvedValue(undefined);
    mockCallTool.mockReset().mockResolvedValue(ok);
    mockListTools.mockResolvedValue({ tools: [tool('search'), tool('fetch')] });
  });

  it.each([
    ['a direct call', { name: 'a::search', arguments: {} }],
    ['call_tool', { name: 'call_tool', arguments: { toolName: 'a::search', arguments: {} } }],
  ])('attributes the lines of %s to its server and upstream tool name', async (_label, params) => {
    await connect();
    mockCallTool.mockImplementation(async () => {
      console.info('during the call');
      return ok;
    });

    await handleCallToolRequest({ params }, { sessionId: 'session-1' });

    const logs = logService.getLogs('a');
    const result = logs.find((log) => /^Tool (call|invocation) result/.test(log.message));
    expect(result).toMatchObject({ serverName: 'a', toolName: 'search' });
    expect(logs.find((log) => log.message === 'during the call')).toMatchObject({
      toolName: 'search',
    });
  });

  it('attributes a failed call to its tool', async () => {
    await connect();
    mockCallTool.mockRejectedValue(new Error('boom'));
    // tests/setup.ts stubs console.error, so read the context at the logger.
    const failures: unknown[] = [];
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation((message: unknown) => {
      failures.push([message, ...context()]);
    });

    try {
      await call('a::search');
    } finally {
      errorSpy.mockRestore();
    }

    expect(failures).toEqual([['Error handling CallToolRequest', 'a', 'search']]);
  });

  it('attributes stderr to the tool only while it is the one running', async () => {
    await connect();
    const releases: Array<() => void> = [];
    mockCallTool.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(ok))),
    );
    const stderr = () => mockStderrListeners.get('a')?.('line\n');

    stderr();
    const search = call('a::search');
    await settle();
    stderr();
    const fetch = call('a::fetch');
    await settle();
    stderr();
    releases[1]();
    await fetch;
    stderr();
    releases[0]();
    await search;
    stderr();

    expect(stderrTools()).toEqual([undefined, 'search', undefined, 'search', undefined]);
  });

  it('stops attributing stderr to a tool whose call failed', async () => {
    await connect();
    mockCallTool.mockRejectedValue(new Error('boom'));

    await call('a::search');
    mockStderrListeners.get('a')?.('line\n');

    expect(stderrTools()).toEqual([undefined]);
  });

  // The connection outlives the call that opened it, and so do its callbacks.
  it('keeps the tool off a connection that a call reopens', async () => {
    await connect({ type: 'sse', url: 'http://93.184.216.34/sse' });
    const connects: unknown[] = [];
    mockClientConnect.mockImplementation(async () => {
      connects.push(context());
    });
    mockCallTool
      .mockRejectedValueOnce(new Error('Error POSTing to endpoint (HTTP 400): Unknown session'))
      .mockResolvedValue(ok);

    await call('a::search');

    expect(mockCallTool).toHaveBeenCalledTimes(2);
    expect(connects).toEqual([['a', undefined]]);
  });

  it('keeps the tool off a per-session connection that a call opens', async () => {
    await connect({ ...servers[0], perSessionClient: true });
    const connects: unknown[] = [];
    mockClientConnect.mockImplementation(async () => {
      connects.push(context());
    });

    await call('a::search');

    expect(connects).toEqual([['a', undefined]]);
  });

  // Timers started during a call fire long after it, when no tool is running.
  // Jest's fake timers do not carry the async context, so these avoid them.
  it('keeps the tool off the idle shutdown of an on-demand server', async () => {
    await connect({ ...servers[0], startOnDemand: true, idleTimeoutMs: 20 });

    await call('a::search');
    logService.clearLogs();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const shutdown = logService
      .getLogs()
      .filter((log) => /^Closed MCP server client|shut down after idle/.test(log.message));
    expect(shutdown.map((log) => [log.serverName, log.toolName])).toEqual([
      ['a', undefined],
      ['a', undefined],
    ]);
  });

  it('keeps the server and tool off the hub-wide sweep that a call starts', async () => {
    await connect({ ...servers[0], perSessionClient: true });
    let sweep: (() => void) | undefined;
    const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void) => {
      sweep = AsyncResource.bind(fn);
      return { unref: jest.fn() };
    }) as any);
    const now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      await RequestContextService.getInstance().runWithCustomRequestContext(
        {
          headers: { 'x-mcphub-state-id': '65b523af-e4d0-4d99-8e06-461a62a14967' },
          stateless: true,
          clientStateScope: 'credential-A',
        },
        () => call('a::search'),
      );
      nowSpy.mockReturnValue(now + 31 * 60 * 1000);
      sweep?.();
    } finally {
      nowSpy.mockRestore();
      intervalSpy.mockRestore();
    }

    const cleanup = logService
      .getLogs()
      .find((log) => log.message.startsWith('Cleaned up isolated clients for session'));
    expect(cleanup).toBeDefined();
    expect(cleanup).not.toHaveProperty('serverName');
    expect(cleanup).not.toHaveProperty('toolName');
  });
});
