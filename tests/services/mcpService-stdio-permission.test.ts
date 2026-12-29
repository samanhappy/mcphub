const mockFindByUsername = jest.fn();
const mockStart = jest.fn().mockResolvedValue(undefined);

// `openid-client` is ESM-only and reaches mcpService through oauthService.
jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));
jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));
jest.mock('../../src/services/sseService.js', () => ({ getGroup: jest.fn(() => '') }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: (data: any) => data })),
}));
jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({ logToolCall: jest.fn() })),
}));

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findByUsername: mockFindByUsername }),
  getServerDao: () => ({
    findById: async () => null,
    findAll: async () => [],
    findByUrl: async () => null,
  }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getBuiltinPromptDao: () => ({ findEnabled: async () => [] }),
  getBuiltinResourceDao: () => ({ findEnabled: async () => [] }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getServerDao: () => ({
    findById: async () => null,
    findAll: async () => [],
    findByUrl: async () => null,
  }),
  getUserDao: () => ({ findByUsername: mockFindByUsername }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
  getSettingsDao: () => ({ get: async () => ({}) }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getVectorSearchDao: () => ({}),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation((options: unknown) => ({
    options,
    start: mockStart,
    close: jest.fn(),
  })),
}));

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  createTransportFromConfig,
  connectClientWithDiagnostics,
  disconnectStdioServersForUser,
  getServerByName,
  setServerInfosForTest,
  setIsolatedClientForTest,
  deleteMcpServer,
} from '../../src/services/mcpService.js';
import type { ServerConfig } from '../../src/types/index.js';

const stdioConfig = (owner: string): ServerConfig =>
  ({
    type: 'stdio',
    command: 'node',
    args: ['server.js'],
    owner,
    env: { USER_KEY: 'value' },
  }) as ServerConfig;

describe('runtime stdio owner permission enforcement', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, HUB_SECRET: 'should-not-leak' };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('spawns stdio server for a non-admin owner with allowStdioInstall without leaking hub process.env', async () => {
    mockFindByUsername.mockResolvedValue({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
      disabled: false,
    });

    await createTransportFromConfig('alice-stdio', { ...stdioConfig('alice'), requiresStdioOwnerGrant: true });

    expect(StdioClientTransport).toHaveBeenCalledTimes(1);
    const options = (StdioClientTransport as unknown as jest.Mock).mock.calls[0][0] as {
      env: Record<string, string>;
    };
    expect(options.env.USER_KEY).toBe('value');
    expect(options.env.HUB_SECRET).toBeUndefined();
    expect(typeof options.env.PATH).toBe('string');
  });

  it('preserves operator-managed stdio assigned to an owner without a grant', async () => {
    mockFindByUsername.mockResolvedValue({ username: 'alice', isAdmin: false });
    await createTransportFromConfig('admin-managed', stdioConfig('alice'));
    expect(StdioClientTransport).toHaveBeenCalledTimes(1);
  });

  it('refuses to spawn stdio server when owner lacks allowStdioInstall', async () => {
    mockFindByUsername.mockResolvedValue({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: false,
      disabled: false,
    });

    await expect(createTransportFromConfig('alice-stdio', { ...stdioConfig('alice'), requiresStdioOwnerGrant: true })).rejects.toThrow(
      /stdio installation permission/i,
    );
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it('refuses to spawn stdio server when owner is disabled or missing', async () => {
    mockFindByUsername.mockResolvedValueOnce({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
      disabled: true,
    });
    await expect(createTransportFromConfig('alice-stdio', { ...stdioConfig('alice'), requiresStdioOwnerGrant: true })).rejects.toThrow(
      /stdio installation permission/i,
    );

    mockFindByUsername.mockResolvedValueOnce(null);
    await expect(createTransportFromConfig('ghost-stdio', { ...stdioConfig('ghost'), requiresStdioOwnerGrant: true })).rejects.toThrow(
      /stdio installation permission/i,
    );
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it('rechecks the owner grant when a transport created before revocation starts', async () => {
    mockFindByUsername.mockResolvedValue({ username: 'alice', allowStdioInstall: true });
    const transport = await createTransportFromConfig('alice-stdio', {
      ...stdioConfig('alice'),
      requiresStdioOwnerGrant: true,
    });

    mockFindByUsername.mockResolvedValue({ username: 'alice', allowStdioInstall: false });

    const client = { connect: jest.fn() };
    await expect(connectClientWithDiagnostics(client as any, transport)).rejects.toThrow(
      /stdio installation permission/i,
    );
    expect(client.connect).not.toHaveBeenCalled();
    await expect(transport.start()).rejects.toThrow(/stdio installation permission/i);
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('cancels a stdio handshake before it has a published runtime', async () => {
    mockFindByUsername.mockResolvedValue({ username: 'alice', allowStdioInstall: true });
    const transport = await createTransportFromConfig('alice-stdio', {
      ...stdioConfig('alice'),
      requiresStdioOwnerGrant: true,
    });
    let finishHandshake!: () => void;
    const handshake = new Promise<void>((resolve) => { finishHandshake = resolve; });
    const client = {
      connect: async () => {
        await transport.start();
        await handshake;
      },
      close: jest.fn(),
    };
    const connection = connectClientWithDiagnostics(client as any, transport);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockStart).toHaveBeenCalledTimes(1);

    disconnectStdioServersForUser('alice');
    expect(client.close).toHaveBeenCalledTimes(1);
    finishHandshake();
    await expect(connection).rejects.toThrow(/stdio installation permission/i);
  });

  it('closes an opened stdio transport even before its runtime is published', async () => {
    mockFindByUsername.mockResolvedValue({ username: 'alice', allowStdioInstall: true });
    const transport = await createTransportFromConfig('alice-stdio', {
      ...stdioConfig('alice'),
      requiresStdioOwnerGrant: true,
    });
    const client = { connect: () => transport.start(), close: jest.fn() };

    await connectClientWithDiagnostics(client as any, transport);
    disconnectStdioServersForUser('alice');

    expect(client.close).toHaveBeenCalledTimes(1);
    await expect(transport.start()).rejects.toThrow(/stdio installation permission/i);
  });

  it('disconnectStdioServersForUser closes only the target user stdio servers', () => {
    const aliceStdioClientClose = jest.fn();
    const aliceStdioTransportClose = jest.fn();
    const isolatedClose = jest.fn();
    const aliceHttpClientClose = jest.fn();
    const bobStdioClientClose = jest.fn();

    setServerInfosForTest([
      {
        name: 'alice-stdio',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: aliceStdioClientClose } as any,
        transport: { close: aliceStdioTransportClose } as any,
        config: { type: 'stdio', command: 'node', args: ['a.js'], owner: 'alice', requiresStdioOwnerGrant: true },
      },
      {
        name: 'alice-http',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: aliceHttpClientClose } as any,
        config: { type: 'streamable-http', url: 'https://example.com/mcp', owner: 'alice' },
      },
      {
        name: 'bob-stdio',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: bobStdioClientClose } as any,
        config: { type: 'stdio', command: 'node', args: ['b.js'], owner: 'bob', requiresStdioOwnerGrant: true },
      },
    ]);

    setIsolatedClientForTest('isolated-stdio-permission', 'alice-stdio', {
      client: { close: isolatedClose } as any,
      transport: { close: jest.fn() },
    });
    try {
      disconnectStdioServersForUser('alice');
      expect(isolatedClose).toHaveBeenCalledTimes(1);

      expect(aliceStdioClientClose).toHaveBeenCalledTimes(1);
      expect(aliceStdioTransportClose).toHaveBeenCalledTimes(1);
      expect(getServerByName('alice-stdio')?.status).toBe('disconnected');
      expect(getServerByName('alice-stdio')?.error).toMatch(/stdio installation permission/i);

      expect(aliceHttpClientClose).not.toHaveBeenCalled();
      expect(getServerByName('alice-http')?.status).toBe('connected');

      expect(bobStdioClientClose).not.toHaveBeenCalled();
      expect(getServerByName('bob-stdio')?.status).toBe('connected');
    } finally {
      deleteMcpServer('isolated-stdio-permission');
      setServerInfosForTest([]);
    }
  });
});
