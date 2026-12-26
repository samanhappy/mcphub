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
    getServerCapabilities: jest.fn(() => ({})),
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

const mockFindUser = jest.fn();
const mockServerDao = {
  findById: jest.fn(),
  findAll: jest.fn(() => Promise.resolve([] as any[])),
  setEnabled: jest.fn().mockResolvedValue(true),
};

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getUserDao: () => ({ findByUsername: mockFindUser }),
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
  getSettingsPath: jest.fn(() => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-test-${process.pid}.json`),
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

// Import after mocks
import {
  deleteMcpServer,
  getServerByName,
  getMcpServer,
  initializeClientsFromSettings,
  reconcileReplicaServers,
  resetServerOAuthConnection,
  setServerInfosForTest,
  summarizeServerConnections,
  toggleServerStatus,
} from '../../src/services/mcpService.js';

describe('mcpService toggleServerStatus', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue([]);
    mockServerDao.setEnabled.mockResolvedValue(true);
    mockClientConnect.mockResolvedValue(undefined);
  });

  describe('when disabling a server', () => {
    it('should remove tool embeddings when server is disabled', async () => {
      const result = await toggleServerStatus('test-server', false);

      expect(result.success).toBe(true);
      expect(result.message).toContain('disabled');
      expect(mockServerDao.setEnabled).toHaveBeenCalledWith('test-server', false);
      expect(mockRemoveServerToolEmbeddings).toHaveBeenCalledWith('test-server');
    });

    it('should succeed even if embedding removal fails', async () => {
      mockRemoveServerToolEmbeddings.mockRejectedValueOnce(new Error('Embedding removal failed'));

      const result = await toggleServerStatus('test-server', false);

      expect(result.success).toBe(true);
      expect(mockRemoveServerToolEmbeddings).toHaveBeenCalledWith('test-server');
    });
  });

  describe('when enabling a server', () => {
    it('should trigger server re-initialization when enabled', async () => {
      // Server DAO should return the server config for re-initialization
      mockServerDao.findAll.mockResolvedValueOnce([
        {
          name: 'test-server',
          enabled: true,
          command: 'node',
          args: ['server.js'],
        },
      ]);

      const result = await toggleServerStatus('test-server', true);

      expect(result.success).toBe(true);
      expect(result.message).toContain('enabled');
      expect(mockServerDao.setEnabled).toHaveBeenCalledWith('test-server', true);
      // initializeClientsFromSettings will be called internally, which triggers saveToolsAsVectorEmbeddings
    });

    it('should succeed even if re-initialization fails', async () => {
      mockServerDao.findAll.mockRejectedValueOnce(new Error('Reconnect failed'));

      const result = await toggleServerStatus('test-server', true);

      expect(result.success).toBe(true);
      expect(result.message).toContain('enabled');
    });
  });

  describe('error handling', () => {
    it('should return failure if DAO setEnabled fails', async () => {
      mockServerDao.setEnabled.mockRejectedValueOnce(new Error('DAO error'));

      const result = await toggleServerStatus('test-server', false);

      expect(result.success).toBe(false);
      expect(result.message).toBe('Failed to toggle server status');
    });
  });
});

describe('mcpService initializeClientsFromSettings OAuth authorization reuse', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue([]);
    mockClientConnect.mockResolvedValue(undefined);
    mockStderrListeners.clear();
  });

  it('restores a locally disabled runtime when another replica re-enables the same declaration', async () => {
    const declaration = { name: 'test-server', enabled: true, command: 'node', args: ['server.js'] };
    setServerInfosForTest([{
      name: 'test-server', enabled: false, status: 'disconnected', error: null,
      tools: [], prompts: [], resources: [], createTime: 1,
      config: { ...declaration, owner: undefined, visibility: undefined, sharedWithUsers: undefined, sharedWithUserGroups: undefined },
    } as any]);
    await reconcileReplicaServers([declaration]);
    expect(getServerByName('test-server')?.enabled).not.toBe(false);
    expect(mockClientConnect).toHaveBeenCalledTimes(1);
  });

  it('closes an unchanged stdio runtime when another replica revokes its owner grant', async () => {
    const declaration = { name: 'test-server', owner: 'alice', command: 'node', requiresStdioOwnerGrant: true };
    const close = jest.fn();
    setServerInfosForTest([{
      name: declaration.name,
      status: 'connected',
      error: null,
      tools: [], prompts: [], resources: [], createTime: 1,
      config: declaration,
      client: { close },
    } as any]);
    mockFindUser.mockResolvedValue({ username: 'alice', allowStdioInstall: false });

    await reconcileReplicaServers([declaration]);

    expect(close).toHaveBeenCalledTimes(1);
    expect(getServerByName(declaration.name)?.status).toBe('disconnected');
    expect(mockClientConnect).not.toHaveBeenCalled();

    mockFindUser.mockResolvedValue({ username: 'alice', allowStdioInstall: true });
    await reconcileReplicaServers([declaration]);
    expect(mockClientConnect).toHaveBeenCalledTimes(1);
  });

  it('applies a tags-only change from another replica without reconnecting (#1506)', async () => {
    const base = { name: 'test-server', enabled: true, command: 'node', args: ['server.js'] };
    setServerInfosForTest([
      {
        name: 'test-server',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        config: {
          ...base,
          tags: ['db'],
          owner: undefined,
          visibility: undefined,
          sharedWithUsers: undefined,
          sharedWithUserGroups: undefined,
        },
      } as any,
    ]);

    await reconcileReplicaServers([{ ...base, tags: ['db', 'prod'] }]);

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(getServerByName('test-server')?.status).toBe('connected');
    expect(getServerByName('test-server')?.config?.tags).toEqual(['db', 'prod']);
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledWith('test-server', [], {
      partial: true,
      serverMetadataOnly: true,
    });

    mockSaveToolsAsVectorEmbeddings.mockClear();
    await reconcileReplicaServers([{ ...base, tags: ['db', 'prod'] }]);
    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(mockSaveToolsAsVectorEmbeddings).not.toHaveBeenCalled();
  });

  it('treats null database columns like absent fields when reconciling (#1506)', async () => {
    const base = { name: 'test-server', enabled: true, command: 'node', args: ['server.js'] };
    setServerInfosForTest([
      {
        name: 'test-server',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        config: {
          ...base,
          tags: ['db'],
          visibility: 'private',
          sharedWithUsers: undefined,
          sharedWithUserGroups: undefined,
        },
      } as any,
    ]);

    await reconcileReplicaServers([
      {
        ...base,
        tags: ['db', 'prod'],
        visibility: 'private',
        sharedWithUsers: null,
        sharedWithUserGroups: null,
        env: null,
      } as any,
    ]);

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(getServerByName('test-server')?.config?.tags).toEqual(['db', 'prod']);
  });

  it('applies metadata link changes from another replica without reconnecting (#1495)', async () => {
    const base = { name: 'test-server', enabled: true, command: 'node', args: ['server.js'] };
    setServerInfosForTest([
      {
        name: 'test-server',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        config: {
          ...base,
          repositoryUrl: 'https://github.com/owner/repo',
          documentationUrl: 'https://docs.example.com',
          owner: undefined,
          visibility: undefined,
          sharedWithUsers: undefined,
          sharedWithUserGroups: undefined,
        },
      } as any,
    ]);

    await reconcileReplicaServers([
      {
        ...base,
        repositoryUrl: 'https://github.com/owner/other',
        documentationUrl: 'https://docs.example.com',
      },
    ]);

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(getServerByName('test-server')?.status).toBe('connected');
    expect(getServerByName('test-server')?.config?.repositoryUrl).toBe(
      'https://github.com/owner/other',
    );
  });

  it('drops a runtime whose server another replica deleted, even with tags (#1506)', async () => {
    setServerInfosForTest([
      {
        name: 'deleted-server',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        config: { name: 'deleted-server', command: 'node', args: ['server.js'], tags: ['db'] },
      } as any,
    ]);

    await reconcileReplicaServers([]);

    expect(getServerByName('deleted-server')).toBeUndefined();
    expect(mockClientConnect).not.toHaveBeenCalled();
  });

  it('does not reconnect a server with an in-flight OAuth authorization during full reload', async () => {
    setServerInfosForTest([
      {
        name: 'notion',
        status: 'oauth_required',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 123,
        enabled: true,
        oauth: {
          authorizationUrl: 'https://auth.example/authorize?code_challenge=old',
          state: 'state-1',
        },
      } as any,
    ]);
    mockServerDao.findAll.mockResolvedValueOnce([
      {
        name: 'notion',
        enabled: true,
        command: 'node',
        args: ['server.js'],
        oauth: {
          pendingAuthorization: {
            authorizationUrl: 'https://auth.example/authorize?code_challenge=old',
            state: 'state-1',
            codeVerifier: 'verifier-1',
          },
        },
      },
    ]);

    const servers = await initializeClientsFromSettings(false);

    expect(mockClientConnect).not.toHaveBeenCalled();
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      name: 'notion',
      status: 'oauth_required',
      enabled: true,
      oauth: {
        authorizationUrl: 'https://auth.example/authorize?code_challenge=old',
        state: 'state-1',
      },
    });
  });

  it.each([
    ['drops an expired', 11 * 60 * 1000, undefined],
    ['keeps an unexpired', 60 * 1000, 'https://auth.example/authorize?state=state-1'],
  ])(
    '%s persisted authorization URL when restoring an OAuth-pending server (#1682)',
    async (_label, ageMs, expectedUrl) => {
      setServerInfosForTest([]);
      mockClientConnect.mockReturnValueOnce(new Promise(() => undefined));
      mockServerDao.findAll.mockResolvedValueOnce([
        {
          name: 'notion',
          enabled: true,
          command: 'node',
          args: ['server.js'],
          oauth: {
            pendingAuthorization: {
              authorizationUrl: 'https://auth.example/authorize?state=state-1',
              state: 'state-1',
              createdAt: Date.now() - ageMs,
            },
          },
        },
      ]);

      const servers = await initializeClientsFromSettings(false);

      expect(servers[0]).toMatchObject({ name: 'notion', status: 'oauth_required' });
      expect(servers[0].oauth).toEqual({ authorizationUrl: expectedUrl, state: 'state-1' });
    },
  );

  it('includes upstream stderr when a stdio server connection closes', async () => {
    mockServerDao.findAll.mockResolvedValueOnce([
      {
        name: 'fetch',
        enabled: true,
        command: 'uvx',
        args: ['mcp-server-fetch'],
      },
    ]);
    mockClientConnect.mockImplementationOnce(async () => {
      mockStderrListeners.get('data')?.(
        Buffer.from('ImportError: token=secret cannot import name McpError\n'),
      );
      throw Object.assign(new Error('MCP error -32000: Connection closed'), { code: -32000 });
    });

    const servers = await initializeClientsFromSettings(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(servers[0]).toMatchObject({
      status: 'disconnected',
    });
    expect(servers[0].error).toContain('MCP error -32000: Connection closed');
    expect(servers[0].error).toContain(
      'Upstream stderr:\nImportError: token=[REDACTED] cannot import name McpError',
    );
    expect(console.error).toHaveBeenCalledWith(
      'Failed to connect client for server',
      expect.objectContaining({
        serverName: 'fetch',
        error: expect.objectContaining({
          code: -32000,
          upstreamStderr: 'ImportError: token=[REDACTED] cannot import name McpError',
        }),
      }),
    );
  });
});

describe('mcpService resetServerOAuthConnection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
    mockServerDao.findAll.mockResolvedValue([]);
  });

  afterEach(() => {
    deleteMcpServer('oauth-reset-session');
  });

  it('broadcasts capability list changes after clearing OAuth-protected capabilities', async () => {
    const mcpServer = await getMcpServer('oauth-reset-session');
    const sendToolListChanged = jest
      .spyOn(mcpServer, 'sendToolListChanged')
      .mockResolvedValue(undefined);
    const sendPromptListChanged = jest
      .spyOn(mcpServer, 'sendPromptListChanged')
      .mockResolvedValue(undefined);
    const sendResourceListChanged = jest
      .spyOn(mcpServer, 'sendResourceListChanged')
      .mockResolvedValue(undefined);

    setServerInfosForTest([
      {
        name: 'notion',
        status: 'connected',
        error: null,
        tools: [{ name: 'search', description: 'Search', inputSchema: {} }],
        prompts: [{ name: 'summarize', description: 'Summarize' }],
        resources: [{ uri: 'notion://page/1', name: 'Page', description: '' }],
        createTime: 123,
        enabled: true,
      } as any,
    ]);

    expect(resetServerOAuthConnection('notion')).toBe(true);

    expect(sendToolListChanged).toHaveBeenCalledTimes(1);
    expect(sendPromptListChanged).toHaveBeenCalledTimes(1);
    expect(sendResourceListChanged).toHaveBeenCalledTimes(1);
    expect(getServerByName('notion')).toEqual(
      expect.objectContaining({
        status: 'oauth_required',
        tools: [],
        prompts: [],
        resources: [],
        oauth: undefined,
      }),
    );
  });

  it('uses generic close diagnostics when resetting OAuth state', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const closeError = new Error('close failed: code_verifier=pkce-secret');
    const keepAliveIntervalId = setInterval(() => undefined, 1000);

    try {
      setServerInfosForTest([
        {
          name: 'notion access_token=server-secret',
          status: 'connected',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: 123,
          enabled: true,
          client: {
            close: jest.fn(() => {
              throw closeError;
            }),
          },
          transport: {
            close: jest.fn(() => {
              throw closeError;
            }),
          },
          keepAliveIntervalId,
          oauth: {
            authorizationUrl: 'https://auth.example/authorize?code_challenge=challenge',
            state: 'state-1',
          },
        } as any,
      ]);

      expect(resetServerOAuthConnection('notion access_token=server-secret')).toBe(true);

      const diagnosticArgs = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat();
      expect(diagnosticArgs).toEqual([
        'Cleared MCP server keep-alive interval',
        'Closed MCP server client and transport',
        'Error closing MCP client during runtime shutdown',
        'Error closing MCP transport during runtime shutdown',
      ]);
      expect(JSON.stringify(diagnosticArgs)).not.toContain('pkce-secret');
      expect(JSON.stringify(diagnosticArgs)).not.toContain('server-secret');
      expect(JSON.stringify(diagnosticArgs)).not.toContain('code_verifier');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      clearInterval(keepAliveIntervalId);
    }
  });
});

describe('mcpService summarizeServerConnections', () => {
  it('excludes disabled servers from the health calculation', () => {
    expect(
      summarizeServerConnections([
        { status: 'connected', enabled: true } as any,
        { status: 'disconnected', enabled: false } as any,
        { status: 'oauth_required', enabled: true } as any,
      ]),
    ).toEqual({
      total: 2,
      connected: 1,
      disconnected: 1,
    });
  });

  it('treats zero enabled servers as healthy by reporting zero disconnected servers', () => {
    expect(
      summarizeServerConnections([
        { status: 'disconnected', enabled: false } as any,
        { status: 'connecting', enabled: false } as any,
      ]),
    ).toEqual({
      total: 0,
      connected: 0,
      disconnected: 0,
    });
  });
});
